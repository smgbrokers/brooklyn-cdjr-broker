import crypto from 'node:crypto'
import supabase from './_db.js'
import { notifyStaff } from './_notify.js'

// Signup requests from the website live in one small file in the private bucket.
const BUCKET = 'deal-docs'
const PATH = 'system/signup-requests.json'

export async function readSignups() {
  try {
    const { data, error } = await supabase.storage.from(BUCKET).download(PATH)
    if (error || !data) return { requests: [] }
    const j = JSON.parse(await data.text())
    return { requests: Array.isArray(j.requests) ? j.requests : [] }
  } catch (e) { return { requests: [] } }
}
export async function writeSignups(store) {
  await supabase.storage.createBucket(BUCKET, { public: false })
  const { error } = await supabase.storage.from(BUCKET).upload(PATH, Buffer.from(JSON.stringify(store)), { contentType: 'application/json', upsert: true })
  if (error) throw new Error(error.message)
}
export const newSignupId = () => 'SU-' + crypto.randomBytes(3).toString('hex')
// Who is asking, without keeping their address: a short one-way fingerprint of the IP
export function ipHash(req) {
  const h = (req && req.headers) || {}
  const raw = String(h['x-forwarded-for'] || h['x-real-ip'] || '').split(',')[0].trim() || 'unknown'
  return crypto.createHash('sha256').update(raw + '|brooklyn-signup').digest('hex').slice(0, 16)
}
// Everything waiting stays; handled ones are kept for a while, then dropped
export function trimRequests(list) {
  const pending = list.filter(r => r.status === 'pending')
  const rest = list.filter(r => r.status !== 'pending').slice(0, 150)
  return [...pending, ...rest].sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
}
// Tell every admin (not the fleet managers, who cannot add brokers). Falls back to an older notification type if the database does not know the new one.
export async function notifyAdminsOfSignup(r) {
  try {
    const { data: admins } = await supabase.from('admins').select('id,role')
    const title = 'New broker signup: ' + r.company
    const body = r.first_name + ' ' + r.last_name + ' · ' + (r.phone || r.cell) + ' · tap to add as a broker'
    for (const a of (admins || []).filter(x => x.role !== 'fleet_manager')) {
      const sent = await notifyStaff({ type: 'signup_request', dealNumber: r.id, title, body, onlyAdminId: a.id })
      if (!sent) await notifyStaff({ type: 'new_request', dealNumber: r.id, title, body, onlyAdminId: a.id })
    }
  } catch (e) { console.error('signup notify error:', e.message) }
}
