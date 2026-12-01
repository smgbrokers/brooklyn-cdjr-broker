import crypto from 'node:crypto'
import supabase from './_db.js'
import { ok, err, getToken, generateToken } from './_helpers.js'
import { toCents } from './_payout.js'
import { logEvent } from './_audit.js'
import { getDmsMap } from './_dms.js'

// ============================================================================
// Accounting: the checks owed to brokers, marking them paid (check cut / Zelle sent), and chargebacks.
//
// - Outstanding checks come from the deals table: Completed deals with a check amount and no check_paid_at.
// - Marking a deal paid sets the same check_paid_at / check_ref the admin payout screen uses.
// - The method, reference, who and when, and the chargebacks that were deducted are kept in private storage
//   (system/accounting/*.json), so no database change is needed.
// - Accounting users have their own login and their own sessions (kept here, not in the sessions table),
//   so every other admin endpoint rejects them automatically.
// ============================================================================
const BUCKET = 'deal-docs'
const DIR = 'system/accounting/'
export const CHARGEBACK_PRESETS = ['Rebate unclaimed', 'Audit Chargeback', 'COD Not collected', 'DMV Shortage']
const SESSION_MS = 12 * 3600 * 1000

class Bad extends Error { constructor(msg, status) { super(msg); this.status = status || 400 } }

// ---------------------------------------------------------------- storage (one small file per kind of record)
const cache = new Map()
const locks = new Map()
const clone = v => JSON.parse(JSON.stringify(v))
export function _resetForTests() { cache.clear(); locks.clear(); fails.clear() }
async function readJson(name, fallback, fresh) {
  const c = cache.get(name)
  if (!fresh && c && Date.now() - c.at < 4000) return clone(c.val)
  const { data, error } = await supabase.storage.from(BUCKET).download(DIR + name)
  let val
  if (error || !data) {
    // a file that does not exist yet starts empty; any other problem stops here so a bad read can never wipe the records
    if (error && !/not found|does not exist|no such/i.test(String(error.message || ''))) throw new Error('could not read ' + name + ': ' + error.message)
    val = fallback
  } else {
    try { val = JSON.parse(await data.text()) } catch (e) { throw new Error('could not parse ' + name) }
  }
  cache.set(name, { at: Date.now(), val })
  return clone(val)
}
async function writeJson(name, val) {
  await supabase.storage.createBucket(BUCKET, { public: false })
  const { error } = await supabase.storage.from(BUCKET).upload(DIR + name, Buffer.from(JSON.stringify(val)), { contentType: 'application/json', upsert: true })
  if (error) throw new Error('could not save ' + name + ': ' + error.message)
  cache.set(name, { at: Date.now(), val: clone(val) })
}
// read the newest copy, change it, save it: one change at a time per file
async function update(name, fallback, fn) {
  const prev = locks.get(name) || Promise.resolve()
  let release
  const mine = new Promise(r => (release = r))
  locks.set(name, prev.then(() => mine))
  await prev
  try {
    const cur = await readJson(name, fallback, true)
    const out = await fn(cur)
    await writeJson(name, cur)
    return out
  } finally { release() }
}

// ---------------------------------------------------------------- small helpers
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex')
const C = d => Math.round(Number(d) * 100)
const D = c => c / 100
const money = n => '$' + Number(n).toFixed(2)
const clean = (v, n) => String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
const newId = p => p + '-' + crypto.randomBytes(4).toString('hex')
const days = iso => { const t = Date.parse(String(iso || '').slice(0, 10)); return isNaN(t) ? null : Math.max(0, Math.floor((Date.now() - t) / 86400000)) }
const hashPw = pw => { const salt = crypto.randomBytes(16).toString('hex'); return 'scrypt:' + salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex') }
function checkPw(pw, stored) {
  const [t, salt, h] = String(stored || '').split(':')
  if (t !== 'scrypt' || !salt || !h) return false
  const c = crypto.scryptSync(String(pw), salt, 32), b = Buffer.from(h, 'hex')
  return b.length === c.length && crypto.timingSafeEqual(b, c)
}
const bname = (bmap, id, fb) => (bmap[id] && (bmap[id].company_name || bmap[id].name)) || fb || ('Broker ' + id)

// ---------------------------------------------------------------- who is asking
// An accounting user (their own login), or a full admin. Fleet managers and everyone else are turned away.
async function whoIs(req, res) {
  const token = getToken(req)
  if (!token) { err(res, 'Unauthorized', 401); return null }
  const S = await readJson('sessions.json', { items: [] })
  const sess = S.items.find(x => x.h === sha(token) && x.exp > Date.now())
  if (sess) {
    const U = await readJson('users.json', { items: [] })
    const u = U.items.find(x => x.id === sess.user_id && x.active)
    if (!u) { err(res, 'Session expired', 401); return null }
    return { kind: 'accounting', id: u.id, name: u.name, isAdmin: false }
  }
  const { data: s } = await supabase.from('sessions').select('*').eq('token', token).eq('role', 'admin').gt('expires_at', new Date().toISOString()).single()
  if (!s) { err(res, 'Session expired', 401); return null }
  const { data: me } = await supabase.from('admins').select('role,name').eq('id', s.user_id).single()
  if (me && me.role === 'fleet_manager') return { kind: 'fleet', id: s.user_id, name: (me && me.name) || 'Fleet manager', isAdmin: false }
  return { kind: 'admin', id: s.user_id, name: (me && me.name) || 'Admin', isAdmin: true }
}
const needAdmin = who => { if (!who.isAdmin) throw new Bad('Only admins can do that.', 403) }
const byWho = who => who.name + (who.kind === 'accounting' ? ' (Accounting)' : '')

// ---------------------------------------------------------------- the numbers
async function gather() {
  const [d, b] = await Promise.all([supabase.from('deals').select('*').eq('status', 'Completed'), supabase.from('brokers').select('*')])
  if (d.error) throw new Error('deals: ' + d.error.message)
  const bmap = {}
  for (const x of b.data || []) bmap[x.id] = x
  const CB = (await readJson('chargebacks.json', { items: [] })).items
  const PM = (await readJson('payments.json', { items: [] })).items
  const used = {}
  for (const p of PM) if (!p.voided) for (const a of p.chargebacks_applied || []) used[a.id] = (used[a.id] || 0) + C(a.amount)
  let dms = {}
  try { dms = await getDmsMap() } catch (e) { console.error('dms numbers:', e && e.message) }
  return { deals: (d.data || []).map(r => ({ ...r, dms_deal_number: dms[r.deal_number] || null })), bmap, CB, PM, used }
}
const isOutstanding = r => r.status === 'Completed' && r.check_amount !== null && r.check_amount !== undefined && r.check_amount !== '' && !r.check_paid_at
function openFor(CB, used, brokerId) {
  return CB.filter(c => !c.voided && Number(c.broker_id) === Number(brokerId))
    .map(c => ({ c, rem: C(c.amount) - (used[c.id] || 0) })).filter(x => x.rem > 0)
    .sort((a, b) => String(a.c.created_at).localeCompare(String(b.c.created_at)))
}
const AGES = ['current', 'd31_60', 'd61_90', 'd90_plus']
const AGE_LABELS = { current: '0-30 days', d31_60: '31-60 days', d61_90: '61-90 days', d90_plus: 'Over 90 days' }
const bucketOf = d => (d === null || d <= 30 ? 'current' : d <= 60 ? 'd31_60' : d <= 90 ? 'd61_90' : 'd90_plus')
// What is owed, by how long it has been waiting: 0-30 days is current, anything older is past due
function aging(list) {
  const b = {}
  for (const k of AGES) b[k] = { amount_c: 0, count: 0 }
  for (const x of list) { const k = bucketOf(x.days); b[k].amount_c += x.amount_c; b[k].count++ }
  return { buckets: AGES.map(k => ({ key: k, label: AGE_LABELS[k], amount: D(b[k].amount_c), count: b[k].count })), past_due: D(b.d31_60.amount_c + b.d61_90.amount_c + b.d90_plus.amount_c), total: D(AGES.reduce((t, k) => t + b[k].amount_c, 0)) }
}
const dateOk = x => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) ? String(x) : '')
const monthOk = x => (/^\d{4}-\d{2}$/.test(String(x || '')) ? String(x) : '')
const rangeOpts = q => ({ from: dateOk(q.from), to: dateOk(q.to), age: AGES.includes(q.age) ? q.age : '' })

// One broker's side of the dashboard: what they are owed, their open chargebacks, and the net
function groupFor(id, bmap, rows, CB, used) {
  const g = { broker_id: Number(id), broker_name: bname(bmap, id), email: (bmap[id] && bmap[id].email) || '', phone: (bmap[id] && (bmap[id].phone || bmap[id].cell_phone)) || '', gross_c: 0, deals: [], open_chargebacks: [], chargeback_c: 0 }
  for (const r of rows) {
    const amt = C(r.check_amount)
    g.gross_c += amt
    g.deals.push({ deal_number: r.deal_number, customer_name: r.customer_name || '', vehicle_desc: r.vehicle_desc || '', stock_num: r.stock_num || '', dms: r.dms_deal_number || '', sold_date: r.sold_date || null, amount: D(amt), days: days(r.sold_date) })
  }
  for (const c of CB) if (!c.voided && Number(c.broker_id) === Number(id)) {
    const rem = C(c.amount) - (used[c.id] || 0)
    if (rem <= 0) continue
    g.chargeback_c += rem
    g.open_chargebacks.push({ id: c.id, description: c.description, remaining: D(rem), amount: c.amount, deal_number: c.deal_number || null, created_at: c.created_at })
  }
  g.deals.sort((a, b) => String(a.sold_date || '').localeCompare(String(b.sold_date || '')) || String(a.deal_number).localeCompare(String(b.deal_number)))
  g.open_chargebacks.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
  return { broker_id: g.broker_id, broker_name: g.broker_name, email: g.email, phone: g.phone, count: g.deals.length, gross: D(g.gross_c), chargebacks: D(g.chargeback_c), net: D(g.gross_c - g.chargeback_c), oldest_days: g.deals.reduce((m, x) => Math.max(m, x.days || 0), 0), deals: g.deals, open_chargebacks: g.open_chargebacks }
}
// opts: from / to (the day the deal was sold) and age (one of the aging buckets). With no filters this is everything.
async function summary(who, opts) {
  opts = opts || {}
  const { deals, bmap, CB, used } = await gather()
  const hasRange = !!(opts.from || opts.to), filtered = hasRange || !!opts.age
  const inRange = r => { const d = String(r.sold_date || '').slice(0, 10); if (!d) return false; if (opts.from && d < opts.from) return false; if (opts.to && d > opts.to) return false; return true }
  const outs = deals.filter(isOutstanding).map(r => ({ r, days: days(r.sold_date), amount_c: C(r.check_amount) }))
  const ranged = hasRange ? outs.filter(x => inRange(x.r)) : outs
  const shown = opts.age ? ranged.filter(x => bucketOf(x.days) === opts.age) : ranged
  const byBroker = {}
  for (const x of shown) (byBroker[x.r.broker_id] = byBroker[x.r.broker_id] || []).push(x.r)
  const ids = new Set(Object.keys(byBroker).map(Number))
  // with no filter, a broker who only has chargebacks is listed too; with a filter only brokers with checks in it are
  if (!filtered) for (const c of CB) if (!c.voided && C(c.amount) - (used[c.id] || 0) > 0) ids.add(Number(c.broker_id))
  const list = [...ids].map(id => groupFor(id, bmap, byBroker[id] || [], CB, used)).sort((a, b) => b.oldest_days - a.oldest_days || String(a.broker_name).localeCompare(String(b.broker_name)))
  const monthKey = new Date().toISOString().slice(0, 7)
  const paidIn = f => deals.filter(r => r.check_paid_at && r.check_amount !== null && r.check_amount !== undefined && f(String(r.check_paid_at).slice(0, 10)))
  const paidMonth = paidIn(d => d.slice(0, 7) === monthKey)
  const paidRange = hasRange ? paidIn(d => (!opts.from || d >= opts.from) && (!opts.to || d <= opts.to)) : []
  const cents = rows => rows.reduce((t, r) => t + C(r.check_amount), 0)
  const sum = f => list.reduce((t, g) => t + f(g), 0)
  return {
    me: { name: who.name, kind: who.kind, isAdmin: who.isAdmin },
    presets: CHARGEBACK_PRESETS,
    range: { from: opts.from || '', to: opts.to || '', age: opts.age || '', active: filtered },
    aging: aging(ranged.map(x => ({ amount_c: x.amount_c, days: x.days }))),
    totals: { gross: D(sum(g => C(g.gross))), chargebacks: D(sum(g => C(g.chargebacks))), net_to_pay: D(sum(g => Math.max(0, C(g.net)))), owed_to_us: D(sum(g => Math.max(0, -C(g.net)))), count: sum(g => g.count), paid_month: D(cents(paidMonth)), paid_month_count: paidMonth.length, paid_range: D(cents(paidRange)), paid_range_count: paidRange.length },
    brokers: Object.values(bmap).map(b => ({ id: b.id, name: b.company_name || b.name || ('Broker ' + b.id) })).sort((a, b) => String(a.name).localeCompare(String(b.name))),
    groups: list
  }
}
const payView = (p, who) => ({ ...p, can_undo: !!who.isAdmin && !p.voided })
async function listPayments(who) {
  const PM = (await readJson('payments.json', { items: [] })).items
  return { items: PM.slice().sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 300).map(p => payView(p, who)) }
}
async function listChargebacks(who) {
  const CB = (await readJson('chargebacks.json', { items: [] })).items
  const PM = (await readJson('payments.json', { items: [] })).items
  const used = {}
  for (const p of PM) if (!p.voided) for (const a of p.chargebacks_applied || []) used[a.id] = (used[a.id] || 0) + C(a.amount)
  const nums = [...new Set(CB.map(c => c.deal_number).filter(Boolean))], info = {}
  if (nums.length) { const { data } = await supabase.from('deals').select('*').in('deal_number', nums); for (const r of data || []) info[r.deal_number] = r }
  return { items: CB.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).map(c => {
    const applied = used[c.id] || 0, rem = C(c.amount) - applied, dl = (c.deal_number && info[c.deal_number]) || {}
    const status = c.voided ? 'voided' : rem <= 0 ? 'applied' : applied > 0 ? 'partial' : 'open'
    return { ...c, note: c.note || '', customer_name: dl.customer_name || '', vehicle_desc: dl.vehicle_desc || '', applied: D(applied), remaining: c.voided ? 0 : D(Math.max(0, rem)), status, can_void: !!who.isAdmin && !c.voided && applied === 0 }
  }) }
}

// ---------------------------------------------------------------- one broker's account (month by month, aging, chargebacks, payments)
async function brokerProfile(who, brokerId, monthParam) {
  const id = Number(brokerId)
  const { deals, bmap, CB, PM, used } = await gather()
  if (!bmap[id]) throw new Bad('That broker was not found.', 404)
  const mine = deals.filter(r => Number(r.broker_id) === id && r.check_amount !== null && r.check_amount !== undefined && r.check_amount !== '')
  const mineCB = CB.filter(c => !c.voided && Number(c.broker_id) === id)
  const pms = PM.filter(p => Number(p.broker_id) === id)
  const live = pms.filter(p => !p.voided)
  const payOf = {}
  for (const p of live) for (const d of p.deals) payOf[d.deal_number] = p
  const outRows = mine.filter(r => !r.check_paid_at)
  const group = groupFor(id, bmap, outRows, CB, used)
  const M = {}
  const mo = k => (M[k] = M[k] || { month: k, earned_c: 0, earned_n: 0, paid_c: 0, paid_n: 0, added_c: 0, ded_c: 0, owed_c: 0 })
  for (const r of mine) {
    const sk = String(r.sold_date || '').slice(0, 7)
    if (sk.length === 7) { const m = mo(sk); m.earned_c += C(r.check_amount); m.earned_n++; if (!r.check_paid_at) m.owed_c += C(r.check_amount) }
    if (r.check_paid_at) { const pk = String(r.check_paid_at).slice(0, 7); if (pk.length === 7) { const m = mo(pk); m.paid_c += C(r.check_amount); m.paid_n++ } }
  }
  for (const c of mineCB) { const k = String(c.created_at).slice(0, 7); if (k.length === 7) mo(k).added_c += C(c.amount) }
  for (const p of live) { const k = String(p.at).slice(0, 7); if (k.length === 7) for (const a of p.chargebacks_applied || []) mo(k).ded_c += C(a.amount) }
  const months = Object.values(M).sort((a, b) => b.month.localeCompare(a.month)).slice(0, 36).map(x => ({ month: x.month, earned: D(x.earned_c), earned_count: x.earned_n, paid: D(x.paid_c), paid_count: x.paid_n, chargebacks_added: D(x.added_c), chargebacks_deducted: D(x.ded_c), owed: D(x.owed_c) }))
  const cur = new Date().toISOString().slice(0, 7)
  const key = monthOk(monthParam) || (months.some(m => m.month === cur) ? cur : (months[0] ? months[0].month : cur))
  const inM = x => String(x || '').slice(0, 7) === key
  const row = r => { const p = payOf[r.deal_number]; return { deal_number: r.deal_number, dms: r.dms_deal_number || '', customer_name: r.customer_name || '', vehicle_desc: r.vehicle_desc || '', sold_date: r.sold_date || null, amount: D(C(r.check_amount)), paid: !!r.check_paid_at, paid_at: r.check_paid_at || null, method: r.check_paid_at ? (p ? p.method : (r.check_ref ? 'check' : 'other')) : null, days: r.check_paid_at ? null : days(r.sold_date) } }
  const mm = months.find(m => m.month === key) || { earned: 0, earned_count: 0, paid: 0, paid_count: 0, chargebacks_added: 0, chargebacks_deducted: 0, owed: 0 }
  const newest = (a, b) => String(b.at || b.created_at).localeCompare(String(a.at || a.created_at))
  const month = {
    key, earned: mm.earned, earned_count: mm.earned_count, paid: mm.paid, paid_count: mm.paid_count, chargebacks_added: mm.chargebacks_added, chargebacks_deducted: mm.chargebacks_deducted, owed: mm.owed,
    cash_sent: D(live.filter(p => inM(p.at)).reduce((t, p) => t + C(p.net), 0)),
    sold: mine.filter(r => inM(r.sold_date)).sort((a, b) => String(a.sold_date).localeCompare(String(b.sold_date)) || String(a.deal_number).localeCompare(String(b.deal_number))).map(row),
    paid_deals: mine.filter(r => inM(r.check_paid_at)).sort((a, b) => String(a.check_paid_at).localeCompare(String(b.check_paid_at))).map(row),
    payments: pms.filter(p => inM(p.at)).sort(newest).map(p => payView(p, who)),
    chargebacks_added_list: mineCB.filter(c => inM(c.created_at)).sort(newest).map(c => ({ id: c.id, description: c.description, note: c.note || '', amount: c.amount, deal_number: c.deal_number || null, created_at: c.created_at })),
    chargebacks_deducted_list: live.filter(p => inM(p.at)).flatMap(p => (p.chargebacks_applied || []).map(a => ({ id: a.id, description: a.description, amount: a.amount, at: p.at, method: p.method })))
  }
  const sum = f => mine.reduce((t, r) => t + f(r), 0)
  const lifetime = { earned: D(sum(r => C(r.check_amount))), paid: D(sum(r => (r.check_paid_at ? C(r.check_amount) : 0))), owed: group.gross, chargebacks_total: D(mineCB.reduce((t, c) => t + C(c.amount), 0)), chargebacks_deducted: D(live.reduce((t, p) => t + C(p.chargeback_total), 0)), cash_sent: D(live.reduce((t, p) => t + C(p.net), 0)) }
  const cbs = (await listChargebacks(who)).items.filter(c => Number(c.broker_id) === id)
  return { broker: { id, name: group.broker_name, email: group.email, phone: group.phone }, presets: CHARGEBACK_PRESETS, group, aging: aging(outRows.map(r => ({ amount_c: C(r.check_amount), days: days(r.sold_date) }))), lifetime, months, month, chargebacks: cbs, payments: pms.slice().sort(newest).slice(0, 200).map(p => payView(p, who)) }
}

// ---------------------------------------------------------------- marking checks paid
async function pay(who, b) {
  const method = b.method === 'zelle' ? 'zelle' : b.method === 'check' ? 'check' : ''
  if (!method) throw new Bad('Choose Check cut or Zelle sent.')
  const brokerId = Number(b.broker_id)
  const list = [...new Set((Array.isArray(b.deals) ? b.deals : []).map(x => String(x)))].slice(0, 80)
  if (!list.length) throw new Bad('Select at least one deal.')
  const reference = clean(b.reference, 60)
  const deduct = b.deduct !== false
  const { data: rows, error } = await supabase.from('deals').select('*').in('deal_number', list)
  if (error) throw new Error(error.message)
  const byNum = {}
  for (const r of rows || []) byNum[r.deal_number] = r
  for (const dn of list) {
    const r = byNum[dn]
    if (!r) throw new Bad('Deal ' + dn + ' was not found.')
    if (!isOutstanding({ ...r, check_paid_at: null }) || r.status !== 'Completed') throw new Bad('Deal ' + dn + ' does not have a check waiting.')
    if (r.check_paid_at) throw new Bad('Deal ' + dn + ' is already marked paid.')
    if (Number(r.broker_id) !== brokerId) throw new Bad('All the deals must belong to the same broker.')
  }
  const gross_c = list.reduce((s, dn) => s + C(byNum[dn].check_amount), 0)
  const { data: br } = await supabase.from('brokers').select('*').eq('id', brokerId).single()
  const CB = (await readJson('chargebacks.json', { items: [] }, true)).items
  const id = newId('PM'), at = new Date().toISOString()
  let record
  await update('payments.json', { items: [] }, P => {
    const taken = new Set()
    for (const p of P.items) if (!p.voided) for (const d of p.deals) taken.add(d.deal_number)
    for (const dn of list) if (taken.has(dn)) throw new Bad('Deal ' + dn + ' already has a payment recorded.')
    const used = {}
    for (const p of P.items) if (!p.voided) for (const a of p.chargebacks_applied || []) used[a.id] = (used[a.id] || 0) + C(a.amount)
    let left = gross_c
    const applied = []
    if (deduct) for (const x of openFor(CB, used, brokerId)) {   // oldest chargeback first, never more than the amount being paid
      const take = Math.min(x.rem, left)
      if (take > 0) { applied.push({ id: x.c.id, amount: D(take), description: x.c.description }); left -= take }
    }
    record = { id, broker_id: brokerId, broker_name: (br && (br.company_name || br.name)) || ('Broker ' + brokerId), method, reference, deals: list.map(dn => ({ deal_number: dn, customer_name: byNum[dn].customer_name || '', amount: D(C(byNum[dn].check_amount)) })), gross: D(gross_c), chargebacks_applied: applied, chargeback_total: D(gross_c - left), net: D(left), at, by: byWho(who), voided: false }
    P.items.push(record)
  })
  const done = []
  try {
    for (const dn of list) {
      const { error: ue } = await supabase.from('deals').update({ check_paid_at: at, check_ref: method === 'check' ? (reference || null) : null }).eq('deal_number', dn)
      if (ue) throw new Error(ue.message)
      done.push(dn)
    }
  } catch (e) {   // put everything back the way it was
    await update('payments.json', { items: [] }, P => { const r = P.items.find(x => x.id === id); if (r) { r.voided = true; r.voided_at = new Date().toISOString(); r.voided_by = 'system'; r.void_reason = 'the deals could not be marked paid' } })
    for (const dn of done) await supabase.from('deals').update({ check_paid_at: null, check_ref: null }).eq('deal_number', dn)
    throw new Error('mark paid failed: ' + e.message)
  }
  for (const d of record.deals) await logEvent({ dealNumber: d.deal_number, role: 'admin', userId: who.kind === 'admin' ? who.id : null, name: byWho(who), action: 'check_paid', detail: money(d.amount) + (method === 'check' ? ' - check cut' : ' - Zelle sent') + (reference ? ' (' + reference + ')' : '') })
  return payView(record, who)
}
async function undoPayment(who, b) {
  needAdmin(who)
  const id = String(b.id || '')
  let rec
  await update('payments.json', { items: [] }, P => {
    const p = P.items.find(x => x.id === id)
    if (!p) throw new Bad('That payment was not found.', 404)
    if (p.voided) throw new Bad('That payment was already undone.')
    p.voided = true; p.voided_at = new Date().toISOString(); p.voided_by = byWho(who)
    rec = p
  })
  const failed = []
  for (const d of rec.deals) {
    const { error } = await supabase.from('deals').update({ check_paid_at: null, check_ref: null }).eq('deal_number', d.deal_number)
    if (error) failed.push(d.deal_number)
    else await logEvent({ dealNumber: d.deal_number, role: 'admin', userId: who.id, name: byWho(who), action: 'check_unpaid', detail: money(d.amount) + ' - payment undone' })
  }
  if (failed.length) throw new Bad('The payment was undone, but these deals could not be reopened: ' + failed.join(', ') + '. Mark them unpaid on the payout screen.', 500)
  return payView(rec, who)
}

// ---------------------------------------------------------------- chargebacks
async function addChargeback(who, b) {
  const brokerId = Number(b.broker_id)
  const { data: br } = await supabase.from('brokers').select('*').eq('id', brokerId).single()
  if (!br) throw new Bad('Choose a broker.')
  const cents = toCents(b.amount)
  if (cents === null || cents <= 0 || cents > 100000000) throw new Bad('Enter the chargeback amount (more than $0).')
  const description = clean(b.description, 120)
  if (description.length < 2) throw new Bad('Add a description for the chargeback.')
  const deal_number = clean(b.deal_number, 30)
  if (!deal_number) throw new Bad('Choose the deal this chargeback is for.')
  const { data: dl } = await supabase.from('deals').select('*').eq('deal_number', deal_number).single()
  if (!dl) throw new Bad('Deal ' + deal_number + ' was not found.')
  if (Number(dl.broker_id) !== brokerId) throw new Bad('Deal ' + deal_number + ' belongs to a different broker.')
  const note = clean(b.note, 300)
  const rec = { id: newId('CB'), broker_id: brokerId, broker_name: br.company_name || br.name || ('Broker ' + brokerId), amount: D(cents), description, note, deal_number, created_at: new Date().toISOString(), created_by: byWho(who), voided: false }
  await update('chargebacks.json', { items: [] }, CB => { CB.items.push(rec) })
  return rec
}
async function voidChargeback(who, b) {
  needAdmin(who)
  const id = String(b.id || '')
  const PM = (await readJson('payments.json', { items: [] }, true)).items
  if (PM.some(p => !p.voided && (p.chargebacks_applied || []).some(a => a.id === id))) throw new Bad('That chargeback was already deducted from a payment. Undo the payment first.')
  let rec
  await update('chargebacks.json', { items: [] }, CB => {
    const c = CB.items.find(x => x.id === id)
    if (!c) throw new Bad('That chargeback was not found.', 404)
    if (c.voided) throw new Bad('That chargeback was already voided.')
    c.voided = true; c.voided_at = new Date().toISOString(); c.voided_by = byWho(who)
    rec = c
  })
  return rec
}

// ---------------------------------------------------------------- accounting users (admins manage them)
const userView = u => ({ id: u.id, name: u.name, username: u.username, email: u.email, active: !!u.active, created_at: u.created_at, created_by: u.created_by, last_login: u.last_login || null })
const dropSessions = id => update('sessions.json', { items: [] }, S => { S.items = S.items.filter(x => x.user_id !== id) })
async function listUsers(who) {
  needAdmin(who)
  return { items: (await readJson('users.json', { items: [] })).items.map(userView) }
}
async function addUser(who, b) {
  needAdmin(who)
  const name = clean(b.name, 60), email = clean(b.email, 120).toLowerCase(), username = (clean(b.username, 40) || email).toLowerCase(), password = String(b.password || '')
  if (name.length < 2) throw new Bad('Enter the name of the person.')
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) throw new Bad('Enter a valid email address.')
  if (username.length < 3 || /\s/.test(username)) throw new Bad('The username needs at least 3 characters and no spaces.')
  if (password.length < 8) throw new Bad('The password needs at least 8 characters.')
  let made
  await update('users.json', { items: [] }, U => {
    const taken = x => [String(x.username).toLowerCase(), String(x.email).toLowerCase()]
    if (U.items.some(x => taken(x).includes(username) || taken(x).includes(email))) throw new Bad('Someone already has that username or email.', 409)
    made = { id: newId('AU'), name, username, email, hash: hashPw(password), active: true, created_at: new Date().toISOString(), created_by: who.name }
    U.items.push(made)
  })
  return userView(made)
}
async function updateUser(who, b) {
  needAdmin(who)
  const id = String(b.id || '')
  let out, revoke = false
  await update('users.json', { items: [] }, U => {
    const u = U.items.find(x => x.id === id)
    if (!u) throw new Bad('That user was not found.', 404)
    if (b.name !== undefined) { const n = clean(b.name, 60); if (n.length < 2) throw new Bad('Enter the name of the person.'); u.name = n }
    if (b.active !== undefined) { u.active = !!b.active; if (!u.active) revoke = true }
    if (b.password !== undefined && b.password !== '') { const p = String(b.password); if (p.length < 8) throw new Bad('The password needs at least 8 characters.'); u.hash = hashPw(p); revoke = true }
    out = userView(u)
  })
  if (revoke) await dropSessions(id)
  return out
}
async function removeUser(who, b) {
  needAdmin(who)
  const id = String(b.id || '')
  await update('users.json', { items: [] }, U => {
    if (!U.items.some(x => x.id === id)) throw new Bad('That user was not found.', 404)
    U.items = U.items.filter(x => x.id !== id)
  })
  await dropSessions(id)
  return { removed: true }
}

// ---------------------------------------------------------------- the accounting login
const fails = new Map()
const failKey = (req, u) => sha(String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim() + '|' + u)
export async function accountingLogin(req, res) {
  const b = req.body || {}
  const login = clean(b.username || b.login, 120).toLowerCase(), password = String(b.password || '')
  if (!login || !password) return err(res, 'Enter your username and password.')
  const key = failKey(req, login), f = fails.get(key)
  if (f && f.n >= 6 && f.until > Date.now()) return err(res, 'Too many tries. Please wait a few minutes and try again.', 429)
  let U
  try { U = await readJson('users.json', { items: [] }) } catch (e) { return err(res, 'Login is unavailable right now. Please try again.', 503) }
  const u = U.items.find(x => x.active && (String(x.username).toLowerCase() === login || String(x.email).toLowerCase() === login))
  if (!(u && checkPw(password, u.hash))) {
    fails.set(key, { n: (f && f.until > Date.now() ? f.n : 0) + 1, until: Date.now() + 15 * 60000 })
    return err(res, 'Invalid username or password.', 401)
  }
  fails.delete(key)
  const token = generateToken()
  try {
    await update('sessions.json', { items: [] }, S => { S.items = S.items.filter(x => x.exp > Date.now()).slice(-300); S.items.push({ h: sha(token), user_id: u.id, exp: Date.now() + SESSION_MS, created: new Date().toISOString() }) })
    await update('users.json', { items: [] }, X => { const r = X.items.find(x => x.id === u.id); if (r) r.last_login = new Date().toISOString() })
  } catch (e) { console.error('accounting login:', e && e.message); return err(res, 'Login is unavailable right now. Please try again.', 503) }
  return ok(res, { token, role: 'accounting', accounting_id: u.id, name: u.name, username: u.username, email: u.email })
}
export async function revokeAccountingSession(token) {
  try {
    const S = await readJson('sessions.json', { items: [] })
    if (!S.items.some(x => x.h === sha(token))) return
    await update('sessions.json', { items: [] }, X => { X.items = X.items.filter(x => x.h !== sha(token)) })
  } catch (e) { /* signing out never fails because of this */ }
}

// ---------------------------------------------------------------- the deals a chargeback can be for
async function brokerDeals(who, brokerId) {
  const id = Number(brokerId)
  if (!id) throw new Bad('Choose a broker.')
  const { data } = await supabase.from('deals').select('*').eq('broker_id', id)
  let dmsMap = {}
  try { dmsMap = await getDmsMap() } catch (e) { console.error('dms numbers:', e && e.message) }
  const key = r => String(r.sold_date || r.created_at || '')
  const rows = (data || []).filter(r => r.deal_number).sort((a, b) => key(b).localeCompare(key(a)) || String(b.deal_number).localeCompare(String(a.deal_number))).slice(0, 500)
  return { items: rows.map(r => ({ deal_number: r.deal_number, customer_name: r.customer_name || '', vehicle_desc: r.vehicle_desc || '', stock_num: r.stock_num || '', dms: dmsMap[r.deal_number] || '', status: r.status || '', sold_date: r.sold_date || null })) }
}
// What the deal window shows: every chargeback on one deal. The caller checks who may look at the deal.
export async function dealChargebacks(dealNumber) {
  const dn = String(dealNumber || '')
  const none = { total: 0, open_total: 0, items: [] }
  if (!dn) return none
  const CB = (await readJson('chargebacks.json', { items: [] })).items.filter(c => !c.voided && c.deal_number === dn)
  if (!CB.length) return none
  const PM = (await readJson('payments.json', { items: [] })).items
  const used = {}, took = {}
  for (const p of PM) if (!p.voided) for (const a of p.chargebacks_applied || []) {
    used[a.id] = (used[a.id] || 0) + C(a.amount)
    took[a.id] = (took[a.id] || []).concat([{ at: p.at, method: p.method, amount: D(C(a.amount)) }])
  }
  let all = 0, open = 0
  const items = CB.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).map(c => {
    const amt = C(c.amount), applied = Math.min(amt, used[c.id] || 0), rem = amt - applied
    all += amt; open += rem
    return { id: c.id, created_at: c.created_at, deal_number: c.deal_number, description: c.description, note: c.note || '', amount: D(amt), remaining: D(rem), status: rem <= 0 ? 'applied' : applied > 0 ? 'partial' : 'open', deducted: (took[c.id] || []).sort((a, b) => String(a.at).localeCompare(String(b.at))) }
  })
  return { total: D(all), open_total: D(open), items }
}

// ---------------------------------------------------------------- every broker, with their numbers (so any account can be opened)
async function brokerList(who) {
  const { deals, bmap, CB, PM, used } = await gather()
  const monthKey = new Date().toISOString().slice(0, 7)
  const agg = {}
  const g = id => (agg[id] = agg[id] || { owed_c: 0, owed_n: 0, past_c: 0, oldest: 0, paid_c: 0, month_c: 0, deals: 0, cb_c: 0, last: '' })
  for (const r of deals) {
    if (r.check_amount === null || r.check_amount === undefined || r.check_amount === '') continue
    const a = g(r.broker_id), amt = C(r.check_amount)
    a.deals++
    if (r.check_paid_at) {
      a.paid_c += amt
      if (String(r.check_paid_at).slice(0, 7) === monthKey) a.month_c += amt
      if (String(r.check_paid_at) > a.last) a.last = String(r.check_paid_at)
    } else {
      a.owed_c += amt; a.owed_n++
      const d = days(r.sold_date)
      if (d !== null) { if (d > a.oldest) a.oldest = d; if (d > 30) a.past_c += amt }
    }
  }
  for (const c of CB) if (!c.voided) { const rem = C(c.amount) - (used[c.id] || 0); if (rem > 0) g(c.broker_id).cb_c += rem }
  for (const p of PM) if (!p.voided) { const a = g(p.broker_id); if (String(p.at) > a.last) a.last = String(p.at) }
  const items = Object.values(bmap).map(b => {
    const a = agg[b.id] || g(b.id)
    return { id: b.id, name: bname(bmap, b.id), code: b.broker_code || '', contact: b.contact_name || '', email: b.email || '', phone: b.phone || b.cell_phone || '', owed: D(a.owed_c), owed_count: a.owed_n, past_due: D(a.past_c), oldest_days: a.oldest, chargebacks: D(a.cb_c), net: D(a.owed_c - a.cb_c), paid_month: D(a.month_c), paid_total: D(a.paid_c), last_paid: a.last || null, deals: a.deals }
  }).sort((x, y) => String(x.name).localeCompare(String(y.name)))
  return { items }
}

// ---------------------------------------------------------------- the routes
export async function handleAccounting(req, res, action) {
  const who = await whoIs(req, res)
  if (!who) return
  // fleet managers may look at chargebacks (and nothing else in Accounting)
  if (who.kind === 'fleet' && !(req.method === 'GET' && action === 'acct_chargebacks')) return err(res, 'Fleet managers can view chargebacks only.', 403)
  const body = req.body || {}
  const m = req.method
  try {
    if (m === 'GET' && action === 'acct_summary') return ok(res, await summary(who, rangeOpts(req.query || {})))
    if (m === 'GET' && action === 'acct_broker') return ok(res, await brokerProfile(who, (req.query || {}).broker_id, (req.query || {}).month))
    if (m === 'GET' && action === 'acct_chargebacks') return ok(res, await listChargebacks(who))
    if (m === 'GET' && action === 'acct_broker_deals') return ok(res, await brokerDeals(who, (req.query || {}).broker_id))
    if (m === 'GET' && action === 'acct_brokers') return ok(res, await brokerList(who))
    if (m === 'GET' && action === 'acct_payments') return ok(res, await listPayments(who))
    if (m === 'GET' && action === 'acct_users') return ok(res, await listUsers(who))
    if (m === 'POST' && action === 'acct_pay') return ok(res, await pay(who, body))
    if (m === 'POST' && action === 'acct_payment_undo') return ok(res, await undoPayment(who, body))
    if (m === 'POST' && action === 'acct_chargeback_add') return ok(res, await addChargeback(who, body))
    if (m === 'POST' && action === 'acct_chargeback_void') return ok(res, await voidChargeback(who, body))
    if (m === 'POST' && action === 'acct_user_add') return ok(res, await addUser(who, body))
    if (m === 'POST' && action === 'acct_user_update') return ok(res, await updateUser(who, body))
    if (m === 'POST' && action === 'acct_user_remove') return ok(res, await removeUser(who, body))
    return err(res, 'Unknown request', 400)
  } catch (e) {
    if (e instanceof Bad) return err(res, e.message, e.status)
    console.error('accounting error:', e && e.message)
    return err(res, 'Something went wrong. Nothing was changed. Please try again.', 500)
  }
}

// ---------------------------------------------------------------- what a broker sees of their own chargebacks (Earnings page)
// Only that broker's chargebacks, never who entered them or anyone else's records.
export async function brokerChargebacks(brokerId) {
  const id = Number(brokerId)
  const none = { open_total: 0, open_count: 0, deducted_total: 0, total: 0, count_all: 0, items: [] }
  const CB = (await readJson('chargebacks.json', { items: [] })).items.filter(c => !c.voided && Number(c.broker_id) === id)
  if (!CB.length) return none
  const PM = (await readJson('payments.json', { items: [] })).items
  const used = {}, took = {}
  for (const p of PM) if (!p.voided) for (const a of p.chargebacks_applied || []) {
    used[a.id] = (used[a.id] || 0) + C(a.amount)
    ;(took[a.id] = took[a.id] || []).push({ at: p.at, method: p.method, amount: D(C(a.amount)) })
  }
  const nums = [...new Set(CB.map(c => c.deal_number).filter(Boolean))]
  const info = {}
  if (nums.length) {
    const { data } = await supabase.from('deals').select('*').in('deal_number', nums).eq('broker_id', id)
    for (const r of data || []) info[r.deal_number] = r
  }
  let open_c = 0, done_c = 0, all_c = 0, open_n = 0
  const items = CB.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).map(c => {
    const amt = C(c.amount), applied = Math.min(amt, used[c.id] || 0), rem = amt - applied
    all_c += amt; done_c += applied; open_c += rem; if (rem > 0) open_n++
    const d = c.deal_number ? info[c.deal_number] : null
    return { id: c.id, created_at: c.created_at, deal_number: c.deal_number || null, customer_name: (d && d.customer_name) || '', vehicle_desc: (d && d.vehicle_desc) || '', description: c.description, note: c.note || '', amount: D(amt), remaining: D(rem), status: rem <= 0 ? 'applied' : applied > 0 ? 'partial' : 'open', deducted: (took[c.id] || []).sort((a, b) => String(a.at).localeCompare(String(b.at))) }
  })
  return { open_total: D(open_c), open_count: open_n, deducted_total: D(done_c), total: D(all_c), count_all: items.length, items }
}
