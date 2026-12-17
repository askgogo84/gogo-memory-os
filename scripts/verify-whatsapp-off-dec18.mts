// WhatsApp gone for AskGogo (18 Dec): messages for people who linked Telegram go there. Synthetic only.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const W = await import('../lib/channels/whatsapp-off')
const ON = {GOGO_WHATSAPP_OFF: '1', TELEGRAM_BOT_TOKEN: 'fixture'}
function world(over: any = {}) {
  const sent: any[] = []
  return {sent, deps: {env: ON, ownerFor: async (to: string) => to.includes('8884501501') ? '-2251799813685249' : null, chatsFor: async () => ['5551234567'],
    send: async (chat: number, text: string) => { sent.push({chat, text}); return {ok: true, result: {message_id: 77}} }, push: async () => 0, ...over}}
}
// Off unless the owner switches it on.
assert.equal(W.whatsAppIsOff({}), false); assert.equal(W.whatsAppIsOff({GOGO_WHATSAPP_OFF: 'true', TELEGRAM_BOT_TOKEN: 'x'}), false); assert.equal(W.whatsAppIsOff(ON), true)
{ const w = world({env: {}}); assert.equal(await W.sendInsteadOfWhatsApp('whatsapp:+918884501501', 'hi', w.deps), null); assert.equal(w.sent.length, 0) }
// A linked person gets it in Telegram, with a receipt shaped like a WhatsApp one.
{ const w = world(); assert.deepEqual(await W.sendInsteadOfWhatsApp('whatsapp:+918884501501', ' ⏰ Reminder: call Nithin ', w.deps), {sid: 'tg:77', status: 'sent', channel: 'telegram'}); assert.deepEqual(w.sent, [{chat: 5551234567, text: '⏰ Reminder: call Nithin'}]) }
// Long text is split under Telegram's limit, in order, nothing lost.
{ const w = world(); const long = 'a'.repeat(3900) + 'b'.repeat(3900) + 'c'; await W.sendInsteadOfWhatsApp('+918884501501', long, w.deps); assert.equal(w.sent.length, 3); assert.equal(w.sent.map((m: any) => m.text).join(''), long) }
// Not linked, unknown number, empty text, or a failed look-up: null, so WhatsApp is still tried. Nothing sent to Telegram.
for (const over of [{chatsFor: async () => []}, {chatsFor: async () => ['not-a-chat']}, {ownerFor: async () => null}, {ownerFor: async () => { throw new Error('down') }}, {chatsFor: async () => { throw new Error('down') }}]) {
  const w = world(over); assert.equal(await W.sendInsteadOfWhatsApp('whatsapp:+918884501501', 'hi', w.deps), null); assert.equal(w.sent.length, 0) }
{ const w = world(); assert.equal(await W.sendInsteadOfWhatsApp('whatsapp:+918884501501', '   ', w.deps), null) }
// No Telegram link (or no bot): the installed app is rung instead; reaching no device means WhatsApp is still tried.
{ const pushed: any[] = []; const w = world({chatsFor: async () => [], push: async (owner: string, m: any) => { pushed.push({owner, ...m}); return 2 }})
  const r: any = await W.sendInsteadOfWhatsApp('whatsapp:+918884501501', 'Pay the BESCOM bill', w.deps); assert.equal(r.channel, 'push'); assert.match(r.sid, /^push:\d+$/); assert.deepEqual(pushed, [{owner: '-2251799813685249', body: 'Pay the BESCOM bill'}]); assert.equal(w.sent.length, 0) }
{ const w = world({env: {GOGO_WHATSAPP_OFF: '1'}, push: async () => 1}); assert.equal((await W.sendInsteadOfWhatsApp('whatsapp:+918884501501', 'hi', w.deps) as any).channel, 'push'); assert.equal(w.sent.length, 0) }
{ const w = world({chatsFor: async () => [], push: async () => { throw new Error('down') }}); assert.equal(await W.sendInsteadOfWhatsApp('whatsapp:+918884501501', 'hi', w.deps), null) }
// Telegram refusing the message is a failure, never a silent success.
{ const w = world({send: async () => { throw new Error('Telegram send failed') }}); await assert.rejects(W.sendInsteadOfWhatsApp('whatsapp:+918884501501', 'hi', w.deps)) }

// Wiring: free text and both reminder templates check the switch; the text is masked first; login codes never move.
const wa = readFileSync(new URL('../lib/whatsapp.ts', import.meta.url), 'utf8')
assert.equal((wa.match(/process\.env\.GOGO_WHATSAPP_OFF === '1'/g) || []).length, 3)
assert.ok(wa.includes("m.sendInsteadOfWhatsApp(to, sanitizeMarkdownForWhatsApp(maskOutboundIdentifiers(text || '')))"))
const otp = wa.slice(wa.indexOf('export async function sendWhatsAppAuthOtp'), wa.indexOf('export async function sendWhatsAppTypingIndicator'))
assert.ok(otp.length > 100 && !otp.includes('GOGO_WHATSAPP_OFF') && !otp.includes('sendInsteadOfWhatsApp'))
console.log('whatsapp off: ok')
