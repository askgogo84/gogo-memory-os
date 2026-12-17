// "Your Daily Connect-Standup starts at 11:30am, in about 8 minutes" + the Meet link (23 Oct, Instinct side by side).
// Every minute (autonomous-runs cron): meetings already found by the open-loops sync (meeting_prep items, complete
// calendar reads only) that start in the next 10 minutes get ONE WhatsApp nudge with the join link. No calendar
// call here; the delivery ledger key makes it once per meeting; the owner's Calendar topic and quiet hours apply.
import { supabaseAdmin } from '@/lib/supabase-admin'
import { sendWhatsApp } from '@/lib/whatsapp'
import { deliverNotification } from '@/lib/services/notification-delivery'
import { recordCostEvent } from '@/lib/services/cost-guard'
import { getAlertPreferences, isQuietHour } from './alert-preferences'
import { safeMeetLink } from './meeting-prep'

const MIN = 60_000
export const NUDGE_LEAD_MIN = 10

export function meetingNudgeText(p: { name: string; startsAt: string; meetLink?: string | null; now: number; tz: string }): string {
  const start = Date.parse(p.startsAt)
  const mins = Math.max(1, Math.round((start - p.now) / MIN))
  const at = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: p.tz }).format(new Date(start)).replace(' ', '')
  const link = safeMeetLink(p.meetLink)
  return `📅 Your ${p.name} starts at ${at}, in about ${mins} minute${mins === 1 ? '' : 's'}.${link ? `\n${link}` : ''}`
}

/** A service-role meeting notification must never infer a recipient from an imprecise owner. */
function canonicalMeetingOwner(value: unknown): { id: string; numeric: number } | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null
  const id = String(value)
  if (!/^-?[1-9]\d*$/.test(id)) return null
  const numeric = Number(id)
  return Number.isSafeInteger(numeric) && String(numeric) === id ? { id, numeric } : null
}

async function verifiedMeetingRecipient(ownerId: string): Promise<{ whatsappId: string; timezone: string } | null> {
  try {
    const { data, error } = await supabaseAdmin.from('users')
      .select('telegram_id,whatsapp_id,timezone,access_status')
      .eq('telegram_id', ownerId).maybeSingle()
    if (error || !data || canonicalMeetingOwner(data.telegram_id)?.id !== ownerId || data.access_status === 'blocked') return null
    const whatsappId = String(data.whatsapp_id || '').trim()
    if (!whatsappId) return null
    return { whatsappId, timezone: String(data.timezone || 'Asia/Kolkata') }
  } catch { return null }
}

/** 13 Nov proactive comparison, shadow only: the nudge each shadow owner WOULD get now, once per meeting. Never sends. */
export async function runMeetingNudgeShadow(now = new Date(), owners: string[] = []) {
  if (!owners.length) return { logged: 0 }
  const { shadowText, logProactiveShadow, recentShadowRows } = await import('./proactive-shadow')
  const nowIso = now.toISOString(), soon = new Date(now.getTime() + NUDGE_LEAD_MIN * MIN + 30_000).toISOString()
  const { data, error } = await supabaseAdmin.from('agent_open_loops').select('id,telegram_id,source_id,title,due_at,evidence_json')
    .eq('source_type', 'meeting_prep').eq('status', 'active').in('telegram_id', owners).gt('due_at', nowIso).lte('due_at', soon).order('due_at', { ascending: true }).limit(20)
  if (error || !data?.length) return { logged: 0 }
  let logged = 0
  const priorByOwner = new Map<string, Set<string> | null>()
  for (const loop of data as any[]) {
    const identity = canonicalMeetingOwner(loop.telegram_id)
    if (!identity || !owners.includes(identity.id) || !loop.source_id) continue
    const key = `meeting-nudge/${loop.source_id}`
    // One read per owner per run, not per meeting per minute.
    if (!priorByOwner.has(identity.id)) { const rows = await recentShadowRows(identity.id, 'meeting', 48); priorByOwner.set(identity.id, rows ? new Set(rows.map(r => String(r.meta.key))) : null) }
    const prior = priorByOwner.get(identity.id)
    if (!prior || prior.has(key)) continue
    prior.add(key)
    const [prefs, user] = await Promise.all([getAlertPreferences(identity.id).catch(() => null), verifiedMeetingRecipient(identity.id)])
    const tz = user?.timezone || 'Asia/Kolkata'
    let hour = NaN
    try { hour = Number(new Intl.DateTimeFormat('en-US', { hour: '2-digit', hourCycle: 'h23', timeZone: tz }).format(now)) } catch { /* held below */ }
    const hold = !prefs || !user ? 'recipient_unverified' : prefs.topics.calendar === false ? 'calendar_topic_off' : !Number.isFinite(hour) || isQuietHour(prefs, hour) ? 'quiet_hours' : null
    const ev = loop.evidence_json || {}
    const name = String(ev.meetingName || String(loop.title || '').replace(/^Prepare for\s+/i, '').replace(/\s+·\s+.*$/, '') || 'meeting').slice(0, 100)
    const text = meetingNudgeText({ name, startsAt: String(ev.startsAt || loop.due_at), meetLink: ev.meetLink, now: now.getTime(), tz })
    if (await logProactiveShadow(identity.id, 'meeting', { key, would_send: shadowText(text, 400), would_hold: hold, starts_at: String(ev.startsAt || loop.due_at) })) logged++
  }
  return { logged }
}

export async function processMeetingNudges(now = new Date(), limit = 30) {
  // 13 Nov proactive comparison: shadow owners are evaluated even while volunteered nudges are off. Never sends.
  const { proactiveShadowOwners, withShadowBudget } = await import('./proactive-shadow')
  await withShadowBudget(() => runMeetingNudgeShadow(now, proactiveShadowOwners()), 10_000).catch(() => console.error('PROACTIVE_SHADOW_FAILED:', JSON.stringify({ kind: 'meeting' })))
  // 4 Nov quiet WhatsApp: no volunteered meeting nudges (the meeting stays in the calendar and on the dashboard).
  const { mayVolunteer } = await import('@/lib/channels/proactive-policy')
  if (!mayVolunteer('meeting_nudge')) return { sent: 0, skipped: 0, quiet: true } as any
  const nowIso = now.toISOString(), soon = new Date(now.getTime() + NUDGE_LEAD_MIN * MIN + 30_000).toISOString()
  const { data, error } = await supabaseAdmin.from('agent_open_loops').select('id,telegram_id,source_id,title,due_at,evidence_json')
    .eq('source_type', 'meeting_prep').eq('status', 'active').gt('due_at', nowIso).lte('due_at', soon).order('due_at', { ascending: true }).limit(limit)
  if (error) throw new Error(`meeting_nudge_read_failed:${error.message}`)
  let sent = 0, skipped = 0
  for (const loop of (data || []) as any[]) {
    const identity = canonicalMeetingOwner(loop.telegram_id)
    if (!identity) { skipped++; continue }
    const { id: tg, numeric: owner } = identity
    const prefs = await getAlertPreferences(tg).catch(() => null)
    const user = await verifiedMeetingRecipient(tg)
    if (!prefs || !user) { skipped++; continue }
    const tz = user.timezone
    let hour = NaN
    try {
      hour = Number(new Intl.DateTimeFormat('en-US', { hour: '2-digit', hourCycle: 'h23', timeZone: tz }).format(now))
    } catch { /* Unknown timezone: hour stays NaN and the nudge is skipped below. */ }
    if (!Number.isFinite(hour) || prefs.topics.calendar === false || isQuietHour(prefs, hour)) { skipped++; continue }
    const recipient = user.whatsappId
    const ev = loop.evidence_json || {}
    const name = String(ev.meetingName || String(loop.title || '').replace(/^Prepare for\s+/i, '').replace(/\s+·\s+.*$/, '') || 'meeting').slice(0, 100)
    const message = meetingNudgeText({ name, startsAt: String(ev.startsAt || loop.due_at), meetLink: ev.meetLink, now: now.getTime(), tz })
    const governance = async () => (globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT === '1'
      ? (await import('./governed-model-call')).selectedModelOwner(tg).kind : 'legacy'
    const selected = await governance()
    if (selected === 'invalid') { skipped++; continue }
    const ready = async () => {
        try {
          const { data: again, error: loopError } = await supabaseAdmin.from('agent_open_loops')
            .select('status,due_at,telegram_id,source_id,evidence_json,title').eq('id', loop.id).eq('telegram_id', tg).maybeSingle()
          if (loopError || canonicalMeetingOwner(again?.telegram_id)?.id !== tg ||
            again?.status !== 'active' || String(again.due_at) !== String(loop.due_at)) return false
          if (selected === 'governed' && (again.source_id !== loop.source_id || again.title !== loop.title ||
              JSON.stringify(again.evidence_json) !== JSON.stringify(loop.evidence_json) ||
              !(Date.parse(String(again.due_at)) > Date.now()) || !mayVolunteer('meeting_nudge'))) return false
          const [currentUser, currentPrefs] = await Promise.all([
            verifiedMeetingRecipient(tg),
            getAlertPreferences(tg).catch(() => null),
          ])
          if (!currentUser || currentUser.whatsappId !== recipient || !currentPrefs ||
            currentPrefs.topics.calendar === false) return false
          const hour = Number(new Intl.DateTimeFormat('en-US', {
            hour: '2-digit', hourCycle: 'h23', timeZone: currentUser.timezone,
          }).format(new Date()))
          return !isQuietHour(currentPrefs, hour)
        } catch { return false }
      }
    const key = `meeting-nudge/${loop.source_id}`
    let status: string
    if (selected === 'governed') {
      if (!loop.source_id) { skipped++; continue }
      const { deliverProactiveWhatsApp } = await import('./proactive-whatsapp-delivery')
      status = await deliverProactiveWhatsApp({ key, source: 'watch_alert', owner: tg, phone: recipient,
        text: message, purpose: { reminderTemplate: 'plain' }, ready }).catch(() => 'failed')
    } else {
      status = await deliverNotification({ key, source: 'watch_alert', owner, channel: 'whatsapp', due: nowIso,
        deadline: Date.now() + 20_000, prepare: async () => {}, ready,
        accepted: async () => { await recordCostEvent({ telegramId: tg, category: 'whatsapp_outbound', metadata: { source: 'meeting_nudge' } }).catch(() => {}) },
        send: async token => {
          if (await governance() !== 'legacy') {
            const { GovernedWhatsAppBlocked } = await import('@/lib/services/delivery-state')
            throw new GovernedWhatsAppBlocked('meeting_governance_changed')
          }
          return String((await sendWhatsApp(recipient, message, null, token))?.sid || '')
        },
      }).catch(() => 'failed')
    }
    if (['provider_accepted', 'delivered', 'read', 'sent'].includes(String(status))) sent++
  }
  return { checked: (data || []).length, sent, skipped }
}
