import supabase from './_db.js'
import { cors, ok, err, requireAny, requireAdmin } from './_helpers.js'

// When the inventory CSV was last uploaded: remembered in the private storage bucket (no database change needed)
const META_BUCKET = 'deal-docs'
const META_PATH = 'system/inventory-refresh.json'
async function readMeta() {
  try {
    const { data, error } = await supabase.storage.from(META_BUCKET).download(META_PATH)
    if (!error && data) {
      const j = JSON.parse(await data.text())
      if (j && j.refreshed_at) return j
    }
  } catch (e) { /* nothing recorded yet */ }
  // Not recorded yet (uploaded before this existed): use when the rows were created, if the table keeps that
  try {
    const { data: rows } = await supabase.from('inventory').select('created_at').order('created_at', { ascending: false }).limit(1)
    if (rows && rows[0] && rows[0].created_at) return { refreshed_at: new Date(rows[0].created_at).toISOString(), rows: null, by: null }
  } catch (e) { /* the table has no created_at */ }
  return null
}

// ---------- Monthly price list ----------
// The dealer's monthly price list says things like "INVOICE -4500" for a kind of car. A car's "Your Cost" is its invoice
// price with the matching row applied. The list, the fees and the lienholders live in the private storage bucket
// (no database change needed). The invoice price itself only goes to brokers while the admin setting allows it.
const PRICING_PATH = 'system/pricing-sheet.json'
let _pricing = { at: 0, val: null }
async function readPricing(force) {
  if (!force && Date.now() - _pricing.at < 20000) return _pricing.val
  let val = null
  try {
    const { data, error } = await supabase.storage.from(META_BUCKET).download(PRICING_PATH)
    if (!error && data) { const j = JSON.parse(await data.text()); if (j && Array.isArray(j.rules)) val = j }
  } catch (e) { /* nothing uploaded yet */ }
  _pricing = { at: Date.now(), val }
  return val
}
async function writePricing(obj0) {
  const obj = { ...obj0, updated_at: new Date().toISOString() }
  await supabase.storage.createBucket(META_BUCKET, { public: false })
  const { error } = await supabase.storage.from(META_BUCKET).upload(PRICING_PATH, Buffer.from(JSON.stringify(obj)), { contentType: 'application/json', upsert: true })
  if (error) throw new Error(error.message)
  _pricing = { at: Date.now(), val: obj }
}
const clip = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n)
const nz = x => String(x == null ? '' : x).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const round2 = n => Math.round(n * 100) / 100
function parseMoney(v) {
  if (v == null) return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const t = String(v).replace(/[$,\s]/g, '')
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null
  return parseFloat(t)
}
function ymmParts(raw) {
  const t = String(raw || '').trim().split(/\s+/).filter(Boolean)
  let year = ''
  if (t[0] && /^(19|20)\d\d$/.test(t[0])) year = t.shift()
  let make = t.shift() || ''
  const two = (make + ' ' + (t[0] || '')).toLowerCase()
  if (['alfa romeo', 'land rover', 'aston martin', 'rolls royce'].includes(two)) make += ' ' + t.shift()
  if (make.toLowerCase() === 'ram') make = 'RAM'
  return { year, make, model: t.join(' ') }
}
const KEEP_UPPER = new Set(['AF', 'FCU', 'CU', 'US', 'USA', 'NY', 'NJ', 'PO', 'DMV', 'DOC', 'LLC', 'GC', 'GT', 'SLT', 'V6', 'V8', 'NA'])
const SMALL = new Set(['of', 'and', 'the', 'to', 'at'])
// ALL CAPS text becomes Title Case; text that is already mixed case only has all-lowercase words capitalised
function titleCase(str) {
  const t = String(str || '')
  const allCaps = !/[a-z]/.test(t)
  return t.replace(/[A-Za-z][A-Za-z']*/g, (w, i) => {
    const u = w.toUpperCase()
    if (KEEP_UPPER.has(u)) return u
    if (allCaps) { const lw = w.toLowerCase(); return (i > 0 && SMALL.has(lw)) ? lw : lw[0].toUpperCase() + lw.slice(1) }
    if (w === w.toLowerCase() && !SMALL.has(w)) return w[0].toUpperCase() + w.slice(1)
    return w
  })
}
// "INVOICE -4500", "INVOICE - 3000", "INVOICE +500", "INVOICE", "MSRP -1000", "-500"  ->  { base, adjustment }
function parsePrice(text) {
  const s = String(text == null ? '' : text).replace(/[\u2212\u2013\u2014]/g, '-').trim()
  if (!s) return { ok: false, reason: 'No price' }
  if (s.includes('%')) return { ok: false, reason: 'Percent prices are not supported; use a dollar amount like INVOICE -4500' }
  const base = /^msrp\b/i.test(s) ? 'msrp' : /^invoice\b/i.test(s) ? 'invoice' : null
  let rest = s.replace(/^(invoice|msrp)\b/i, '').trim()
  if (!rest) return base ? { ok: true, base, adjustment: 0 } : { ok: false, reason: 'Price should look like INVOICE -4500' }
  let neg = false, pos = false
  if (/^\(.*\)$/.test(rest)) { neg = true; rest = rest.slice(1, -1).trim() }
  if (rest.startsWith('-')) { neg = true; rest = rest.slice(1) } else if (rest.startsWith('+')) { pos = true; rest = rest.slice(1) }
  rest = rest.replace(/[$,\s]/g, '')
  if (!/^\d+(\.\d+)?$/.test(rest)) return { ok: false, reason: 'Price "' + clip(s, 24) + '" is not like INVOICE -4500' }
  if (!neg && !pos) return { ok: false, reason: 'Say whether to add or take off, like INVOICE -4500 ("' + clip(s, 24) + '")' }
  const n = parseFloat(rest)
  if (n > 100000) return { ok: false, reason: 'That amount is unreasonably large' }
  return { ok: true, base: base || 'invoice', adjustment: round2(neg ? -n : n) }
}
function parseYears(t) {
  const ys = String(t == null ? '' : t).match(/(?:19|20)\d\d/g)
  return ys && ys.length ? [...new Set(ys)] : null
}
const splitAlts = x => String(x || '').split(/\s+-\s+|\/|;|\s+or\s+/i).map(a => nz(a).split(' ').filter(Boolean)).filter(a => a.length)
// A row's MODEL and TRIM words are shorthand ("GC 2 ROW", "1500 BIG HORN", "TRADE/xpress", "GT plus V6"); turn them into a test for one car
function compileRule(r) {
  let text = String(r.model || '')
  let notL = false, needL = false
  text = text.replace(/\b([23])\s*-?\s*row\b/gi, (m, n) => { if (n === '2') notL = true; else needL = true; return ' ' })
  text = text.replace(/\bGC\b/gi, 'Grand Cherokee')
  const mtRaw = text.replace(/\s+/g, ' ').trim().toLowerCase()
  const trimText = String(r.trim || '').trim()
  const gas = /^gas(oline)?$/i.test(trimText)
  const allTrims = !trimText || /^(all|any)(\s+trims?)?$/i.test(trimText) || gas
  const altTokens = allTrims ? [] : splitAlts(trimText)
  const years = parseYears(r.year)
  const mt = nz(mtRaw)
  const score = (years ? 1 : 0) + mt.split(' ').length * 5 + (altTokens.length ? 5 + Math.max(...altTokens.map(a => a.length)) : 0) + (gas ? 2 : 0) + (notL || needL ? 2 : 0)
  return { years, mt, mtRaw, notL, needL, gas, altTokens, score }
}
function carKey(v) { const p = ymmParts(v.year_make_model); return { year: p.year, model: nz(p.model), trim: nz(v.trim) } }
// One way of naming a trim: a single word may sit inside a longer one ("xpress" in "Express"); several words must appear together in order
// ("Sport S" is not "Sport" or "Sport 4 Door"); V6 means not HEMI / V8, V8 means HEMI or V8
function altOk(ts, trim) {
  const words = ts.filter(t => t !== 'v6' && t !== 'v8')
  if (ts.includes('v6') && /hemi|v8/.test(trim)) return false
  if (ts.includes('v8') && !/hemi|v8/.test(trim)) return false
  if (!words.length) return true
  if (words.length === 1) return trim.includes(words[0])
  return (' ' + trim).includes(' ' + words.join(' '))
}
function ruleFits(c, k) {
  if (c.years && !c.years.includes(k.year)) return false
  if (!c.mt || !k.model) return false
  let restAlts = []
  if (k.model === c.mt || k.model.startsWith(c.mt)) restAlts = []
  else if (c.mtRaw.startsWith(k.model + ' ')) restAlts = splitAlts(c.mtRaw.slice(k.model.length + 1))
  else return false
  const isL = / l$/.test(k.model)
  if (c.notL && isL) return false
  if (c.needL && !isL) return false
  if (c.gas && /daytona/.test(k.model)) return false
  if (restAlts.length && !restAlts.some(ts => altOk(ts, k.trim))) return false
  if (c.altTokens.length && !c.altTokens.some(ts => altOk(ts, k.trim))) return false
  return true
}
// The most specific row that fits the car; on a tie the later row wins
function bestRule(comp, k) {
  let best = null, bs = -1
  for (let i = 0; i < comp.length; i++) if (ruleFits(comp[i], k) && comp[i].score >= bs) { best = i; bs = comp[i].score }
  return best
}
function ruleLabel(r) {
  const tr = String(r.trim || '').trim()
  return [r.year, titleCase(r.model)].filter(Boolean).join(' ') + (tr && !/^(all|any)$/i.test(tr) ? ' \u00b7 ' + titleCase(tr) : '')
}
// Tidy one lienholder (a block of 1-2 lines from the sheet) into a name and address lines
function formatLien(lines) {
  const L = (lines || []).map(x => clip(x, 200)).filter(Boolean)
  if (!L.length) return null
  let name = '', addr = ''
  if (L.length === 1) {
    const t = L[0]
    if (t.includes(',')) { const parts = t.split(',').map(x => x.trim()).filter(Boolean); name = parts[0]; addr = parts.slice(1).join(', ') }
    else { const m = t.search(/\bP\.?\s?O\.?\s*BOX\b|\bPOBOX\b|\b\d{1,6}\s+[A-Za-z0-9]/i); if (m > 0) { name = t.slice(0, m).trim(); addr = t.slice(m).trim() } else name = t }
  } else { name = L[0]; addr = L.slice(1).join(', ') }
  let street = '', rest = addr
  const sm = addr.match(/^((?:P\.?\s?O\.?\s*BOX|POBOX)\s*\d+|\d+\s+.*?\b(?:DR|DRIVE|ST|STREET|AVE|AVENUE|RD|ROAD|BLVD|BOULEVARD|PKWY|PARKWAY|HWY|HIGHWAY|LN|LANE|WAY|CT|COURT|PL|PLACE|CIR|CIRCLE|TER|TERRACE|PLZ|PLAZA)\b\.?)[\s,]*(.*)$/i)
  if (sm) { street = sm[1]; rest = sm[2] }
  street = titleCase(street.replace(/\bP\.?\s?O\.?\s*BOX\s*/i, 'PO Box ').trim())
  let cityLine = ''
  const cm = rest.match(/^(.*?)[\s,]*([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/)
  if (cm && cm[1]) cityLine = titleCase(cm[1]) + ', ' + cm[2].toUpperCase() + ' ' + cm[3]
  else if (rest) cityLine = titleCase(rest)
  const out = [street, cityLine].filter(Boolean)
  const nm = titleCase(name)
  return { name: nm, lines: out, text: [nm].concat(out).join('\n') }
}
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
// "BROOKLYN CDJR PRICE LIST 12/2026" -> "December 2026"
function titleLabel(title) { const m = String(title || '').match(/(\d{1,2})\s*\/\s*(\d{4})/); return m && +m[1] >= 1 && +m[1] <= 12 ? MONTHS[+m[1] - 1] + ' ' + m[2] : '' }
// Turn what the browser read from the sheet into clean rules, fees and lienholders; report the rows that could not be used
function cleanSheet(p) {
  p = p || {}
  const rules = [], skipped = []
  const rows = Array.isArray(p.rows) ? p.rows.slice(0, 2000) : []
  rows.forEach((r, i) => {
    if (!r || typeof r !== 'object') return
    const row = Number(r._row) || i + 1
    const model = clip(r.model, 80), trim = clip(r.trim, 80), year = clip(r.year, 20), price = clip(r.price, 40)
    if (!model && !price) return
    if (!model) { skipped.push({ row, reason: 'No model named' }); return }
    const pp = parsePrice(price)
    if (!pp.ok) { skipped.push({ row, reason: pp.reason }); return }
    rules.push({ year, model, trim, price, base: pp.base, adjustment: pp.adjustment, row })
  })
  const fees = []
  for (const f of (Array.isArray(p.fees) ? p.fees.slice(0, 40) : [])) { const amt = parseMoney(f && f.amount); const nm = clip(f && f.name, 60); if (nm && amt != null && amt >= 0) fees.push({ name: titleCase(nm), amount: round2(amt) }) }
  const lienholders = []
  for (const b of (Array.isArray(p.lienholders) ? p.lienholders.slice(0, 80) : [])) { const l = formatLien(Array.isArray(b) ? b : [b]); if (l && l.name) lienholders.push(l) }
  return { title: clip(p.title, 120), label: clip(p.label, 60) || titleLabel(p.title), rules, skipped, total: rows.length, fees, lienholders }
}
async function loadCars(cols) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const page = await supabase.from('inventory').select(cols).order('id', { ascending: true }).range(from, from + 999)
    if (page.error) throw new Error(page.error.message)
    out.push(...(page.data || []))
    if ((page.data || []).length < 1000) break
  }
  return out
}
async function takenVins() {
  const { data } = await supabase.from('deals').select('vin,status').in('status', ['Application', 'Approved', 'All Docs In', 'eDocs Sent', 'Docs Sent', 'Ready to Pick Up', 'Completed'])
  const taken = new Set()
  for (const d of data || []) if (d.status !== 'Application') taken.add(d.vin)
  return taken
}
function topMake(obj) { let b = '', n = 0; for (const k in obj) if (obj[k] > n) { b = k; n = obj[k] } return b }
// Each row gets a stable id so the admin can edit or remove one (worked out from the row's wording until one has been stored)
function ruleHash(r) { let h = 5381; const t = [r.year, r.model, r.trim, r.price, r.row, r.manual ? 'm' : ''].join('|'); for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return h.toString(36) }
function withIds(rules) { const seen = {}; return (rules || []).map(r => { const h = ruleHash(r); seen[h] = (seen[h] || 0) + 1; return { ...r, id: r.id || h + (seen[h] > 1 ? '-' + seen[h] : '') } }) }
const newId = () => 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
// Fees and lienholders are kept by hand on the Pricing page. Each gets a stable id so one can be edited or removed.
function itemHash(t) { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return h.toString(36) }
function withItemIds(items, keyFn) { const seen = {}; return (Array.isArray(items) ? items : []).map(x => { const h = itemHash(keyFn(x)); seen[h] = (seen[h] || 0) + 1; return { ...x, id: x.id || 'f' + h + (seen[h] > 1 ? '-' + seen[h] : '') } }) }
const feeKey = f => (f.name || '') + '|' + f.amount
const lienKey = l => l.text || l.name || ''
function cleanFee(it) {
  it = it || {}
  const name = clip(it.name, 60), amt = parseMoney(it.amount)
  if (!name) return { ok: false, reason: 'Enter a name for the fee, like DOC or NY DMV New Plates' }
  if (amt == null || amt < 0) return { ok: false, reason: 'Enter the amount as a dollar number, like 175' }
  if (amt > 100000) return { ok: false, reason: 'That amount is unreasonably large' }
  return { ok: true, item: { name, amount: round2(amt) } }
}
function cleanLien(it) {
  it = it || {}
  const name = clip(it.name, 80)
  if (!name) return { ok: false, reason: 'Enter the lienholder name' }
  const raw = Array.isArray(it.lines) ? it.lines : String(it.address || '').split(/\r?\n/)
  const lines = raw.map(x => clip(x, 120)).filter(Boolean).slice(0, 4)
  if (!lines.length) return { ok: false, reason: 'Enter the address: the street on the first line, then the city, state and ZIP' }
  return { ok: true, item: { name, lines, text: [name].concat(lines).join('\n') } }
}
// Which row (by position) each car gets, or null
function hitsFor(rules, cars) { const comp = rules.map(compileRule); return cars.map(c => (comp.length ? bestRule(comp, carKey(c)) : null)) }
// A price typed in by an admin: year, model, trim, invoice or MSRP, plus or minus, amount
function cleanRow(r) {
  r = r || {}
  const year = clip(r.year, 20), model = clip(r.model, 80), trim = clip(r.trim, 80)
  if (!model) return { ok: false, reason: 'Enter the model, for example WRANGLER or 1500 BIG HORN' }
  if (year && !/^(all|any)$/i.test(year) && !parseYears(year)) return { ok: false, reason: 'Years look like 2027 or 2026/2027 (leave it blank for every year)' }
  const base = String(r.base || 'invoice').toLowerCase() === 'msrp' ? 'msrp' : 'invoice'
  if (r.sign !== '+' && r.sign !== '-') return { ok: false, reason: 'Choose plus or minus' }
  const amt = parseMoney(r.amount)
  if (amt == null || amt < 0) return { ok: false, reason: 'Enter the amount as a dollar number, like 4500' }
  if (amt > 100000) return { ok: false, reason: 'That amount is unreasonably large' }
  const adjustment = round2(r.sign === '-' ? -amt : amt)
  const price = base.toUpperCase() + (adjustment === 0 ? '' : (adjustment < 0 ? ' -' : ' +') + String(Math.abs(adjustment)))
  return { ok: true, rule: { year, model, trim: trim || 'ALL', price, base, adjustment } }
}
// Which row each car gets, how many cars each row covers, and the cars no row covers
function evaluate(rules, cars) {
  const comp = rules.map(compileRule)
  const counts = rules.map(() => 0), makes = rules.map(() => ({}))
  const stats = { cars: cars.length, priced: 0, no_rule: 0, no_base: 0 }
  const groups = new Map(), sample = []
  for (const c of cars) {
    const p = ymmParts(c.year_make_model)
    const hit = comp.length ? bestRule(comp, carKey(c)) : null
    if (hit == null) { if (comp.length) { stats.no_rule++; const key = [[p.year, p.make, p.model].filter(Boolean).join(' '), c.trim || '(no trim)'].join(' \u00b7 '); const g = groups.get(key) || { label: key, count: 0, year: p.year, make: p.make, model: p.model, trim: c.trim || '' }; g.count++; groups.set(key, g) } continue }
    counts[hit]++; makes[hit][p.make] = (makes[hit][p.make] || 0) + 1
    const r = rules[hit], bs = r.base === 'msrp' ? parseMoney(c.msrp) : parseMoney(c.invoice_price)
    if (bs == null) { stats.no_base++; continue }
    stats.priced++
    if (sample.length < 6) sample.push({ stock_num: c.stock_num, car: [p.year, p.make, p.model].filter(Boolean).join(' ') + (c.trim ? ' ' + c.trim : ''), invoice: bs, adjustment: r.adjustment, your_cost: round2(bs + r.adjustment), rule: ruleLabel(r) })
  }
  return { counts, makes, stats, sample, groups: [...groups.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)) }
}
function viewOf(sheet, ev, admin) {
  const rules = sheet ? withIds(sheet.rules) : []
  return {
    sheet: rules.length ? { title: sheet.title || '', label: sheet.label || '', updated_at: sheet.updated_at || sheet.uploaded_at || null, count: rules.length } : null,
    rules: rules.map((r, i) => ({ year: r.year, model: r.model, trim: r.trim, price: r.price, base: r.base, adjustment: r.adjustment, make: topMake(ev.makes[i]), cars: ev.counts[i], ...(admin ? { id: r.id, manual: !!r.manual, edited: !!r.edited, orig_price: r.orig_price || '', by: r.by || '' } : {}) })),
    fees: withItemIds(sheet && sheet.fees, feeKey).map(f => (admin ? f : { name: f.name, amount: f.amount })),
    lienholders: withItemIds(sheet && sheet.lienholders, lienKey).map(l => (admin ? l : { name: l.name, lines: l.lines, text: l.text })),
    show_cost_to_brokers: !(sheet && sheet.show_cost_to_brokers === false)
  }
}
const PRICING_CARS = 'vin,stock_num,year_make_model,model_number,trim,invoice_price,msrp,hidden'

export default async function handler(req, res) {
  cors(res)
  if (req.method === 'OPTIONS') return res.status(204).end()

  if (req.method === 'GET' && req.query.action === 'meta') {
    const session = await requireAny(req, res)
    if (!session) return
    const meta = await readMeta()
    return ok(res, meta || { refreshed_at: null })
  }

  // ----- Pricing tab: everyone with a login sees the price list; only full admins upload, preview and change it -----
  if (typeof req.query.action === 'string' && req.query.action.startsWith('pricing')) {
    const session = await requireAny(req, res)
    if (!session) return
    const action = req.query.action
    const body = req.body || {}
    const isAdmin = session.role === 'admin'
    if (!isAdmin && session.role !== 'broker') return err(res, 'Pricing is not available for this account', 403)
    let me = null
    if (isAdmin) { const r = await supabase.from('admins').select('*').eq('id', session.user_id).single(); me = r.data }
    if (me && me.role === 'fleet_manager') return err(res, 'Only admins can see pricing', 403)
    try {
      if (req.method === 'GET' && action === 'pricing') {
        const sheet = await readPricing(true)
        let cars = (await loadCars(PRICING_CARS)).filter(c => !c.hidden)
        if (!isAdmin) { const taken = await takenVins(); cars = cars.filter(c => !taken.has(c.vin)) }
        const ev = evaluate(sheet ? sheet.rules : [], cars)
        const out = viewOf(sheet, ev, isAdmin)
        if (!isAdmin && sheet && sheet.show_cost_to_brokers === false) { out.rules = []; out.costs_hidden = true; if (out.sheet) out.sheet.count = 0 }   // no price rows leave the server while Your Cost is switched off
        if (isAdmin) out.admin = { stats: ev.stats, unpriced: ev.groups.slice(0, 100), by: (sheet && sheet.by) || null }
        return ok(res, out)
      }
      if (!isAdmin) return err(res, 'Only admins can change pricing', 403)
      if (req.method === 'POST' && (action === 'pricing_preview' || action === 'pricing_save')) {
        const c = cleanSheet(body.sheet)
        if (action === 'pricing_save' && !c.rules.length) return err(res, 'No usable price rows were found in that file. Check that it has a YEAR / MODEL / TRIM / PRICE table.')
        const before = await readPricing(true)
        const cars = (await loadCars(PRICING_CARS)).filter(x => !x.hidden)
        const keepManual = ((before && before.rules) || []).filter(r => r.manual)   // prices an admin added by hand stay when a new list is uploaded
        const allRules = [...keepManual, ...c.rules]
        const ev = evaluate(allRules, cars)
        // Fees and lienholders are managed by hand on the Pricing page: once there are some (or an admin has edited them) an upload never changes them
        const feesLocked = !!(before && (before.fees_locked || (before.fees && before.fees.length))), lienLocked = !!(before && (before.lienholders_locked || (before.lienholders && before.lienholders.length)))
        const keptFees = feesLocked, keptLien = lienLocked
        const label = clip(body.label, 60) || c.label || new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' })
        const next = {
          title: c.title || (before && before.title) || '', label, uploaded_at: new Date().toISOString(), by: me ? me.name : null,
          show_cost_to_brokers: before ? before.show_cost_to_brokers !== false : true,
          rules: withIds(allRules), fees: feesLocked ? (before.fees || []) : c.fees, lienholders: lienLocked ? (before.lienholders || []) : c.lienholders,
          fees_locked: feesLocked || c.fees.length > 0, lienholders_locked: lienLocked || c.lienholders.length > 0
        }
        const out = { ...viewOf(next, ev, true), label, rules_ok: c.rules.length, total: c.total, skipped: c.skipped.slice(0, 20), skipped_total: c.skipped.length, stats: ev.stats, sample: ev.sample, unpriced: ev.groups.slice(0, 100), kept_fees: keptFees, kept_lienholders: keptLien, unused_rules: ev.counts.filter(n => n === 0).length, kept_manual: keepManual.length, ignored_fees: feesLocked && c.fees.length > 0, ignored_lienholders: lienLocked && c.lienholders.length > 0 }
        if (action === 'pricing_preview') return ok(res, out)
        await writePricing(next)
        return ok(res, { ...out, saved: true })
      }
      if (req.method === 'POST' && (action === 'pricing_row_check' || action === 'pricing_row_save' || action === 'pricing_row_delete')) {
        const cur = (await readPricing(true)) || { rules: [] }
        const rules = withIds(cur.rules || [])
        const id = body.id ? String(body.id) : ''
        let idx = -1
        if (id) { idx = rules.findIndex(r => r.id === id); if (idx < 0) return err(res, 'That price row is no longer on the list. Reload the page and try again.', 409) }
        if (action === 'pricing_row_delete') {
          if (idx < 0) return err(res, 'Choose a row to remove')
          await writePricing({ ...cur, rules: rules.filter((x, i) => i !== idx) })
          return ok(res, { removed: true })
        }
        const p = cleanRow(body.row)
        if (!p.ok) return err(res, p.reason)
        const old = idx >= 0 ? rules[idx] : null
        const rule = { ...p.rule, id: old ? old.id : newId(), manual: old ? !!old.manual : true, by: me ? me.name : null }
        if (old && old.row != null) rule.row = old.row
        if (old && !old.manual) { rule.edited = true; rule.orig_price = old.orig_price || old.price }
        const next = idx >= 0 ? rules.map((x, i) => (i === idx ? rule : x)) : [rule, ...rules]
        const cars = (await loadCars(PRICING_CARS)).filter(x => !x.hidden)
        const hb = hitsFor(rules, cars), ha = hitsFor(next, cars), ci = idx >= 0 ? idx : 0
        let covers = 0, fresh = 0, takes = 0; const groups = new Map()
        cars.forEach((c, k) => {
          if (ha[k] !== ci) return
          covers++
          if (hb[k] == null) fresh++; else if (!(idx >= 0 && hb[k] === idx)) takes++
          const pp = ymmParts(c.year_make_model); const key = [[pp.year, pp.make, pp.model].filter(Boolean).join(' '), c.trim || '(no trim)'].join(' \u00b7 ')
          groups.set(key, (groups.get(key) || 0) + 1)
        })
        const info = { covers, fresh, takes, price: rule.price, examples: [...groups.entries()].sort((x, y) => y[1] - x[1]).slice(0, 4).map(([label, count]) => ({ label, count })) }
        if (action === 'pricing_row_check') return ok(res, info)
        await writePricing({ ...cur, rules: next })
        return ok(res, { ...info, saved: true, id: rule.id })
      }
      if (req.method === 'POST' && (action === 'pricing_item_save' || action === 'pricing_item_delete')) {
        const kind = body.kind === 'lien' ? 'lien' : body.kind === 'fee' ? 'fee' : ''
        if (!kind) return err(res, 'Choose fees or lienholders')
        const cur = (await readPricing(true)) || { rules: [] }
        const key = kind === 'fee' ? 'fees' : 'lienholders', keyFn = kind === 'fee' ? feeKey : lienKey
        const list = withItemIds(cur[key], keyFn)
        const id = body.id ? String(body.id) : ''
        let idx = -1
        if (id) { idx = list.findIndex(x => x.id === id); if (idx < 0) return err(res, 'That ' + (kind === 'fee' ? 'fee' : 'lienholder') + ' is no longer on the list. Reload the page and try again.', 409) }
        let next
        if (action === 'pricing_item_delete') {
          if (idx < 0) return err(res, 'Choose one to remove')
          next = list.filter((x, i) => i !== idx)
        } else {
          const p = kind === 'fee' ? cleanFee(body.item) : cleanLien(body.item)
          if (!p.ok) return err(res, p.reason)
          const item = { ...p.item, id: idx >= 0 ? list[idx].id : newId() }
          next = idx >= 0 ? list.map((x, i) => (i === idx ? item : x)) : [...list, item]
          if (next.length > 60) return err(res, 'That is too many entries')
        }
        await writePricing({ ...cur, [key]: next, [kind === 'fee' ? 'fees_locked' : 'lienholders_locked']: true })
        return ok(res, { saved: true, count: next.length })
      }
      if (req.method === 'PUT' && action === 'pricing_settings') {
        const cur = (await readPricing(true)) || { rules: [] }
        const next = { ...cur }
        let touched = false
        if (body.show_cost_to_brokers !== undefined) { if (typeof body.show_cost_to_brokers !== 'boolean') return err(res, 'Choose on or off'); next.show_cost_to_brokers = body.show_cost_to_brokers; touched = true }
        if (!touched) return err(res, 'Nothing to change')
        await writePricing(next)
        return ok(res, { show_cost_to_brokers: next.show_cost_to_brokers !== false })
      }
      if (req.method === 'POST' && action === 'pricing_clear') {
        const cur = await readPricing(true)
        // the price rows go; the fees, the lienholders and the Your Cost switch are kept by hand and stay
        await writePricing({ fees: (cur && cur.fees) || [], lienholders: (cur && cur.lienholders) || [], fees_locked: !!(cur && cur.fees_locked), lienholders_locked: !!(cur && cur.lienholders_locked), show_cost_to_brokers: cur ? cur.show_cost_to_brokers : undefined, rules: [] })
        return ok(res, { cleared: true })
      }
    } catch (e) { return err(res, 'Pricing failed: ' + e.message, 500) }
    return err(res, 'Unknown pricing request', 404)
  }

  if (req.method === 'GET') {
    const session = await requireAny(req, res)
    if (!session) return
    let query = supabase.from('inventory').select('*').order('age_days', { ascending: true })
    if (req.query.search) {
      const s = `%${req.query.search}%`
      query = query.or(`year_make_model.ilike.${s},trim.ilike.${s},stock_num.ilike.${s},exterior_color.ilike.${s},vin.ilike.${s}`)
    }
    const { data, error } = await query
    if (error) return err(res, error.message, 500)
    // Flags from deals: a submitted credit app marks the car CREDIT PENDING;
    // once a deal is Approved (or later) the car is hidden from brokers.
    const { data: dealRows } = await supabase.from('deals').select('vin,status').in('status', ['Application','Approved','All Docs In', 'eDocs Sent', 'Docs Sent','Ready to Pick Up','Completed'])
    const pending = new Set()
    const taken = new Set()
    for (const d of dealRows || []) { if (d.status === 'Application') pending.add(d.vin); else taken.add(d.vin) }
    const flagged = data.map(v => ({ ...v, credit_pending: pending.has(v.vin), unavailable: taken.has(v.vin) }))
    const pricing = await readPricing()
    const comp = pricing ? pricing.rules.map(compileRule) : []
    let seeCost = false
    if (session.role === 'admin') { const { data: me } = await supabase.from('admins').select('role').eq('id', session.user_id).single(); seeCost = !(me && me.role === 'fleet_manager') }
    const showCost = !(pricing && pricing.show_cost_to_brokers === false)   // the invoice itself is always shown to brokers
    const shape = v => {
      const { invoice_price, ...rest } = v
      const inv = parseMoney(invoice_price)
      const hit = comp.length ? bestRule(comp, carKey(v)) : null
      const rule = hit != null ? pricing.rules[hit] : null
      const b = rule ? (rule.base === 'msrp' ? parseMoney(v.msrp) : inv) : null
      const adj = rule && b != null ? rule.adjustment : null
      const your_cost = adj != null ? round2(b + adj) : null
      if (session.role === 'admin') return seeCost ? { ...rest, invoice_price, invoice: inv, price_adj: adj, price_rule: rule ? ruleLabel(rule) : null, no_price_row: comp.length > 0 && hit == null, your_cost } : rest
      return { ...rest, ...(showCost ? { your_cost } : {}), ...(inv != null ? { invoice: inv } : {}) }
    }
    return ok(res, (session.role === 'admin' ? flagged : flagged.filter(v => !v.unavailable && !v.hidden)).map(shape))
  }

  // Admin: hide a car from brokers (or show it again). Hidden cars stay hidden when a new CSV is uploaded.
  if (req.method === 'PUT' && req.query.action === 'hide') {
    const session = await requireAdmin(req, res)
    if (!session) return
    const vin = String((req.body || {}).vin || '').trim()
    if (!vin) return err(res, 'Choose a car')
    const hidden = (req.body || {}).hidden === true
    const { data: car } = await supabase.from('inventory').select('id,vin').eq('vin', vin).single()
    if (!car) return err(res, 'That car is not in the inventory.', 404)
    const { error } = await supabase.from('inventory').update({ hidden }).eq('vin', vin)
    if (error) return err(res, /hidden/.test(String(error.message)) ? 'Hiding cars needs a one-time database update first.' : error.message, 500)
    return ok(res, { ok: true, vin, hidden })
  }

  // Admin: remove a car from the inventory now (it comes back if it is still in the next CSV; Hide keeps it out for good)
  if (req.method === 'POST' && req.query.action === 'remove') {
    const session = await requireAdmin(req, res)
    if (!session) return
    const vin = String((req.body || {}).vin || '').trim()
    if (!vin) return err(res, 'Choose a car')
    const { data: car } = await supabase.from('inventory').select('id,vin').eq('vin', vin).single()
    if (!car) return err(res, 'That car is not in the inventory.', 404)
    const { error } = await supabase.from('inventory').delete().eq('vin', vin)
    if (error) return err(res, error.message, 500)
    return ok(res, { ok: true, vin })
  }

  if (req.method === 'POST') {
    const session = await requireAdmin(req, res)
    if (!session) return
    const { rows } = req.body || {}
    if (!rows?.length) return err(res, 'No inventory data provided')
    // Every VIN in the inventory right now: used afterwards to find the cars that are no longer in the file
    const oldVins = []
    for (let from = 0; ; from += 1000) {
      const page = await supabase.from('inventory').select('vin').order('id', { ascending: true }).range(from, from + 999)
      if (page.error) return err(res, 'Import failed: ' + page.error.message, 500)
      for (const r of page.data || []) oldVins.push(r.vin)
      if ((page.data || []).length < 1000) break
    }
    const kept = rows.filter(r => r['VIN #'] || r['VIN'] || r['vin'])
    const mapped = kept.map(r => ({
      vin:              r['VIN #'] || r['VIN'] || r['vin'] || '',
      stock_num:        r['Stock #'] || r['Stock#'] || r['stock_num'] || '',
      year_make_model:  r['Year Make Model'] || r['YearMakeModel'] || '',
      model_number:     r['Model Number'] || '',
      trim:             r['Trim'] || '',
      inv_status:       r['Status'] || 'Stocked In',
      msrp:             r['MSRP'] || '',
      invoice_price:    r['Invoice Price'] || '',
      exterior_color:   r['Exterior Color'] || '',
      interior_color:   r['Interior Color'] || '',
      vehicle_sub_type: r['Vehicle Sub Type'] || '',
      age_days:         parseInt(r['Enterprise Age (Days)'] || '0') || 0,
    }))
    // "Select Inventory" in the CSV marks the Select cars. Cars are matched by VIN and updated in place, so a car you hid stays hidden
    const isSelect = v => /select/i.test(String(v == null ? '' : v))
    const byVin = new Map()
    mapped.forEach((m, i) => byVin.set(m.vin, { ...m, select_inventory: isSelect(kept[i]['Select Inventory']) }))
    const withFlags = [...byVin.values()]
    const plain = withFlags.map(({ select_inventory, ...rest }) => rest)
    let up = await supabase.from('inventory').upsert(withFlags, { onConflict: 'vin' })
    let flagsSaved = true
    if (up.error && /select_inventory/.test(String(up.error.message))) { flagsSaved = false; up = await supabase.from('inventory').upsert(plain, { onConflict: 'vin' }) }
    if (up.error) return err(res, 'Import failed: ' + up.error.message, 500)
    // the new list is saved: now take out the cars that are no longer in the file
    const stale = oldVins.filter(v => !byVin.has(v))
    for (let i = 0; i < stale.length; i += 100) {
      const del = await supabase.from('inventory').delete().in('vin', stale.slice(i, i + 100))
      if (del.error) return err(res, 'The new inventory was saved, but cars that are no longer in the file could not be removed: ' + del.error.message, 500)
    }
    // Remember when this CSV went in, for the "Inventory refreshed" line on the Inventory pages
    const refreshedAt = new Date().toISOString()
    try {
      const { data: me } = await supabase.from('admins').select('name').eq('id', session.user_id).single()
      await supabase.storage.createBucket(META_BUCKET, { public: false })
      const { error: metaErr } = await supabase.storage.from(META_BUCKET).upload(META_PATH, Buffer.from(JSON.stringify({ refreshed_at: refreshedAt, rows: withFlags.length, by: me ? me.name : null })), { contentType: 'application/json', upsert: true })
      if (metaErr) console.error('[inventory] could not record the refresh time:', metaErr.message)
    } catch (e) { console.error('[inventory] could not record the refresh time:', e.message) }
    // The saved price list applies to the new feed straight away (Your Cost is worked out from each car's current invoice price).
    // Tell the admin how many cars it covers so a new car that is not on the list does not slip by.
    let pricingInfo = null
    try {
      const pr = await readPricing(true)
      if (pr && pr.rules.length) { const cars = (await loadCars(PRICING_CARS)).filter(c => !c.hidden); const ev = evaluate(pr.rules, cars); pricingInfo = { label: pr.label || '', priced: ev.stats.priced, no_rule: ev.stats.no_rule, cars: ev.stats.cars, gaps: ev.groups.slice(0, 5) } }
    } catch (e) { /* the import itself worked */ }
    const hid = flagsSaved ? await supabase.from('inventory').select('vin').eq('hidden', true) : { error: true }
    return ok(res, { ok: true, inserted: withFlags.length, refreshed_at: refreshedAt, select_count: flagsSaved ? withFlags.filter(m => m.select_inventory).length : 0, hidden_kept: hid.error ? 0 : (hid.data || []).length, flags_saved: flagsSaved, pricing: pricingInfo })
  }

  return err(res, 'Method not allowed', 405)
}
