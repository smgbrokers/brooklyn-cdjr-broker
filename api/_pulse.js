import supabase from './_db.js'
import { brokerCanSee } from './_team.js'

// A tiny fingerprint of "what has changed" for the signed-in person. The screens ask for it every few seconds
// and reload only the parts whose number moved, so everything stays live without refreshing the page.
// A fingerprint of the two files that decide what a car costs: when the inventory feed was last uploaded, and the price list
// (its date, row count and the show-invoice switch). It moves on every feed upload, even when only prices changed.
const _stamps = {}
async function fileStamp(path) {
  const c = _stamps[path]
  if (c && Date.now() - c.at < 8000) return c.v
  let v = ''
  try {
    const { data, error } = await supabase.storage.from('deal-docs').download(path)
    if (!error && data) { const j = JSON.parse(await data.text()); v = [j.refreshed_at, j.rows, j.uploaded_at, j.updated_at, j.show_invoice_to_brokers, Array.isArray(j.rules) ? j.rules.length : '', j.label].join('|') }
  } catch (e) { /* nothing there yet */ }
  _stamps[path] = { at: Date.now(), v }
  return v
}
export function _clearPulseCache() { for (const k of Object.keys(_stamps)) delete _stamps[k] }
const hash20 = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h & 0xFFFFF }

export async function buildPulse(session) {
  const maxId = async (table, narrow) => {
    let q = supabase.from(table).select('id').order('id', { ascending: false }).limit(1)
    if (narrow) q = narrow(q)
    const { data } = await q
    return data && data[0] ? Number(data[0].id) : 0
  }
  const countOf = async (table, narrow) => {
    let q = supabase.from(table).select('id', { count: 'exact', head: true })
    if (narrow) q = narrow(q)
    const { count } = await q
    return count || 0
  }

  // Inventory signature: how many cars, how many are hidden, how many are Select.
  // Hiding, unhiding or a new CSV moves it, so pages that are already open refresh the list.
  const invSig = async forBroker => {
    const total = await countOf('inventory')
    const hidden = await countOf('inventory', q => q.eq('hidden', true))
    const select = await countOf('inventory', q => q.eq('select_inventory', true))
    const stamp = (await fileStamp('system/inventory-refresh.json')) + '#' + (await fileStamp('system/pricing-sheet.json'))
    const base = forBroker ? (total - hidden) * 1000000 + select : total * 1000000 + hidden * 1000 + select
    return base + hash20(stamp) * 2000000000
  }

  if (session.role === 'admin') {
    const [deals, events, msgs, notifs, inv, cars] = await Promise.all([
      countOf('deals'),
      maxId('deal_events'),
      maxId('deal_messages'),
      maxId('staff_notifications', q => q.eq('admin_id', session.user_id)),
      invSig(false),
      maxId('porter_log'),
    ])
    return { deals, events, msgs, notifs, inv, cars }
  }

  // Brokers: only the deals this login is allowed to see
  const { data: rows } = await supabase.from('deals').select('id,broker_id,broker_user_id').eq('broker_id', session.user_id)
  const ids = (rows || []).filter(d => brokerCanSee(session, d)).map(d => d.id)
  const seesTeam = !session.broker_user_id || session.broker_user_role === 'admin'
  const teamSig = async () => {
    const { data } = await supabase.from('broker_users').select('id,role,suspended').eq('broker_id', session.user_id)
    return (data || []).map(u => u.id + ':' + u.role + ':' + (u.suspended ? 1 : 0)).sort().join(',')
  }
  const [events, msgs, inv, team] = await Promise.all([
    ids.length ? maxId('deal_events', q => q.in('deal_id', ids)) : 0,
    ids.length ? maxId('deal_messages', q => q.in('deal_id', ids)) : 0,
    invSig(true),
    seesTeam ? teamSig() : '',
  ])
  return { deals: ids.length, events, msgs, inv, team }
}
