// Front door step 2 (9 Dec): one live, look-up-only reply for allowlisted owners. Governance is left to the loop (owner's instruction, 9 Dec).
// Synthetic only: an injected loop and in-memory rows. No model, no search, no database, no message sent.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
process.env.ANTHROPIC_API_KEY ||= 'fixture'
const b = await import('../lib/agent/brain')
const {firstSliceTools} = await import('../lib/agent/brain-loop-tools')

const PHONE = 'whatsapp:+919000000001', ENV = {GOGO_BRAIN_FRONT_DOOR_LIVE: '919000000001'}
const base = {phone: PHONE, telegramId: 7, text: 'Book Tomorrowland tickets when it opens up 6', name: 'Divya', timezone: 'Asia/Kolkata', userId: 'u1', whatsappId: PHONE}
const step = (tool: string, klass = 'read', ok = true) => ({tool, klass, executed: true, ok, ms: 5})
const result = (over: any = {}) => ({final: {kind: 'ask', text: 'Tomorrowland Belgium 2027: pre-sale 6 Feb. Which weekend?'}, prepared: [], steps: [step('web_search')], turns: 2, ms: 900, usd: 0.02, usage: {input: 1, output: 1}, stop: 'final', model: 'm', ...over})
function world(over: any = {}) {
  const seen: any = {runs: [] as any[], rows: [] as any[], finished: [] as any[]}
  const deps: any = {env: ENV, secret: async () => false, countToday: async () => 0, start: async (row: any) => { seen.rows.push(row); return 'row-1' }, finish: async (_id: string, row: any) => { seen.finished.push(row) },
    loadContext: async () => ({timezone: 'Asia/Kolkata', turns: [], sections: {}}), run: async (a: any) => { seen.runs.push(a); return result() }, ...over}
  return {seen, deps}
}

// Off unless the owner is listed; never for another number, a forwarded message, fixed words, codes or secrets.
assert.equal(b.frontDoorLiveFor(PHONE, {}), false); assert.equal(b.frontDoorLiveFor(PHONE, ENV), true); assert.equal(b.frontDoorLiveFor('whatsapp:+919000000002', ENV), false)
for (const [p, d] of [[base, {env: {}}], [{...base, phone: 'whatsapp:+919000000002'}, {}], [{...base, forwarded: true}, {}], [{...base, text: 'approve'}, {}], [{...base, text: 'my otp is 482913'}, {}],
  [{...base, text: '4111 1111 1111 1111'}, {}], [{...base, telegramId: 0}, {}], [{...base, text: '   '}, {}]] as any[]) {
  const w = world(d); assert.equal(await b.frontDoorLiveReply(p, w.deps), null); assert.equal(w.seen.runs.length, 0, 'the loop is not run: ' + JSON.stringify(p.text)); assert.equal(w.seen.rows.length, 0)
}
{ const w = world({secret: async () => true}); assert.equal(await b.frontDoorLiveReply(base, w.deps), null); assert.equal(w.seen.runs.length, 0) }

// The happy path: governed, live, read-only tools, one reply.
{
  const w = world()
  assert.equal(await b.frontDoorLiveReply(base, w.deps), 'Tomorrowland Belgium 2027: pre-sale 6 Feb. Which weekend?')
  const call = w.seen.runs[0]
  assert.equal(call.mode, 'live'); assert.equal(call.requireGovernance, undefined, 'governance is decided by the loop from Hachi owner selection, not forced here')
  assert.deepEqual(call.tools.map((t: any) => t.name).sort(), ['calendar_read', 'events_list', 'web_search'])
  assert.ok(call.tools.every((t: any) => t.klass === 'read'), 'no prepare or act tool is offered')
  assert.equal(call.alreadyReplied, undefined)
  assert.equal(w.seen.rows[0].event_type, 'brain_front_door_live'); assert.equal(JSON.stringify(w.seen.rows[0]).includes('Tomorrowland'), false, 'the message text is not stored in the cap row')
  assert.equal(w.seen.finished[0].metadata_json.status, 'replied')
}
// Every prepare/act tool of the real tool set is filtered out, whatever is added later.
{
  const all = firstSliceTools({userText: 'x'}), kept = all.filter((t: any) => t.klass === 'read' && b.FRONT_DOOR_LIVE_TOOLS.includes(t.name))
  assert.ok(all.some((t: any) => t.klass === 'act') && all.some((t: any) => t.klass === 'prepare'))
  assert.deepEqual(kept.map((t: any) => t.name).sort(), ['calendar_read', 'events_list', 'web_search'])
  const w = world({tools: [...all, {name: 'web_search', klass: 'act', description: '', input_schema: {}}]})
  await b.frontDoorLiveReply(base, w.deps); assert.ok(w.seen.runs[0].tools.every((t: any) => t.klass === 'read'), 'a reclassified tool drops out')
}
// Not used, and the existing reply stands: governance refused or revoked, hand-off, nothing, no search, a failed
// search, anything prepared, a non-read step, loop error, empty text.
for (const [name, r] of [['revoked', result({stop: 'error', final: {kind: 'none', text: ''}, governance: {reason: 'governance_revoked'}})], ['policy', result({governance: {reason: 'policy_unavailable'}})],
  ['handoff', result({final: {kind: 'handoff', text: 'reminder'}})], ['nothing', result({final: {kind: 'nothing', text: ''}})], ['no search', result({steps: [step('calendar_read')]})],
  ['failed search', result({steps: [step('web_search', 'read', false)]})], ['prepared', result({prepared: [{kind: 'email_draft', to: 'a@b.c', subject: 's', body: 'b'}]})],
  ['act step', result({steps: [step('web_search'), step('request_booking', 'act')]})], ['unknown tool', result({steps: [step('web_search'), step('venue_contact')]})],
  ['max steps', result({stop: 'max_steps'})], ['empty', result({final: {kind: 'reply', text: '   '}})]] as any[]) {
  const w = world({run: async () => r}); assert.equal(await b.frontDoorLiveReply(base, w.deps), null, name); assert.equal(w.seen.finished[0].metadata_json.status, 'not_used', name)
}
{ const w = world({run: async () => { throw new Error('boom') }}); assert.equal(await b.frontDoorLiveReply(base, w.deps), null); assert.equal(w.seen.finished[0].metadata_json.status, 'error') }
// Daily limit and a failed cap row: no pass at all.
{ const w = world({countToday: async () => 9999}); assert.equal(await b.frontDoorLiveReply(base, w.deps), null); assert.equal(w.seen.runs.length, 0) }
{ const w = world({start: async () => null}); assert.equal(await b.frontDoorLiveReply(base, w.deps), null); assert.equal(w.seen.runs.length, 0, 'no cap row, no pass') }
// Timeout: null now, and the late answer is never returned (one reply only).
{
  let release!: (v: any) => void
  const w = world({deadlineMs: 1000, run: () => new Promise(res => { release = res })})
  const t0 = Date.now(); assert.equal(await b.frontDoorLiveReply(base, w.deps), null); assert.ok(Date.now() - t0 < 3000)
  assert.equal(w.seen.finished[0].metadata_json.status, 'timeout'); release(result()); await new Promise(r => setTimeout(r, 20)); assert.equal(w.seen.finished.length, 1, 'nothing is done with a late result')
}
// The real loop, when governance IS demanded and the owner is not governed, refuses before any model call; that refusal is never used as a reply.
{
  const saved = process.env.GOGO_HACHI_ENFORCEMENT; delete process.env.GOGO_HACHI_ENFORCEMENT
  const {runBrainLoop} = await import('../lib/agent/brain-loop')
  const client: any = {messages: {create: async () => { throw new Error('model must not be called') }}}
  const r = await runBrainLoop({actor: {userId: 'u1', legacyTelegramId: 7, whatsappId: PHONE, name: 'Divya', timezone: 'Asia/Kolkata'}, text: base.text, ctx: {timezone: 'Asia/Kolkata', turns: [], sections: {}} as any, tools: [], client, mode: 'live', requireGovernance: true} as any)
  assert.equal(r.stop, 'error'); assert.equal(r.governance?.reason, 'governance_revoked')
  const w = world({run: async () => r}); assert.equal(await b.frontDoorLiveReply(base, w.deps), null)
  if (saved !== undefined) process.env.GOGO_HACHI_ENFORCEMENT = saved
}
// Wiring: general chat on WhatsApp only, after the handlers, off without the setting; no new send path.
const pim = readFileSync(new URL('../lib/bot/process-message.ts', import.meta.url), 'utf8')
const at = pim.indexOf('m.frontDoorLiveReply(')
assert.ok(at > pim.indexOf("if (intent.type === 'general_chat' || intent.type === 'save_memory') {") && at < pim.indexOf('// FREEFORM LLM CONTEXT ASSEMBLY'))
assert.match(pim.slice(at - 400, at), /intent\.type === 'general_chat' && params\.channel === 'whatsapp' && !params\.internalStep && process\.env\.GOGO_BRAIN_FRONT_DOOR_LIVE/)
assert.equal(pim.split('frontDoorLiveReply(').length - 1, 1)
// 9 Dec live: the ambiguity question fired before general chat. The look-up gets the first try there too, inside the
// guard only, behind the same setting; with no searched answer the question is still sent.
const wa = readFileSync(new URL('../app/api/webhooks/whatsapp/route.ts', import.meta.url), 'utf8')
const g = wa.indexOf('if(jevClarify && !preserveFriendFlow){'), w = wa.indexOf('m.frontDoorLiveReply(', g), q = wa.indexOf("actualHandler:'jev-clarification-guard'", g)
assert.ok(g > 0 && w > g && q > w && w - g < 900, 'look-up is tried inside the guard, before the question')
assert.match(wa.slice(g, w), /process\.env\.GOGO_BRAIN_FRONT_DOOR_LIVE\?/)
assert.equal(wa.split('frontDoorLiveReply(').length - 1, 1)
const src = readFileSync(new URL('../lib/agent/brain.ts', import.meta.url), 'utf8'), fn = src.slice(src.indexOf('export async function frontDoorLiveReply'), src.indexOf('export async function runBrain('))
assert.doesNotMatch(fn, /sendWhatsApp|saveConversation|agent_approvals|\.after\(/, 'the pass itself sends, saves and stages nothing')
assert.doesNotMatch(fn, /requireGovernance/)
assert.match(readFileSync(new URL('../lib/agent/brain-loop.ts', import.meta.url), 'utf8'), /const required=p\.requireGovernance\|\|selection&&selection\.kind!=='legacy'/, 'a Hachi-selected owner is still governed by the loop itself')
console.log('verify-front-door-live-dec09: ok')
