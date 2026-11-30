import supabase from './_db.js'

// DMS Deal #s: one small file in private storage, keyed by our deal number.
// (No database change is needed. A read problem stops here and never overwrites what is saved.)
const BUCKET = 'deal-docs'
const PATH = 'system/dms-numbers.json'
let cache = null
let chain = Promise.resolve()

export class DmsError extends Error { constructor(msg, status) { super(msg); this.status = status || 400 } }
export function _resetDms() { cache = null; chain = Promise.resolve() }

// whatever was typed, tidied: no leading # and no stray spaces
export const cleanDms = v => String(v === null || v === undefined ? '' : v).trim().replace(/^#+/, '').trim()
export function checkDms(v) {
  const s = cleanDms(v)
  if (!s) return { error: 'Enter the DMS Deal #.' }
  if (s.length < 2 || s.length > 30 || !/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(s)) return { error: 'The DMS Deal # should be 2 to 30 letters, numbers or dashes, with no spaces.' }
  return { value: s }
}

async function read(fresh) {
  if (!fresh && cache && Date.now() - cache.at < 4000) return cache.val
  const { data, error } = await supabase.storage.from(BUCKET).download(PATH)
  let val = { items: {} }
  if (error || !data) {
    if (error && !/not found|does not exist|no such/i.test(String(error.message || ''))) throw new Error('could not read the DMS numbers: ' + error.message)
  } else {
    try { val = JSON.parse(await data.text()) } catch (e) { throw new Error('could not parse the DMS numbers') }
    if (!val || typeof val.items !== 'object' || !val.items) throw new Error('the DMS numbers file is not in the expected shape')
  }
  cache = { at: Date.now(), val }
  return val
}

export async function getDmsMap(fresh) {
  const { items } = await read(fresh)
  const out = {}
  for (const k of Object.keys(items)) out[k] = items[k].v
  return out
}
export async function getDms(dealNumber, fresh) {
  const { items } = await read(fresh)
  return (items[dealNumber] && items[dealNumber].v) || ''
}

// value '' removes the number. A number can only be on one deal.
export function saveDms(dealNumber, value, by) {
  const run = async () => {
    const cur = await read(true)
    const items = { ...cur.items }
    if (!value) delete items[dealNumber]
    else {
      const low = value.toLowerCase()
      const other = Object.keys(items).find(k => k !== dealNumber && String(items[k].v).toLowerCase() === low)
      if (other) throw new DmsError('DMS Deal # ' + value + ' is already on deal #' + other + '. Each deal needs its own number.', 409)
      items[dealNumber] = { v: value, by: by || '', at: new Date().toISOString() }
    }
    const next = { items }
    await supabase.storage.createBucket(BUCKET, { public: false })
    const { error } = await supabase.storage.from(BUCKET).upload(PATH, Buffer.from(JSON.stringify(next)), { contentType: 'application/json', upsert: true })
    if (error) throw new Error('could not save the DMS number: ' + error.message)
    cache = { at: Date.now(), val: next }
    return value
  }
  const p = chain.then(run)
  chain = p.catch(() => {})
  return p
}
