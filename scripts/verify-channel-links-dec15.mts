// Channel links (15 Dec): one AskGogo account from Telegram as well as WhatsApp.
// Synthetic only: an in-memory store. No database, no Telegram call, no message sent.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
const L = await import('../lib/channels/links')

function mem() {
  const codes = new Map<string, any>(), links = new Map<string, string>(), users = new Map<string, any>()
  const store: any = {
    saveCode: async (r: any) => { codes.set(r.hash, {...r, used: false}) },
    takeCode: async (hash: string, channel: string, nowIso: string) => { const c = codes.get(hash); if (!c || c.used || c.channel !== channel || !(c.expiresAt > nowIso)) return null; c.used = true; return c.owner },
    addLink: async (ch: string, ext: string, owner: string) => { const k = ch + ':' + ext; if (links.has(k)) return 'exists'; links.set(k, owner); return 'ok' },
    readLink: async (ch: string, ext: string) => links.get(ch + ':' + ext) ?? null,
    dropLinks: async (ch: string, owner: string) => { let n = 0; for (const [k, v] of [...links]) if (k.startsWith(ch + ':') && v === owner) { links.delete(k); n++ } return n },
    ownerChats: async (ch: string, owner: string) => [...links].filter(([k, v]) => k.startsWith(ch + ':') && v === owner).map(([k]) => k.split(':')[1]),
    userRow: async (id: string) => users.get(id) ?? null,
  }
  return {store, codes, links, users}
}
const ENV = {TELEGRAM_BOT_USERNAME: '@AskGogoBot'}, T0 = Date.parse('2026-12-15T08:00:00Z')
const OWNER = '-2251799813685249', CHAT = '5551234567'

// What counts as asking. Whole messages only: a sentence that merely mentions Telegram is ordinary chat.
for (const t of ['link telegram', 'Connect Telegram.', 'move me to telegram', 'switch to Telegram please', 'use telegram', 'telegram link', 'set up telegram']) assert.equal(L.telegramLinkAsk(t), 'link', t)
for (const t of ['unlink telegram', 'Disconnect my Telegram', 'stop telegram']) assert.equal(L.telegramLinkAsk(t), 'unlink', t)
for (const t of ['', 'is telegram safe?', 'remind me to link telegram tomorrow', 'send Nithin the telegram link for the group', 'link', 'telegram', 'link telegram ' + 'x'.repeat(60)]) assert.equal(L.telegramLinkAsk(t), null, t)

// Off until the bot name is set, and only for an exact owner number.
assert.equal(L.telegramBotName({}), ''); assert.equal(L.telegramBotName({TELEGRAM_BOT_USERNAME: 'bad name'}), ''); assert.equal(L.telegramBotName(ENV), 'AskGogoBot')
{ const w = mem(); assert.equal(await L.issueTelegramLink(OWNER, {store: w.store, env: {}}), null); assert.equal(await L.issueTelegramLink('007', {store: w.store, env: ENV}), null); assert.equal(w.codes.size, 0) }

// A link: t.me deep link, the code itself is never stored (only its hash), expires in 15 minutes.
{ const w = mem(); const url = String(await L.issueTelegramLink(OWNER, {store: w.store, env: ENV, now: T0}))
  const m = url.match(/^https:\/\/t\.me\/AskGogoBot\?start=([A-Za-z0-9_-]{32})$/); assert.ok(m, url)
  const [row] = [...w.codes.values()]; assert.equal(row.hash, createHash('sha256').update(m![1]).digest('hex')); assert.ok(!JSON.stringify(row).includes(m![1]))
  assert.equal(row.owner, OWNER); assert.equal(row.expiresAt, new Date(T0 + 15 * 60_000).toISOString())
  assert.equal(L.telegramStartCode('/start ' + m![1]), m![1]); assert.equal(L.telegramStartCode('/start@AskGogoBot ' + m![1]), m![1])
  for (const t of ['/start', '/start short', 'start ' + m![1], '/start ' + m![1] + ' extra', 'hello /start ' + m![1]]) assert.equal(L.telegramStartCode(t), null, t)
  assert.ok(L.telegramLinkReply(url).includes(url)); assert.ok(/once/.test(L.telegramLinkReply(url)) && /15 minutes/.test(L.telegramLinkReply(url)))

  // Redeemed once by the chat that opens it; that chat now speaks for the owner.
  assert.deepEqual(await L.telegramOwnerFor(CHAT, {store: w.store}), {kind: 'own', id: CHAT})
  assert.deepEqual(await L.redeemTelegramLink(m![1], CHAT, {store: w.store, now: T0 + 60_000}), {ok: true, text: L.TELEGRAM_LINKED})
  assert.deepEqual(await L.telegramOwnerFor(CHAT, {store: w.store}), {kind: 'linked', id: OWNER})
  // The same code never works again, for this chat or another one.
  assert.deepEqual(await L.redeemTelegramLink(m![1], CHAT, {store: w.store, now: T0 + 61_000}), {ok: false, text: L.TELEGRAM_LINK_STALE})
  assert.deepEqual(await L.redeemTelegramLink(m![1], '777000111', {store: w.store, now: T0 + 62_000}), {ok: false, text: L.TELEGRAM_LINK_STALE})
  assert.deepEqual(await L.telegramOwnerFor('777000111', {store: w.store}), {kind: 'own', id: '777000111'})
  // A second link for the same owner and chat is harmless; a chat linked to someone else is refused and stays theirs.
  const again = String(await L.issueTelegramLink(OWNER, {store: w.store, env: ENV, now: T0})).split('start=')[1]
  assert.equal((await L.redeemTelegramLink(again, CHAT, {store: w.store, now: T0 + 1000})).ok, true)
  const other = String(await L.issueTelegramLink('-2251799813685999', {store: w.store, env: ENV, now: T0})).split('start=')[1]
  assert.deepEqual(await L.redeemTelegramLink(other, CHAT, {store: w.store, now: T0 + 1000}), {ok: false, text: L.TELEGRAM_LINK_OTHER})
  assert.deepEqual(await L.telegramOwnerFor(CHAT, {store: w.store}), {kind: 'linked', id: OWNER})
  // Unlink removes it; the chat is its own account again.
  assert.equal(await L.unlinkTelegram(OWNER, {store: w.store}), L.TELEGRAM_UNLINKED); assert.equal(await L.unlinkTelegram(OWNER, {store: w.store}), L.TELEGRAM_NOT_LINKED)
  assert.deepEqual(await L.telegramOwnerFor(CHAT, {store: w.store}), {kind: 'own', id: CHAT}) }

// Expired, unknown and malformed codes link nothing.
{ const w = mem(); const code = String(await L.issueTelegramLink(OWNER, {store: w.store, env: ENV, now: T0})).split('start=')[1]
  assert.equal((await L.redeemTelegramLink(code, CHAT, {store: w.store, now: T0 + 15 * 60_000})).ok, false)
  assert.equal((await L.redeemTelegramLink('A'.repeat(32), CHAT, {store: w.store, now: T0})).ok, false)
  assert.equal((await L.redeemTelegramLink('bad code', CHAT, {store: w.store, now: T0})).ok, false)
  assert.equal((await L.redeemTelegramLink(code, '0', {store: w.store, now: T0})).ok, false); assert.equal(w.links.size, 0) }

// A chat id equal to a WhatsApp account's owner number is a coincidence, not identity: blocked until linked.
{ const w = mem(); w.users.set('8884501501', {platform: 'whatsapp', whatsapp_id: 'whatsapp:+919000000001'}); w.users.set('42', {platform: 'telegram', whatsapp_id: null}); w.users.set('43', {platform: null, whatsapp_id: 'whatsapp:+919000000002'})
  assert.deepEqual(await L.telegramOwnerFor('8884501501', {store: w.store}), {kind: 'blocked'}); assert.deepEqual(await L.telegramOwnerFor('43', {store: w.store}), {kind: 'blocked'})
  assert.deepEqual(await L.telegramOwnerFor('42', {store: w.store}), {kind: 'own', id: '42'})
  await assert.rejects(L.telegramOwnerFor('abc', {store: w.store}))
  // A store failure is never read as "not linked".
  await assert.rejects(L.telegramOwnerFor('42', {store: {...w.store, readLink: async () => { throw new Error('down') }}})) }

// Wiring: the webhook settles identity before any user lookup and replies to the chat, not to the owner number.
const hook = readFileSync(new URL('../app/api/webhooks/telegram/route.ts', import.meta.url), 'utf8')
const iOwner = hook.indexOf('links.telegramOwnerFor('), iResolve = hook.indexOf('await resolveUser('), iStart = hook.indexOf('links.redeemTelegramLink(')
assert.ok(hook.includes("import * as links from '@/lib/channels/links'"))
assert.ok(iStart > 0 && iStart < iOwner && iOwner < iResolve)
assert.ok(hook.includes("resolveUser({ channel:'telegram', externalUserId:ownerId, userName })")); assert.ok(/externalUserId: ownerId,\s+text: inputText/.test(hook))
assert.ok(!hook.includes('externalUserId:String(chatId), userName')); assert.ok(hook.includes('await sendTelegramMessage(chatId, outgoing)'))
const pm = readFileSync(new URL('../lib/bot/process-message.ts', import.meta.url), 'utf8')
assert.ok(pm.includes("links.telegramBotName()?links.telegramLinkAsk(incomingText):null") && pm.includes("linkEnv.TELEGRAM_BOT_USERNAME&&/telegram/i.test(incomingText)")); assert.ok(pm.includes("'Sent a one-time Telegram link.'"))
assert.ok(pm.indexOf("handledBy:'secret-guard'") < pm.indexOf("handledBy:'telegram-link'"))
const sql = readFileSync(new URL('../supabase/migrations/20261215120000_channel_links.sql', import.meta.url), 'utf8')
assert.ok(/enable row level security/.test(sql) && /revoke all on public\.channel_links, public\.channel_link_codes from public, anon, authenticated/.test(sql) && /unique \(channel, external_id\)/.test(sql))
console.log('channel links: ok')
