// Push notifications for the app (18 Dec). Synthetic only: a generated key pair, an in-memory store, a stubbed push service.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {generateKeyPairSync, createPublicKey, verify} from 'node:crypto'
const P = await import('../lib/push/web-push')

const pair = generateKeyPairSync('ec', {namedCurve: 'P-256'})
const jwk: any = pair.privateKey.export({format: 'jwk'})
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url')
const ENV = {GOGO_PUSH_PUBLIC_KEY: publicKey, GOGO_PUSH_PRIVATE_KEY: jwk.d}
const FCM = 'https://fcm.googleapis.com/fcm/send/abc123', APPLE = 'https://web.push.apple.com/QGx', OWNER = '-2251799813685249'

// Keys: off unless both halves are present and the right size.
assert.equal(P.pushKeys({}), null); assert.equal(P.pushKeys({GOGO_PUSH_PUBLIC_KEY: publicKey}), null); assert.equal(P.pushKeys({GOGO_PUSH_PUBLIC_KEY: 'short', GOGO_PUSH_PRIVATE_KEY: jwk.d}), null)
assert.equal(P.pushKeys(ENV)!.subject, 'mailto:gogo@askgogo.in'); assert.equal(P.pushKeys({...ENV, GOGO_PUSH_SUBJECT: 'javascript:x'})!.subject, 'mailto:gogo@askgogo.in')
// Only real push services, over https, with no embedded login.
for (const ok of [FCM, APPLE, 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://db5p.notify.windows.com/w/?token=x']) assert.equal(P.pushEndpointAllowed(ok), true, ok)
for (const bad of ['', 'http://fcm.googleapis.com/x', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.example/x', 'https://user:pw@fcm.googleapis.com/x', 'https://169.254.169.254/latest', 'https://app.askgogo.in/api/cron/reminders', 'https://fcm.googleapis.com/' + 'x'.repeat(1000)]) assert.equal(P.pushEndpointAllowed(bad), false, bad)

// The signed header verifies against the public key, names the push service as audience, and expires within a day.
{ const header = P.vapidAuthorization(FCM, P.pushKeys(ENV)!, Date.parse('2026-12-18T00:00:00Z'))
  const m = header.match(/^vapid t=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+), k=(.+)$/); assert.ok(m); assert.equal(m![4], publicKey)
  const claims = JSON.parse(Buffer.from(m![2], 'base64url').toString()); assert.equal(claims.aud, 'https://fcm.googleapis.com'); assert.equal(claims.sub, 'mailto:gogo@askgogo.in')
  assert.equal(claims.exp, Date.parse('2026-12-18T12:00:00Z') / 1000)
  assert.deepEqual(JSON.parse(Buffer.from(m![1], 'base64url').toString()), {typ: 'JWT', alg: 'ES256'})
  assert.equal(verify('sha256', Buffer.from(`${m![1]}.${m![2]}`), {key: createPublicKey(pair.privateKey), dsaEncoding: 'ieee-p1363'}, Buffer.from(m![3], 'base64url')), true) }

function mem() {
  const subs: any[] = [], msgs: any[] = [], ok: string[] = []
  const store: any = {
    saveSubscription: async (r: any) => { const i = subs.findIndex(s => s.hash === r.hash); if (i >= 0) subs[i] = r; else subs.push(r) },
    subscriptions: async (owner: string) => subs.filter(s => s.owner === owner).map(s => ({hash: s.hash, endpoint: s.endpoint})),
    dropSubscription: async (hash: string) => { const i = subs.findIndex(s => s.hash === hash); if (i >= 0) subs.splice(i, 1) },
    markOk: async (hash: string) => { ok.push(hash) },
    addMessage: async (r: any) => { msgs.push({...r, shown: false}) },
    takeMessages: async (owner: string) => { const out = msgs.filter(m => m.owner === owner && !m.shown).slice(0, 5); out.forEach(m => { m.shown = true }); return out.map(({title, body, url}: any) => ({title, body, url})) },
  }
  return {store, subs, msgs, ok}
}
// Subscribing: only with push set up, an exact owner and an allowed address; the same device twice is one row.
{ const w = mem(); assert.equal(await P.savePushSubscription(OWNER, FCM, {store: w.store, env: {}}), 'off'); assert.equal(await P.savePushSubscription(OWNER, 'https://evil.example/x', {store: w.store, env: ENV}), 'invalid'); assert.equal(await P.savePushSubscription('007', FCM, {store: w.store, env: ENV}), 'invalid'); assert.equal(w.subs.length, 0)
  assert.equal(await P.savePushSubscription(OWNER, FCM, {store: w.store, env: ENV}), 'saved'); assert.equal(await P.savePushSubscription(OWNER, FCM, {store: w.store, env: ENV}), 'saved'); assert.equal(w.subs.length, 1); assert.match(w.subs[0].hash, /^[0-9a-f]{64}$/) }

// Ringing: every device is called with an empty, signed request; the text waits on the server for the signed-in app.
{ const w = mem(); await P.savePushSubscription(OWNER, FCM, {store: w.store, env: ENV}); await P.savePushSubscription(OWNER, APPLE, {store: w.store, env: ENV}); await P.savePushSubscription('42', 'https://fcm.googleapis.com/fcm/send/other', {store: w.store, env: ENV})
  const calls: any[] = []
  const reached = await P.notifyOwner(OWNER, {body: '  ⏰ Reminder:\n call Nithin  ', url: 'https://evil.example'}, {store: w.store, env: ENV, fetch: (async (url: any, init: any) => { calls.push({url: String(url), init}); return new Response(null, {status: 201}) }) as any})
  assert.equal(reached, 2); assert.deepEqual(calls.map(c => c.url).sort(), [FCM, APPLE].sort())
  for (const c of calls) { assert.equal(c.init.method, 'POST'); assert.equal(c.init.body, undefined); assert.match(c.init.headers.Authorization, /^vapid t=/); assert.equal(c.init.headers.TTL, '86400') }
  assert.deepEqual(w.msgs.map(({owner, title, body, url}: any) => ({owner, title, body, url})), [{owner: OWNER, title: 'AskGogo', body: '⏰ Reminder: call Nithin', url: '/dashboard/chat'}])
  // The app fetches it once; another person's session gets nothing.
  assert.deepEqual(await P.takePushMessages('42', {store: w.store}), []); assert.deepEqual(await P.takePushMessages(OWNER, {store: w.store}), [{title: 'AskGogo', body: '⏰ Reminder: call Nithin', url: '/dashboard/chat'}]); assert.deepEqual(await P.takePushMessages(OWNER, {store: w.store}), []) }
// A device that is gone is forgotten; a refusing or unreachable service counts as not reached; no device means 0 and no stored message.
{ const w = mem(); await P.savePushSubscription(OWNER, FCM, {store: w.store, env: ENV}); await P.savePushSubscription(OWNER, APPLE, {store: w.store, env: ENV})
  const reached = await P.notifyOwner(OWNER, {body: 'x'}, {store: w.store, env: ENV, fetch: (async (url: any) => String(url) === FCM ? new Response(null, {status: 410}) : (() => { throw new Error('net') })()) as any})
  assert.equal(reached, 0); assert.deepEqual(w.subs.map(s => s.endpoint), [APPLE]) }
{ const w = mem(); assert.equal(await P.notifyOwner(OWNER, {body: 'x'}, {store: w.store, env: ENV, fetch: (async () => new Response(null, {status: 201})) as any}), 0); assert.equal(w.msgs.length, 0) }
{ const w = mem(); await P.savePushSubscription(OWNER, FCM, {store: w.store, env: ENV}); assert.equal(await P.notifyOwner(OWNER, {body: 'x'}, {store: w.store, env: {}, fetch: (async () => new Response(null, {status: 201})) as any}), 0); assert.equal(await P.notifyOwner(OWNER, {body: '   '}, {store: w.store, env: ENV}), 0) }

// Wiring: both routes need the signed-in session; subscribing also needs same-origin; the worker caches nothing and
// only opens AskGogo's own pages.
const sub = readFileSync(new URL('../app/api/dashboard/push/subscribe/route.ts', import.meta.url), 'utf8'), pend = readFileSync(new URL('../app/api/dashboard/push/pending/route.ts', import.meta.url), 'utf8')
assert.ok(sub.indexOf('verifySameOrigin(request)') < sub.indexOf('savePushSubscription(session.telegramId, endpoint)')); assert.ok(sub.includes("if (!session) return NextResponse.json({ ok: false }, { status: 401"))
assert.ok(pend.indexOf('if (!session)') < pend.indexOf('takePushMessages(session.telegramId)'))
const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
assert.ok(!/caches\.|importScripts|addEventListener\('fetch'/.test(sw)); assert.ok(sw.includes("m.url.indexOf('/dashboard') === 0")); assert.ok(sw.includes("fetch('/api/dashboard/push/pending'"))
const sql = readFileSync(new URL('../supabase/migrations/20261218100000_push_notifications.sql', import.meta.url), 'utf8')
assert.ok(/enable row level security/.test(sql) && /revoke all on public\.push_subscriptions, public\.push_messages from public, anon, authenticated/.test(sql))
console.log('push notifications: ok')
