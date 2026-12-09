// Review items on draft PR #1672 (7 Dec): keyed credential fingerprint, and a brake on the consent POST.
// Pure functions and source checks only: no database, no provider, no network.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://example.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'ci-placeholder-service-role-key'
const {quoteCredentialFingerprint} = await import('../lib/commerce/parallel-quote-vault.ts')
const {createQuoteGrantLimiter, QUOTE_GRANT_POSTS_PER_WINDOW} = await import('../lib/commerce/parallel-quote-rate-limit.ts')
const {validCredentialVersion} = await import('../lib/commerce/parallel-quote-grant-contract.ts')

const keyA = 'a'.repeat(64), keyB = 'b'.repeat(64)
const token = {accessToken: 'tok-test-1', expiresAt: 1_800_000_000_000, scope: 'catalogue:read'}
const fp = quoteCredentialFingerprint(keyA, '42', 'zepto', token)!
assert.match(fp, /^[a-f0-9]{64}$/)
assert.equal(validCredentialVersion(fp), true, 'still a valid credential version for the grant contract')
assert.equal(quoteCredentialFingerprint(keyA, '42', 'zepto', token), fp, 'stable for the same credential')
assert.notEqual(quoteCredentialFingerprint(keyB, '42', 'zepto', token), fp, 'depends on the server key')
assert.notEqual(quoteCredentialFingerprint(keyA, '42', 'zepto', {...token, accessToken: 'tok-test-2'}), fp, 'a refreshed token is a new generation')
assert.notEqual(quoteCredentialFingerprint(keyA, '43', 'zepto', token), fp, 'owner bound')
assert.notEqual(quoteCredentialFingerprint(keyA, '42', 'instamart', token), fp, 'provider bound')
// The old unkeyed value can no longer be reproduced from the token alone.
const unkeyed = createHash('sha256').update(JSON.stringify(['42', 'zepto', token.accessToken, token.expiresAt, token.scope])).digest('hex')
assert.notEqual(fp, unkeyed)
for (const bad of [undefined, '', 'abc', 'A'.repeat(64), 'a'.repeat(63)]) assert.equal(quoteCredentialFingerprint(bad as any, '42', 'zepto', token), null, 'no usable key: no fingerprint')
const vault = readFileSync(new URL('../lib/commerce/parallel-quote-vault.ts', import.meta.url), 'utf8')
assert.doesNotMatch(vault, /createHash\(/, 'no unkeyed hash of the token remains')
assert.match(vault, /if\(!version\)return null/, 'missing key fails closed')

// Limiter: 10 per minute per owner, per instance.
let now = 1_000_000
const limiter = createQuoteGrantLimiter(undefined, undefined, () => now)
for (let i = 0; i < QUOTE_GRANT_POSTS_PER_WINDOW; i++) assert.equal(limiter.allow('42'), true)
assert.equal(limiter.allow('42'), false, 'the 11th call in a minute is refused')
assert.equal(limiter.allow('43'), true, 'another owner has their own window')
now += 59_999; assert.equal(limiter.allow('42'), false)
now += 2; assert.equal(limiter.allow('42'), true, 'allowed again once the window has moved on')
const many = createQuoteGrantLimiter(1, 60_000, () => now)
for (let i = 0; i < 2500; i++) many.allow('o' + i)
assert.ok(many.size() <= 2000, 'memory is bounded')

const route = readFileSync(new URL('../app/api/commerce/quote-grant-preview/route.ts', import.meta.url), 'utf8')
const order = ['verifySameOrigin(request)', 'quoteGrantPreviewEnabled(process.env,actor.telegramId)', 'quoteGrantLimiter.allow(actor.telegramId)', 'readBody(request)'].map(x => route.indexOf(x))
assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), 'origin, session and allowlist first; the brake before the body is read')
assert.match(route, /status:429/)
console.log('verify-parallel-quote-hardening-dec07: ok')
