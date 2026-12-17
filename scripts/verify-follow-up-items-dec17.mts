// 17 Dec 2026 live (owner): 8:10 am Gogo sent "Still want these moving? Follow up with Jayshree Mallaya, who is
// unavailable until next January". 12:53 pm "Move the Jayshree Mallaya follow-up to 4 January 2027 at 10 am" got
// "I could not resolve an exact Calendar event or reminder…". These checks use those exact messages.
import assert from 'node:assert/strict'
import * as items from '../lib/agent/follow-up-items.ts'
import * as fu from '../lib/agent/follow-ups.ts'

let checks = 0
const ok = (c: unknown, m: string) => { assert.ok(c, m); checks++ }
const eq = (a: unknown, b: unknown, m: string) => { assert.deepEqual(a, b, m); checks++ }
const tz = 'Asia/Kolkata'
const OWNER = '-884501501', OTHER = '7700112233'
const NOW = Date.parse('2026-12-17T07:23:00Z') // 12:53 pm IST
const NUDGE_AT = '2026-12-17T02:40:00Z' // 8:10 am IST
const NUDGE_SID = 'SM' + 'a'.repeat(32), REMINDER_SID = 'SM' + 'b'.repeat(32)
const MOVE = 'Move the Jayshree Mallaya follow-up to 4 January 2027 at 10 am'
const JAYSHREE = 'Follow up with Jayshree Mallaya, who is unavailable until next January'
const JAN4_10AM = '2027-01-04T04:30:00.000Z'

// ---- fake Supabase: records every query so ownership can be checked ----
function fakeDb(state: Record<string, any[]>) {
  const log: { table: string; op: string; filters: [string, any][] }[] = []
  const get = (r: any, k: string) => k.startsWith('metadata_json->>') ? r.metadata_json?.[k.slice(16)] : r[k]
  return { log, state, from(table: string) {
    const f: ((r: any) => boolean)[] = [], filters: [string, any][] = []
    let op = 'select', payload: any = null, asc = false, lim = 1000, orderKey = 'created_at'
    const q: any = {
      select() { return q }, limit(n: number) { lim = n; return q },
      order(k: string, o: any) { orderKey = k; asc = !!o?.ascending; return q },
      eq(k: string, v: any) { filters.push([k, v]); f.push(r => String(get(r, k)) === String(v)); return q },
      in(k: string, vs: any[]) { filters.push([k, vs]); f.push(r => vs.map(String).includes(String(get(r, k)))); return q },
      gte(k: string, v: string) { f.push(r => String(r[k] || '') >= v); return q },
      gt(k: string, v: string) { f.push(r => String(r[k] || '') > v); return q },
      insert(row: any) { op = 'insert'; payload = row; return q },
      update(row: any) { op = 'update'; payload = row; return q },
      async maybeSingle() { return q.then((x: any) => ({ data: x.data?.[0] || null, error: x.error })) },
      then(a: any, b: any) {
        log.push({ table, op, filters })
        const rows = state[table] = state[table] || []
        if (op === 'insert') { rows.push({ id: `${table}-${rows.length + 1}`, created_at: new Date(NOW).toISOString(), ...payload }); return Promise.resolve({ data: null, error: null }).then(a, b) }
        const hit = rows.filter(r => f.every(p => p(r)))
        if (op === 'update') { hit.forEach(r => Object.assign(r, payload)); return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null }).then(a, b) }
        const sorted = [...hit].sort((x, y) => String(x[orderKey] ?? '').localeCompare(String(y[orderKey] ?? '')) * (asc ? 1 : -1))
        return Promise.resolve({ data: sorted.slice(0, lim), error: null }).then(a, b)
      } }
    return q
  } }
}
const loop = (id: string, title: string, owner = OWNER, o: any = {}) => ({ id, telegram_id: owner, status: 'active', kind: 'followup', source_type: 'conversation',
  title, summary: '', priority: 0.7, evidence_json: {}, created_at: '2026-12-10T05:00:00Z', last_seen_at: '2026-12-10T05:00:00Z', updated_at: '2026-12-10T05:00:00Z', ...o })
const nudge = (keys: string[]) => [
  { id: 'fs1', telegram_id: OWNER, event_type: 'followup_sent', created_at: NUDGE_AT, metadata_json: { kind: 'digest', keys } },
  { id: 'fd1', telegram_id: OWNER, event_type: 'followup_delivered', created_at: NUDGE_AT, metadata_json: { ref: 'fs1', sid: NUDGE_SID } },
]
const world = (o: { loops?: any[]; reminders?: any[]; activity?: any[] } = {}) => fakeDb({
  agent_open_loops: o.loops ?? [loop('11', JAYSHREE), loop('99', 'Follow up with Jayshree Mallaya about the contract', OTHER)],
  reminders: o.reminders ?? [], agent_activity: o.activity ?? nudge(['open_loop:11']), conversations: [], notification_deliveries: [],
})
const run = (db: any, text: string, replyToSid: string | null = null, env: any = {}) =>
  items.tryFollowUpItemCommand({ owner: OWNER, text, replyToSid, timezone: tz }, { db, now: () => NOW, env })
const row = (db: any, id: string) => db.state.agent_open_loops.find((r: any) => r.id === id)

// 1. The exact 12:53 message moves the 8:10 item to 4 Jan 2027, 10:00 am IST.
{
  const db = world()
  const r = await run(db, MOVE)
  ok(r?.changed, 'exact 12:53 message: the follow-up is moved')
  eq(row(db, '11').proactive_backoff_until, JAN4_10AM, 'held until 4 Jan 2027 10:00 IST (stays quiet until then)')
  eq(row(db, '11').next_check_at, JAN4_10AM, 'next check is the same time')
  eq(r!.text, `Done. I’ll hold “${JAYSHREE}” until Mon, 4 Jan 2027 at 10:00 am, and won’t nudge you about it before then.`, 'plain confirmation names the item and the date')
  ok(!row(db, '99').proactive_backoff_until, 'another person’s item with the same name is never touched')
  ok(!/could not resolve/i.test(r!.text), 'the 17 Dec error is gone')
}

// 2. The same message sent as a WhatsApp reply to the 8:10 follow-up; short replies to it work too.
{
  const db = world()
  ok((await run(db, MOVE, NUDGE_SID))?.changed && row(db, '11').proactive_backoff_until === JAN4_10AM, 'reply to the 8:10 message: moved')
  const db2 = world()
  ok((await run(db2, 'move it to 4 January 2027 at 10 am', NUDGE_SID))?.changed && row(db2, '11').proactive_backoff_until === JAN4_10AM, 'reply "move it to …": moved')
  const db3 = world()
  ok((await run(db3, 'snooze for a week', NUDGE_SID))?.changed && row(db3, '11').proactive_backoff_until === '2026-12-24T03:30:00.000Z', 'reply "snooze for a week": 24 Dec 9 am')
  const db4 = world()
  ok((await run(db4, 'done', NUDGE_SID))?.changed && row(db4, '11').status === 'resolved', 'reply "done" to the follow-up closes it')
  const db5 = world()
  ok((await run(db5, 'Close the Jayshree Mallaya follow-up'))?.changed && row(db5, '11').status === 'resolved', 'close by name')
}

// 3. Normal reminders keep their existing handling: plain "done" / "snooze 10 mins" are not taken.
{
  const db = world()
  for (const t of ['done', 'Done', 'snooze 10 mins', 'snooze 10m', 'snooze tomorrow', 'snooze it for 10 mins', 'cancel reminder'])
    eq(await run(db, t), null, `"${t}" without a follow-up reply stays with reminders`)
  eq(await run(db, 'done', REMINDER_SID), null, '"done" replying to a reminder stays with reminders')
  eq(await run(db, 'snooze 10 mins', REMINDER_SID), null, '"snooze 10 mins" replying to a reminder stays with reminders')
  eq(await run(db, 'Move my 3 pm meeting to 4 pm'), null, 'a Calendar move is not taken')
  eq(await run(db, 'Move the dentist reminder to 5 pm'), null, 'a named reminder move is not taken')
  ok(!db.log.some(e => e.op === 'update'), 'nothing was written')
}

// 4. Two items with similar names: ask, change nothing; the number reply moves only the picked one.
{
  const db = world({ loops: [loop('11', JAYSHREE), loop('12', 'Follow up with Jayshree Malhotra on the venue quote')], activity: nudge(['open_loop:11', 'open_loop:12']) })
  const r = await run(db, 'Move the Jayshree follow-up to 4 January 2027 at 10 am')
  ok(r && !r.changed && /More than one follow-up matches/.test(r.text) && /1\. Follow-up: “Follow up with Jayshree Mallaya/.test(r.text) && /2\. Follow-up: “Follow up with Jayshree Malhotra/.test(r.text), 'first name only: numbered question')
  ok(!row(db, '11').proactive_backoff_until && !row(db, '12').proactive_backoff_until, 'nothing moved while unsure')
  db.state.conversations.push({ telegram_id: OWNER, role: 'user', content: 'Move the Jayshree follow-up…', created_at: '2026-12-17T07:23:01Z' }, { telegram_id: OWNER, role: 'assistant', content: r!.text, created_at: '2026-12-17T07:23:02Z' })
  const picked = await run(db, '2')
  ok(picked?.changed && row(db, '12').proactive_backoff_until === JAN4_10AM && !row(db, '11').proactive_backoff_until, 'reply 2 moves Malhotra only')
  eq(await run(db, '2'), null, 'the same choice cannot be used twice')
  const db2 = world({ loops: [loop('11', JAYSHREE), loop('12', 'Follow up with Jayshree Malhotra on the venue quote')], activity: nudge(['open_loop:11', 'open_loop:12']) })
  ok((await run(db2, MOVE))?.changed && row(db2, '11').proactive_backoff_until === JAN4_10AM && !row(db2, '12').proactive_backoff_until, 'full name: only Mallaya moves')
  const db3 = world({ loops: [loop('11', JAYSHREE), loop('12', 'Follow up with Jayshree Malhotra on the venue quote')] })
  const asked = await run(db3, 'Move the Jayshree follow-up to 4 January 2027 at 10 am')
  db3.state.conversations.push({ telegram_id: OWNER, role: 'assistant', content: 'Something else Gogo said later', created_at: '2026-12-17T07:24:00Z' })
  ok(asked && !asked.changed && await run(db3, '1') === null, 'a number after something else was said is not bound to the old question')
}

// 5. Nothing matches: plain words and the closest items; nothing changes.
{
  const db = world()
  const r = await run(db, 'Move the Jayshri Malaya follow-up to 4 January 2027 at 10 am')
  ok(r && !r.changed && /^I couldn’t find a follow-up called “Jayshri Malaya”\. Did you mean one of these\?\n1\. Follow-up: “Follow up with Jayshree Mallaya, who is unavailable until next January”/.test(r.text), 'misspelt name: plain words + closest item')
  ok(!/Calendar event or reminder\. Please name or select/.test(r!.text), 'no technical wording')
  ok(!row(db, '11').proactive_backoff_until, 'a near match is never moved without a pick')
  const r2 = await run(world(), 'Move the Priya Raman follow-up to 4 January 2027 at 10 am')
  ok(r2 && !r2.changed && /I couldn’t find a follow-up called “Priya Raman”/.test(r2.text), 'nothing close: plain words, nothing changed')
}

// 6. Only the sender's items: another person's same-named item is never read into the answer or changed.
{
  const db = world({ loops: [loop('99', 'Follow up with Jayshree Mallaya about the contract', OTHER)], activity: [] })
  const r = await run(db, MOVE)
  ok(r && !r.changed && !/contract/.test(r.text), 'another owner’s item is not offered')
  ok(!row(db, '99').proactive_backoff_until, 'and not moved')
  ok(db.log.filter(e => ['agent_open_loops', 'reminders', 'agent_activity', 'conversations'].includes(e.table) && e.op !== 'insert')
    .every(e => e.filters.some(([k, v]) => k === 'telegram_id' && String(v) === OWNER)), 'every read and write is filtered on the sender')
  const other = await items.tryFollowUpItemCommand({ owner: OTHER, text: MOVE, replyToSid: NUDGE_SID, timezone: tz }, { db: world(), now: () => NOW, env: {} })
  eq(other, null, 'replying with someone else’s follow-up message id binds nothing')
}

// 7. A normal reminder and a follow-up with the same name: ask which.
{
  const db = world({ reminders: [{ id: 'r1', telegram_id: Number(OWNER), message: 'Call Jayshree Mallaya', remind_at: '2026-12-18T04:30:00Z', sent: false, timezone: tz }] })
  const r = await run(db, MOVE)
  ok(r && !r.changed && /A follow-up and a normal reminder both match/.test(r.text) && /Reminder: “Call Jayshree Mallaya”/.test(r.text), 'asks follow-up or reminder')
  ok(!row(db, '11').proactive_backoff_until && db.state.reminders[0].remind_at === '2026-12-18T04:30:00Z', 'nothing changed')
}

// 8. "Until next January" is worked out from the day the item was created, in the person's zone.
{
  const u = items.parseUntilDate(JAYSHREE, Date.parse('2026-12-10T05:00:00Z'), tz)
  eq(u, { status: 'date', at: Date.parse('2026-12-31T18:30:00Z'), day: '2027-01-01' }, 'created 10 Dec 2026 → 1 Jan 2027 00:00 IST')
  eq((items.parseUntilDate(JAYSHREE, Date.parse('2027-02-01T05:00:00Z'), tz) as any).day, '2028-01-01', 'created Feb 2027 → Jan 2028')
  eq((items.parseUntilDate('Ping Arun, out of office till 5 Jan', Date.parse('2026-12-20T05:00:00Z'), tz) as any).day, '2027-01-05', 'day + month, next occurrence')
  eq((items.parseUntilDate('Ravi is back on 12 March 2027', Date.parse('2026-12-20T05:00:00Z'), tz) as any).day, '2027-03-12', '"back on"')
  eq(items.parseUntilDate('Chase Meera, away until after the audit', Date.parse('2026-12-10T05:00:00Z'), tz).status, 'unclear', 'not a date → unclear')
  eq(items.parseUntilDate('Sunil unavailable until December', Date.parse('2026-12-10T05:00:00Z'), tz).status, 'unclear', '"until December" said in December → unclear')
  eq(items.parseUntilDate('Wait until Friday to send the deck', Date.parse('2026-12-10T05:00:00Z'), tz).status, 'none', 'a plain "until" is not an availability hold')
  eq((items.parseUntilDate('Follow up with Asha, on leave until next January', Date.parse('2026-12-31T19:00:00Z'), tz) as any).day, '2028-01-01', 'zone matters: 31 Dec 19:00 UTC is already 1 Jan in India')
}

// 9. The digest: no nudge before that date; snoozed items stay quiet; an unclear date is asked once.
{
  const base = { kind: 'followup', source_type: 'conversation', evidence_json: {}, priority: 0.7, last_seen_at: '2026-12-10T05:00:00Z', created_at: '2026-12-10T05:00:00Z' }
  const L = (id: string, title: string, o: any = {}) => ({ id, title, ...base, ...o })
  eq(fu.buildDigest([L('11', JAYSHREE)], new Set(), Date.parse(NUDGE_AT), tz), null, 'the 8:10 nudge on 17 Dec is no longer sent')
  eq(fu.buildDigest([L('11', JAYSHREE)], new Set(), Date.parse('2027-01-02T03:00:00Z'), tz)?.keys, ['open_loop:11'], 'from January it can be nudged again')
  eq(fu.buildDigest([L('5', 'Send Kiran the deck', { proactive_backoff_until: '2026-12-20T00:00:00Z' })], new Set(), NOW, tz), null, 'snoozed: quiet until proactive_backoff_until')
  eq(fu.buildDigest([L('5', 'Send Kiran the deck', { proactive_backoff_until: '2026-12-16T00:00:00Z' })], new Set(), NOW, tz)?.keys, ['open_loop:5'], 'a passed snooze does not block')
  const unclear = fu.buildDigest([L('7', 'Chase Meera, away until after the audit')], new Set(), NOW, tz)!
  ok(unclear.untilAsk?.[0] === '7' && /When should I check back on this\?/.test(unclear.text), 'unclear date: asked once, in the digest')
  eq(fu.buildDigest([L('7', 'Chase Meera, away until after the audit')], new Set(), NOW, tz, new Set(['7'])), null, 'already asked: not nudged daily')
  eq(fu.buildDigest([L('7', 'Chase Meera, away until after the audit', { proactive_backoff_until: '2026-12-16T00:00:00Z' })], new Set(), NOW, tz, new Set(['7']))?.keys, ['open_loop:7'], 'after the person gave a date and it passed: nudged normally')
  eq(fu.buildDigest([L('11', JAYSHREE)], new Set(), Date.parse(NUDGE_AT), tz, new Set(), { GOGO_FOLLOWUP_ITEMS: 'off' })?.keys, ['open_loop:11'], 'switch off: the old digest behaviour for dates')
}

// 10. The switch turns the command handling off.
eq(await run(world(), MOVE, null, { GOGO_FOLLOWUP_ITEMS: 'off' }), null, 'GOGO_FOLLOWUP_ITEMS=off: not handled')
ok(items.followUpItemsEnabled({}) && !items.followUpItemsEnabled({ GOGO_FOLLOWUP_ITEMS: 'Disabled' }), 'on by default; off words')

// 11. Dates the person types.
{
  const w = (s: string) => { const r = items.parseWhen(s, NOW, tz); return 'error' in r ? r.error : new Date(r.at).toISOString() }
  eq(w('4 January 2027 at 10 am'), JAN4_10AM, 'day month year at time')
  eq(w('January 4, 2027 10am'), JAN4_10AM, 'month day, year time')
  eq(w('4 jan at 10:00'), JAN4_10AM, 'no year: next 4 Jan')
  eq(w('tomorrow'), '2026-12-18T03:30:00.000Z', 'tomorrow: 9 am')
  eq(w('next monday 11 am'), '2026-12-21T05:30:00.000Z', 'next Monday 11 am')
  eq(w('a week'), '2026-12-24T03:30:00.000Z', 'a week: 9 am')
  eq(w('2 hours'), '2026-12-17T09:23:00.000Z', 'two hours from now')
  eq(w('1 December 2026'), 'past', 'a past date is refused')
  eq(w('soon'), 'unclear', 'not a date')
  eq(w('10'), 'unclear', 'a bare number is not a time')
}

console.log(`FOLLOW_UP_ITEMS_DEC17 ${checks} checks passed`)
