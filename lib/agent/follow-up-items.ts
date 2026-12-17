// 17 Dec 2026 live (owner): at 8:10 Gogo's own follow-up said "Still want these moving? Follow up with Jayshree Mallaya,
// who is unavailable until next January". "Move the Jayshree Mallaya follow-up to 4 January 2027 at 10 am" then got
// "I could not resolve an exact Calendar event or reminder": typed-time routing only searches Calendar events and
// reminders, never the open items (agent_open_loops) a follow-up lists, and its pattern kept "10 am" and lost the date.
//
// This module lets the person move, snooze or close an item Gogo follows up on, by name or by replying to that
// follow-up message. Rules (owner, 17 Dec):
//  - Only the sender's own items are ever read or changed (every query is filtered on their telegram_id).
//  - A plain "done" / "snooze 10 mins" keeps going to normal reminders: this returns null unless the message names a
//    follow-up item or replies to a follow-up message.
//  - Never the wrong item: it acts only on one clear match. Two similar items, or an item and a normal reminder with
//    the same name, get a numbered question and nothing changes until the person picks.
//  - Nothing matches → plain words and the 2-3 closest items to pick from.
//  - Switch: GOGO_FOLLOWUP_ITEMS=off turns all of this off (docs/launch/kill-switches.md).
// No database change: holds use agent_open_loops.proactive_backoff_until (also next_check_at), and the WhatsApp id of a
// sent follow-up is an agent_activity row (followup_delivered) or notification_deliveries.provider_id (governed path).
import { supabaseAdmin } from '@/lib/supabase-admin'
import { normalizeTimezone, parseLocalDateTime } from '@/lib/timezone'

const DAY = 86_400_000
export const FOLLOWUP_ITEMS_SWITCH = 'GOGO_FOLLOWUP_ITEMS'
export const FOLLOWUP_CHOICE_WINDOW_MS = 30 * 60_000
const SENT_LOOKBACK_MS = 30 * DAY
const ID = /^-?[1-9]\d{0,19}$/

type Env = Record<string, string | undefined> | null | undefined

/** On unless GOGO_FOLLOWUP_ITEMS is off / 0 / false / paused / disabled (same words as the capability switches). */
export function followUpItemsEnabled(env: Env = (globalThis as any).process?.env): boolean {
  const v = String(env?.[FOLLOWUP_ITEMS_SWITCH] ?? '').trim().toLowerCase()
  return !['off', '0', 'false', 'paused', 'disabled'].includes(v)
}

// ---- dates in the person's time zone ---------------------------------------------------------------------------

const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const monthOf = (w: string) => MONTHS.indexOf(w.toLowerCase().slice(0, 3)) + 1
type Ymd = { y: number; m: number; d: number }

function localYmd(ms: number, tz: string): Ymd {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms))
  const g = (t: string) => Number(p.find(x => x.type === t)?.value)
  return { y: g('year'), m: g('month'), d: g('day') }
}
const ymdKey = (v: Ymd) => `${v.y}-${String(v.m).padStart(2, '0')}-${String(v.d).padStart(2, '0')}`
const validYmd = (v: Ymd) => { const t = new Date(Date.UTC(v.y, v.m - 1, v.d)); return t.getUTCFullYear() === v.y && t.getUTCMonth() === v.m - 1 && t.getUTCDate() === v.d }
const addDays = (v: Ymd, n: number): Ymd => { const t = new Date(Date.UTC(v.y, v.m - 1, v.d + n)); return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() } }
const cmpYmd = (a: Ymd, b: Ymd) => ymdKey(a).localeCompare(ymdKey(b))
const weekdayOf = (v: Ymd) => new Date(Date.UTC(v.y, v.m - 1, v.d)).getUTCDay()
function atLocal(v: Ymd, h: number, min: number, tz: string): number {
  return Date.parse(parseLocalDateTime({ date: ymdKey(v), time: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`, timezone: tz }).dueAtUtcISO)
}

/** "Mon, 4 Jan 2027 at 10:00 am" in the person's zone. */
export function whenLabel(ms: number, tz: string): string {
  const zone = normalizeTimezone(tz)
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(ms)).replace(/^(\w+),?\s/, '$1, ')
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(ms)).replace(/\s?([ap])\.?m\.?/i, (_, x) => ` ${x.toLowerCase()}m`)
  return `${day} at ${time}`
}

function parseClock(s: string): { h: number; min: number } | null {
  const t = s.trim().toLowerCase()
  if (t === 'noon' || t === 'midday') return { h: 12, min: 0 }
  const m = t.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/)
  if (!m) return null
  let h = Number(m[1]); const min = Number(m[2] || 0); const ap = m[3]?.[0]
  if (min > 59 || h > 23) return null
  if (ap) { if (h < 1 || h > 12) return null; h = h % 12 + (ap === 'p' ? 12 : 0) }
  else if (!m[2]) return null // a bare "10" is not a time
  return { h, min }
}

/** A date-only phrase relative to `ref` (a local day). Year-less dates take the next occurrence on or after ref. */
function parseDay(phrase: string, ref: Ymd): Ymd | 'unclear' | null {
  const p = phrase.trim().toLowerCase().replace(/^(?:on|the)\s+/, '').replace(/[.,!?]+$/, '').trim()
  if (!p) return null
  if (/^(?:today|tonight)$/.test(p)) return ref
  if (/^(?:tomorrow|tmrw|tmw)$/.test(p)) return addDays(ref, 1)
  let m = p.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (m) { const v = { y: +m[1], m: +m[2], d: +m[3] }; return validYmd(v) ? v : null }
  const withYear = (mo: number, d: number, y?: string): Ymd | null => {
    if (y) { const v = { y: +y, m: mo, d }; return validYmd(v) ? v : null }
    let v = { y: ref.y, m: mo, d }
    if (!validYmd(v) && !(mo === 2 && d === 29)) return null
    if (!validYmd(v) || cmpYmd(v, ref) < 0) v = { y: ref.y + 1, m: mo, d }
    return validYmd(v) ? v : null
  }
  m = p.match(new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH},?(?:\\s+(\\d{4}))?$`))
  if (m) return withYear(monthOf(m[2]), +m[1], m[3])
  m = p.match(new RegExp(`^${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?(?:\\s+(\\d{4}))?$`))
  if (m) return withYear(monthOf(m[1]), +m[2], m[3])
  m = p.match(new RegExp(`^(next\\s+|early\\s+|start\\s+of\\s+|beginning\\s+of\\s+)?${MONTH}(?:\\s+(\\d{4}))?$`))
  if (m) {
    const mo = monthOf(m[2])
    if (m[3]) return { y: +m[3], m: mo, d: 1 }
    if (mo > ref.m) return { y: ref.y, m: mo, d: 1 }
    if (mo < ref.m) return { y: ref.y + 1, m: mo, d: 1 }
    return /^next/.test(m[1] || '') ? { y: ref.y + 1, m: mo, d: 1 } : 'unclear' // "until December", said in December
  }
  if (/^next\s+week$/.test(p)) { const wd = weekdayOf(ref); return addDays(ref, ((8 - wd) % 7) || 7) }
  if (/^next\s+month$/.test(p)) return ref.m === 12 ? { y: ref.y + 1, m: 1, d: 1 } : { y: ref.y, m: ref.m + 1, d: 1 }
  if (/^next\s+year$/.test(p)) return { y: ref.y + 1, m: 1, d: 1 }
  m = p.match(/^(?:(next|this|coming)\s+)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/)
  if (m && WEEKDAYS.includes(m[2])) { const diff = (WEEKDAYS.indexOf(m[2]) - weekdayOf(ref) + 7) % 7; return addDays(ref, diff || 7) }
  return null
}

export type When = { at: number; label: string } | { error: 'unclear' | 'past' }

/** "4 January 2027 at 10 am", "tomorrow 9am", "next Monday", "a week", "10 mins". Default time 9:00 am. Pure. */
export function parseWhen(raw: string, now: number, tzIn?: string | null): When {
  const tz = normalizeTimezone(tzIn)
  let p = String(raw || '').trim().toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ')
  if (!p) return { error: 'unclear' }
  const rel = p.match(/^(?:in\s+|for\s+)?(a|an|one|\d{1,3})\s+(min|mins|minute|minutes|hour|hours|hr|hrs|day|days|week|weeks|month|months)$/)
  if (rel) {
    const n = /^\d/.test(rel[1]) ? Number(rel[1]) : 1, u = rel[2]
    if (n < 1) return { error: 'unclear' }
    if (/^(?:min|hour|hr)/.test(u)) { const at = now + n * (/^min/.test(u) ? 60_000 : 3_600_000); return { at, label: whenLabel(at, tz) } }
    const today = localYmd(now, tz)
    const day = /^day/.test(u) ? addDays(today, n) : /^week/.test(u) ? addDays(today, 7 * n) : (() => { const t = new Date(Date.UTC(today.y, today.m - 1 + n, today.d)); return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() } })()
    const at = atLocal(day, 9, 0, tz); return { at, label: whenLabel(at, tz) }
  }
  let clock: { h: number; min: number } | null = null
  const TIME = '(\\d{1,2}(?:[:.]\\d{2})?\\s*(?:am|pm|a\\.m\\.|p\\.m\\.)|\\d{1,2}:\\d{2}|noon|midday)'
  let m = p.match(new RegExp(`^(.*?)(?:,?\\s+(?:at|by|@)\\s+|,?\\s+)${TIME}$`))
  if (m && parseClock(m[2])) { clock = parseClock(m[2]); p = m[1].trim() }
  else if ((m = p.match(new RegExp(`^(?:at\\s+)?${TIME}(?:,?\\s+(?:on\\s+)?(.+))?$`))) && parseClock(m[1])) { clock = parseClock(m[1]); p = (m[2] || '').trim() }
  const today = localYmd(now, tz)
  let day: Ymd | 'unclear' | null
  if (!p) {
    if (!clock) return { error: 'unclear' }
    day = atLocal(today, clock.h, clock.min, tz) > now ? today : addDays(today, 1)
  } else day = parseDay(p, today)
  if (!day || day === 'unclear') return { error: 'unclear' }
  const at = atLocal(day, clock?.h ?? 9, clock?.min ?? 0, tz)
  if (at <= now) return { error: 'past' }
  return { at, label: whenLabel(at, tz) }
}

export type UntilDate = { status: 'none' } | { status: 'unclear'; phrase: string } | { status: 'date'; at: number; day: string }

/**
 * "who is unavailable until next January" → the start of 1 Jan 2027 in the person's zone, worked out from the day the
 * item was created (not today). Found only after an availability word, so a plain "until" in a task title is not read
 * as a hold. A phrase that cannot be read as one date is 'unclear'. Pure.
 */
export function parseUntilDate(text: string, createdAtMs: number, tzIn?: string | null): UntilDate {
  const tz = normalizeTimezone(tzIn)
  const t = String(text || '').replace(/\s+/g, ' ')
  const m = t.match(/\b(?:unavailable|not available|away|out of (?:the )?office|ooo|on leave|on vacation|on holiday|out of town|travell?ing|offline)\b[^.;\n]{0,30}?\b(?:until|till|til|through|thru)\s+([^.;,\n()]+)/i)
    || t.match(/\b(?:back|returns?|available)\s+(?:only\s+)?(?:on|in|from|after)\s+([^.;,\n()]+)/i)
  if (!m) return { status: 'none' }
  const phrase = m[1].trim().split(/\s+(?:and|but|so|then|to)\s+/i)[0].trim()
  if (!Number.isFinite(createdAtMs)) return { status: 'unclear', phrase }
  const day = parseDay(phrase.replace(/\s+(?:at|by)\s+.*$/i, ''), localYmd(createdAtMs, tz))
  if (!day || day === 'unclear') return { status: 'unclear', phrase }
  return { status: 'date', at: atLocal(day, 0, 0, tz), day: ymdKey(day) }
}

// ---- names -----------------------------------------------------------------------------------------------------

const STOP = new Set(['the', 'a', 'an', 'my', 'with', 'for', 'to', 'on', 'about', 'of', 'and', 'please', 'it', 'this', 'that', 'one',
  'follow', 'up', 'followup', 'followups', 'item', 'items', 'task', 'nudge', 'who', 'is', 're', 'regarding', 'from'])
export function nameTokens(s: unknown): string[] {
  return String(s ?? '').normalize('NFKC').toLowerCase().replace(/['’]s\b/g, '').split(/[^\p{L}\p{N}]+/u).filter(x => x && !STOP.has(x))
}
function lev(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3
  const d = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i
    for (let j = 1; j <= b.length; j++) { const tmp = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = tmp }
  }
  return d[b.length]
}
/** Every name word of the target appears, exactly, in the item's title. */
export function fullNameMatch(target: string[], title: string): boolean {
  const it = new Set(nameTokens(title))
  return target.length > 0 && target.some(t => t.length >= 3) && target.every(t => it.has(t))
}
/** 0..1, for "did you mean" only (never to act). */
export function nameScore(target: string[], title: string): number {
  const it = nameTokens(title)
  if (!target.length || !it.length) return 0
  let s = 0
  for (const t of target) {
    let best = 0
    for (const w of it) {
      if (w === t) { best = 1; break }
      if (t.length >= 4 && w.length >= 4 && (w.startsWith(t) || t.startsWith(w))) best = Math.max(best, 0.7)
      else if (t.length >= 5 && lev(t, w) <= 2) best = Math.max(best, 0.6)
    }
    s += best
  }
  return s / target.length
}

// ---- commands --------------------------------------------------------------------------------------------------

export type ItemCommand = { action: 'move' | 'close'; options: { target: string | null; when: string | null }[]; explicit: boolean }
const REF = /^(?:it|this|that|this one|that one|them)$/i

/** Pure. Every reading of the message as a move/snooze/close; the caller keeps the first whose date parses. */
export function parseItemCommand(raw: string): ItemCommand | null {
  const t = String(raw || '').trim().replace(/^please\s+/i, '').replace(/[.!]+$/, '').replace(/\s+/g, ' ')
  if (!t || t.length > 300) return null
  const explicit = /\b(?:follow[\s-]?ups?|nudges?)\b/i.test(t)
  const target = (s: string) => { const x = s.trim().replace(/^(?:the|my)\s+/i, ''); return !x || REF.test(x) ? null : x }
  let m = t.match(/^(move|reschedule|postpone|push(?:\s+back)?|shift|snooze|defer|delay)\s+(.+)$/i)
  if (m) {
    const body = m[2], options: ItemCommand['options'] = []
    const lead = body.match(/^(?:(?:it|this|that|this one|that one|them)\s+)?(?:to|until|till|til|for|on|by)\s+(.+)$/i)
    if (lead) options.push({ target: null, when: lead[1] })
    const re = /\s(?:to|until|till|til|for|on|by)\s/gi
    let k: RegExpExecArray | null
    while ((k = re.exec(body))) options.push({ target: target(body.slice(0, k.index)), when: body.slice(k.index + k[0].length) })
    options.push({ target: null, when: body }) // "snooze 10 mins" / "postpone a week" as a reply
    return { action: 'move', options, explicit }
  }
  if (/^(?:done|close it|drop it|dismiss it|close this|drop this|not needed|no longer needed)$/i.test(t)) return { action: 'close', options: [{ target: null, when: null }], explicit }
  m = t.match(/^(?:close|drop|dismiss)\s+(.+)$/i) || t.match(/^(?:done|finished)\s+with\s+(.+)$/i)
    || t.match(/^mark\s+(.+?)\s+(?:as\s+)?(?:done|completed?|closed|finished|handled|sorted)$/i)
    || t.match(/^(.+?)\s+is\s+(?:done|completed|closed|finished|handled|sorted)$/i)
  if (m) return { action: 'close', options: [{ target: target(m[1]), when: null }], explicit }
  return null
}

// ---- I/O -------------------------------------------------------------------------------------------------------

type Loop = { id: string; title: string; created_at?: string; proactive_backoff_until?: string | null }
type Reminder = { id: string; message: string; remind_at: string; timezone?: string | null }
type Option = { type: 'open_loop' | 'reminder'; id: string; title: string; remind_at?: string }
export type ItemReply = { text: string; changed: boolean }
export type ItemDeps = {
  db?: any
  now?: () => number
  env?: Env
  /** A normal reminder the person picked from a choice: moved through the existing reminder permission path. */
  moveReminder?: (r: Option, atIso: string, tz: string, text: string) => Promise<string>
  /** Calendar titles in the next 31 days (only asked for a clock-only move by name without "follow-up"). */
  calendarTitles?: () => Promise<string[]>
}
export type ItemParams = { owner: string; text: string; replyToSid?: string | null; timezone?: string | null; actor?: any }

const clean = (v: unknown, n = 160) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
const q = (s: string) => `“${clean(s, 140)}”`
/** The name as the person said it, without the word "follow-up" ("the Jayshree follow-up" → "Jayshree"). */
const spoken = (s: string) => String(s || "").replace(/\s*\b(?:follow[\s-]?ups?|nudges?)\b\s*/gi, " ").replace(/\s+/g, " ").trim() || String(s || "")
const NUMBER_REPLY = /^\s*(?:#|no\.?\s*|option\s+)?([1-4])\s*[.)]?\s*$|^\s*(?:the\s+)?(first|second|third|fourth)(?:\s+one)?\s*[.!]?\s*$/i
const SID = /^(?:SM|MM)[a-f0-9]{32}$|^wamid\.[A-Za-z0-9_=+\/-]{8,200}$/i

async function ownerLoops(db: any, owner: string): Promise<Loop[]> {
  const { data, error } = await db.from('agent_open_loops').select('id,title,created_at,proactive_backoff_until')
    .eq('telegram_id', owner).eq('status', 'active').order('updated_at', { ascending: false }).limit(200)
  if (error) throw new Error('followup_items_loops_unavailable')
  return (data || []).map((r: any) => ({ ...r, id: String(r.id), title: clean(r.title, 240) }))
}
async function ownerReminders(db: any, owner: string): Promise<Reminder[]> {
  const ownerKey = /^-?\d+$/.test(owner) && Number.isSafeInteger(Number(owner)) ? Number(owner) : owner
  const { data, error } = await db.from('reminders').select('id,message,remind_at,timezone,telegram_id')
    .eq('telegram_id', ownerKey).eq('sent', false).order('remind_at', { ascending: true }).limit(100)
  if (error) throw new Error('followup_items_reminders_unavailable')
  return (data || []).filter((r: any) => String(r.telegram_id) === owner).map((r: any) => ({ ...r, id: String(r.id), message: clean(r.message, 240) }))
}
/** open_loop ids Gogo has listed in a follow-up to this person in the last 30 days. */
async function sentLoopIds(db: any, owner: string, now: number): Promise<Set<string>> {
  const { data, error } = await db.from('agent_activity').select('id,created_at,metadata_json').eq('telegram_id', owner)
    .eq('event_type', 'followup_sent').gte('created_at', new Date(now - SENT_LOOKBACK_MS).toISOString()).order('created_at', { ascending: false }).limit(60)
  if (error) throw new Error('followup_items_history_unavailable')
  return new Set((data || []).flatMap((r: any) => Array.isArray(r.metadata_json?.keys) ? r.metadata_json.keys : []).map(String)
    .filter((k: string) => k.startsWith('open_loop:')).map((k: string) => k.slice('open_loop:'.length)))
}

/** The follow-up a WhatsApp reply points at: this owner's followup_sent row, found by the message id it was sent with. */
async function repliedFollowUp(db: any, owner: string, sid: string): Promise<{ id: string; keys: string[] } | null> {
  if (!SID.test(sid) || sid.length > 256) return null
  let ref: string | null = null
  const d = await db.from('agent_activity').select('metadata_json').eq('telegram_id', owner).eq('event_type', 'followup_delivered')
    .eq('metadata_json->>sid', sid).order('created_at', { ascending: false }).limit(1)
  if (!d.error && d.data?.[0]?.metadata_json?.ref) ref = String(d.data[0].metadata_json.ref)
  if (!ref) {
    const g = await db.from('notification_deliveries').select('delivery_key').eq('owner_id', owner).eq('provider_id', sid).limit(1)
    const key = !g.error ? String(g.data?.[0]?.delivery_key || '') : ''
    if (key.startsWith('followup:')) ref = key.slice('followup:'.length)
  }
  if (!ref) return null
  const s = await db.from('agent_activity').select('id,metadata_json').eq('telegram_id', owner).eq('event_type', 'followup_sent').eq('id', ref).limit(1)
  const row = !s.error ? s.data?.[0] : null
  if (!row || String(row.id) !== ref) return null
  return { id: ref, keys: Array.isArray(row.metadata_json?.keys) ? row.metadata_json.keys.map(String) : [] }
}

async function moveLoop(db: any, owner: string, loop: Loop, at: number, now: number, how: string): Promise<boolean> {
  const iso = new Date(at).toISOString(), stamp = new Date(now).toISOString()
  const { data, error } = await db.from('agent_open_loops').update({ proactive_backoff_until: iso, next_check_at: iso, updated_at: stamp })
    .eq('id', loop.id).eq('telegram_id', owner).eq('status', 'active').select('id')
  if (error || !Array.isArray(data) || data.length !== 1) return false
  await db.from('agent_activity').insert({ telegram_id: owner, event_type: 'followup_item_moved', message: `Follow-up moved: ${clean(loop.title, 180)}`,
    metadata_json: { loop_id: loop.id, until: iso, via: how } }).then(() => {}, () => {})
  return true
}
async function closeLoop(db: any, owner: string, loop: Loop, now: number, how: string): Promise<boolean> {
  const stamp = new Date(now).toISOString()
  const { data, error } = await db.from('agent_open_loops').update({ status: 'resolved', resolved_at: stamp, updated_at: stamp })
    .eq('id', loop.id).eq('telegram_id', owner).eq('status', 'active').select('id')
  if (error || !Array.isArray(data) || data.length !== 1) return false
  await db.from('agent_activity').insert({ telegram_id: owner, event_type: 'followup_item_closed', message: `Follow-up closed: ${clean(loop.title, 180)}`,
    metadata_json: { loop_id: loop.id, via: how } }).then(() => {}, () => {})
  return true
}

const NOT_SAVED = 'I couldn’t save that change, so nothing has changed. Please try again.'
async function apply(db: any, owner: string, loop: Loop, action: 'move' | 'close', when: { at: number; label: string } | null, now: number, how: string): Promise<ItemReply> {
  if (action === 'close') return await closeLoop(db, owner, loop, now, how)
    ? { text: `Closed: ${q(loop.title)}. I won’t follow up on it again.`, changed: true } : { text: NOT_SAVED, changed: false }
  return await moveLoop(db, owner, loop, when!.at, now, how)
    ? { text: `Done. I’ll hold ${q(loop.title)} until ${when!.label}, and won’t nudge you about it before then.`, changed: true } : { text: NOT_SAVED, changed: false }
}

async function askChoice(db: any, owner: string, now: number, intro: string, options: Option[], action: 'move' | 'close', when: { at: number; label: string } | null): Promise<ItemReply> {
  const lines = options.map((o, i) => `${i + 1}. ${o.type === 'reminder' ? 'Reminder' : 'Follow-up'}: ${q(o.title)}`)
  const doing = action === 'close' ? 'close' : `move to ${when!.label}`
  const text = `${intro}\n${lines.join('\n')}\n\nReply with the number to ${doing}. Nothing has changed yet.`
  const { error } = await db.from('agent_activity').insert({ telegram_id: owner, event_type: 'followup_item_choice', message: text.slice(0, 600),
    metadata_json: { action, at: when ? new Date(when.at).toISOString() : null, label: when?.label || null, options, prompt: text, created_ms: now } })
  if (error) return { text: `${intro}\n${lines.join('\n')}\n\nTell me which one by its full name. Nothing has changed.`, changed: false }
  return { text, changed: false }
}

/** A number reply to the last choice Gogo asked, only if that question is still the last thing said (30 min). */
async function answerChoice(db: any, owner: string, text: string, now: number, deps: ItemDeps, tz: string): Promise<ItemReply | null> {
  const m = text.match(NUMBER_REPLY)
  if (!m) return null
  const n = m[1] ? Number(m[1]) : ['first', 'second', 'third', 'fourth'].indexOf(m[2].toLowerCase()) + 1
  const { data, error } = await db.from('agent_activity').select('id,created_at,metadata_json,event_type').eq('telegram_id', owner)
    .in('event_type', ['followup_item_choice', 'followup_item_choice_used']).gte('created_at', new Date(now - FOLLOWUP_CHOICE_WINDOW_MS).toISOString())
    .order('created_at', { ascending: false }).limit(10)
  if (error) return null
  const choice = (data || []).find((r: any) => r.event_type === 'followup_item_choice')
  // A choice is answered once: any "used" row that points at it closes it.
  if (!choice || (data || []).some((r: any) => r.event_type === 'followup_item_choice_used' && String(r.metadata_json?.ref) === String(choice.id))) return null
  // Nothing else may have been said since the question: the newest conversation row must be that exact question.
  const talk = await db.from('conversations').select('role,content').eq('telegram_id', owner).order('created_at', { ascending: false }).limit(1)
  const last = !talk.error ? talk.data?.[0] : null
  if (!last || last.role !== 'assistant' || String(last.content) !== String(choice.metadata_json?.prompt)) return null
  const options: Option[] = Array.isArray(choice.metadata_json?.options) ? choice.metadata_json.options : []
  const picked = options[n - 1]
  if (!picked) return { text: `Please reply with a number from 1 to ${options.length}. Nothing has changed.`, changed: false }
  const used = await db.from('agent_activity').insert({ telegram_id: owner, event_type: 'followup_item_choice_used', message: 'Choice answered.', metadata_json: { ref: String(choice.id), picked: n } })
  if (used.error) return { text: NOT_SAVED, changed: false }
  const action = choice.metadata_json?.action === 'close' ? 'close' : 'move'
  const at = Date.parse(String(choice.metadata_json?.at || ''))
  const when = action === 'move' && Number.isFinite(at) ? { at, label: String(choice.metadata_json?.label || whenLabel(at, tz)) } : null
  if (action === 'move' && (!when || when.at <= now)) return { text: 'That time has already passed. Tell me the new date again. Nothing has changed.', changed: false }
  if (picked.type === 'reminder') {
    if (action === 'close') return { text: `${q(picked.title)} is a normal reminder. Reply *done* to it when it arrives, or say *delete reminder ${clean(picked.title, 60)}*. Nothing has changed.`, changed: false }
    if (!deps.moveReminder) return { text: NOT_SAVED, changed: false }
    return { text: await deps.moveReminder(picked, new Date(when!.at).toISOString(), tz, text).catch(() => NOT_SAVED), changed: true }
  }
  const loop = (await ownerLoops(db, owner)).find(l => l.id === picked.id)
  if (!loop) return { text: `${q(picked.title)} is no longer open, so nothing has changed.`, changed: false }
  return apply(db, owner, loop, action, when, now, 'choice')
}

function closest(target: string[], loops: Loop[], reminders: Reminder[]): Option[] {
  return [...loops.map(l => ({ type: 'open_loop' as const, id: l.id, title: l.title, s: nameScore(target, l.title) })),
    ...reminders.map(r => ({ type: 'reminder' as const, id: r.id, title: r.message, remind_at: r.remind_at, s: nameScore(target, r.message) }))]
    .filter(o => o.s >= 0.3).sort((a, b) => b.s - a.s).slice(0, 3).map(({ s, ...o }) => o)
}

/**
 * Move / snooze / close a follow-up item by name or by replying to the follow-up. Returns null to leave the message to
 * the existing handlers (no follow-up named, no follow-up replied to, or the switch is off).
 */
export async function tryFollowUpItemCommand(p: ItemParams, deps: ItemDeps = {}): Promise<ItemReply | null> {
  const env = deps.env === undefined ? (globalThis as any).process?.env : deps.env
  if (!followUpItemsEnabled(env)) return null
  const owner = String(p.owner || '')
  if (!ID.test(owner)) return null
  const db = deps.db || supabaseAdmin, now = (deps.now || Date.now)(), tz = normalizeTimezone(p.timezone)
  const text = String(p.text || '').trim()

  const chosen = await answerChoice(db, owner, text, now, deps, tz)
  if (chosen) return chosen
  const cmd = parseItemCommand(text)
  if (!cmd) return null

  // Pick the reading whose date parses (a title may itself contain "to" or "for").
  const pickOption = (opts: ItemCommand['options']) => {
    if (cmd.action === 'close') return { opt: opts[0], when: null as { at: number; label: string } | null, error: null as null | 'unclear' | 'past' }
    let error: 'unclear' | 'past' = 'unclear'
    for (const o of opts) { const w = parseWhen(o.when || '', now, tz); if (!('error' in w)) return { opt: o, when: w, error: null }; if (w.error === 'past') error = 'past' }
    return { opt: null, when: null, error }
  }

  // 1. A reply to one of Gogo's follow-up messages: only that message's items.
  const sid = String(p.replyToSid || '').trim()
  if (sid) {
    const sent = await repliedFollowUp(db, owner, sid)
    if (!sent) return null // a reply to a normal reminder (or anything else) keeps its existing handling
    const ids = sent.keys.filter(k => k.startsWith('open_loop:')).map(k => k.slice('open_loop:'.length))
    if (!ids.length) return null
    const loops = (await ownerLoops(db, owner)).filter(l => ids.includes(l.id))
    const picked = pickOption(cmd.options)
    if (cmd.action === 'move' && !picked.when) return { text: picked.error === 'past' ? 'That time has already passed. Tell me a future date, for example *move it to 4 January 2027 at 10 am*. Nothing has changed.' : 'To which date? For example *move it to 4 January 2027 at 10 am*. Nothing has changed.', changed: false }
    if (!loops.length) return { text: 'Everything in that follow-up is already closed, so nothing has changed.', changed: false }
    const named = picked.opt?.target ? nameTokens(picked.opt.target) : []
    const hits = named.length ? loops.filter(l => fullNameMatch(named, l.title)) : loops
    if (hits.length === 1) return apply(db, owner, hits[0], cmd.action, picked.when, now, 'reply')
    if (!hits.length) return askChoice(db, owner, now, `I couldn’t find ${q(spoken(picked.opt!.target!))} in that follow-up. It listed:`, loops.slice(0, 4).map(l => ({ type: 'open_loop', id: l.id, title: l.title })), cmd.action, picked.when)
    return askChoice(db, owner, now, 'That follow-up listed more than one item. Which one?', hits.slice(0, 4).map(l => ({ type: 'open_loop', id: l.id, title: l.title })), cmd.action, picked.when)
  }

  // 2. By name. Without the word "follow-up", only items Gogo actually followed up on, so normal commands keep working.
  const named = cmd.options.filter(o => o.target)
  if (!named.length) return null
  if (named.every(o => /\breminders?\b/i.test(o.target!) && !/\bfollow[\s-]?ups?\b/i.test(o.target!))) return null
  const picked = pickOption(named)
  // When no date parses, still try the first reading so a named item gets a "which date?" instead of silence.
  const opt = picked.opt || named[0]
  const target = nameTokens(opt.target)
  if (!target.length) return null
  const [loops, reminders] = await Promise.all([ownerLoops(db, owner), ownerReminders(db, owner)])
  const sentIds = cmd.explicit ? null : await sentLoopIds(db, owner, now)
  const loopHits = loops.filter(l => fullNameMatch(target, l.title) && (!sentIds || sentIds.has(l.id)))
  const reminderHits = reminders.filter(r => fullNameMatch(target, r.message))
  if (!loopHits.length) {
    if (!cmd.explicit) return null // not a follow-up command: the existing handlers answer as before
    const near = closest(target, loops, reminders)
    const intro = `I couldn’t find a follow-up called ${q(spoken(opt.target!))}.`
    if (!near.length) return { text: `${intro} Say *what needs my attention?* to see your open items. Nothing has changed.`, changed: false }
    if (cmd.action === 'move' && !picked.when) return { text: `${intro} The closest are:\n${near.map((o, i) => `${i + 1}. ${o.type === 'reminder' ? 'Reminder' : 'Follow-up'}: ${q(o.title)}`).join('\n')}\n\nTell me which one and the new date. Nothing has changed.`, changed: false }
    return askChoice(db, owner, now, `${intro} Did you mean one of these?`, near, cmd.action, picked.when)
  }
  if (cmd.action === 'move' && !picked.when) return { text: picked.error === 'past' ? `That time has already passed. Tell me a future date for ${q(loopHits[0].title)}. Nothing has changed.` : `To which date? For example *move the ${clean(spoken(opt.target!), 60)} follow-up to 4 January 2027 at 10 am*. Nothing has changed.`, changed: false }
  const options: Option[] = [...loopHits.slice(0, 3).map(l => ({ type: 'open_loop' as const, id: l.id, title: l.title })),
    ...reminderHits.slice(0, 2).map(r => ({ type: 'reminder' as const, id: r.id, title: r.message, remind_at: r.remind_at }))]
  if (reminderHits.length) return askChoice(db, owner, now, 'A follow-up and a normal reminder both match that name. Which one?', options, cmd.action, picked.when)
  if (loopHits.length > 1) return askChoice(db, owner, now, 'More than one follow-up matches that name. Which one?', options, cmd.action, picked.when)
  // A clock-only move by name without "follow-up" could be meant for a Calendar event of the same name: ask.
  if (!cmd.explicit && cmd.action === 'move' && deps.calendarTitles && /^(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s+(?:today|tomorrow))?$/i.test(String(opt.when || '').trim())) {
    const titles = await deps.calendarTitles().catch(() => null)
    if (!titles || titles.some(t => fullNameMatch(target, t))) return { text: `Do you mean the follow-up ${q(loopHits[0].title)} or a Calendar event? Say *move the ${clean(spoken(opt.target!), 60)} follow-up to …* for the follow-up. Nothing has changed.`, changed: false }
  }
  return apply(db, owner, loopHits[0], cmd.action, picked.when, now, cmd.explicit ? 'name' : 'name_sent')
}

/** For a normal reminder picked from a choice: the same permission path typed-time routing uses (auto / ask). */
export function reminderMoverFor(actor: any): NonNullable<ItemDeps['moveReminder']> {
  return async (r, atIso, tz, text) => {
    const { capabilityPermissionLevel } = await import('./adaptive-autonomy')
    const { pendingReminderUpdate, stageReminderUpdate } = await import('./reminder-update')
    const level = await capabilityPermissionLevel(actor.legacyTelegramId, 'reminders')
    if (level !== 'auto' && level !== 'ask') return 'Your reminder permission does not allow changes. No reminder was moved.'
    const prior = await pendingReminderUpdate(actor, r.id)
    if (prior) return prior.text
    if (level === 'ask') return (await stageReminderUpdate(actor, { reminderId: r.id, title: r.title, oldTime: String(r.remind_at), newTime: atIso, timezone: tz }, text, 'whatsapp')).text
    const { data, error } = await supabaseAdmin.from('reminders').update({ remind_at: atIso }).eq('telegram_id', actor.legacyTelegramId).eq('id', r.id)
      .eq('remind_at', String(r.remind_at)).eq('sent', false).select('id,remind_at').maybeSingle()
    if (error || !data || Date.parse(String(data.remind_at)) !== Date.parse(atIso)) return 'The reminder changed or its update could not be verified. Nothing will be retried automatically.'
    return `Reminder moved: ${q(r.title)} is now set for ${whenLabel(Date.parse(atIso), tz)}.`
  }
}

/** Calendar titles in the next 31 days; no Calendar connected → none. Any other failure throws (the caller then asks). */
export function calendarTitlesFor(actor: any): NonNullable<ItemDeps['calendarTitles']> {
  return async () => {
    const { calendarAccessForUpdate } = await import('./calendar-update')
    const { fetchPrimaryCalendarEvents } = await import('@/lib/google-calendar')
    let access: any
    try { access = await calendarAccessForUpdate(actor, true) } catch (e: any) { if (e?.message === 'calendar_not_connected') return []; throw e }
    const now = Date.now()
    const events = await fetchPrimaryCalendarEvents(access.token, new Date(now - DAY).toISOString(), new Date(now + 31 * DAY).toISOString(), 'FOLLOWUP_ITEMS_CALENDAR_READ_FAILED')
    return (events || []).map((e: any) => String(e?.summary || '')).filter(Boolean)
  }
}

/** Plain-words fallback for typed-time routing when nothing matched: the 2-3 closest items, or null. */
export async function closestItemsText(owner: string, target: string, extra: { title: string; kind: 'Reminder' | 'Calendar event' }[], db: any = supabaseAdmin): Promise<string | null> {
  if (!followUpItemsEnabled() || !ID.test(String(owner))) return null
  const words = nameTokens(String(target).replace(/\s+(?:to|on|for)\s+.*\d.*$/i, ''))
  if (!words.length) return null
  const loops = await ownerLoops(db, String(owner)).catch(() => [] as Loop[])
  const ranked = [...extra.map(e => ({ ...e, s: nameScore(words, e.title) })), ...loops.map(l => ({ title: l.title, kind: 'Follow-up' as const, s: nameScore(words, l.title) }))]
    .filter(x => x.s >= 0.3).sort((a, b) => b.s - a.s).slice(0, 3)
  const shown = clean(String(target).replace(/\s+(?:to|on|for)\s+.*\d.*$/i, ''), 80)
  if (!ranked.length) return `I couldn’t find anything called “${shown}” in your reminders, calendar or follow-ups. Nothing has changed. Tell me its exact name, or say *list my reminders*.`
  return `I couldn’t find anything called “${shown}”. Nothing has changed. The closest I have:\n${ranked.map((x, i) => `${i + 1}. ${x.kind}: ${q(x.title)}`).join('\n')}\n\nTell me which one by its name.`
}
