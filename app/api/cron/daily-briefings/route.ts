import { withDeliveryHeartbeat } from '@/lib/services/delivery-monitoring'
import { NextRequest, NextResponse } from 'next/server'
import { isCronAuthorized } from '@/lib/security/cron-auth'
import { sendWhatsApp } from '@/lib/whatsapp'
import { deliverNotification, reconcileBriefingEmailReceipts } from '@/lib/services/notification-delivery'
import { isSuppressed } from '@/lib/bot/handlers/reminder-optout'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { buildMorningBriefing } from '@/lib/bot/handlers/morning-briefing'
import { buildThrowbackLine } from '@/lib/bot/handlers/throwback'
import { sendAskGogoEmail } from '@/lib/email/resend'
import { renderDailyBriefEmail } from '@/lib/email/daily-brief'
import { buildDailyBriefUnsubscribeUrl } from '@/lib/email/daily-brief-unsubscribe'
import { pruneForwardedEmailInDb } from '@/lib/email/retention'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

function nowIstParts() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date())

  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00'

  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
    minute: Number(get('minute')),
  }
}

function minutesSinceMidnight(timeValue: string | null | undefined) {
  const [hh, mm] = (timeValue || '08:00').split(':')
  return Number(hh || 8) * 60 + Number(mm || 0)
}

function shouldRunForTime(timeValue: string | null | undefined, nowMinutes: number) {
  const target = minutesSinceMidnight(timeValue)
  return nowMinutes >= target
}

function normalizePhone(value: string | null | undefined) {
  return (value || '').replace(/^whatsapp:/, '').trim()
}

async function alreadyWhatsappSentToday(telegramId: number, today: string) {
  const marker = `ASKGOGO_DAILY_BRIEFING_SENT:${today}`

  const { data, error } = await supabaseAdmin
    .from('memories')
    .select('id')
    .eq('telegram_id', telegramId)
    .eq('content', marker)
    .limit(1)

  if (error) throw new Error('legacy_briefing_marker_read_failed')
  return Boolean(data?.length)
}

async function markWhatsappSentToday(telegramId: number, today: string) {
  const { error } = await supabaseAdmin.from('memories').insert({
    telegram_id: telegramId,
    content: `ASKGOGO_DAILY_BRIEFING_SENT:${today}`,
  })
  if (error) throw new Error('legacy_briefing_marker_write_failed')
}

async function alreadyEmailSentToday(telegramId: number, today: string) {
  const { data, error } = await supabaseAdmin
    .from('daily_brief_email_log')
    .select('id')
    .eq('telegram_id', telegramId)
    .eq('local_date', today)
    .limit(1)

  if (error) throw new Error(`daily_brief_email_log read failed: ${error.message}`)
  return Boolean(data?.length)
}

function tomorrowIstStartIso(now=new Date()) {
  const key=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(now)
  const start=new Date(`${key}T00:00:00+05:30`)
  start.setUTCDate(start.getUTCDate()+1)
  return start.toISOString()
}

async function weekAheadSummary(telegramId: number): Promise<string | null> {
  // Today's events/reminders are already shown in the daily briefing. The week-ahead
  // section starts tomorrow so Sunday does not repeat the same flight/water reminders.
  const startIso = tomorrowIstStartIso()
  const weekIso = new Date(Date.parse(startIso) + 7 * 864e5).toISOString()
  const { data } = await supabaseAdmin
    .from('reminders')
    .select('message, remind_at')
    .eq('telegram_id', telegramId)
    .eq('sent', false)
    .gte('remind_at', startIso)
    .lt('remind_at', weekIso)
    .order('remind_at', { ascending: true })
    .limit(6)
  const rows = data || []
  if (!rows.length) return '🗓️ *Week ahead*: nothing scheduled yet — a clean slate.'
  const fmt = (iso: string) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso))
  const lines = rows.map((r: any) => `• ${fmt(r.remind_at)} — ${(r.message || 'Reminder')}`)
  return `🗓️ *Week ahead* (${rows.length} upcoming):\n${lines.join('\n')}`
}

function firstName(value: string | null | undefined) {
  return (value || 'there').trim().split(/\s+/)[0] || 'there'
}

export async function GET(req: NextRequest) {
  if (!isCronAuthorized(req)) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  // 4 Nov quiet WhatsApp: no scheduled morning briefing; people get it by asking ("good morning", "brief me").
  const { mayVolunteer } = await import('@/lib/channels/proactive-policy')
  if (!mayVolunteer('morning_briefing')) return NextResponse.json({ ok: true, skipped: 'quiet_whatsapp' })
  return withDeliveryHeartbeat('briefing', () => runDelivery(req))
}

async function runDelivery(req: NextRequest) {
  const deadline = Date.now() + 45000
  const now = nowIstParts()
  const nowMinutes = now.hour * 60 + now.minute
  const failures: { owner?: number; channel: string; status: string }[] = []
  let sentWhatsapp = 0, sentEmail = 0, checked = 0
  // Prune stale forwarded mail even if that owner has stopped forwarding.
  // Do not read mail content, wait for inbound mail, or permit an unbounded delete.
  try { await pruneForwardedEmailInDb() }
  catch (error) {
    console.error('FORWARDED_EMAIL_RETENTION_FAILED:', (error as Error)?.message || 'unknown')
    failures.push({ channel: 'email_retention', status: 'prune_failed' })
  }
  try {
    const receiptFailures = await reconcileBriefingEmailReceipts(Math.min(deadline, Date.now() + 8000))
    if (receiptFailures) failures.push({ channel: 'email_receipt', status: 'reconciliation_failed' })
    const { data: saved, error: cursorError } = await supabaseAdmin.from('delivery_scan_cursors').select('cursor_value').eq('source', 'briefing').maybeSingle()
    if (cursorError) throw new Error('briefing_cursor_read_failed')
    // Service-role scan cursors may be BIGINT strings. Never round one through Number:
    // a rounded cursor can skip a distinct tenant or revisit another tenant's work.
    const storedCursor = saved?.cursor_value
    const cursorText = storedCursor == null ? String(Number.MIN_SAFE_INTEGER) : String(storedCursor)
    if ((storedCursor != null && typeof storedCursor !== 'string' && (typeof storedCursor !== 'number' || !Number.isSafeInteger(storedCursor))) ||
        !/^(?:0|-?[1-9]\d*)$/.test(cursorText) ||
        BigInt(cursorText) < BigInt('-9223372036854775808') || BigInt(cursorText) > BigInt('9223372036854775807')) {
      throw new Error('briefing_cursor_identity_invalid')
    }
    let cursor = cursorText
    let exhausted = false
    let stopScan = false
    while (Date.now() < deadline && checked < 500) {
      const { data: users, error } = await supabaseAdmin.from('users')
        .select('telegram_id, name, whatsapp_id, email, briefing_enabled, briefing_time, weekly_brief, daily_brief_email_enabled')
        .or('briefing_enabled.eq.true,daily_brief_email_enabled.eq.true').gt('telegram_id', cursor)
        .order('telegram_id', { ascending: true }).limit(50)
      if (error) throw new Error('briefing_users_read_failed')
      if (!users?.length) { exhausted = true; break }
      for (const user of users) {
        if (Date.now() >= deadline) break
        // A persisted signed BIGINT owner must be exact BEFORE any private summary,
        // consent check, idempotency key, unsubscribe token, or notification job.
        const persistedOwner = user.telegram_id
        const ownerExact = typeof persistedOwner === 'string' || typeof persistedOwner === 'number' ? String(persistedOwner) : ''
        if ((typeof persistedOwner !== 'string' && (typeof persistedOwner !== 'number' || !Number.isSafeInteger(persistedOwner))) ||
            !/^-?[1-9]\d*$/.test(ownerExact) ||
            BigInt(ownerExact) < BigInt('-9223372036854775808') || BigInt(ownerExact) > BigInt('9223372036854775807')) {
          // 9 Nov: skip and count instead of throwing. A throw lost the cursor, so every later run stopped at the same
          // row and everyone after it got nothing. Nothing private is read or sent for this row either way.
          failures.push({ channel: 'owner_identity', status: 'invalid' })
          const integral = /^(?:0|-?[1-9]\d*)$/.test(ownerExact) && typeof persistedOwner === 'string'
            && BigInt(ownerExact) >= BigInt('-9223372036854775808') && BigInt(ownerExact) <= BigInt('9223372036854775807')
          if (integral) { cursor = ownerExact; checked++; continue }
          // Not even an exact integer (rounded number, exponent): the scan cannot advance past it safely this run.
          stopScan = true
          break
        }
        const owner = Number(ownerExact)
        // Downstream briefing, suppression and notification APIs currently accept
        // JS number owners. Don't alias a valid >2^53 BIGINT to another account.
        // Advance the scan using its original lossless string, but do not deliver.
        if (!Number.isSafeInteger(owner)) { cursor = ownerExact; checked++; continue }
        let fullBriefing: string | null = null
        const prepare = async () => {
          if (fullBriefing !== null) return
          const briefing = await buildMorningBriefing(owner, user.name || 'there')
          const extras: string[] = []
          if (new Date(now.date + 'T12:00:00+05:30').getUTCDay() === 0) {
            if (user.weekly_brief) { const week = await weekAheadSummary(owner); if (week) extras.push(week) }
            const throwback = await buildThrowbackLine(owner); if (throwback) extras.push(throwback)
          }
          fullBriefing = [briefing, ...extras].filter(Boolean).join('\n\n')
        }
        const ready = async (channel: 'email' | 'whatsapp', target: string, requireActive = false) => {
          const { data: fresh, error } = await supabaseAdmin.from('users')
            .select('telegram_id, whatsapp_id, email, briefing_enabled, briefing_time, daily_brief_email_enabled, access_status').eq('telegram_id', owner).maybeSingle()
          if (error) throw new Error('briefing_consent_read_failed')
          // A query predicate alone is insufficient authorization under a
          // service-role adapter: verify the returned row's exact owner too.
          const returnedOwner = fresh?.telegram_id
          if (!fresh || (typeof returnedOwner !== 'string' && typeof returnedOwner !== 'number') ||
              (typeof returnedOwner === 'number' && !Number.isSafeInteger(returnedOwner)) ||
              String(returnedOwner) !== ownerExact || nowIstParts().date !== now.date ||
              !shouldRunForTime(fresh.briefing_time, nowMinutes)) return false
          if (requireActive && fresh.access_status !== 'active') return false
          return channel === 'email' ? fresh.daily_brief_email_enabled === true && String(fresh.email || '').trim().toLowerCase() === target
            : fresh.briefing_enabled === true && normalizePhone(fresh.whatsapp_id) === target && !await isSuppressed(owner, target)
        }
        try {
          if (shouldRunForTime(user.briefing_time, nowMinutes)) {
            const phone = normalizePhone(user.whatsapp_id)
            const email = String(user.email || '').trim().toLowerCase()
            // Legacy logs protect the rollout day; all new sends also use atomic jobs.
            if (user.briefing_enabled && phone && !await alreadyWhatsappSentToday(owner, now.date)) {
              const purpose = 'briefing-template'
              let governedRequest: ReturnType<typeof import('@/lib/agent/governed-whatsapp-delivery').governedOutcomeMessage> = null
              let text = ''
              const usesGovernance = async () => {
                if (process.env.GOGO_HACHI_ENFORCEMENT !== '1') return false
                const { selectedModelOwner } = await import('@/lib/agent/governed-model-call')
                const selected = selectedModelOwner(ownerExact)
                if (selected.kind === 'invalid') throw new Error('briefing_governance_unavailable')
                return selected.kind === 'governed'
              }
              const status = await deliverNotification({ key: 'briefing/' + owner + '/' + now.date + '/whatsapp', source: 'briefing', owner,
                channel: 'whatsapp', due: new Date().toISOString(), deadline,
                prepare: async token => {
                  await prepare()
                  if (await usesGovernance()) {
                    const summary = (fullBriefing || '').replace(/\s+/g, ' ').trim()
                    text = summary.length <= 400 ? summary : summary.slice(0, 399).trimEnd() + '…'
                    const { governedOutcomeMessage } = await import('@/lib/agent/governed-whatsapp-delivery')
                    governedRequest = governedOutcomeMessage(phone, text, token, undefined, purpose)
                    if (!governedRequest) throw new Error('briefing_template_unavailable')
                  } else {
                    text = '☀️ *Good morning*\n\n' + fullBriefing + '\n\nReply *plan my day* to turn this into reminders.'
                  }
                },
                ready: () => ready('whatsapp', phone, governedRequest !== null),
                send: async token => {
                  if (governedRequest) {
                    const { sendGovernedOutcomeMessage } = await import('@/lib/agent/governed-whatsapp-delivery')
                    return sendGovernedOutcomeMessage({ owner: ownerExact, to: phone, text, token, request: governedRequest, purpose,
                      authorize: async () => Date.now() < deadline && await ready('whatsapp', phone, true) })
                  }
                  if (await usesGovernance()) {
                    const { GovernedWhatsAppBlocked } = await import('@/lib/services/delivery-state')
                    throw new GovernedWhatsAppBlocked('briefing_governance_changed')
                  }
                  return (await sendWhatsApp(phone, text, null, token))?.sid || ''
                },
                accepted: () => markWhatsappSentToday(owner, now.date) })
              if (status === 'provider_accepted') sentWhatsapp++
              if (['failed','outcome_unknown','persistence_failed'].includes(status)) failures.push({ owner, channel: 'whatsapp', status })
            }
            // v2 (9 Nov): the same morning, a topic brief is saved under Make for the dashboard chat (Spaces accounts only).
            if (Date.now() < deadline) {
              try {
                const live = await import('@/lib/spaces/sources-live')
                if (live.spacesEnabledFor(String(owner))) await (await import('@/lib/briefing/daily-brief-writer')).writeDailyBrief(String(owner))
              } catch (e: any) { console.error('DAILY_BRIEF_TOPIC_FAILED:', String(e?.message || e).slice(0, 160)) }
            }
            if (Date.now() < deadline && user.daily_brief_email_enabled && email && !await alreadyEmailSentToday(owner, now.date)) {
              let rendered: ReturnType<typeof renderDailyBriefEmail>
              let unsubscribeUrl: string
              const status = await deliverNotification({ key: 'briefing/' + owner + '/' + now.date + '/email', source: 'briefing', owner,
                channel: 'email', due: new Date().toISOString(), deadline,
                prepare: async () => { await prepare(); if (!process.env.RESEND_API_KEY) throw new Error('email_key_missing')
                  unsubscribeUrl = buildDailyBriefUnsubscribeUrl(owner, email)
                  rendered = renderDailyBriefEmail({ firstName: firstName(user.name), briefing: fullBriefing!, localDate: now.date, unsubscribeUrl }) },
                ready: () => ready('email', email),
                send: async token => {
                  const response = await sendAskGogoEmail({ to: email, ...rendered, unsubscribeUrl,
                    idempotencyKey: 'daily-brief/' + owner + '/' + now.date, stream: 'daily-brief' })
                  if (response.ok === false) throw Object.assign(new Error(response.error), { status: response.status })
                  if (!response.id) throw new Error('email_acceptance_id_missing')
                  return 'resend:' + response.id
                },
                accepted: async id => {
                  const { error } = await supabaseAdmin.from('daily_brief_email_log').insert({ telegram_id: owner,
                    local_date: now.date, email, subject: rendered.subject, provider_message_id: id.replace(/^resend:/, '') })
                  if (error && error.code !== '23505') throw new Error('email_log_write_failed')
                } })
              if (status === 'provider_accepted') sentEmail++
              if (['failed','outcome_unknown','persistence_failed'].includes(status)) failures.push({ owner, channel: 'email', status })
            }
          }
        } catch { failures.push({ owner, channel: 'prepare', status: 'failed' }) }
        cursor = ownerExact; checked++
      }
      if (stopScan) break
    }
    const { error: saveError } = await supabaseAdmin.from('delivery_scan_cursors').upsert({ source: 'briefing', cursor_value: exhausted ? Number.MIN_SAFE_INTEGER : cursor })
    if (saveError) throw new Error('briefing_cursor_write_failed')
  } catch { failures.push({ channel: 'queue', status: 'failed' }) }
  return NextResponse.json({ ok: failures.length === 0, date: now.date, checked, acceptedWhatsapp: sentWhatsapp,
    acceptedEmail: sentEmail, sent: sentWhatsapp, sentWhatsapp, sentEmail, failures }, { status: failures.length ? 503 : 200 })
}
