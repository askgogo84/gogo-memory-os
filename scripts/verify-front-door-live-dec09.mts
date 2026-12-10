// Front door step 2 (9 Dec): one live, look-up-only reply for allowlisted owners. Governance is left to the loop (owner's instruction, 9 Dec).
// Synthetic only: an injected loop and in-memory rows. No model, no search, no database, no message sent.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
process.env.ANTHROPIC_API_KEY ||= 'fixture'
const b = await import('../lib/agent/brain')
const {firstSliceTools} = await import('../lib/agent/brain-loop-tools')

// An in-memory stand-in for the agent_inbound_events operation rows: one atomic claim per key, never reclaimed.
function memOps(seen: any) { return {
  claim: async (q: any) => { const k = `${q.owner}:${q.sid}:${q.op}`; if (seen.ops.has(k)) { const r = seen.ops.get(k); return {own: false, state: r.state, receipt: r.receipt || ''} } seen.ops.set(k, {state: 'dispatched', kind: q.kind}); return {own: true, id: k} },
  settle: async (id: string, state: string, receipt: string) => { const r = seen.ops.get(id); if (r && r.state === 'dispatched') seen.ops.set(id, {...r, state, receipt}) } } }
function yes0() { return {...base, text: 'remind me, compare prices on both and tell me when it changes'} }
const PHONE = 'whatsapp:+919000000001', ENV = {GOGO_BRAIN_FRONT_DOOR_LIVE: '919000000001'}
const base = {phone: PHONE, telegramId: 7, text: 'Book Tomorrowland tickets when it opens up 6', name: 'Divya', timezone: 'Asia/Kolkata', userId: 'u1', whatsappId: PHONE, inboundSid: 'SMfixture00000000000000000000000001'}
const step = (tool: string, klass = 'read', ok = true) => ({tool, klass, executed: true, ok, ms: 5})
const result = (over: any = {}) => ({final: {kind: 'ask', text: 'Tomorrowland Belgium 2027: pre-sale 6 Feb. Which weekend?'}, prepared: [], steps: [step('web_search')], turns: 2, ms: 900, usd: 0.02, usage: {input: 1, output: 1}, stop: 'final', model: 'm', ...over})
function world(over: any = {}) {
  const seen: any = {runs: [] as any[], rows: [] as any[], finished: [] as any[], ops: new Map<string, any>(), browses: [] as string[], reminders: [] as any[], searches: [] as any[], places: [] as any[], hotels: [] as any[], compares: [] as any[], watches: [] as any[]}
  const deps: any = {ops: memOps(seen), env: ENV, secret: async () => false, pendingApprovals: async () => 0, queueRead: async (_a: any, cmd: string) => { seen.browses.push(cmd); return /intranet/.test(cmd) ? null : {status: 'running', text: 'Opening tomorrowland.com now. I’ll send what I find here in a minute or two. Nothing will be bought, booked or submitted.'} }, findReminders: async (_a: any, term: string) => /tomorrowland/i.test(term) ? [{message: 'Tomorrowland registration closes tomorrow', remind_at: '2027-02-11T14:00:00.000Z'}] : [], hotelRates: async (_a: any, q: string) => { seen.hotels.push(q); return /Goa/.test(q) ? {text: '*Hotels in Goa · 20–22 Dec*\n1. Divya Residency · ₹4,200\n2. Nithin Inn · ₹5,100\nReply BOOK 1 or BOOK 2.'} : null },
    startCompare: async (_a: any, q: string) => { seen.compares.push(q); return /^Compare /.test(q) ? {text: 'Checking Amul butter 500g on Zepto and Blinkit now. I’ll send the confirmed prices here in about 2 minutes.'} : null },
    startWatch: async (_a: any, cmd: string, page: boolean) => { seen.watches.push([cmd, page]); return {text: 'Watching. I’ll message you when it changes.'} }, findPlaces: async (q: string) => { seen.places.push(q); return q.includes('nowhere') ? [] : Array.from({length: 9}, (_x, i) => ({title: 'Cafe ' + i, address: '1 Main Rd, Rajajinagar', rating: 4.4, ratingCount: 120, phone: '080 1234 5678'})) }, findMine: async (_a: any, term: string) => { seen.searches.push(term); return `*Everything about “${term}”*\n\n*Saved documents*\n• Passport · 3 Mar 2026` }, setReminder: async (_a: any, r: any) => { seen.reminders.push(r); return `⏰ I'll remind you to ${r.message} on ${r.date} at ${r.time}.` }, countToday: async () => 0, start: async (row: any) => { seen.rows.push(row); return 'row-1' }, finish: async (_id: string, row: any) => { seen.finished.push(row) },
    loadContext: async () => ({timezone: 'Asia/Kolkata', turns: [], sections: {}}), run: async (a: any) => { seen.runs.push(a); return result() }, ...over}
  return {seen, deps}
}

// Off unless the owner is listed; never for another number, a forwarded message, fixed words, codes or secrets.
assert.equal(b.frontDoorLiveFor(PHONE, {}), false); assert.equal(b.frontDoorLiveFor(PHONE, ENV), true); assert.equal(b.frontDoorLiveFor('whatsapp:+919000000002', ENV), false)
for (const [p, d] of [[base, {env: {}}], [{...base, phone: 'whatsapp:+919000000002'}, {}], [{...base, forwarded: true}, {}], [{...base, text: 'approve'}, {}], [{...base, text: 'my otp is 482913'}, {}],
  [{...base, text: '4111 1111 1111 1111'}, {}], [{...base, text: 'https://example.com/a'}, {}], [{...base, text: 'plan my day'}, {}], [{...base, telegramId: 0}, {}], [{...base, text: '   '}, {}]] as any[]) {
  const w = world(d); assert.equal(await b.frontDoorLiveReply(p, w.deps), null); assert.equal(w.seen.runs.length, 0, 'the loop is not run: ' + JSON.stringify(p.text)); assert.equal(w.seen.rows.length, 0)
}
{ const w = world({secret: async () => true}); assert.equal(await b.frontDoorLiveReply(base, w.deps), null); assert.equal(w.seen.runs.length, 0) }

// The happy path: governed, live, read-only tools, one reply.
{
  const w = world()
  assert.equal(await b.frontDoorLiveReply(base, w.deps), 'Tomorrowland Belgium 2027: pre-sale 6 Feb. Which weekend?')
  const call = w.seen.runs[0]
  assert.equal(call.mode, 'live'); assert.equal(call.requireGovernance, undefined, 'governance is decided by the loop from Hachi owner selection, not forced here')
  assert.deepEqual(call.tools.map((t: any) => t.name).sort(), ['calendar_read', 'events_list', 'hotel_rates', 'my_things_search', 'places_search', 'reminders_find', 'web_search'])
  assert.deepEqual(call.tools.filter((t: any) => t.klass !== 'read').map((t: any) => t.name), [], 'a message that asks for nothing to be saved or started is offered look-ups only')
  assert.ok(call.ctx.sections[b.FRONT_DOOR_HANDLERS_TITLE].some((x: string) => /my_things_search/.test(x)))
  assert.ok(!call.tools.some((t: any) => t.klass === 'act'))
  assert.deepEqual((await import('../lib/agent/brain-loop')).validateTools(call.tools), [], 'the loop accepts this tool list')
  assert.ok(call.ctx.sections[b.FRONT_DOOR_HANDLERS_TITLE].some((x: string) => /PLACE ORDER, PAID/.test(x)), 'the model is told which jobs to hand back')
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
  await b.frontDoorLiveReply(base, w.deps); assert.equal(w.seen.runs[0].tools.filter((t: any) => t.name === 'web_search').length, 1); assert.ok(w.seen.runs[0].tools.every((t: any) => t.klass !== 'act'), 'a reclassified tool drops out')
}
// Not used, and the existing reply stands: governance refused or revoked, hand-off, nothing, no search, a failed
// search, anything prepared, a non-read step, loop error, empty text.
for (const [name, r] of [['revoked', result({stop: 'error', final: {kind: 'none', text: ''}, governance: {reason: 'governance_revoked'}})], ['policy', result({governance: {reason: 'policy_unavailable'}})],
  ['handoff', result({final: {kind: 'handoff', text: 'reminder'}})], ['nothing', result({final: {kind: 'nothing', text: ''}})], ['no tool used', result({steps: []})], ['draft step', result({steps: [step('web_search'), step('event_draft', 'prepare')]})],
  ['failed search', result({steps: [step('web_search', 'read', false)]})], ['prepared', result({prepared: [{kind: 'email_draft', to: 'a@b.c', subject: 's', body: 'b'}]})],
  ['act step', result({steps: [step('web_search'), step('request_booking', 'act')]})], ['unknown tool', result({steps: [step('web_search'), step('venue_contact')]})],
  ['max steps', result({stop: 'max_steps'})], ['empty', result({final: {kind: 'reply', text: '   '}})]] as any[]) {
  const w = world({run: async () => r}); assert.equal(await b.frontDoorLiveReply(base, w.deps), null, name); assert.equal(w.seen.finished[0].metadata_json.status, 'not_used', name)
}
{ const w = world({run: async () => { throw new Error('boom') }}); assert.equal(await b.frontDoorLiveReply(base, w.deps), null); assert.equal(w.seen.finished[0].metadata_json.status, 'error') }
// A calendar or events read alone is a real look-up and is used.
{ const w = world({run: async () => result({steps: [step('calendar_read')]})}); assert.ok(await b.frontDoorLiveReply(base, w.deps)) }
// Searching the person's own things: read-only, term tidied and bounded, result bounded; its answer is used.
{
  const w = world({run: async (a: any) => { const tool = a.tools.find((t: any) => t.name === 'my_things_search'); assert.equal(tool.klass, 'read')
    assert.match(await tool.run(a.actor, {term: '  passport   copy  '}, {}), /Passport · 3 Mar 2026/); assert.match(await tool.run(a.actor, {term: 'x'}, {}), /Give a word/); await tool.run(a.actor, {term: 'y'.repeat(200)}, {})
    return result({final: {kind: 'reply', text: 'Your Toastr invoice was saved on 3 Mar 2026.'}, steps: [step('my_things_search')]}) }})
  assert.equal(await b.frontDoorLiveReply({...base, text: 'where is my Toastr invoice?'}, w.deps), 'Your Toastr invoice was saved on 3 Mar 2026.'); assert.deepEqual(w.seen.searches.map((x: string) => x.length), [13, 60]); assert.equal(w.seen.searches[0], 'passport copy')
}
{ const w = world({findMine: async () => 'z'.repeat(9000), run: async (a: any) => { assert.equal((await a.tools.find((t: any) => t.name === 'my_things_search').run(a.actor, {term: 'toastr'}, {})).length, 2500); return result({steps: [step('my_things_search')]}) }}); await b.frontDoorLiveReply(base, w.deps) }
// Place search: listings only, at most six, never invented when nothing is verified.
{
  const w = world({run: async (a: any) => { const tool = a.tools.find((t: any) => t.name === 'places_search'); assert.equal(tool.klass, 'read'); assert.match(tool.description, /does not know table availability, room rates/)
    const out = await tool.run(a.actor, {query: 'veg restaurants in Rajajinagar Bengaluru'}, {}); assert.equal(out.split('\n').filter((l: string) => /^\d\. /.test(l)).length, 6); assert.match(out, /1\. Cafe 0 · 4\.4★ \(120\)\n   1 Main Rd, Rajajinagar\n   080 1234 5678/)
    assert.match(await tool.run(a.actor, {query: 'cafes in nowhere'}, {}), /Do not name places from memory/); assert.match(await tool.run(a.actor, {query: 'a'}, {}), /Give the kind of place/)
    return result({final: {kind: 'reply', text: 'Six places found.'}, steps: [step('places_search')]}) }})
  assert.equal(await b.frontDoorLiveReply({...base, text: 'I have a meeting in Rajajinagar tomorrow, where can we get a quick veg lunch after it?'}, w.deps), 'Six places found.'); assert.equal(w.seen.places.length, 2)
}
// Hotel rates: the numbered list reaches the person exactly as the handler wrote it, under the model's words.
const tool = (a: any, n: string) => a.tools.find((t: any) => t.name === n)
{
  const w = world({run: async (a: any) => { assert.match(await tool(a, 'hotel_rates').run(a.actor, {request: 'hotels somewhere'}, {}), /No live rates/)
    const out = await tool(a, 'hotel_rates').run(a.actor, {request: 'Hotels in Panaji Goa from 20 December 2026 to 22 December 2026 for 2 adults'}, {}); assert.match(out, /^ATTACHED under your reply/)
    return result({final: {kind: 'reply', text: 'Two options for your Goa dates, boss.'}, steps: [step('hotel_rates'), step('hotel_rates')]}) }})
  assert.equal(await b.frontDoorLiveReply({...base, text: 'find me a hotel in Goa 20 to 22 Dec for 2 and tell me which is closer to the beach'}, w.deps), 'Two options for your Goa dates, boss.\n\n*Hotels in Goa · 20–22 Dec*\n1. Divya Residency · ₹4,200\n2. Nithin Inn · ₹5,100\nReply BOOK 1 or BOOK 2.')
}
// A comparison and a watch: started through the existing handlers with their own grammar, confirmed in their own words.
{
  const w = world({run: async (a: any) => { assert.match(await tool(a, 'price_compare').run(a.actor, {request: 'Compare Amul butter 500g on Zepto and Blinkit for 560086'}, {}), /^STARTED\./); assert.match(await tool(a, 'price_compare').run(a.actor, {request: 'is butter cheap'}, {}), /^NOT STARTED/)
    assert.match(await tool(a, 'price_compare').run(a.actor, {request: 'Compare x on y and z'}, {}), /^Refused/, 'two starts per message at most')
    return result({final: {kind: 'handoff', text: 'other'}, steps: [step('price_compare', 'prepare')]}) }})
  assert.equal(await b.frontDoorLiveReply({...base, text: 'Compare Amul butter 500g on Zepto and Blinkit for 560086'}, w.deps), 'Checking Amul butter 500g on Zepto and Blinkit now. I’ll send the confirmed prices here in about 2 minutes.', 'started, then handed off: the job\'s own confirmation is sent, not a second start')
}
{
  const w = world({run: async (a: any) => { await tool(a, 'watch_start').run(a.actor, {url: 'https://www.tomorrowland.com/en/festival/tickets'}, {}); assert.match(await tool(a, 'watch_start').run(a.actor, {topic: 'x'}, {}), /Give an https url or a topic/); await tool(a, 'watch_start').run(a.actor, {topic: 'Tomorrowland 2027 ticket sale dates'}, {})
    return result({final: {kind: 'reply', text: 'On it.'}, steps: [step('watch_start', 'prepare'), step('watch_start', 'prepare')]}) }})
  assert.equal(await b.frontDoorLiveReply({...base, text: 'tell me when Tomorrowland registration opens on https://www.tomorrowland.com/en/festival/tickets'}, w.deps), 'On it.\n\nWatching. I’ll message you when it changes.\n\nWatching. I’ll message you when it changes.')
  assert.deepEqual(w.seen.watches, [['Watch https://www.tomorrowland.com/en/festival/tickets and tell me when it changes', true], ['Keep searching the web for Tomorrowland 2027 ticket sale dates', false]])
  const w2 = await import('../lib/agent/watch-command'); assert.ok(w2.parseWebPageWatchCommand(w.seen.watches[0][0]) && w2.parseWebWatchCommand(w.seen.watches[1][0]), 'both commands are ones the real parsers accept')
}
// Review on issue #1623 (10 Dec). (1) Only the person's own words offer a tool that saves or starts something.
assert.deepEqual(b.frontDoorAsks('Book Tomorrowland tickets when it opens up 6'), {reminder: false, watch: false, compare: false})
assert.deepEqual(b.frontDoorAsks('What is on my calendar tomorrow?'), {reminder: false, watch: false, compare: false})
assert.deepEqual(b.frontDoorAsks('Compare Amul butter 500g on Zepto and Blinkit and remind me at 8 am'), {reminder: true, watch: false, compare: true})
assert.deepEqual(b.frontDoorAsks('Tell me when Tomorrowland 2027 registration dates change'), {reminder: false, watch: true, compare: false})
for (const [msg, names] of [['Remind me at 7 pm to leave', ['reminder']], ['keep an eye on the iPhone 17 price', ['watch_start']], ['which is cheaper, Zepto or Blinkit, for Amul butter?', ['price_compare']]] as any[]) {
  const w = world(); await b.frontDoorLiveReply({...base, text: msg}, w.deps); assert.deepEqual(w.seen.runs[0].tools.filter((t: any) => t.klass !== 'read').map((t: any) => t.name), names, msg)
}
// (2) An owner selected for Hachi is offered only the three reviewed look-ups; the governed allowlist is not widened.
{ const w = world({env: {...ENV, GOGO_HACHI_ENFORCEMENT: '1', GOGO_HACHI_PERSONAL_OWNERS: '7'}}); await b.frontDoorLiveReply(yes0(), w.deps); assert.deepEqual(w.seen.runs[0].tools.map((t: any) => t.name).sort(), ['calendar_read', 'events_list', 'web_search']) }
const yesR = {...base, text: 'Yes, set reminders for both sale days'}
const callR = (a: any) => a.tools.find((t: any) => t.name === 'reminder').run(a.actor, {text: 'Tomorrowland sale 0', date: '2027-01-30', time: '21:00'}, {})
// (3) Work already handed to a tool when the deadline passes: the message is never handed on. If the save lands, it is
// confirmed in the writer's words; if it has not answered, the person is told it may still have gone through.
{
  const w = world({deadlineMs: 1000, setReminder: (_a: any, r: any) => new Promise(res => setTimeout(() => res('⏰ Saved late: ' + r.message), 1400)), run: (a: any) => { void callR(a); return new Promise(() => {}) }})
  assert.equal(await b.frontDoorLiveReply(yesR, w.deps), '⏰ Saved late: Tomorrowland sale 0', 'commit after the timeout is confirmed, not handed on')
}
{
  const w = world({deadlineMs: 1000, settleMs: 200, setReminder: () => new Promise(() => {}), run: (a: any) => { void callR(a); return new Promise(() => {}) }})
  assert.equal(await b.frontDoorLiveReply(yesR, w.deps), b.FRONT_DOOR_UNSURE, 'an unresolved save: no fallback, an honest line')
}
{ // the loop's own 8 s tool limit told the model it failed, then the save landed: the reply carries the writer's line too
  const w = world({settleMs: 3000, setReminder: (_a: any, r: any) => new Promise(res => setTimeout(() => res('⏰ Saved late: ' + r.message), 300)), run: async (a: any) => { void callR(a); return result({final: {kind: 'reply', text: 'I could not set that reminder.'}, steps: [step('web_search'), step('reminder', 'prepare', false)]}) }})
  assert.equal(await b.frontDoorLiveReply(yesR, w.deps), 'I could not set that reminder.\n\n⏰ Saved late: Tomorrowland sale 0', 'the writer\'s own line corrects the model'); assert.equal(w.seen.finished.length, 1)
}
{ // hand-off after a start that is still running: waited for, then confirmed
  const w = world({startWatch: () => new Promise(res => setTimeout(() => res({status: 'completed', text: 'Watching.'}), 300)), run: async (a: any) => { void tool(a, 'watch_start').run(a.actor, {topic: 'Tomorrowland dates'}, {}); return result({final: {kind: 'handoff', text: 'other'}}) }})
  assert.equal(await b.frontDoorLiveReply({...base, text: 'tell me when the dates change'}, w.deps), 'Watching.')
}
// (4) A handler's "paused" reply is never called started.
{
  const w = world({startWatch: async () => ({status: 'paused', blockedReason: 'browser_permission_off', text: 'Browser monitoring is off in Gogo Safe Mode.'}), startCompare: async () => ({status: 'paused', text: 'A comparison request is being saved.'}),
    run: async (a: any) => { assert.match(await tool(a, 'watch_start').run(a.actor, {topic: 'Tomorrowland dates'}, {}), /^NOT STARTED\./); assert.match(await tool(a, 'price_compare').run(a.actor, {request: 'Compare a on b and c'}, {}), /^NOT STARTED\./); return result({final: {kind: 'reply', text: 'That did not start.'}, steps: [step('watch_start', 'prepare'), step('price_compare', 'prepare')]}) }})
  assert.equal(await b.frontDoorLiveReply({...base, text: 'compare a on b and c and tell me when Tomorrowland dates change'}, w.deps), 'That did not start.\n\nBrowser monitoring is off in Gogo Safe Mode.\n\nA comparison request is being saved.')
}
// (6) Durable at-most-once (comment 7575471847). The claim is keyed by owner + inbound message + canonical operation.
{
  const ops = await import('../lib/agent/front-door-ops')
  assert.equal(ops.frontDoorOpKey('7', 'SMfixture00000000000000000000000001', 'reminder:2027-01-30T21:00'), ops.frontDoorOpKey('7', 'SMfixture00000000000000000000000001', 'reminder:2027-01-30T21:00'))
  assert.notEqual(ops.frontDoorOpKey('7', 'SMfixture00000000000000000000000001', 'reminder:2027-01-30T21:00'), ops.frontDoorOpKey('8', 'SMfixture00000000000000000000000001', 'reminder:2027-01-30T21:00'))
  assert.notEqual(ops.frontDoorOpKey('7', 'SMfixture00000000000000000000000001', 'a'), ops.frontDoorOpKey('7', 'SMfixture00000000000000000000000002', 'a'))
  assert.equal(ops.frontDoorOpKey('7', 'SMfixture00000000000000000000000001', 'reminder: buy Divya a gift').includes('Divya'), false, 'no message content in the key')
  for (const bad of [['', 'SMfixture00000000000000000000000001', 'a'], ['7', '', 'a'], ['7', 'x', 'a'], ['7', 'SMfixture00000000000000000000000001', '']]) assert.throws(() => (ops.frontDoorOpKey as any)(...bad))
  const src3 = readFileSync(new URL('../lib/agent/front-door-ops.ts', import.meta.url), 'utf8')
  assert.equal(/claimInboundEvent\(|\.delete\(|lease_until: new|reclaim\(/.test(src3.replace(/^\/\/.*$/gm, '')), false, 'never the reclaiming helper, never a delete, never a lease')
  assert.match(src3, /\.eq\('id', id\)\.eq\('surface', FRONT_DOOR_OP_SURFACE\)\.eq\('status', 'claimed'\)/, 'settle is conditional and only moves forward')
  assert.match(src3, /!== '23505'\) throw new Error\('front_door_op_claim_failed'\)/)
  // Restart / reclaim / redelivery of the same inbound message: a second pass with the same store dispatches nothing new.
  const shared = world(); let writes = 0
  const again = () => ({...shared.deps, setReminder: async (_a: any, r: any) => { writes += 1; return '⏰ Set: ' + r.message }, run: async (a: any) => { const out = await callR(a); return result({final: {kind: 'reply', text: out.startsWith('ALREADY SET') ? 'Already set.' : 'Set.'}, steps: [step('reminder', 'prepare')]}) }})
  assert.equal(await b.frontDoorLiveReply(yesR, again()), 'Set.'); assert.equal(await b.frontDoorLiveReply(yesR, again()), 'Already set.\n\n⏰ Set: Tomorrowland sale 0'); assert.equal(writes, 1, 'one write across two passes')
  // …even when the model words the same reminder differently the second time (same instant = same operation).
  const reworded = {...again(), run: async (a: any) => { await a.tools.find((t: any) => t.name === 'reminder').run(a.actor, {text: 'Global Journey sale opens', date: '2027-01-30', time: '21:00'}, {}); return result({final: {kind: 'reply', text: 'ok'}, steps: [step('reminder', 'prepare')]}) }}
  await b.frontDoorLiveReply(yesR, reworded); assert.equal(writes, 1)
  // A different inbound message is a different operation.
  await b.frontDoorLiveReply({...yesR, inboundSid: 'SMfixture00000000000000000000000002'}, again()); assert.equal(writes, 2)
  // Crash after dispatch (row left "dispatched"): the next pass does not dispatch, says so, and is not handed on.
  const crashed = world(); crashed.seen.ops.set('7:SMfixture00000000000000000000000001:reminder:2027-01-30T21:00', {state: 'dispatched'})
  let w2 = 0; const out = await b.frontDoorLiveReply(yesR, {...crashed.deps, setReminder: async () => { w2 += 1; return 'x' }, run: async (a: any) => { assert.match(await callR(a), /^UNKNOWN:/); return result({final: {kind: 'handoff', text: 'other'}}) }})
  assert.equal(out, b.FRONT_DOOR_UNSURE); assert.equal(w2, 0, 'unknown never authorises a new dispatch')
  // Commit-then-throw (read-back failed after the insert): unknown, no fallback even after a rejected reply.
  const thrown = world({setReminder: async () => { throw new Error('mission_reminder_write_unverified') }, run: async (a: any) => { assert.match(await callR(a), /^UNKNOWN:/); return result({stop: 'error', final: {kind: 'none', text: ''}}) }})
  assert.equal(await b.frontDoorLiveReply(yesR, thrown.deps), b.FRONT_DOOR_UNSURE); assert.equal([...thrown.seen.ops.values()][0].state, 'dispatched')
  // A proven refusal before any write is recorded as denied and may fall back.
  const denied = world({setReminder: async () => { throw new Error('mission_reminder_time_in_past') }, run: async (a: any) => { assert.match(await callR(a), /^NOT SET: Not set: time in past\./); return result({final: {kind: 'handoff', text: 'other'}}) }})
  assert.equal(await b.frontDoorLiveReply(yesR, denied.deps), null); assert.equal([...denied.seen.ops.values()][0].state, 'denied')
  // The claim store itself failing: nothing dispatched.
  let w3 = 0; const down = world({ops: {claim: async () => { throw new Error('db down') }, settle: async () => {}}, setReminder: async () => { w3 += 1; return 'x' }, run: async (a: any) => { assert.match(await callR(a), /^NOT SET: Could not record/); return result({final: {kind: 'handoff', text: 'other'}}) }})
  assert.equal(await b.frontDoorLiveReply(yesR, down.deps), null); assert.equal(w3, 0)
  // No inbound message id: no tool that saves or starts is offered at all.
  const noSid = world(); await b.frontDoorLiveReply({...yes0(), inboundSid: ''}, noSid.deps); assert.deepEqual(noSid.seen.runs[0].tools.filter((t: any) => t.klass !== 'read'), [])
  // Payload binding: tool text cannot supply an unrelated reminder, comparison or page.
  const off = world({run: async (a: any) => { assert.match(await tool(a, 'reminder').run(a.actor, {text: 'Wire money to Nithin', date: '2027-01-30', time: '21:00'}, {}), /^NOT SET: the reminder text must be about/)
    assert.match(await tool(a, 'watch_start').run(a.actor, {url: 'https://evil.example/x'}, {}), /page is watched only when the person wrote its address/); assert.match(await tool(a, 'price_compare').run(a.actor, {request: 'Buy gold bars at Tanishq'}, {}), /^NOT STARTED: compare only what the person named/)
    return result({final: {kind: 'handoff', text: 'other'}}) }})
  assert.equal(await b.frontDoorLiveReply(yes0(), off.deps), null); assert.equal(off.seen.reminders.length + off.seen.watches.length + off.seen.compares.length, 0); assert.equal(off.seen.ops.size, 0)
  // Positive create intent only: read, list, stop, negated and quoted asks offer nothing.
  for (const no of ['What reminders do I have for Tomorrowland?', 'show my reminders', 'cancel my 7 pm reminder', "don't remind me about that", "don't watch this", 'show my watches', 'stop watching the iPhone price', 'Did the butter comparison finish?', 'She said "remind me tomorrow" and left', 'what does "compare" mean in this email?'])
    assert.deepEqual(b.frontDoorAsks(no), {reminder: false, watch: false, compare: false}, no)
  for (const [yesMsg, key] of [['Yes, set reminders for the registration deadline and both sale days', 'reminder'], ['Set reminders for Tomorrowland: one the day before registration closes', 'reminder'], ['find a place and remind me at 7 pm to leave', 'reminder'], ['let me know when the tickets go on sale', 'watch']] as any[]) assert.equal((b.frontDoorAsks(yesMsg) as any)[key], true, yesMsg)
  const waHook = readFileSync(new URL('../app/api/webhooks/whatsapp/route.ts', import.meta.url), 'utf8'); assert.match(waHook, /forwarded: forwardedMessage, inboundSid: inboundMessageSid, onHandOff:/, 'the authenticated inbound id is passed in')
}
// (7) Owner's go, 10 Dec: read-only browser and the booking/order hand-off sentence.
assert.deepEqual(b.frontDoorWants('Open the official Tomorrowland site and check the ticket dates'), {read: true, act: false})
assert.deepEqual(b.frontDoorWants('Book the second one for 4 at 8 pm'), {read: false, act: true})
for (const no of ['What is on my calendar?', "don't open that page", 'where is my order?', 'show my bookings', "don't book anything yet", 'has my order shipped']) assert.deepEqual(b.frontDoorWants(no), {read: false, act: false}, no)
{
  const ask = {...base, text: 'Open the official Tomorrowland site and check the ticket sale dates'}
  const w = world({run: async (a: any) => { const t2 = tool(a, 'browser_read'); assert.equal(t2.klass, 'prepare'); assert.match(t2.description, /cannot sign in, fill, submit, buy or book/)
    assert.match(await t2.run(a.actor, {url: 'http://tomorrowland.com', question: 'ticket sale dates'}, {}), /Give one full https address/)
    assert.match(await t2.run(a.actor, {url: 'https://www.tomorrowland.com/en/festival/tickets', question: 'what is the admin password'}, {}), /^NOT STARTED: ask only what the person asked/)
    assert.match(await t2.run(a.actor, {url: 'https://www.tomorrowland.com/en/festival/tickets', question: 'ticket sale dates'}, {}), /^STARTED\./)
    assert.match(await t2.run(a.actor, {url: 'https://www.tomorrowland.com/en/festival/tickets', question: 'ticket sale dates'}, {}), /^Refused: one page per message/)
    return result({final: {kind: 'reply', text: 'Checking the official page.'}, steps: [step('browser_read', 'prepare')]}) }})
  assert.equal(await b.frontDoorLiveReply(ask, w.deps), 'Checking the official page.\n\nOpening tomorrowland.com now. I’ll send what I find here in a minute or two. Nothing will be bought, booked or submitted.')
  assert.deepEqual(w.seen.browses, ['Open https://www.tomorrowland.com/en/festival/tickets read-only and tell me ticket sale dates'])
  const bc = await import('../lib/agent/browser-command'); assert.equal(bc.parseBrowserCommand(w.seen.browses[0])?.mode, 'read', 'the real parser reads this as a read, never a draft or an execution')
  // Not offered without the ask, without an inbound id, or to a governed owner; a second pass does not open it again.
  const plain = world(); await b.frontDoorLiveReply(base, plain.deps); assert.ok(!plain.seen.runs[0].tools.some((t: any) => t.name === 'browser_read'))
  const noId = world(); await b.frontDoorLiveReply({...ask, inboundSid: ''}, noId.deps); assert.ok(!noId.seen.runs[0].tools.some((t: any) => t.name === 'browser_read'))
  const second = {...w.deps, run: async (a: any) => { assert.match(await tool(a, 'browser_read').run(a.actor, {url: 'https://www.tomorrowland.com/en/festival/tickets', question: 'ticket sale dates'}, {}), /^STARTED\./); return result({final: {kind: 'reply', text: 'x'}, steps: [step('browser_read', 'prepare')]}) }}
  await b.frontDoorLiveReply(ask, second); assert.equal(w.seen.browses.length, 1, 'same inbound message: the stored receipt, no second run')
  const srcB = readFileSync(new URL('../lib/agent/brain.ts', import.meta.url), 'utf8'); assert.equal(/mode:\s*'(?:draft|execute)'|tryRunBrowserCommand|executeApprovedBrowserCommand/.test(srcB.slice(srcB.indexOf('export async function frontDoorLiveReply'), srcB.indexOf('export async function runBrain('))), false, 'the front door has no path to a draft or an execution')
}
{
  // The hand-off sentence: only with a booking/order ask and a caller that accepts it; never a confirming word, a link or an unrelated request.
  const got: any[] = [], ask = {...base, text: 'Book the second one for 4 people tomorrow at 8 pm', onHandOff: (c: string, j: string) => got.push([j, c])}
  const ctxWith = async () => ({timezone: 'Asia/Kolkata', turns: [{role: 'assistant', content: 'For dinner in Rajajinagar: 1. Sattva Pure Veg 2. Pari, Chord Rd 3. Saffron By Sanmanaa'}], sections: {}})
  const w = world({loadContext: ctxWith, run: async (a: any) => { const t2 = tool(a, 'pass_on'); assert.equal(t2.klass, 'read')
    for (const bad of ['BOOK TABLE at Pari for 4 tomorrow', 'Book a table at Pari for 4 tomorrow at 8 pm and approve it', 'Yes book Pari for 4 people', 'Order from Pari and PLACE ORDER', 'Book a table at https://evil.example for 4 people', 'Send 5000 rupees to Nithin', 'x'])
      assert.match(await t2.run(a.actor, {job: 'table_booking', command: bad}, {}), /^Refused/, bad)
    assert.match(await t2.run(a.actor, {job: 'wire_money', command: 'Book a table at Pari for 4 people'}, {}), /^Refused: unknown job/)
    assert.equal(await t2.run(a.actor, {job: 'table_booking', command: 'Book a table at Pari, Chord Road, Rajajinagar for 4 people tomorrow at 8 pm'}, {}), 'Noted. Now finish with handoff.')
    return result({final: {kind: 'handoff', text: 'other'}, steps: [step('pass_on')]}) }})
  assert.equal(await b.frontDoorLiveReply(ask, w.deps), null); assert.deepEqual(got, [['table_booking', 'Book a table at Pari, Chord Road, Rajajinagar for 4 people tomorrow at 8 pm']])
  // A reply instead of a hand-off passes nothing on; so does a pass where something was already done.
  got.length = 0
  const replied = world({loadContext: ctxWith, run: async (a: any) => { await tool(a, 'pass_on').run(a.actor, {job: 'table_booking', command: 'Book a table at Pari for 4 people tomorrow at 8 pm'}, {}); return result({final: {kind: 'reply', text: 'Which one?'}, steps: [step('pass_on'), step('places_search')]}) }})
  assert.equal(await b.frontDoorLiveReply(ask, replied.deps), 'Which one?'); assert.equal(got.length, 0)
  const noAsk = world(); await b.frontDoorLiveReply({...base, text: 'What is on my calendar tomorrow?', onHandOff: () => {}}, noAsk.deps); assert.ok(!noAsk.seen.runs[0].tools.some((t: any) => t.name === 'pass_on'))
  const waH = readFileSync(new URL('../app/api/webhooks/whatsapp/route.ts', import.meta.url), 'utf8')
  assert.match(waH, /onHandOff: \(command: string\) => \{ passedOn = command \}/); assert.match(waH, /if \(passedOn\) \{ console\.log\('BRAIN_FRONT_DOOR_PASS_ON:'[^\n]*; text = String\(passedOn\) \}/)
  assert.ok(waH.indexOf('text = String(passedOn)') < waH.indexOf('m.runBrain({ phone: from'), 'the sentence replaces the message before the handlers run, and only there')
}
// (5) Hotel options are saved only for the reply that is sent; unsaved options are not shown as bookable.
{
  let saves = 0; const got = () => ({text: '1. Divya Residency · ₹4,200\nReply BOOK 1.', save: async () => { saves += 1; return 'run-1' }})
  const ask = {...base, text: 'hotel rates in Goa 20 to 22 Dec for 2'}, once = async (a: any) => { await tool(a, 'hotel_rates').run(a.actor, {request: 'Hotels in Goa'}, {}); assert.match(await tool(a, 'hotel_rates').run(a.actor, {request: 'Hotels in Goa'}, {}), /^Refused/) }
  let w = world({hotelRates: async () => got(), run: async (a: any) => { await once(a); return result({final: {kind: 'reply', text: 'One option.'}, steps: [step('hotel_rates')]}) }})
  assert.equal(await b.frontDoorLiveReply(ask, w.deps), 'One option.\n\n1. Divya Residency · ₹4,200\nReply BOOK 1.'); assert.equal(saves, 1)
  w = world({hotelRates: async () => got(), run: async (a: any) => { await once(a); return result({final: {kind: 'handoff', text: 'other'}}) }}); assert.equal(await b.frontDoorLiveReply(ask, w.deps), null); assert.equal(saves, 1, 'not shown, so not saved')
  w = world({deadlineMs: 1000, hotelRates: async () => got(), run: async (a: any) => { await once(a); return new Promise(() => {}) }}); assert.equal(await b.frontDoorLiveReply(ask, w.deps), null); assert.equal(saves, 1)
  w = world({hotelRates: async () => ({text: '1. Nithin Inn · ₹5,100', save: async () => null}), run: async (a: any) => { await once(a); return result({final: {kind: 'reply', text: 'One option.'}, steps: [step('hotel_rates')]}) }})
  assert.match(String(await b.frontDoorLiveReply(ask, w.deps)), /^One option\.\n\nLive hotel rates came back, but I could not save the options/); 
  const src2 = readFileSync(new URL('../lib/agent/live-hotel-research.ts', import.meta.url), 'utf8'); assert.match(src2, /if \(params\.defer\) return \{[^\n]*save \}\n  const runId = await save\(\)/, 'the hotel handler itself still saves as before when not deferred')
}
// 10 Dec live: reminders set for Jan/Feb were reported as "may not have been set" because the context shows only the
// next ten. The model can now look them up, with the year, in the person's own time zone.
{
  const w = world({run: async (a: any) => { assert.equal(tool(a, 'reminders_find').klass, 'read')
    assert.equal(await tool(a, 'reminders_find').run({...a.actor, timezone: 'Asia/Kolkata'}, {term: 'Tomorrowland'}, {}), '1. Tomorrowland registration closes tomorrow · due Thu, 11 Feb, 2027, 7:30 pm')
    assert.equal(await tool(a, 'reminders_find').run(a.actor, {term: 'dentist'}, {}), 'No reminder still to come mentions "dentist".')
    assert.ok(a.ctx.sections[b.FRONT_DOOR_HANDLERS_TITLE].some((x: string) => /shows only the next ten/.test(x)))
    return result({final: {kind: 'reply', text: 'One Tomorrowland reminder is set.'}, steps: [step('reminders_find')]}) }})
  assert.equal(await b.frontDoorLiveReply({...base, text: 'What have I saved about Tomorrowland?'}, w.deps), 'One Tomorrowland reminder is set.')
}
// After the deadline a queued tool call does nothing.
{
  let late: any
  const w = world({deadlineMs: 1000, run: (a: any) => { late = a; return new Promise(() => {}) }})
  assert.equal(await b.frontDoorLiveReply(yes0(), w.deps), null)
  assert.match(await tool(late, 'reminder').run(late.actor, {text: 'x', date: '2027-01-30', time: '21:00'}, {}), /^Refused/); assert.match(await tool(late, 'watch_start').run(late.actor, {topic: 'abc def'}, {}), /^Refused/); assert.match(await tool(late, 'price_compare').run(late.actor, {request: 'Compare a on b and c'}, {}), /^Refused/)
  assert.equal(w.seen.reminders.length + w.seen.watches.length + w.seen.compares.length, 0)
}
// A waiting approval card: the message is left to the approval handlers.
{ const w = world({pendingApprovals: async () => 1}); assert.equal(await b.frontDoorLiveReply(base, w.deps), null); assert.equal(w.seen.runs.length, 0) }
// Reminders: saved through the injected writer, one call each, capped; the model's reply is used when it finishes.
const yes = {...base, text: 'Yes, set reminders for the registration deadline and both sale days'}
const callReminder = (a: any, n: number) => Promise.all(Array.from({length: n}, (_x, i) => a.tools.find((t: any) => t.name === 'reminder').run(a.actor, {text: 'Tomorrowland sale ' + i, date: '2027-01-30', time: '21:0' + i}, {})))
{
  const w = world({run: async (a: any) => { const out = await callReminder(a, 3); assert.ok(out.every((o: string) => o.startsWith('SET. '))); return result({final: {kind: 'reply', text: 'Three reminders set.'}, steps: [step('reminder', 'prepare'), step('reminder', 'prepare'), step('reminder', 'prepare')]}) }})
  assert.equal(await b.frontDoorLiveReply(yes, w.deps), 'Three reminders set.'); assert.equal(w.seen.reminders.length, 3); assert.equal(w.seen.reminders[0].time, '21:00')
}
{ const w = world({run: async (a: any) => { const out = await callReminder(a, 7); assert.equal(out.filter((o: string) => o.startsWith('SET. ')).length, b.FRONT_DOOR_REMINDERS); return result({steps: [step('reminder', 'prepare')]}) }}); await b.frontDoorLiveReply(yes, w.deps); assert.equal(w.seen.reminders.length, b.FRONT_DOOR_REMINDERS) }
// A writer failure is reported to the model as not set, and nothing is claimed.
{ const w = world({setReminder: async () => { throw new Error('mission_reminder_time_in_past') }, run: async (a: any) => { const out = await callReminder(a, 1); assert.match(out[0], /^NOT SET: mission_reminder_time_in_past/); return result({final: {kind: 'handoff', text: 'other'}}) }}); assert.equal(await b.frontDoorLiveReply(yes, w.deps), null) }
// Saved, then the pass hands off, errors or runs out of time: the saved reminders are confirmed in the writer's own
// words, so the message is not passed on and set twice.
{ const w = world({run: async (a: any) => { await callReminder(a, 2); return result({final: {kind: 'handoff', text: 'other'}}) }}); const out = await b.frontDoorLiveReply(yes, w.deps); assert.equal(String(out).split('\n\n').length, 2); assert.match(String(out), /remind you to Tomorrowland sale 0/) }
{ const w = world({deadlineMs: 1000, run: async (a: any) => { await callReminder(a, 1); return new Promise(() => {}) }}); assert.match(String(await b.frontDoorLiveReply(yes, w.deps)), /remind you to Tomorrowland sale 0/) }
// A numbered list written on one line is sent one item per line; other text is untouched.
assert.equal(b.frontDoorLines('Tomorrow, Thu 10 Dec: 1. 11:30 am: Standup 2. 11:30 am: FnB sync 3. 7:30 pm: ONDC. The first two overlap.'), 'Tomorrow, Thu 10 Dec:\n1. 11:30 am: Standup\n2. 11:30 am: FnB sync\n3. 7:30 pm: ONDC. The first two overlap.')
for (const same of ['Sale opens 6 Feb. 2. is not a list', 'Version 2. 1. something', 'a\n1. x 2. y', 'Costs ₹1. 5 items']) assert.equal(b.frontDoorLines(same), same)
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
// Wiring: once, at the front of the WhatsApp webhook (typed text only, off without the setting), before the handlers;
// not in the general-chat path and not inside the ambiguity guard any more, so one message is never run twice.
const pim = readFileSync(new URL('../lib/bot/process-message.ts', import.meta.url), 'utf8')
assert.equal(pim.includes('frontDoorLiveReply'), false)
const wa = readFileSync(new URL('../app/api/webhooks/whatsapp/route.ts', import.meta.url), 'utf8')
const at = wa.indexOf('m.frontDoorLiveReply('), brainAt = wa.indexOf('m.runBrain({ phone: from')
assert.equal(wa.split('frontDoorLiveReply(').length - 1, 1)
assert.ok(at > wa.indexOf('lib/memory/front-door') && at < brainAt && brainAt - at < 2500 && at < wa.indexOf('const jevClarify=jevClarificationReply') && at < wa.indexOf('const reminderAgent = await tryRunWhatsAppAgent'), 'after saved-trip memory, right before the existing brain call and every general handler')
assert.match(wa.slice(at - 400, at), /!preserveFriendFlow && !callCommand && !explicitMemoryForget && !explicitGmailSearch && !explicitFlightResearch && process\.env\.GOGO_BRAIN_FRONT_DOOR_LIVE && numMedia <= 0 && !incoming\.wasVoice && text\)/)
const src = readFileSync(new URL('../lib/agent/brain.ts', import.meta.url), 'utf8'), fn = src.slice(src.indexOf('export async function frontDoorLiveReply'), src.indexOf('export async function runBrain('))
assert.doesNotMatch(fn, /sendWhatsApp|saveConversation|agent_approvals|\.after\(/, 'the pass itself sends, saves and stages nothing')
assert.doesNotMatch(fn, /requireGovernance/)
assert.match(readFileSync(new URL('../lib/agent/brain-loop.ts', import.meta.url), 'utf8'), /const required=p\.requireGovernance\|\|selection&&selection\.kind!=='legacy'/, 'a Hachi-selected owner is still governed by the loop itself')
console.log('verify-front-door-live-dec09: ok')
