// Email-code login (18 Dec): the way into the app that does not depend on WhatsApp.
// Synthetic only: an in-memory table and a stubbed mail call. No database, no email sent.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHmac} from 'node:crypto'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://example.supabase.co'; process.env.SUPABASE_URL ||= 'https://example.supabase.co'; process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
process.env.DASHBOARD_OTP_PEPPER = 'fixture-pepper'; process.env.RESEND_API_KEY = 'fixture'
const {supabaseAdmin} = await import('../lib/supabase-admin.ts')
const O = await import('../lib/dashboard/whatsapp-otp')

const db: any = {challenges: [] as any[], users: [] as any[], fail: '' as string}
function table(name: string) {
  const q: any = {filters: [] as any[], op: 'select', row: null as any}
  const run = () => {
    if (db.fail === name + ':' + q.op) return {data: null, error: {message: 'down'}}
    if (name === 'dashboard_otp_challenges') {
      if (q.op === 'insert') { db.challenges.push({...q.row, created_at: new Date().toISOString(), attempts: 0, consumed_at: null}); return {data: null, error: null} }
      let rows = db.challenges.filter((r: any) => q.filters.every((f: any) => f.k === 'gte' ? r[f.c] >= f.v : f.k === 'is' ? r[f.c] === f.v : r[f.c] === f.v))
      if (q.op === 'update') { rows.forEach((r: any) => Object.assign(r, q.row)); return {data: rows[0] ? {...rows[0]} : null, error: null} }
      return {data: q.single ? rows[0] ?? null : rows.slice().reverse(), error: null}
    }
    // users: ilike is modelled as a loose match so the code's own exact comparison is what decides.
    const like = q.filters.find((f: any) => f.k === 'ilike')
    const rows = db.users.filter((u: any) => String(u[like.c] || '').toLowerCase().includes(String(like.v).replace(/\\/g, '').toLowerCase().slice(0, 6)) && q.filters.filter((f: any) => f.k === 'eq').every((f: any) => u[f.c] === f.v))
    return {data: rows, error: null}
  }
  for (const m of ['select', 'order', 'limit']) q[m] = () => q
  q.insert = (row: any) => { q.op = 'insert'; q.row = row; return q }
  q.update = (row: any) => { q.op = 'update'; q.row = row; return q }
  q.eq = (c: string, v: any) => { q.filters.push({k: 'eq', c, v}); return q }
  q.gte = (c: string, v: any) => { q.filters.push({k: 'gte', c, v}); return q }
  q.is = (c: string, v: any) => { q.filters.push({k: 'is', c, v}); return q }
  q.ilike = (c: string, v: any) => { q.filters.push({k: 'ilike', c, v}); return q }
  q.maybeSingle = () => { q.single = true; return Promise.resolve(run()) }
  q.then = (ok: any, bad: any) => Promise.resolve(run()).then(ok, bad)
  return q
}
;(supabaseAdmin as any).from = table
const mails: any[] = []; let mailStatus = 200
;(globalThis as any).fetch = async (url: any, init: any) => { assert.equal(String(url), 'https://api.resend.com/emails'); mails.push(JSON.parse(init.body)); return new Response(JSON.stringify(mailStatus === 200 ? {id: 'm1'} : {message: 'no'}), {status: mailStatus}) }
const reset = () => { db.challenges.length = 0; db.users.length = 0; mails.length = 0; db.fail = ''; mailStatus = 200 }
const codeIn = (m: any) => String(m.subject).slice(0, 6)

// Address shape.
assert.equal(O.normalizeLoginEmail('  Divya.Urs+ag@Example.CO.in '), 'divya.urs+ag@example.co.in')
for (const bad of ['', 'divya', 'divya@', '@x.com', 'a b@x.com', 'a@x', 'a*@x.com', 'a@x.com\nbcc:z@y.com', 'x'.repeat(250) + '@x.com']) assert.equal(O.normalizeLoginEmail(bad), null, bad)
assert.deepEqual(await O.issueDashboardEmailOtp('not-an-email', 'ip'), {ok: false, reason: 'invalid'})

// A known address: one challenge row, one email, and the code in the email opens that account once.
reset(); db.users.push({telegram_id: -2251799813685249, email: 'Divya@Example.com', access_status: 'active'})
{ const r: any = await O.issueDashboardEmailOtp('divya@example.com', 'iphash'); assert.equal(r.ok, true); assert.equal(r.retryAfterSeconds, 30)
  assert.equal(mails.length, 1); assert.deepEqual(mails[0].to, ['divya@example.com']); assert.match(mails[0].subject, /^\d{6} is your AskGogo login code$/)
  const row = db.challenges[0]; assert.equal(row.telegram_id, '-2251799813685249'); assert.equal(row.request_ip_hash, 'iphash')
  // The address is not stored: only a keyed hash in the identifier column, and only the code's hash.
  assert.equal(row.whatsapp_id, 'email:' + createHmac('sha256', 'fixture-pepper').update('login-email:divya@example.com').digest('hex').slice(0, 40))
  assert.ok(!JSON.stringify(row).includes('divya@')); assert.ok(!JSON.stringify(row).includes(codeIn(mails[0])))
  assert.deepEqual(await O.verifyDashboardOtp(r.challengeId, '000000' === codeIn(mails[0]) ? '111111' : '000000'), {ok: false, reason: 'invalid'})
  assert.deepEqual(await O.verifyDashboardOtp(r.challengeId, codeIn(mails[0])), {ok: true, telegramId: '-2251799813685249'})
  assert.deepEqual(await O.verifyDashboardOtp(r.challengeId, codeIn(mails[0])), {ok: false, reason: 'invalid'})
  // A second request inside the cooldown is refused and sends nothing.
  const again: any = await O.issueDashboardEmailOtp('DIVYA@example.com', 'iphash'); assert.equal(again.ok, false); assert.equal(again.reason, 'throttled'); assert.equal(mails.length, 1) }

// Unknown address: same success shape, a challenge with no owner, no email, and no code can ever verify it.
reset()
{ const r: any = await O.issueDashboardEmailOtp('nobody@example.com', 'ip'); assert.deepEqual(Object.keys(r).sort(), ['challengeId', 'ok', 'retryAfterSeconds']); assert.equal(r.ok, true)
  assert.equal(mails.length, 0); assert.equal(db.challenges[0].telegram_id, null)
  for (let i = 0; i < 3; i++) assert.equal((await O.verifyDashboardOtp(r.challengeId, String(100000 + i)) as any).ok, false) }

// A look-alike that the database pattern returns is not a match; two accounts sharing an address get nothing; blocked gets nothing.
reset(); db.users.push({telegram_id: 7, email: 'divya@example.community', access_status: 'active'})
{ await O.issueDashboardEmailOtp('divya@example.com', 'ip'); assert.equal(mails.length, 0); assert.equal(db.challenges[0].telegram_id, null) }
reset(); db.users.push({telegram_id: 7, email: 'divya@example.com'}, {telegram_id: 8, email: 'divya@example.com'})
{ const r: any = await O.issueDashboardEmailOtp('divya@example.com', 'ip'); assert.equal(r.ok, true); assert.equal(mails.length, 0); assert.equal(db.challenges[0].telegram_id, null) }
reset(); db.users.push({telegram_id: 7, email: 'divya@example.com', access_status: 'blocked'})
{ const r: any = await O.issueDashboardEmailOtp('divya@example.com', 'ip'); assert.equal(r.ok, true); assert.equal(mails.length, 0) }
// The connected Gmail address works too, but only while Gmail is connected; the same person under both columns is one account.
reset(); db.users.push({telegram_id: 9, gmail_email: 'nithin@gmail.com', gmail_connected: true, email: 'nithin@gmail.com'})
{ await O.issueDashboardEmailOtp('nithin@gmail.com', 'ip'); assert.equal(mails.length, 1); assert.equal(db.challenges[0].telegram_id, '9') }
reset(); db.users.push({telegram_id: 9, gmail_email: 'nithin@gmail.com', gmail_connected: false})
{ await O.issueDashboardEmailOtp('nithin@gmail.com', 'ip'); assert.equal(mails.length, 0) }

// Failures are errors, never a silent success: mail refused, table down, pepper missing.
reset(); db.users.push({telegram_id: 7, email: 'divya@example.com'}); mailStatus = 422
assert.deepEqual(await O.issueDashboardEmailOtp('divya@example.com', 'ip'), {ok: false, reason: 'error'})
reset(); db.fail = 'dashboard_otp_challenges:insert'; assert.deepEqual(await O.issueDashboardEmailOtp('divya@example.com', 'ip'), {ok: false, reason: 'error'})
reset(); db.fail = 'dashboard_otp_challenges:select'; assert.deepEqual(await O.issueDashboardEmailOtp('divya@example.com', 'ip'), {ok: false, reason: 'error'})
reset(); delete process.env.DASHBOARD_OTP_PEPPER; assert.deepEqual(await O.issueDashboardEmailOtp('divya@example.com', 'ip'), {ok: false, reason: 'misconfigured'}); process.env.DASHBOARD_OTP_PEPPER = 'fixture-pepper'
// Five an hour.
reset(); for (let i = 0; i < 5; i++) db.challenges.push({whatsapp_id: O.loginEmailKey('divya@example.com'), created_at: new Date(Date.now() - (10 + i) * 60_000).toISOString()})
assert.deepEqual(await O.issueDashboardEmailOtp('divya@example.com', 'ip'), {ok: false, reason: 'throttled', retryAfterSeconds: 3600})

// Wiring: one request route, one verify route; the screen offers both ways.
const route = readFileSync(new URL('../app/api/dashboard/otp/request/route.ts', import.meta.url), 'utf8')
assert.ok(route.includes("const byEmail = phone.includes('@')")); assert.ok(route.indexOf('verifySameOrigin(request)') < route.indexOf('issueDashboardEmailOtp(phone, ipHash)'))
const page = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8')
for (const must of ['Get the code by email instead', 'Send code by email', 'Use my WhatsApp number instead', 'body: JSON.stringify({ phone: sentTo })', 'autoComplete="email"']) assert.ok(page.includes(must), must)
console.log('email login: ok')
