import supabase from './_db.js'
import { cors, ok, err, requireAdmin, checkPassword, hashPassword } from './_helpers.js'
import { handleAccounting } from './_accounting.js'

export default async function handler(req, res) {
  cors(res)
  if (req.method === 'OPTIONS') return res.status(204).end()

  const acctAction = req.query && req.query.action ? String(req.query.action) : ''
  if (acctAction.indexOf('acct_') === 0) return handleAccounting(req, res, acctAction)

  const body = req.body || {}

  // PUT ?action=reset_password : a full admin sets a new password for ANOTHER account (your own is changed from your profile)
  if (req.method === 'PUT' && acctAction === 'reset_password') {
    const session = await requireAdmin(req, res)
    if (!session) return
    const { data: me } = await supabase.from('admins').select('*').eq('id', session.user_id).single()
    if (!me) return err(res, 'Admin not found', 404)
    if (me.role === 'fleet_manager') return err(res, 'Only admins can reset passwords', 403)
    const targetId = Number(body.admin_id)
    if (!targetId) return err(res, 'Choose an account')
    if (targetId === Number(session.user_id)) return err(res, 'To change your own password, use your profile (it asks for your current password).')
    const pw = String(body.new_password || '')
    if (pw.length < 8) return err(res, 'Password must be at least 8 characters')
    if (pw.length > 100) return err(res, 'That password is too long')
    const { data: target } = await supabase.from('admins').select('*').eq('id', targetId).single()
    if (!target) return err(res, 'That account was not found', 404)
    const { error: pwErr } = await supabase.from('admins').update({ password: hashPassword(pw) }).eq('id', targetId)
    if (pwErr) { console.error('reset password failed:', pwErr.message); return err(res, 'Could not reset the password. Please try again.', 500) }
    // signed out everywhere, so only the new password gets back in
    await supabase.from('sessions').delete().eq('user_id', targetId).eq('role', 'admin')
    console.log('admin password reset:', { account: targetId, by: session.user_id })
    return ok(res, { ok: true, name: target.name, username: target.username })
  }

  if (req.method === 'GET') {
    const session = await requireAdmin(req, res)
    if (!session) return
    const { data } = await supabase.from('admins').select('*').order('id')
    return ok(res, (data || []).map(({ password, ...rest }) => ({ ...rest, role: rest.role || 'admin' })))
  }

  if (req.method === 'POST') {
    const session = await requireAdmin(req, res)
    if (!session) return
    const { data: me } = await supabase.from('admins').select('*').eq('id', session.user_id).single()
    if (me && me.role === 'fleet_manager') return err(res, 'Only admins can add accounts', 403)
    const { username, name, email, password, notify_email } = body
    const isFleet = String(body.role || '').toLowerCase().replace(/\s+/g, '_') === 'fleet_manager'
    if (!username || !name || !email) return err(res, 'Username, name, and email required')
    if (!password || password.length < 8) return err(res, 'Password must be at least 8 characters')
    const { data: existing } = await supabase.from('admins').select('id').or(`username.eq.${username},email.eq.${email}`)
    if (existing?.length) return err(res, 'Username or email already in use')
    const { error: insErr } = await supabase.from('admins').insert({ username, name, email, password: hashPassword(password), notify_email: notify_email !== false, ...(isFleet ? { role: 'fleet_manager' } : {}) })
    if (insErr) return err(res, insErr.message.includes('role') ? 'The database needs the Fleet Manager update first (role column missing).' : insErr.message, 500)
    return ok(res, { ok: true, message: `Admin ${name} created` }, 201)
  }

  if (req.method === 'PUT') {
    const session = await requireAdmin(req, res)
    if (!session) return

    // Toggle notify_email for any admin
    if (body.admin_id !== undefined && body.notify_email !== undefined) {
      await supabase.from('admins').update({ notify_email: body.notify_email }).eq('id', body.admin_id)
      return ok(res, { ok: true })
    }

    const { data: admin } = await supabase.from('admins').select('*').eq('id', session.user_id).single()
    if (!admin) return err(res, 'Admin not found', 404)

    const updates = {}
    if (body.name)  updates.name  = body.name
    if (body.email) updates.email = body.email
    if (body.notify_email !== undefined) updates.notify_email = body.notify_email

    if (body.new_password) {
      if (!checkPassword(body.current_password || '', admin.password)) return err(res, 'Current password incorrect', 401)
      if (body.new_password.length < 8) return err(res, 'New password must be at least 8 characters')
      if (body.new_password !== body.confirm_password) return err(res, 'Passwords do not match')
      updates.password = hashPassword(body.new_password)
    }

    if (Object.keys(updates).length) await supabase.from('admins').update(updates).eq('id', admin.id)
    return ok(res, { ok: true, message: 'Profile updated' })
  }

  if (req.method === 'DELETE') {
    const session = await requireAdmin(req, res)
    if (!session) return
    const { data: meDel } = await supabase.from('admins').select('*').eq('id', session.user_id).single()
    if (meDel && meDel.role === 'fleet_manager') return err(res, 'Only admins can remove accounts', 403)
    const id = Number(body.id)
    if (!id) return err(res, 'Choose an account')
    if (id === Number(session.user_id)) return err(res, 'Cannot delete your own account')
    const { data: target } = await supabase.from('admins').select('*').eq('id', id).single()
    if (!target) return err(res, 'That account was not found', 404)
    // never remove the last full admin
    if ((target.role || 'admin') !== 'fleet_manager') {
      const { data: all } = await supabase.from('admins').select('id,role')
      if ((all || []).filter(a => (a.role || 'admin') !== 'fleet_manager').length <= 1) return err(res, 'This is the only admin account, so it cannot be removed.')
    }
    const { data: owned } = await supabase.from('deals').select('deal_number').eq('assigned_to', id)
    let { error: delErr } = await supabase.from('admins').delete().eq('id', id)
    if (delErr && delErr.code === '23503') {
      // deals assigned to them are in the way: let go of them, then try again
      await supabase.from('deals').update({ assigned_to: null }).eq('assigned_to', id)
      ;({ error: delErr } = await supabase.from('admins').delete().eq('id', id))
    }
    if (delErr) {
      console.error('remove admin failed:', delErr.message)
      // put their deals back exactly as they were, so a failed removal changes nothing
      if ((owned || []).length) await supabase.from('deals').update({ assigned_to: id }).in('deal_number', owned.map(d => d.deal_number))
      return err(res, 'This account is linked to existing records and could not be removed. Nothing was changed.', 409)
    }
    await supabase.from('deals').update({ assigned_to: null }).eq('assigned_to', id)
    await supabase.from('sessions').delete().eq('user_id', id).eq('role', 'admin')
    console.log('admin removed:', { account: id, by: session.user_id })
    return ok(res, { ok: true, name: target.name, unassigned: (owned || []).length })
  }

  return err(res, 'Method not allowed', 405)
}
