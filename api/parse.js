import { cors, ok, err, requireAny, requireAdmin } from './_helpers.js'
import supabase from './_db.js'

// ============================================================================
// Credit-application reader. A person uploads a PDF or a photo of a credit application,
// an AI model reads it, and the Credit Application form is filled in for them.
// Works with a Claude key or a Gemini key. An admin pastes the key in Settings; it is kept in
// the private storage bucket and is never sent back to any browser.
// ============================================================================

// The fields of the Credit Application form. These names must match the form exactly.
const APPLICANT = ['first_name', 'last_name', 'dob', 'ssn', 'cell_phone', 'work_phone', 'email', 'address', 'city', 'state', 'zip', 'housing_status', 'housing_monthly_pmt', 'housing_years', 'housing_months', 'prev_address', 'prev_city', 'prev_state', 'prev_zip', 'prev_years', 'prev_months', 'employer', 'job_title', 'years_on_job', 'months_on_job', 'monthly_income', 'employment_type']
const BUSINESS = ['business_name', 'business_type', 'ein', 'business_phone', 'business_address', 'business_city', 'business_state', 'business_zip', 'years_in_business', 'annual_revenue', 'signer_title']
const APP_TYPES = ['individual', 'individual_cosigner', 'business', 'business_cosigner']

const BUCKET = 'deal-docs'
const SETTINGS_PATH = 'system/ai-settings.json'
const CLAUDE_MODELS = [
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5: most accurate (about 2 cents per application)' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5: cheapest (about a tenth of a cent per application)' }
]
const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-3.1-flash-lite']
const MAX_B64 = 4400000        // Vercel accepts request bodies up to about 4.5 MB
const PER_HOUR = 30            // credit-app reads per person per hour
const TOOL = 'record_credit_application'

// ---------------------------------------------------------------- settings (the key an admin pastes)
let _settings = null
export function _resetForTests() { _settings = null; _hits.clear(); _claudeMode = 'forced' }
async function readSettings(force) {
  if (!force && _settings && Date.now() - _settings.at < 10000) return _settings.val
  let val = null
  try {
    const { data, error } = await supabase.storage.from(BUCKET).download(SETTINGS_PATH)
    if (!error && data) val = JSON.parse(await data.text())
  } catch (e) { val = null }
  _settings = { at: Date.now(), val }
  return val
}
async function writeSettings(obj) {
  await supabase.storage.createBucket(BUCKET, { public: false })
  const val = obj && obj.key ? { ...obj, updated_at: new Date().toISOString() } : null
  if (val) {
    const { error } = await supabase.storage.from(BUCKET).upload(SETTINGS_PATH, Buffer.from(JSON.stringify(val)), { contentType: 'application/json', upsert: true })
    if (error) throw new Error(error.message)
  } else {
    await supabase.storage.from(BUCKET).remove([SETTINGS_PATH])
  }
  _settings = { at: Date.now(), val }
}
// The key in use: the one pasted in Settings, else one set in Vercel
async function getConfig() {
  const s = await readSettings()
  if (s && s.key && (s.provider === 'anthropic' || s.provider === 'gemini')) return { provider: s.provider, key: s.key, model: s.model || '', source: 'app' }
  const env = process.env
  if (env.ANTHROPIC_API_KEY) return { provider: 'anthropic', key: env.ANTHROPIC_API_KEY, model: env.PARSE_MODEL || '', source: 'env' }
  if (env.GEMINI_API_KEY) return { provider: 'gemini', key: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || env.PARSE_MODEL || '', source: 'env' }
  return null
}
// Which models to try, in order
function chainFor(cfg) {
  if (cfg.provider === 'gemini') return cfg.model ? [cfg.model] : GEMINI_MODELS
  const known = CLAUDE_MODELS.map(m => m.id)
  if (cfg.model && !known.includes(cfg.model)) return [cfg.model]
  const first = cfg.model || known[0]
  return [first, ...known.filter(x => x !== first)]
}
// Claude keys start with sk-ant-, Gemini keys start with AIza
function detectKey(raw) {
  const k = String(raw || '').trim().replace(/^["']|["']$/g, '').replace(/\s+/g, '')
  if (/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(k)) return { provider: 'anthropic', key: k }
  if (/^AIza[0-9A-Za-z_-]{30,}$/.test(k)) return { provider: 'gemini', key: k }
  return null
}
const hintOf = key => '...' + String(key).slice(-4)

// ---------------------------------------------------------------- what we ask the AI
function buildSchema(upper) {
  const T = t => (upper ? t.toUpperCase() : t)
  const str = { type: T('string') }
  const obj = keys => ({ type: T('object'), properties: Object.fromEntries(keys.map(k => [k, str])), required: keys })
  return {
    type: T('object'),
    properties: { app_type: { type: T('string'), enum: APP_TYPES }, primary: obj(APPLICANT), cosigner: obj(APPLICANT), business: obj(BUSINESS), notes: str, uncertain: { type: T('array'), items: str } },
    required: ['app_type', 'primary', 'cosigner', 'business', 'notes', 'uncertain']
  }
}
const PROMPT = [
  'You are reading a CREDIT APPLICATION for a car dealership. It may be a PDF, a scan or a phone photo, on any lender or dealer form. Read every section and fill in as many of the fields as you can.',
  '',
  'Rules:',
  '- Copy what is written. Do not guess and do not invent anything. Use an empty string for a field that is blank, not on the form, or unreadable.',
  '- primary is the main applicant or buyer. cosigner is the co-applicant, co-buyer, co-signer or guarantor: leave every cosigner field empty if there is none. business is the company: leave every business field empty if this is not a business application.',
  '- app_type: individual by default. individual_cosigner if a co-signer section has information. business if it is an application for a company (business name or EIN filled in). business_cosigner for a business with a co-signer or guarantor.',
  '- For a BUSINESS application that also lists a guarantor, co-signer or co-applicant, put that person in cosigner. The authorized signer of the business is not needed, so leave primary empty in that case.',
  '- dob as YYYY-MM-DD (04/09/85 means 1985-04-09). ssn as XXX-XX-XXXX. state as a 2-letter code. zip as 5 digits.',
  '- business.signer_title is the job title of the person who signs for the business (for example President, Owner, CEO). Leave it empty if the form does not show one.',
  '- housing_status must be exactly one of: Rent, Mortgage, Own Outright, Lives with Relatives (or empty).',
  '- employment_type must be exactly one of: Full-Time, Part-Time, Self-Employed, Retired, Other (or empty).',
  '- housing_monthly_pmt and monthly_income are dollars per MONTH, written as a number. If the form shows annual, weekly or every-two-weeks pay, convert it to monthly and say so in notes.',
  '- years and months fields (housing_*, prev_*, *_on_job, years_in_business) are whole numbers only. For example 2 yrs 6 mos means years 2 and months 6.',
  '- prev_* is the PREVIOUS address, only if the form shows one.',
  '- notes: anything useful that has no field (vehicle wanted, down payment, trade-in, how the co-signer is related, any conversion you made). Keep it short.',
  '- uncertain: list the fields you filled in but are not sure about, because the writing is hard to read, smudged or cut off. Use names like primary.ssn, primary.dob, cosigner.monthly_income, business.ein.'
].join(String.fromCharCode(10))
const JSON_HINT = String.fromCharCode(10) + 'Answer with one JSON object with exactly these keys: app_type, primary, cosigner, business, notes, uncertain. primary and cosigner have the keys ' + APPLICANT.join(', ') + '. business has the keys ' + BUSINESS.join(', ') + '. uncertain is a list of strings.'
// What the broker told us about the file (so the AI does not have to guess)
const ROLE_HINT = {
  applicant: 'This file is for the MAIN APPLICANT only. Put that one person in primary. Leave cosigner and business empty.',
  coapplicant: 'This file is for the CO-APPLICANT (co-signer) only. On their own form they may be written as the applicant, which is fine. Put that one person in cosigner. Leave primary and business empty.'
}
const TYPE_HINT = {
  individual: 'The broker chose: Individual. Put the one applicant in primary. Leave cosigner and business empty.',
  individual_cosigner: 'The broker chose: Applicant + Co-Applicant. The file has two people on it. Put the main applicant in primary and the co-applicant (co-signer) in cosigner.',
  business: 'The broker chose: Business. Put the business in business and the person who signs for it in primary. Leave cosigner empty.',
  business_cosigner: 'The broker chose: Business + Cosigner / Personal Guarantor. Put the business in business and the guarantor (co-signer) in cosigner. Leave primary empty.'
}
const TEST_TASK = { claudeContent: [{ type: 'text', text: 'Reply with the single word OK.' }], geminiParts: [{ text: 'Reply with the single word OK.' }], maxTokens: 20 }

// What we send for a document (the same for a real upload and for the built-in test)
function buildTask(mime, data, hint) {
  const P = PROMPT + (hint ? String.fromCharCode(10) + hint : '')
  const media = { type: mime === 'application/pdf' ? 'document' : 'image', source: { type: 'base64', media_type: mime, data } }
  return {
    schema: buildSchema(false), schemaUpper: buildSchema(true), maxTokens: 4096,
    claudeContent: [media, { type: 'text', text: P }],
    claudeTextContent: [media, { type: 'text', text: P + JSON_HINT + ' Return only the JSON object, with no other text.' }],
    geminiParts: [{ inlineData: { mimeType: mime, data } }, { text: P + JSON_HINT }]
  }
}
// A tiny made-up credit application (no real person), used by Save and Test connection to prove documents can be read
function samplePdf() {
  const lines = ['CREDIT APPLICATION', 'First name: Jane    Last name: Sample', 'Date of birth: 04/09/1985', 'Cell phone: 718-555-0100', 'Monthly income: 4000 dollars']
  const stream = 'BT /F1 14 Tf 50 740 Td 20 TL ' + lines.map(t => '(' + t + ') Tj T*').join(' ') + ' ET'
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  let out = '%PDF-1.4\n'; const offs = []
  objs.forEach((o, i) => { offs.push(out.length); out += (i + 1) + ' 0 obj\n' + o + '\nendobj\n' })
  const xref = out.length
  out += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n' + offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') + 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n'
  return Buffer.from(out, 'latin1').toString('base64')
}

// ---------------------------------------------------------------- talking to the AI companies
const sleep = ms => new Promise(r => setTimeout(r, ms))
const retryMs = () => (process.env.PARSE_RETRY_MS !== undefined ? Number(process.env.PARSE_RETRY_MS) : 900)
const msgOf = j => String((j && j.error && j.error.message) || '')
async function postJson(url, headers, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  let j = {}
  try { j = await r.json() } catch (e) { j = {} }
  return { status: r.status, json: j }
}
function parseJsonLoose(text) {
  const t = String(text || '').replace(/```json|```/g, '').trim()
  try { return JSON.parse(t) } catch (e) {
    const m = t.match(/\{[\s\S]*\}/)
    if (m) { try { return JSON.parse(m[0]) } catch (e2) { return null } }
    return null
  }
}
function classifyClaude(status, j) {
  const m = msgOf(j), t = (j && j.error && j.error.type) || ''
  if (status === 401 || status === 403 || t === 'authentication_error' || t === 'permission_error') return 'key'
  if (status === 400 && /credit balance|billing|purchase credits/i.test(m)) return 'billing'
  if (status === 404 || t === 'not_found_error') return 'model'
  if (status === 429 || t === 'rate_limit_error') return 'quota'
  if (status === 413 || t === 'request_too_large') return 'toolarge'
  if (status === 529 || status >= 500 || t === 'overloaded_error' || t === 'api_error') return 'busy'
  return 'other'
}
function classifyGemini(status, j) {
  const m = msgOf(j), st = String((j && j.error && j.error.status) || '')
  if (status === 401 || /api key not valid|API_KEY_INVALID|api key expired|reported as leaked/i.test(m + ' ' + st)) return 'key'
  if (status === 429 || st === 'RESOURCE_EXHAUSTED') return 'quota'
  if (status === 404 || /not found|no longer available|not supported for|not available to new|limiting access/i.test(m)) return 'model'
  if (status === 403) return /model/i.test(m) && !/api key|billing|not been used|disabled/i.test(m) ? 'model' : 'key'
  if (status === 400 && /schema|response_?schema|responseMimeType|unknown name/i.test(m)) return 'schema'
  if (status === 400 && /too large|exceeds|payload size/i.test(m)) return 'toolarge'
  if (status >= 500 || st === 'UNAVAILABLE' || st === 'DEADLINE_EXCEEDED') return 'busy'
  return 'other'
}
let _claudeMode = 'forced'
const CLAUDE_MODES = ['forced', 'auto', 'text']
function claudeBody(model, task, mode) {
  const body = { model, max_tokens: task.maxTokens || 4096, messages: [{ role: 'user', content: mode === 'text' ? task.claudeTextContent : task.claudeContent }] }
  if (mode === 'forced' || mode === 'auto') {
    body.tools = [{ name: TOOL, description: 'Record what is written on the credit application.', input_schema: task.schema }]
    body.tool_choice = mode === 'forced' ? { type: 'tool', name: TOOL } : { type: 'auto' }
    if (mode === 'auto') body.system = 'Record your answer by calling the ' + TOOL + ' tool. Do not reply in plain text.'
  }
  return body
}
async function claudeCall(cfg, model, task) {
  const send = body => postJson('https://api.anthropic.com/v1/messages', { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' }, body)
  if (!task.schema) {   // a plain question (the connection test)
    const r = await send(claudeBody(model, task, 'plain'))
    if (r.status !== 200) return { ok: false, kind: classifyClaude(r.status, r.json), status: r.status, detail: msgOf(r.json) }
    const blocks = Array.isArray(r.json.content) ? r.json.content : []
    return { ok: true, text: blocks.filter(b => b && b.type === 'text').map(b => b.text).join('') }
  }
  const notes = []; let lastStatus = 0
  for (const mode of CLAUDE_MODES.slice(Math.max(0, CLAUDE_MODES.indexOf(_claudeMode)))) {
    const r = await send(claudeBody(model, task, mode))
    if (r.status === 200) {
      const blocks = Array.isArray(r.json.content) ? r.json.content : []
      const tu = blocks.find(b => b && b.type === 'tool_use' && b.input && typeof b.input === 'object')
      const value = tu ? tu.input : parseJsonLoose(blocks.filter(b => b && b.type === 'text').map(b => b.text).join(''))
      if (value && typeof value === 'object') { _claudeMode = mode; return { ok: true, value } }
      notes.push(mode + ': the answer had no result in it'); continue
    }
    const kind = classifyClaude(r.status, r.json)
    if (kind !== 'other') return { ok: false, kind, status: r.status, detail: msgOf(r.json) }   // a bad key, no credits, busy... a simpler request would not help
    notes.push(mode + ': ' + msgOf(r.json)); lastStatus = r.status
  }
  return { ok: false, kind: notes.every(n => /no result/.test(n)) ? 'unreadable' : 'other', status: lastStatus, detail: notes.join(' | ').slice(0, 400) }
}
async function geminiCall(cfg, model, task, withSchema) {
  const gc = { temperature: 0, maxOutputTokens: 4096 }
  if (task.schema) { gc.responseMimeType = 'application/json'; if (withSchema) gc.responseSchema = task.schemaUpper }
  const body = { contents: [{ role: 'user', parts: task.geminiParts }], generationConfig: gc }
  const r = await postJson('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', { 'x-goog-api-key': cfg.key }, body)
  if (r.status !== 200) return { ok: false, kind: classifyGemini(r.status, r.json), status: r.status, detail: msgOf(r.json) }
  const c = r.json && Array.isArray(r.json.candidates) ? r.json.candidates[0] : null
  const parts = c && c.content && Array.isArray(c.content.parts) ? c.content.parts : []
  const text = parts.filter(p => p && typeof p.text === 'string' && !p.thought).map(p => p.text).join('')
  if (!text) return { ok: false, kind: 'unreadable', detail: (r.json.promptFeedback && r.json.promptFeedback.blockReason) || (c && c.finishReason) || 'empty answer' }
  if (!task.schema) return { ok: true, text }
  const value = parseJsonLoose(text)
  return value ? { ok: true, value } : { ok: false, kind: 'unreadable', detail: 'the answer was not JSON' }
}
// Try each model in turn. A busy service is retried; a missing model moves to the next one.
async function runTask(cfg, task) {
  const chain = chainFor(cfg)
  let lastKind = 'model'
  for (const model of chain) {
    let withSchema = true
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = cfg.provider === 'gemini' ? await geminiCall(cfg, model, task, withSchema) : await claudeCall(cfg, model, task)
      if (r.ok) return { ...r, model }
      if (r.kind === 'schema' && withSchema) { withSchema = false; continue }
      if (r.kind === 'busy' && attempt < 2) { await sleep(retryMs() * (attempt + 1)); continue }
      if (r.kind === 'model' || r.kind === 'busy') { lastKind = r.kind; break }
      return { ...r, model }
    }
  }
  return { ok: false, kind: lastKind === 'busy' ? 'busy' : 'models', detail: 'No model answered (' + chain.join(', ') + ').' }
}

// What a person sees when something goes wrong
const FRIENDLY = {
  nokey: 'Credit-app auto-fill is not turned on yet. Please fill the form in by hand.',
  key: 'Credit-app auto-fill could not sign in to the AI service (its key was rejected). Please tell Brooklyn CDJR. For now, fill the form in by hand.',
  billing: 'Credit-app auto-fill is out of credits right now. Please tell Brooklyn CDJR. For now, fill the form in by hand.',
  quota: 'The AI service is getting too many requests. Please try again in a minute.',
  models: 'Credit-app auto-fill is unavailable right now. Please fill the form in by hand.',
  busy: 'The AI service is busy. Please try again in a moment.',
  unreadable: 'We could not read that file. Try a clearer photo or a PDF, or fill the form in by hand.',
  toolarge: 'That file is too big to read. Please upload a smaller PDF or a photo.',
  other: 'Credit-app auto-fill ran into a problem. Please try again, or fill the form in by hand.'
}
const HTTP = { nokey: 503, key: 503, billing: 503, quota: 429, models: 503, busy: 503, unreadable: 422, toolarge: 413, other: 502 }
// What an admin sees (a little more detail)
function adminMsg(t) {
  if (t.kind === 'billing') return 'The key works, but the account has no credits left. Add credits in the Claude Console (Billing) and test again.'
  if (t.kind === 'quota') return 'The key works, but the AI service says you are over a limit right now. Try again in a minute.'
  if (t.kind === 'busy') return 'The AI service is busy right now. Run the test again in a minute.'
  if (t.kind === 'models') return 'The key is accepted, but none of the AI models answered. ' + (t.detail || '')
  if (t.kind === 'key') return 'The AI company rejected the key. Check that you copied all of it.'
  return 'The AI service answered with an error: ' + String(t.detail || t.kind || 'unknown').slice(0, 200)
}

// ---------------------------------------------------------------- tidying what the AI returns
const digitsOf = s => String(s == null ? '' : s).replace(/\D/g, '')
const clean = (v, n = 200) => String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
const KEEP_UPPER = new Set(['PO', 'NE', 'NW', 'SE', 'SW', 'LLC', 'INC', 'LLP', 'LP', 'PC', 'PLLC', 'USA', 'II', 'III', 'IV', 'NY', 'NJ', 'CT', 'PA', 'DC'])
// Forms filled in capitals (JOHN SMITH) become John Smith
function smartCase(s) {
  if (!s || s !== s.toUpperCase() || !/[A-Z]/.test(s)) return s
  return s.toLowerCase().split(/(\s+|-|\.|,|\/)/).map(w => {
    const up = w.toUpperCase()
    if (KEEP_UPPER.has(up)) return up
    if (/^\d+[a-z]$/.test(w)) return up
    return w.replace(/(^|')([a-z])/g, (m, a, b) => a + b.toUpperCase())
  }).join('')
}
function normDob(v) {
  let y, mo, d
  let m = v.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/)
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3] } else {
    m = v.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2}|\d{4})$/)
    if (!m) return ''
    mo = +m[1]; d = +m[2]; y = +m[3]
    if (m[3].length === 2) { y += 2000; if (y > new Date().getFullYear() - 14) y -= 100 }
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1900 || y > new Date().getFullYear()) return ''
  if (new Date(Date.UTC(y, mo - 1, d)).getUTCMonth() !== mo - 1) return ''
  return y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0')
}
function normSsn(v) { const d = digitsOf(v); return d.length === 9 ? d.slice(0, 3) + '-' + d.slice(3, 5) + '-' + d.slice(5) : '' }
function normEin(v) { const d = digitsOf(v); return d.length === 9 ? d.slice(0, 2) + '-' + d.slice(2) : '' }
function normPhone(v) {
  let d = digitsOf(String(v).split(/ext|x|#/i)[0])
  if (d.length === 11 && d[0] === '1') d = d.slice(1)
  return d.length === 10 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : ''
}
function normEmail(v) { const e = String(v).toLowerCase().replace(/\s+/g, ''); return /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(e) ? e : '' }
function normZip(v) { const d = digitsOf(v); return d.length >= 5 ? d.slice(0, 5) : '' }
const STATE_NAMES = { alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', 'puerto rico': 'PR' }
const STATE_CODES = new Set(Object.values(STATE_NAMES))
function normState(v) { const s = String(v).trim().replace(/\./g, ''); const up = s.toUpperCase(); return STATE_CODES.has(up) ? up : (STATE_NAMES[s.toLowerCase()] || '') }
// The form's dropdowns only accept these exact words
function normHousing(v) {
  const s = String(v).toLowerCase()
  if (/mortgage|financ/.test(s)) return 'Mortgage'
  if (/outright|own.*(free|clear|paid)|paid off/.test(s)) return 'Own Outright'
  if (/rent|lease/.test(s)) return 'Rent'
  if (/relative|parent|family|friend/.test(s)) return 'Lives with Relatives'
  if (/^own/.test(s)) return 'Own Outright'
  return ''
}
function normEmployment(v) {
  const s = String(v).toLowerCase()
  if (/full/.test(s)) return 'Full-Time'
  if (/part/.test(s)) return 'Part-Time'
  if (/self|business owner|1099|contractor/.test(s)) return 'Self-Employed'
  if (/retire|pension|social security/.test(s)) return 'Retired'
  return 'Other'
}
function money(v, max) {
  const m = String(v).replace(/,/g, '').match(/\d+(?:\.\d+)?/)
  if (!m) return ''
  const n = parseFloat(m[0])
  if (!isFinite(n) || n > max) return ''
  const frac = Math.round(n * 100) % 100 !== 0
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: frac ? 2 : 0, maximumFractionDigits: 2 })
}
function whole(v, max) { const m = String(v).match(/\d+/); if (!m) return ''; const n = parseInt(m[0], 10); return isFinite(n) && n <= max ? String(n) : '' }

function normApplicant(o) {
  o = o && typeof o === 'object' ? o : {}
  const a = {}, dropped = []
  for (const k of APPLICANT) a[k] = clean(o[k])
  for (const k of ['first_name', 'last_name', 'city', 'prev_city', 'employer', 'job_title', 'address', 'prev_address']) a[k] = smartCase(a[k])
  const fix = (k, fn) => { if (!a[k]) return; const v = fn(a[k]); if (v === '') dropped.push(k); a[k] = v }
  fix('dob', normDob); fix('ssn', normSsn); fix('cell_phone', normPhone); fix('work_phone', normPhone); fix('email', normEmail)
  fix('state', normState); fix('prev_state', normState); fix('zip', normZip); fix('prev_zip', normZip)
  fix('housing_status', normHousing)
  a.employment_type = a.employment_type ? normEmployment(a.employment_type) : ''
  fix('housing_monthly_pmt', v => money(v, 100000)); fix('monthly_income', v => money(v, 1000000))
  for (const k of ['housing_years', 'prev_years', 'years_on_job']) fix(k, v => whole(v, 80))
  for (const k of ['housing_months', 'prev_months', 'months_on_job']) fix(k, v => whole(v, 600))
  // 18 months with no years becomes 1 year 6 months
  for (const [y, m] of [['housing_years', 'housing_months'], ['prev_years', 'prev_months'], ['years_on_job', 'months_on_job']]) {
    if (a[m] !== '' && +a[m] > 11) { const t = +a[m]; if (a[y] === '') { a[y] = String(Math.floor(t / 12)); a[m] = String(t % 12) } else { a[m] = ''; dropped.push(m) } }
  }
  return { a, dropped }
}
function normBusiness(o) {
  o = o && typeof o === 'object' ? o : {}
  const a = {}, dropped = []
  for (const k of BUSINESS) a[k] = clean(o[k])
  for (const k of ['business_name', 'business_type', 'business_address', 'business_city', 'signer_title']) a[k] = smartCase(a[k])
  const fix = (k, fn) => { if (!a[k]) return; const v = fn(a[k]); if (v === '') dropped.push(k); a[k] = v }
  fix('ein', normEin); fix('business_phone', normPhone); fix('business_state', normState); fix('business_zip', normZip)
  fix('years_in_business', v => whole(v, 200)); fix('annual_revenue', v => money(v, 100000000000))
  return { a, dropped }
}
// Turn the AI's answer into exactly what the form wants
function normalize(raw, opts) {
  raw = raw && typeof raw === 'object' ? raw : {}
  const p = normApplicant(raw.primary), c = normApplicant(raw.cosigner), b = normBusiness(raw.business)
  const some = (o, keys) => keys.some(k => o[k] !== '')
  opts = opts || {}
  const empty = () => Object.fromEntries(APPLICANT.map(k => [k, '']))
  // A file with just one of the two people on it: that person goes where the broker said, whatever the form called them
  let moved = ''
  if (opts.role === 'applicant') { if (!some(p.a, APPLICANT) && some(c.a, APPLICANT)) { p.a = c.a; p.dropped = c.dropped; moved = 'toPrimary' } c.a = empty(); c.dropped = [] }
  if (opts.role === 'coapplicant') { if (!some(c.a, APPLICANT) && some(p.a, APPLICANT)) { c.a = p.a; c.dropped = p.dropped; moved = 'toCosigner' } p.a = empty(); p.dropped = [] }
  // the broker's chosen type wins; with no choice the AI's reading of the document decides
  const forced = opts.role ? 'individual_cosigner' : (APP_TYPES.includes(opts.forceType) ? opts.forceType : '')
  let hasCo, isBiz
  if (forced) { hasCo = forced.slice(-8) === 'cosigner'; isBiz = forced.indexOf('business') === 0 }
  else {
    hasCo = some(c.a, APPLICANT)
    const hasBiz = some(b.a, BUSINESS.filter(k => k !== 'signer_title'))
    const label = APP_TYPES.includes(raw.app_type) ? raw.app_type : ''
    isBiz = hasBiz || label.indexOf('business') === 0
  }
  const app_type = forced || ((isBiz ? 'business' : 'individual') + (hasCo ? '_cosigner' : ''))
  if (app_type === 'business_cosigner') { for (const k of APPLICANT) p.a[k] = ''; p.dropped.length = 0 }
  if (app_type !== 'business') b.a.signer_title = ''   // the title is only asked on a business application with no guarantor   // the form only asks for the guarantor
  const count = o => Object.values(o).filter(v => v !== '').length
  const filled = count(p.a) + (hasCo ? count(c.a) : 0) + (isBiz ? count(b.a) : 0)
  const valid = new Set([...APPLICANT.map(k => 'primary.' + k), ...(hasCo ? APPLICANT.map(k => 'cosigner.' + k) : []), ...(isBiz ? BUSINESS.map(k => 'business.' + k) : [])])
  const val = key => { const [s, k] = key.split('.'); const o = s === 'primary' ? p.a : s === 'cosigner' ? c.a : b.a; return o[k] }
  const unc = (Array.isArray(raw.uncertain) ? raw.uncertain : []).map(x => String(x).replace(moved === 'toCosigner' ? /^primary[.]/ : moved === 'toPrimary' ? /^cosigner[.]/ : /^$/, moved === 'toCosigner' ? 'cosigner.' : 'primary.'))
  const uncertain = [...new Set(unc.map(x => clean(x, 60)).filter(x => valid.has(x) && val(x) !== ''))].slice(0, 12)
  const dropped = [...p.dropped.map(k => 'primary.' + k), ...(hasCo ? c.dropped.map(k => 'cosigner.' + k) : []), ...(isBiz ? b.dropped.map(k => 'business.' + k) : [])]
  return { parsed: { app_type, primary: p.a, cosigner: hasCo ? c.a : null, business: isBiz ? b.a : null, notes: clean(raw.notes, 600) }, uncertain, dropped, filled }
}

// ---------------------------------------------------------------- the upload endpoint
const _hits = new Map()
function tooMany(key) {
  const now = Date.now(), win = 3600000
  const arr = (_hits.get(key) || []).filter(t => now - t < win)
  if (arr.length >= PER_HOUR) { _hits.set(key, arr); return true }
  arr.push(now); _hits.set(key, arr)
  if (_hits.size > 2000) for (const [k, v] of _hits) if (!v.some(t => now - t < win)) _hits.delete(k)
  return false
}
function mimeOf(t) {
  const s = String(t || '').toLowerCase()
  if (s.includes('pdf')) return 'application/pdf'
  if (s.includes('jpeg') || s.includes('jpg')) return 'image/jpeg'
  if (s.includes('png')) return 'image/png'
  if (s.includes('gif')) return 'image/gif'
  if (s.includes('webp')) return 'image/webp'
  return ''
}
// The first bytes must match what the file claims to be
function magicOk(mime, b64) {
  const h = b64.slice(0, 16)
  if (mime === 'application/pdf') return h.indexOf('JVBER') === 0
  if (mime === 'image/jpeg') return h.indexOf('/9j/') === 0
  if (mime === 'image/png') return h.indexOf('iVBOR') === 0
  if (mime === 'image/gif') return h.indexOf('R0lGOD') === 0
  if (mime === 'image/webp') return h.indexOf('UklGR') === 0
  return false
}

export default async function handler(req, res) {
  cors(res)
  if (req.method === 'OPTIONS') return res.status(204).end()
  const action = req.query && req.query.action
  if (action) return adminAction(req, res, String(action))
  if (req.method !== 'POST') return err(res, 'Method not allowed', 405)

  // only people who are logged in as a broker or an admin
  const session = await requireAny(req, res)
  if (!session) return
  if (session.role !== 'admin' && session.role !== 'broker') return err(res, 'Not allowed', 403)

  const body = req.body || {}
  const data = typeof body.fileData === 'string' ? body.fileData.replace(/^data:[^,]*,/, '').trim() : ''
  if (!data) return err(res, 'No file was received')
  const mime = mimeOf(body.fileType)
  if (!mime) return err(res, 'Please upload a PDF, JPG or PNG.')
  if (data.length > MAX_B64) return err(res, FRIENDLY.toolarge, 413)
  if (!magicOk(mime, data)) return err(res, 'That file does not look like a ' + (mime === 'application/pdf' ? 'PDF' : 'picture') + '. Please choose it again.')
  const cfg = await getConfig()
  if (!cfg) return err(res, FRIENDLY.nokey, 503)
  if (tooMany(session.role + ':' + session.user_id + ':' + (session.broker_user_id || ''))) return err(res, 'That is a lot of uploads in an hour. Please try again a little later, or fill the form in by hand.', 429)

  const role = body.role === 'applicant' || body.role === 'coapplicant' ? body.role : ''
  const forceType = APP_TYPES.includes(body.app_type) ? body.app_type : ''
  const task = buildTask(mime, data, role ? ROLE_HINT[role] : (forceType ? TYPE_HINT[forceType] : ''))
  const r = await runTask(cfg, task)
  if (!r.ok) {
    const why = String(r.detail || '').replace(/\s+/g, ' ').slice(0, 300)
    console.error('credit-app read failed:', cfg.provider, r.kind, r.status || '', why)   // the AI company's reason only, never the document or the answer
    const extra = session.role === 'admin' && why ? ' (Details for admins: ' + why + ')' : ''
    return err(res, (FRIENDLY[r.kind] || FRIENDLY.other) + extra, HTTP[r.kind] || 502)
  }
  const out = normalize(r.value, { role, forceType })
  if (out.filled === 0) return err(res, 'We could not find any applicant details in that file. Please check that it is a credit application, or fill the form in by hand.', 422)
  return ok(res, { ...out, model: r.model, provider: cfg.provider })
}

// ---------------------------------------------------------------- the key box in Admin > Settings
async function statusView() {
  const cfg = await getConfig()
  if (!cfg) return { configured: false, models: CLAUDE_MODELS }
  const chain = chainFor(cfg)
  return { configured: true, provider: cfg.provider, source: cfg.source, key_hint: hintOf(cfg.key), model: chain[0], chain, models: cfg.provider === 'anthropic' ? CLAUDE_MODELS : [] }
}
async function adminAction(req, res, action) {
  const session = await requireAdmin(req, res)
  if (!session) return
  const { data: me } = await supabase.from('admins').select('role,name').eq('id', session.user_id).single()
  if (me && me.role === 'fleet_manager') return err(res, 'Only admins can change the AI settings', 403)
  const body = req.body || {}

  if (req.method === 'GET' && action === 'status') return ok(res, await statusView())

  if (req.method === 'POST' && action === 'save_key') {
    const d = detectKey(body.key)
    if (!d) return err(res, 'That does not look like a Claude key (it starts with sk-ant-) or a Gemini key (it starts with AIza). Please paste the whole key.')
    const t = await runTask({ provider: d.provider, key: d.key, model: '' }, TEST_TASK)
    if (!t.ok && t.kind === 'key') return ok(res, { saved: false, message: 'The AI company rejected that key. Check that you copied all of it and that it is switched on.' })
    await writeSettings({ provider: d.provider, key: d.key, model: '', by: (me && me.name) || null })
    const status = await statusView()
    if (!t.ok) return ok(res, { saved: true, tested: false, message: adminMsg(t), status })
    const dt = await runTask({ provider: d.provider, key: d.key, model: '' }, buildTask('application/pdf', samplePdf()))
    return ok(res, { saved: true, tested: true, model: t.model, documents: dt.ok, message: dt.ok ? '' : 'The key works, but reading a sample credit application failed: ' + adminMsg(dt), status })
  }

  if (req.method === 'POST' && action === 'test') {
    const cfg = await getConfig()
    if (!cfg) return ok(res, { ok: false, message: 'There is no key yet. Paste one above.' })
    const t0 = Date.now()
    const t = await runTask(cfg, TEST_TASK)
    if (!t.ok) return ok(res, { ok: false, kind: t.kind, message: adminMsg(t) })
    const ms = Date.now() - t0
    const dt = await runTask(cfg, buildTask('application/pdf', samplePdf()))
    return ok(res, { ok: true, provider: cfg.provider, model: t.model, ms, documents: dt.ok, message: dt.ok ? '' : 'The key works, but reading a sample credit application failed: ' + adminMsg(dt) })
  }

  if (req.method === 'POST' && action === 'set_model') {
    const s = await readSettings(true)
    if (!s || !s.key) return err(res, 'The key comes from the Vercel settings, so the model is set there (PARSE_MODEL).')
    if (s.provider !== 'anthropic' || !CLAUDE_MODELS.some(m => m.id === body.model)) return err(res, 'Choose one of the listed models')
    await writeSettings({ ...s, model: body.model })
    return ok(res, await statusView())
  }

  if (req.method === 'POST' && action === 'remove_key') {
    const s = await readSettings(true)
    if (!s || !s.key) return err(res, 'No key was saved in the app. A key set in the Vercel settings has to be removed there.')
    await writeSettings(null)
    return ok(res, await statusView())
  }
  return err(res, 'Unknown request', 400)
}
