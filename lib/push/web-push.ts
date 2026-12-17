// Push notifications for the AskGogo app (18 Dec 2026).
//
// Why: reminders, alerts and approvals reached people only through WhatsApp. With WhatsApp closing to assistants,
// the installed app has to be able to ring the phone itself.
//
// How: the standard Web Push protocol, signed with this server's own key pair (VAPID). The push carries NO content.
// It only wakes the app, which then fetches what to show over the person's signed-in session. So a reminder's text
// never passes through Google's or Apple's push service, and this file needs no payload encryption or new library.
//
// Off until GOGO_PUSH_PUBLIC_KEY and GOGO_PUSH_PRIVATE_KEY are set and the two tables exist.
import { createHash, createPrivateKey, sign as signRaw } from 'node:crypto'

const ID = /^-?[1-9][0-9]{0,19}$/
// A subscription's address is given by the browser. Only the real push services are accepted, so a signed-in
// person cannot make this server call an address of their choosing.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/, /^web\.push\.apple\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/]
export function pushEndpointAllowed(endpoint: string): boolean {
  try {
    const u = new URL(String(endpoint || ''))
    return u.protocol === 'https:' && !u.username && !u.password && String(endpoint).length <= 1000 && PUSH_HOSTS.some(h => h.test(u.hostname))
  } catch { return false }
}

export type PushKeys = { publicKey: string; privateKey: string; subject: string }
export function pushKeys(env: Record<string, string | undefined> = process.env): PushKeys | null {
  const publicKey = String(env.GOGO_PUSH_PUBLIC_KEY || '').trim(), privateKey = String(env.GOGO_PUSH_PRIVATE_KEY || '').trim()
  if (!/^[A-Za-z0-9_-]{86,88}$/.test(publicKey) || !/^[A-Za-z0-9_-]{42,44}$/.test(privateKey)) return null
  const pub = Buffer.from(publicKey, 'base64url')
  if (pub.length !== 65 || pub[0] !== 4 || Buffer.from(privateKey, 'base64url').length !== 32) return null
  const subject = String(env.GOGO_PUSH_SUBJECT || 'mailto:gogo@askgogo.in').trim()
  return { publicKey, privateKey, subject: /^(mailto:|https:\/\/)/.test(subject) ? subject : 'mailto:gogo@askgogo.in' }
}

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64url')
/** The signed header a push service asks for: proof that this server is the one the person subscribed to. */
export function vapidAuthorization(endpoint: string, keys: PushKeys, nowMs = Date.now()): string {
  const pub = Buffer.from(keys.publicKey, 'base64url')
  const key = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33, 65)) } })
  const unsigned = `${b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: keys.subject }))}`
  const signature = signRaw('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${unsigned}.${b64(signature)}, k=${keys.publicKey}`
}

export type PushStore = {
  saveSubscription(row: { hash: string; owner: string; endpoint: string }): Promise<void>
  subscriptions(owner: string): Promise<Array<{ hash: string; endpoint: string }>>
  dropSubscription(hash: string): Promise<void>
  markOk(hash: string, at: string): Promise<void>
  addMessage(row: { owner: string; title: string; body: string; url: string }): Promise<void>
  /** Marks the oldest unshown messages shown and returns them. */
  takeMessages(owner: string, at: string): Promise<Array<{ title: string; body: string; url: string }>>
}
export const supabasePushStore: PushStore = {
  async saveSubscription(row) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const { error } = await supabaseAdmin.from('push_subscriptions').upsert({ endpoint_hash: row.hash, owner_id: row.owner, endpoint: row.endpoint }, { onConflict: 'endpoint_hash' })
    if (error) throw new Error('push_subscription_save_failed')
  },
  async subscriptions(owner) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const { data, error } = await supabaseAdmin.from('push_subscriptions').select('endpoint_hash, endpoint').eq('owner_id', owner).order('created_at', { ascending: false }).limit(8)
    if (error) throw new Error('push_subscription_read_failed')
    return (data || []).map((r: any) => ({ hash: String(r.endpoint_hash), endpoint: String(r.endpoint) }))
  },
  async dropSubscription(hash) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    await supabaseAdmin.from('push_subscriptions').delete().eq('endpoint_hash', hash)
  },
  async markOk(hash, at) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    await supabaseAdmin.from('push_subscriptions').update({ last_ok_at: at }).eq('endpoint_hash', hash)
  },
  async addMessage(row) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const { error } = await supabaseAdmin.from('push_messages').insert({ owner_id: row.owner, title: row.title, body: row.body, url: row.url })
    if (error) throw new Error('push_message_save_failed')
  },
  async takeMessages(owner, at) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const since = new Date(Date.parse(at) - 24 * 3600_000).toISOString()
    const { data: pending, error } = await supabaseAdmin.from('push_messages').select('id').eq('owner_id', owner).is('shown_at', null).gte('created_at', since).order('created_at', { ascending: true }).limit(5)
    if (error) throw new Error('push_message_read_failed')
    const ids = (pending || []).map((r: any) => r.id)
    if (!ids.length) return []
    const { data, error: takeError } = await supabaseAdmin.from('push_messages').update({ shown_at: at }).in('id', ids).eq('owner_id', owner).is('shown_at', null).select('title, body, url, created_at')
    if (takeError) throw new Error('push_message_read_failed')
    return (data || []).sort((x: any, y: any) => String(x.created_at).localeCompare(String(y.created_at))).map((r: any) => ({ title: String(r.title), body: String(r.body), url: String(r.url) }))
  },
}

const hashOf = (endpoint: string) => createHash('sha256').update(endpoint, 'utf8').digest('hex')
const one = (s: unknown, max: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

export async function savePushSubscription(owner: string | number, endpoint: string, deps: { store?: PushStore; env?: Record<string, string | undefined> } = {}): Promise<'saved' | 'off' | 'invalid'> {
  if (!pushKeys(deps.env)) return 'off'
  const id = String(owner)
  if (!ID.test(id) || !pushEndpointAllowed(endpoint)) return 'invalid'
  await (deps.store || supabasePushStore).saveSubscription({ hash: hashOf(endpoint), owner: id, endpoint })
  return 'saved'
}

export async function takePushMessages(owner: string | number, deps: { store?: PushStore; now?: number } = {}) {
  const id = String(owner)
  if (!ID.test(id)) return []
  return (deps.store || supabasePushStore).takeMessages(id, new Date(deps.now ?? Date.now()).toISOString())
}

/**
 * Rings every device this person switched notifications on for. Returns how many push services accepted it.
 * 0 means nobody was reached (not set up, no device, or every device refused): the caller must not treat that as sent.
 */
export async function notifyOwner(owner: string | number, message: { title?: string; body: string; url?: string }, deps: { store?: PushStore; env?: Record<string, string | undefined>; fetch?: typeof fetch; now?: number } = {}): Promise<number> {
  const keys = pushKeys(deps.env), id = String(owner), body = one(message.body, 400)
  if (!keys || !ID.test(id) || !body) return 0
  const store = deps.store || supabasePushStore, now = deps.now ?? Date.now()
  const devices = (await store.subscriptions(id)).filter(d => pushEndpointAllowed(d.endpoint))
  if (!devices.length) return 0
  const url = /^\/dashboard[A-Za-z0-9/_?=&-]*$/.test(String(message.url || '')) ? String(message.url).slice(0, 200) : '/dashboard/chat'
  await store.addMessage({ owner: id, title: one(message.title, 80) || 'AskGogo', body, url })
  const call = deps.fetch || fetch
  const results = await Promise.all(devices.map(async d => {
    try {
      const res = await call(d.endpoint, { method: 'POST', headers: { Authorization: vapidAuthorization(d.endpoint, keys, now), TTL: '86400', Urgency: 'high', 'Content-Length': '0' }, signal: AbortSignal.timeout(8000) })
      // Gone for good: the person removed the app or switched notifications off.
      if (res.status === 404 || res.status === 410) { await store.dropSubscription(d.hash).catch(() => {}); return false }
      if (res.status >= 200 && res.status < 300) { await store.markOk(d.hash, new Date(now).toISOString()).catch(() => {}); return true }
      return false
    } catch { return false }
  }))
  const reached = results.filter(Boolean).length
  console.log('PUSH_SENT:', JSON.stringify({ devices: devices.length, reached }))
  return reached
}
