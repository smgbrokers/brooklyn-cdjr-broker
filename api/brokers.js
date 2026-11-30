import supabase from './_db.js'
import { cors, ok, err, requireAdmin, requireAny, checkPassword, hashPassword } from './_helpers.js'
import { handleTeam, updateOwnTeamProfile } from './_team.js'
import { readSignups, writeSignups } from './_signup.js'

export default async function handler(req, res) {
  cors(res)
  if (req.method === 'OPTIONS') return res.status(204).end()

  const body = req.body || {}

  // Team management (owner and company admins)
  if (req.query.action && String(req.query.action).startsWith('team')) return handleTeam(req, res, String(req.query.action))

  // Signup requests from the website (full admins only)
  if (req.query.action === 'signup_list' || req.query.action === 'signup_dismiss') {
    const session = await requireAdmin(req, res)
    if (!session) return
    const { data: me } = await supabase.from('admins').select('role,name').eq('id', session.user_id).single()
    if (me && me.role === 'fleet_manager') return err(res, 'Only admins can manage signup requests', 403)
    const store = await readSignups()
    if (req.method === 'GET' && req.query.action === 'signup_list') return ok(res, store.requests.filter(r => r.status === 'pending').map(({ ip, ...r }) => r))
    if (req.method === 'POST' && req.query.action === 'signup_dismiss') {
      const r = store.requests.find(x => x.id === body.id && x.status === 'pending')
      if (!r) return err(res, 'That request was already handled', 409)
      r.status = 'dismissed'; r.handled_at = new Date().toISOString(); r.handled_by = (me && me.name) || null
      await writeSignups(store)
      return ok(res, { ok: true })
    }
    return err(res, 'Method not allowed', 405)
  }

  if (req.method === 'GET') {
    const session = await requireAny(req, res)
    if (!session) return
    if (session.role === 'admin') {
      const { data: brokers } = await supabase.from('brokers').select('*').order('company_name')
      const { data: deals } = await supabase.from('deals').select('broker_id, status')
      const result = brokers.map(b => {
        const bd = deals.filter(d => d.broker_id === b.id)
        return { ...b, total_requests: bd.length, total_apps: bd.filter(d => ['Application','Approved','All Docs In', 'eDocs Sent', 'Docs Sent','Ready to Pick Up','Completed'].includes(d.status)).length, total_approved: bd.filter(d => ['Approved','All Docs In', 'eDocs Sent', 'Docs Sent','Ready to Pick Up','Completed'].includes(d.status)).length, total_sold: bd.filter(d => d.status === 'Completed').length }
      }).sort((a,b) => b.total_sold - a.total_sold)
      return ok(res, result)
    } else {
      const { data } = await supabase.from('brokers').select('id,broker_code,username,company_name,contact_name,email,phone,active').eq('id', session.user_id).single()
      if (data && session.broker_user_id) {
        const { data: bu } = await supabase.from('broker_users').select('*').eq('id', session.broker_user_id).single()
        if (bu) return ok(res, { ...data, username: bu.username, contact_name: bu.name, email: bu.email || '', phone: bu.phone || '', user_role: bu.role, user_name: bu.name, broker_user_id: bu.id })
      }
      return ok(res, data)
    }
  }

  if (req.method === 'POST') {
    const session = await requireAdmin(req, res)
    if (!session) return
    const { company_name, contact_name, email, phone, username, password, notes } = body
    if (!company_name) return err(res, 'Company name required')
    const { data: last } = await supabase.from('brokers').select('broker_code').order('broker_code', { ascending: false }).limit(1).single()
    const lastNum = last ? parseInt(last.broker_code.slice(1)) : 0
    const broker_code = 'B' + String(lastNum + 1).padStart(3, '0')
    let uname = username || company_name.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20)
    const { data: existing } = await supabase.from('brokers').select('id').eq('username', uname)
    if (existing?.length) uname = uname + (lastNum + 1)
    const hash = password ? hashPassword(password) : 'plain:Brooklyn2024!'
    const { error } = await supabase.from('brokers').insert({ broker_code, username: uname, password: hash, company_name, contact_name: contact_name||'', email: email||'', phone: phone||'', notes: notes||'' })
    if (error) return err(res, error.message, 500)
    if (body.signup_id) {   // this broker came from a website signup request: it is no longer waiting
      try { const store = await readSignups(); const r = store.requests.find(x => x.id === body.signup_id); if (r && r.status === 'pending') { r.status = 'added'; r.handled_at = new Date().toISOString(); r.broker_code = broker_code; await writeSignups(store) } } catch (e) { /* the broker was added either way */ }
    }
    return ok(res, { ok: true, broker_code, username: uname, company_name, default_pass: password || 'Brooklyn2024!' }, 201)
  }

  if (req.method === 'PUT') {
    const session = await requireAny(req, res)
    if (!session) return
    const isAdmin = session.role === 'admin'
    if (!isAdmin && session.broker_user_id) return updateOwnTeamProfile(session, body, res)
    const broker_code = body.broker_code
    let broker
    if (isAdmin) {
      if (!broker_code) return err(res, 'broker_code required')
      const { data } = await supabase.from('brokers').select('*').eq('broker_code', broker_code).single()
      broker = data
    } else {
      const { data } = await supabase.from('brokers').select('*').eq('id', session.user_id).single()
      broker = data
    }
    if (!broker) return err(res, 'Broker not found', 404)

    if (body.new_password) {
      if (!isAdmin) {
        if (!checkPassword(body.current_password || '', broker.password)) return err(res, 'Current password incorrect', 401)
      }
      if (body.new_password.length < 6) return err(res, 'Password must be at least 6 chars')
      await supabase.from('brokers').update({ password: hashPassword(body.new_password) }).eq('id', broker.id)
      return ok(res, { ok: true, message: 'Password updated' })
    }

    if (body.active !== undefined && isAdmin) {
      await supabase.from('brokers').update({ active: body.active }).eq('id', broker.id)
      return ok(res, { ok: true })
    }

    const allowed = isAdmin ? ['company_name','contact_name','email','phone','username','notes'] : ['contact_name','email','phone']
    const updates = {}
    for (const f of allowed) if (body[f] !== undefined) updates[f] = body[f]
    if (Object.keys(updates).length) await supabase.from('brokers').update(updates).eq('id', broker.id)
    return ok(res, { ok: true, message: 'Profile updated' })
  }

  return err(res, 'Method not allowed', 405)
}
