// 14 Nov follow-ups (owner: "build follow-ups in shadow" + "build follow-ups live for me only").
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as fu from '../lib/agent/follow-ups.ts'

let checks = 0
const ok = (c: unknown, m: string) => { assert.ok(c, m); checks++ }
const eq = (a: unknown, b: unknown, m: string) => { assert.deepEqual(a, b, m); checks++ }
const DAY = 86_400_000
const now = Date.parse('2026-11-14T06:00:00Z') // 11:30 IST
const tz = 'Asia/Kolkata'

// Owners and hours.
eq(fu.followupsLiveOwners({ GOGO_FOLLOWUPS_LIVE: '-884501501, abc, 12, -0' }), ['-884501501', '12'], 'live owners: exact ids only')
eq(fu.followupOwners({ GOGO_PROACTIVE_SHADOW: '-884501501,7', GOGO_FOLLOWUPS_LIVE: '-884501501' }).sort(), ['-884501501', '7'], 'shadow ∪ live, deduped')
ok(fu.inFollowupHours(now, tz) && !fu.inFollowupHours(Date.parse('2026-11-13T17:00:00Z'), tz) && !fu.inFollowupHours(Date.parse('2026-11-14T02:00:00Z'), tz), '8 am to 10 pm only (22:30 and 07:30 refused)')
ok(fu.followupClaimId('-1', '2026-11-14', 1) !== fu.followupClaimId('-1', '2026-11-14', 2) && /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/.test(fu.followupClaimId('-1', '2026-11-14', 1)), 'claim ids: uuid-shaped, one per slot')

// Deadline: earlier day, no newer mail, built from checked fields.
eq(fu.senderName('WeWork India <billing@wework.co.in>'), 'WeWork India', 'sender display name')
eq(fu.senderName('billing@wework.com'), 'Wework', 'bare address → domain name')
eq(fu.senderName('team@mail.wework.co.in'), 'Wework', 'multi-part domain → the brand label')
eq(fu.senderName('<a@b.com>'), 'B', 'angle-only address → its domain')
const dl = (o: Partial<fu.DeadlineItem>): fu.DeadlineItem => ({ key: 'deadline:m1', sender: 'WeWork India <billing@wework.co.in>', subject: 'Dues pending: keycards deactivate tomorrow', judgedAt: now - DAY, newerMail: false, ...o })
const d = fu.buildDeadline([dl({})], new Set(), now, tz)!
eq(d.text, 'WeWork India: I flagged yesterday’s mail “Dues pending: keycards deactivate tomorrow” as time-sensitive. I see no newer mail from them since. Has it been handled?', 'deadline line: sender + subject; the flag is worded as Gogo’s, not as a fact')
eq(fu.buildDeadline([dl({ newerMail: true })], new Set(), now, tz), null, 'newer mail from them: no follow-up')
eq(fu.buildDeadline([dl({ newerMail: null })], new Set(), now, tz), null, 'unknown inbox state: no follow-up')
eq(fu.buildDeadline([dl({ judgedAt: now - 3600_000 })], new Set(), now, tz), null, 'flagged today: the judge already covers today')
eq(fu.buildDeadline([dl({ judgedAt: now - 4 * DAY })], new Set(), now, tz), null, 'older than 3 days: dropped')
eq(fu.buildDeadline([dl({})], new Set(['deadline:m1']), now, tz), null, 'never repeated')

// Event step.
const ev = fu.buildEvent([{ key: 'event:e1:draft_unpublished:r2', title: "Divya's anniversary", why: 'It is in 8 days and still a draft, so there is no invitation link yet. Publish it when the details are right.', href: '/dashboard/events/e1' }], new Set(), 'https://app.askgogo.in')!
eq(ev.text, "Divya's anniversary: It is in 8 days and still a draft, so there is no invitation link yet. Publish it when the details are right.\nOpen: https://app.askgogo.in/dashboard/events/e1", 'event line from the event’s own fields + link')
ok(!/https?:/.test(ev.label), 'template label has no link')
eq(fu.buildEvent([{ key: 'k', title: 'X', why: 'y', href: 'https://evil.example/x' }], new Set(), 'https://app.askgogo.in')!.text, 'X: y', 'a non-dashboard href is never linked')

// Digest: what the person asked for, stale 2+ days, not asked in 7 days.
const loop = (id: string, o: any = {}) => ({ id, kind: 'commitment', title: `Task ${id}`, summary: '', priority: 0.7, source_type: 'conversation', source_id: id, evidence_json: {}, last_seen_at: new Date(now - 3 * DAY).toISOString(), ...o })
const dg = fu.buildDigest([loop('a', { priority: 0.9, title: "Nithin's farewell: headcount and budget" }), loop('b', { title: 'Goa flights: refresh the cheapest option' }), loop('c', { last_seen_at: new Date(now - DAY).toISOString() }), loop('d', { source_type: 'gmail_thread' }), loop('e', { kind: 'approval' }), loop('f', { title: 'pending' })], new Set(['open_loop:x']), now)!
eq(dg.keys, ['open_loop:a', 'open_loop:b'], 'only stale, own, non-approval, named items; priority order')
eq(dg.text, "Still want these moving?\n• Nithin's farewell: headcount and budget\n• Goa flights: refresh the cheapest option\n\nAsk *what needs my attention?* to drop or finish any of them.", 'digest has no numbers, so a late "mark 2 done" can never tick the wrong thing')
ok(!/\b(?:dismiss|mark)\s+\d/i.test(dg.text + dg.label), 'no numbered commands in the digest or its template label')
eq(fu.buildDigest([loop('j', { evidence_json: { jev_attention_state: 'needs_followup' } })], new Set(), now), null, 'a loop Gogo inferred from chat is never presented as something the person asked for')
eq(fu.buildDigest([loop('a')], new Set(['open_loop:a']), now), null, 'an item asked about in the last 7 days is not repeated')
ok(fu.buildDigest(Array.from({ length: 9 }, (_, i) => loop(String(i))), new Set(), now)!.keys.length === fu.DIGEST_MAX, 'at most 4 items')
ok(fu.buildDigest([loop('a')], new Set(), now)!.label.length <= 400, 'template label fits')

// Priority: deadline > event > digest (digest once a day).
eq(fu.pickFollowUp({ deadline: d, event: ev, digest: dg }, false)?.kind, 'deadline', 'deadline first')
eq(fu.pickFollowUp({ deadline: null, event: ev, digest: dg }, false)?.kind, 'event', 'then event')
eq(fu.pickFollowUp({ deadline: null, event: null, digest: dg }, true), null, 'digest at most once a day')

// Commands.
eq(['stop follow-ups', 'Stop followups.', 'pause follow ups', 'turn off follow-ups'].map(fu.parseFollowUpCommand), ['stop', 'stop', 'stop', 'stop'], 'stop phrasings')
eq(['start follow-ups', 'resume follow ups'].map(fu.parseFollowUpCommand), ['start', 'start'], 'start phrasings')
eq(['stop', 'follow up with Divya', 'stop the follow up reminder for Nithin'].map(fu.parseFollowUpCommand), [null, null, null], 'nothing else is taken as the command')

// Pass with fakes: shadow vs live, cap, claim, stop, outside hours.
function fakeDb(state: any) {
  return { from(table: string) {
    const f: Array<(r: any) => boolean> = []
    let insertRow: any = null
    const q: any = {
      select() { return q }, order() { return q }, limit() { return q }, gte(k: string, v: string) { f.push(r => String(r[k] || '') >= v); return q },
      eq(k: string, v: any) { f.push(r => (k === 'metadata_json->>kind' ? r.metadata_json?.kind : r[k]) === v); return q },
      in(k: string, vs: any[]) { f.push(r => vs.includes(r[k])); return q },
      insert(row: any) { insertRow = row; return q },
      async maybeSingle() { return { data: (state[table] || []).find((r: any) => f.every(p => p(r))) || null, error: null } },
      then(a: any, b: any) {
        if (insertRow) {
          if (state.failInsert) return Promise.resolve({ error: { code: 'XX', message: 'x' } }).then(a, b)
          const rows = state[table] = state[table] || []
          if (insertRow.id && rows.some((r: any) => r.id === insertRow.id)) return Promise.resolve({ error: { code: '23505' } }).then(a, b)
          rows.push({ created_at: new Date(state.now ?? Date.now()).toISOString(), ...insertRow }); return Promise.resolve({ error: null }).then(a, b)
        }
        return Promise.resolve({ data: (state[table] || []).filter((r: any) => f.every(p => p(r))).sort((x: any, y: any) => String(y.created_at).localeCompare(String(x.created_at))), error: null }).then(a, b)
      } }
    return q
  } }
}
const base = () => ({ now, users: [{ telegram_id: -884501501, whatsapp_id: '918884501501', timezone: tz, access_status: 'active' }], agent_open_loops: [loop('a', { telegram_id: '-884501501', status: 'active' })], agent_activity: [] as any[] })
const sends: any[] = []
const logs: any[] = []
const deps = (state: any, env: any) => ({ now: () => state.now, env, db: fakeDb(state), events: async () => [], newerMail: async () => false, quiet: async () => false, session: async () => true, shadowHistory: async () => [], log: async (_o: string, m: any) => { logs.push(m); return true }, send: async (to: string, text: string) => { sends.push({ to, text }); return { sid: 'SM' + sends.length } } })
{
  const { supabaseAdmin } = await import('../lib/supabase-admin')
  const savedRpc = supabaseAdmin.rpc
  const calls: Record<string, unknown>[] = []
  supabaseAdmin.rpc = (async (name: string, args: Record<string, unknown>) => {
    assert.equal(name, 'claim_notification_delivery')
    calls.push(args)
    return { data: false, error: null }
  }) as unknown as typeof supabaseAdmin.rpc
  try {
    const state = base()
    const selection = { GOGO_HACHI_ENFORCEMENT: '1', GOGO_HACHI_PERSONAL_OWNERS: '-884501501', GOGO_FOLLOWUPS_LIVE: '-884501501' }
    eq(await fu.runFollowUps('-884501501', deps(state, selection)), { ok: false, reason: 'skipped' }, 'governed follow-ups honor an existing notification claim')
    eq(sends.length, 0, 'a skipped governed claim never falls back to legacy WhatsApp')
    eq(calls.length, 1, 'exactly one receipt-backed claim')
    eq(calls[0].p_owner, '-884501501', 'receipt is owner-bound')
    eq(calls[0].p_key, 'followup:' + state.agent_activity[0].id, 'receipt pins the original daily claim')
    eq(state.agent_activity[0].metadata_json.delivery_key, calls[0].p_key, 'reply routing can check the exact receipt')
    const pending = { ...state, notification_deliveries: [
      { delivery_key: calls[0].p_key, owner_id: '-884501501', state: 'pending', attempts: 1, send_started_at: null, retry_at: new Date(now - 1).toISOString() },
    ] }
    eq(await fu.runFollowUps('-884501501', deps(pending, selection)), { ok: false, reason: 'skipped' }, 'retry uses the same receipt claim')
    eq(calls[1].p_key, calls[0].p_key, 'retry does not open a new daily slot')
    eq(state.agent_activity.length, 1, 'the original follow-up source is retained')
    eq(await fu.runFollowUps('-884501501', deps({ ...pending, agent_open_loops: [] }, selection)), { ok: true, reason: 'nothing_due' }, 'a resolved follow-up is no longer retried')
    eq(calls.length, 2, 'the old receipt is never reclaimed after the source stops qualifying')
    sends.length = 0
  } finally { supabaseAdmin.rpc = savedRpc }
}

const src = readFileSync('lib/agent/follow-ups.ts', 'utf8')
ok(/if \(!live\) \{\s*const logged = await \(deps\.log \|\| \(\(id, meta\) => logProactiveShadow\(id, 'followup', meta\)\)\)/.test(src), 'shadow owners only log; nothing is sent')
ok(src.indexOf("await followupsStopped(owner, db)") < src.indexOf('followupClaimId(owner, today, slot)'), 'stop is checked before any claim or send')
ok(src.indexOf("event_type: 'followup_sent'") < src.indexOf('(deps.send || defaultSend)('), 'record first, then send (a crash can only skip, never send twice)')
ok(/if \(error\) return true\s*\n\s*return data\?\.\[0\]\?\.event_type === 'followups_stopped'/.test(src), 'unreadable stop state counts as stopped')
ok(/session \? wa\.sendWhatsApp\(to, text\) : wa\.sendWhatsAppReminderTemplate\(to, label\)/.test(src), 'outside the 24-hour window the approved reminder template is used')
ok(!/anthropic|messages\.create|openai/i.test(src), 'no model call: every line is a template of checked fields')
ok(/sentToday >= FOLLOWUP_DAILY_CAP/.test(src) && fu.FOLLOWUP_DAILY_CAP === 2, 'at most 2 a day')

// Stopped state with fake db.
eq(await fu.followupsStopped('-1', fakeDb({ agent_activity: [{ telegram_id: '-1', event_type: 'followups_started', created_at: '2026-11-13T00:00:00Z' }, { telegram_id: '-1', event_type: 'followups_stopped', created_at: '2026-11-14T00:00:00Z' }] })), true, 'latest command wins: stopped')
eq(await fu.followupsStopped('-1', fakeDb({ agent_activity: [] })), false, 'no command: on (for live owners only)')
eq(await fu.handleFollowUpCommand('-1', 'stop follow-ups', fakeDb({ agent_activity: [] })), 'Follow-ups are off. Your reminders and watches keep running. Say *start follow-ups* to turn them back on.', 'stop reply')
ok(/could not save/.test(String(await fu.handleFollowUpCommand('-1', 'stop follow-ups', fakeDb({ agent_activity: [], failInsert: true })))), 'a failed stop says so; never claims it is off')

// Outside hours: nothing happens.
const night = { ...base(), now: Date.parse('2026-11-13T17:30:00Z') }
eq((await fu.runFollowUps('-884501501', deps(night, { GOGO_FOLLOWUPS_LIVE: '-884501501' }) as any)).reason, 'outside_hours', 'no follow-up at night')
eq(sends.length, 0, 'nothing sent at night')

// Live pass for the allowlisted owner: digest sent once, recorded first; second pass sends nothing.
const day = base()
const live = { GOGO_FOLLOWUPS_LIVE: '-884501501', GOGO_PROACTIVE_SHADOW: '-884501501' }
const r1: any = await fu.runFollowUps('-884501501', deps(day, live) as any)
eq([r1.mode, r1.kind, sends.length, sends[0]?.to], ['live', 'digest', 1, '918884501501'], 'live owner gets the digest on WhatsApp')
ok(day.agent_activity.some((r: any) => r.event_type === 'followup_sent' && r.metadata_json.slot === 1) && !day.agent_activity.some((r: any) => r.event_type === 'open_loops_list_shown'), 'claim recorded; no number binding written')
const r2: any = await fu.runFollowUps('-884501501', deps(day, live) as any)
eq([r2.reason, sends.length], ['nothing_due', 1], 'same day: the digest is not repeated')
// Cap: two already sent today → nothing, even with a deadline due.
const capped = base(); capped.agent_activity.push(...[1, 2].map(n => ({ id: 'x' + n, telegram_id: '-884501501', event_type: 'followup_sent', created_at: new Date(now - n * 3600_000).toISOString(), metadata_json: { kind: 'event', keys: ['event:' + n] } })))
eq((await fu.runFollowUps('-884501501', deps(capped, live) as any) as any).reason, 'daily_cap', 'never more than 2 a day')
// Stopped: nothing claimed or sent.
const stopped = base(); stopped.agent_activity.push({ telegram_id: '-884501501', event_type: 'followups_stopped', created_at: new Date(now - 3600_000).toISOString() })
const before = sends.length
eq([(await fu.runFollowUps('-884501501', deps(stopped, live) as any) as any).reason, sends.length - before], ['stopped', 0], 'stop follow-ups is respected')
ok(!stopped.agent_activity.some((r: any) => r.event_type === 'followup_sent'), 'stopped: no claim row')
// Shadow-only owner: logged, never sent.
const sh = base(); const beforeShadow = sends.length
const rs: any = await fu.runFollowUps('-884501501', deps(sh, { GOGO_PROACTIVE_SHADOW: '-884501501' }) as any)
eq([rs.mode, sends.length - beforeShadow, logs.at(-1)?.follow_up], ['shadow', 0, 'digest'], 'shadow owner: logged, nothing sent')
ok(!sh.agent_activity.some((r: any) => r.event_type === 'followup_sent'), 'shadow: no claim row')
// Send failure: claim stays (never retried), reported as outcome unknown.
const boom = base()
const rb: any = await fu.runFollowUps('-884501501', { ...deps(boom, live), send: async () => { throw new Error('timeout') } } as any)
eq(rb.reason, 'outcome_unknown', 'a failed send is outcome unknown')
eq((await fu.runFollowUps('-884501501', { ...deps(boom, live), send: async () => { throw new Error('x') } } as any) as any).reason, 'nothing_due', 'and is never sent again')

// Deadline from a real judge row shape (id, from_addr from lib/agent/email-judge-shadow.ts).
const dlState = base()
dlState.agent_activity.push({ telegram_id: '-884501501', event_type: 'proactive_shadow', created_at: new Date(now - 20 * 3600_000).toISOString(), metadata_json: { kind: 'email_judge', verdicts: [
  { id: 'm-wework', from_addr: 'billing@wework.co.in', sender: 'WeWork India <billing@wework.co.in>', subject: 'Keycards deactivate tomorrow unless dues are paid', important: true, kind: 'cutoff', phishing: false },
  { id: 'm-scam', from_addr: 'kyc@bank-update.co', sender: 'Bank', subject: 'KYC', important: false, kind: 'none', phishing: true } ] } })
const seenSenders: string[] = []
const rd: any = await fu.runFollowUps('-884501501', { ...deps(dlState, live), newerMail: async (_o: string, s: string) => { seenSenders.push(s); return false } } as any)
eq([rd.kind, seenSenders], ['deadline', ['billing@wework.co.in']], 'judge row → next-day deadline re-check, only for the important cutoff mail')
ok(/^WeWork India: I flagged yesterday’s mail “Keycards deactivate tomorrow unless dues are paid” as time-sensitive\./.test(sends.at(-1).text), 'deadline line sent from checked fields')
const judgeSrc = readFileSync('lib/agent/email-judge-shadow.ts', 'utf8')
ok(/return \{ id: e\.id, from_addr:/.test(judgeSrc), 'the judge records the message id and sender address the re-check needs')
ok(pulse_ok(), 'follow-ups run before the shadow-only passes')
function pulse_ok() { const p = readFileSync('lib/agent/autonomy-pulse.ts', 'utf8'); return p.indexOf('m.processFollowUps()') > 0 && p.indexOf('m.processFollowUps()') < p.indexOf('for(const owner of proactiveShadowOwners())') }

// Review fixes: quiet hours, recent chat list, overlapping passes, unconfirmed send, other mailbox, wording.
const qs = base()
eq((await fu.runFollowUps('-884501501', { ...deps(qs, live), quiet: async () => true } as any) as any).reason, 'quiet_hours', 'the person’s own quiet hours win')
const ov = base(); ov.agent_activity.push({ id: fu.followupClaimId('-884501501', '2026-11-14', 1), telegram_id: '-884501501', event_type: 'other', created_at: new Date(now).toISOString(), metadata_json: {} })
const ovBefore = sends.length
eq([(await fu.runFollowUps('-884501501', deps(ov, live) as any) as any).reason, sends.length - ovBefore], ['claimed_elsewhere', 0], 'slot taken by an overlapping pass: stop, never try the next slot with the same item')
const un = base()
eq((await fu.runFollowUps('-884501501', { ...deps(un, live), send: async () => ({}) } as any) as any).reason, 'outcome_unknown', 'no sid: outcome unknown')
const fuSrc = readFileSync('lib/agent/follow-ups.ts', 'utf8')
ok(/if \(!mailbox \|\| String\(access\.ownEmail \|\| ''\)\.toLowerCase\(\) !== mailbox\.toLowerCase\(\)\) return null/.test(fuSrc), 'a mail judged in another mailbox is never re-checked against the primary inbox')
ok(/if \(out\.length >= 3\) break\n    \}\n    if \(out\.length >= 3\) break/.test(fuSrc), 'at most 3 deadline items (both loops)')
const route = readFileSync('app/api/webhooks/whatsapp/route.ts', 'utf8')
ok(/parseRunCancel\(text\) \|\| isFollowUpCommand\(text\)\) \{/.test(route), 'the webhook gives "stop follow-ups" first refusal, so it reaches the bridge handler')
ok(/followupsLiveOwners\(\)\.filter\(o=>!shadowSet\.has\(o\)\)/.test(pulse_src()), 'live owners also get judge rows for the re-check')
function pulse_src() { return readFileSync('lib/agent/autonomy-pulse.ts', 'utf8') }

// Wiring.
const bridge = readFileSync('lib/agent/whatsapp-bridge.ts', 'utf8')
ok(bridge.indexOf("m.handleFollowUpCommand(String(actor.legacyTelegramId),params.text)") > 0 && bridge.indexOf("m.handleFollowUpCommand(String(actor.legacyTelegramId),params.text)") < bridge.indexOf('shouldHandleOpenLoopAction({actor'), 'stop/start command is routed before open-loop actions')
{ const { isFollowUpCommand } = await import('../lib/agent/follow-up-command.ts')
  ok(/const followUpCmd=isFollowUpCommand\(params\.text\)/.test(bridge) && ['stop follow-ups', 'Resume follow ups!', 'turn off followups'].every(t => isFollowUpCommand(t)) && !['follow up with Divya', 'stop the follow up reminder'].some(t => isFollowUpCommand(t)), 'bridge, webhook and parser share one definition of the command') }
const pulse = readFileSync('lib/agent/autonomy-pulse.ts', 'utf8')
ok(pulse.indexOf("m.processFollowUps()") > 0 && pulse.indexOf("m.processFollowUps()") < pulse.indexOf("mayVolunteer('check_in')"), 'follow-ups run before the quiet-rule return (live only for allowlisted owners)')
const loops = readFileSync('lib/agent/open-loops.ts', 'utf8')
ok(/const cutoff=new Date\(Date\.now\(\)-10\*60_000\)\.toISOString\(\)/.test(loops) && !/24\*3600_000/.test(loops.slice(loops.indexOf('async function recentOpenLoopListSnapshot'), loops.indexOf('async function recentOpenLoopListSnapshot') + 900)), 'numbers bind for the normal 10 minutes only (no 24 h digest binding)')


// 17 Nov live test: Gogo asked "Twilio: … Has it been handled?", the owner said "Yes", Gogo replied "I'm not sure
// what you're saying yes to". A short yes/no right after a follow-up answers it; anything less certain is left alone.
{
  const fc = await import('../lib/agent/follow-up-command.ts')
  eq(['Yes', 'yes.', 'Done', 'yes, done', 'handled 👍', 'Recharged', 'yes it has been', 'haan', 'ho gaya', 'done boss', '👍'].map(fc.parseFollowUpAnswer), Array(11).fill('handled'), 'handled phrasings')
  eq(['No', 'not yet', 'no, not yet', 'still pending', 'nahi', 'abhi nahi'].map(fc.parseFollowUpAnswer), Array(6).fill('not_yet'), 'not-yet phrasings')
  eq(['yes book it', 'yes please send the mail', 'no thanks cancel it', 'ok', 'yes to the Air India one', 'yes?', ''].map(fc.parseFollowUpAnswer), Array(7).fill(null), 'anything longer or vaguer is not an answer')
  eq([fc.parseFollowUpAnswerDetail('yes')?.doneWord, fc.parseFollowUpAnswerDetail('done')?.doneWord, fc.parseFollowUpAnswerDetail('yes, paid')?.doneWord], [false, true, true], 'yes vs a done-word')
  const sentAt = Date.parse('2026-11-17T02:40:00Z'), at = (ms: number) => new Date(ms).toISOString()
  // A small fake that really applies gte / gt / in / order, so the window and ordering are tested.
  const mk = (activity: any[], talk: any[] = [], reminders: any[] = [], fail: { insert?: boolean; talk?: boolean; reminders?: boolean } = {}, receipts: any[] = []) => {
    const inserted: any[] = []
    const from = (table: string) => {
      let rows: any[] = table === 'conversations' ? talk : table === 'reminders' ? reminders : table === 'notification_deliveries' ? receipts : activity
      const broken = (table === 'conversations' && fail.talk) || (table === 'reminders' && fail.reminders)
      const o: any = { select: () => o, eq: (k: string, v: string) => { if (table === 'notification_deliveries') rows = rows.filter(r => r[k] === v); return o },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        in: (k: string, vs: string[]) => { rows = rows.filter(r => vs.includes(r[k])); return o },
        gte: (k: string, v: string) => { rows = rows.filter(r => r[k] >= v); return o },
        gt: (k: string, v: string) => { rows = rows.filter(r => r[k] > v); return o },
        order: (k: string) => { rows = [...rows].sort((a, b) => String(b[k]).localeCompare(String(a[k]))); return o },
        limit: (n: number) => Promise.resolve(broken ? { data: null, error: { message: 'x' } } : { data: rows.slice(0, n), error: null }),
        insert: (row: any) => { inserted.push({ table, row }); return Promise.resolve({ error: fail.insert ? { message: 'x' } : null }) } }
      return o
    }
    return { db: { from }, inserted }
  }
  const sent = (kind = 'deadline') => ({ id: 'f1', event_type: 'followup_sent', created_at: at(sentAt), message: 'Twilio: I flagged yesterday’s mail “Action Required” as time-sensitive. Has it been handled?', metadata_json: { kind, keys: ['mail:1'] } })
  const O = '-884501501', t3 = sentAt + 180_000
  const live = mk([sent()])
  eq(await fu.handleFollowUpAnswer(O, 'Yes', live.db, t3), "Good, that's sorted. I won't ask about the Twilio mail again.", 'the live case: "Yes" three minutes after the follow-up')
  eq([live.inserted[0]?.row?.event_type, live.inserted[0]?.row?.metadata_json?.ref], ['followup_answered', 'f1'], 'the answer is recorded against that follow-up')
  const governed = { ...sent(), metadata_json: { ...sent().metadata_json, delivery_key: 'followup:f1' } }
  const receipt = { delivery_key: 'followup:f1', owner_id: O, state: 'delivered' }
  eq(await fu.handleFollowUpAnswer(O, 'Yes', mk([governed]).db, t3), null, 'a claim alone never binds an answer')
  eq(await fu.handleFollowUpAnswer(O, 'Yes', mk([governed], [], [], {}, [{ ...receipt, state: 'provider_accepted' }]).db, t3), null, 'provider acceptance is not delivery')
  eq(await fu.handleFollowUpAnswer(O, 'Yes', mk([governed], [], [], {}, [{ ...receipt, owner_id: '101' }]).db, t3), null, 'another owner’s receipt never binds an answer')
  ok(await fu.handleFollowUpAnswer(O, 'Yes', mk([governed], [], [], {}, [receipt]).db, t3), 'the exact delivered follow-up binds the answer')
  eq(await fu.handleFollowUpAnswer(O, 'Recharged', mk([sent()]).db, t3), "Good, that's sorted. I won't ask about the Twilio mail again.", 'a done-word answers a deadline follow-up')
  ok(/still open on your side/.test(String(await fu.handleFollowUpAnswer(O, 'not yet', mk([sent()]).db, t3))), 'not yet: offers a nudge')
  eq(await fu.handleFollowUpAnswer(O, 'Yes', mk([sent()], [{ role: 'assistant', created_at: at(sentAt + 60_000) }]).db, t3), null, 'Gogo said something else since: the yes is not taken')
  eq(await fu.handleFollowUpAnswer(O, 'Yes', mk([sent()], [{ role: 'user', created_at: at(sentAt + 60_000) }]).db, t3), null, 'the person said something else since')
  eq(await fu.handleFollowUpAnswer(O, 'done', mk([sent()], [], [{ id: 'r1', sent_at: at(sentAt + 60_000) }]).db, t3), null, 'a reminder fired since: "done" belongs to the reminder (review D1)')
  eq(await fu.handleFollowUpAnswer(O, 'done', mk([sent()], [], [{ id: 'r0', sent_at: at(sentAt - 60_000) }]).db, t3) !== null, true, 'an earlier reminder does not block')
  eq(await fu.handleFollowUpAnswer(O, 'Yes', mk([sent(), { id: 'a1', event_type: 'followup_answered', created_at: at(sentAt + 30_000), metadata_json: {} }]).db, t3), null, 'already answered: not taken twice (order applied)')
  eq(await fu.handleFollowUpAnswer(O, 'Yes', mk([sent()]).db, sentAt + fu.FOLLOWUP_ANSWER_WINDOW_MS + 60_000), null, 'older than 3 hours: not taken')
  eq(await fu.handleFollowUpAnswer(O, 'Yes', mk([]).db, t3), null, 'no follow-up: normal handling')
  eq(await fu.handleFollowUpAnswer(O, 'yes book it', live.db, t3), null, 'a yes with an instruction is never taken')
  eq(await fu.handleFollowUpAnswer(O, 'yes', mk([sent('digest')]).db, t3), "Okay, I'll keep them on your list.", 'digest: yes keeps them')
  eq(await fu.handleFollowUpAnswer(O, 'done', mk([sent('digest')]).db, t3), null, 'digest: a done-word is not an answer to "still want these moving?"')
  eq(await fu.handleFollowUpAnswer(O, 'yes', mk([sent('event')]).db, t3), null, 'event step is a statement: nothing binds')
  for (const fail of [{ insert: true }, { talk: true }, { reminders: true }]) eq(await fu.handleFollowUpAnswer(O, 'Yes', mk([sent()], [], [], fail).db, t3), null, `a ${Object.keys(fail)[0]} error means normal handling`)
  ok(/that mail/.test(fu.followUpAnswerReply('deadline', 'handled', 'A sender')), 'unknown sender reads naturally')
  const hook = readFileSync('app/api/webhooks/whatsapp/route.ts', 'utf8')
  const iAns = hook.indexOf('m.handleFollowUpAnswer(String(resolvedUser.telegramId), text)'), iBrain = hook.indexOf('m.runBrain({ phone: from')
  ok(iAns > 0 && iBrain > iAns, 'checked before the brain, which cannot see the follow-up text (review D3)')
}

console.log(`PASS verify-follow-ups-nov14: ${checks} checks`)
