import { supabaseAdmin } from '@/lib/supabase-admin'
import { sendWhatsApp } from '@/lib/whatsapp'
import { recordCostEvent } from '@/lib/services/cost-guard'
import { deliverNotification, exactNotificationOwnerId } from '@/lib/services/notification-delivery'
import { getAlertPreferences, type AlertTopic } from './alert-preferences'

// Reuse the receipt-backed notification ledger. A watch alert is a follow-up;
// its stable key is distinct from reminder/briefing jobs. Acceptance is NOT delivery.
export async function deliverWatchAlert(params: {
  watcherId: string; owner: string; key: string; due: string; message: string; condition: unknown; topic?: AlertTopic | AlertTopic[]
  requireScheduled?: boolean
  /** What the message is about, so a short reply can be read against it (lib/agent/open-thread). */
  thread?: { kind: 'mail_alert' | 'order_alert' | 'watch_alert'; data: Record<string, unknown> }
}) {
  const owner = exactNotificationOwnerId(params.owner)
  // Duet parity: a topic the person turned off stays in the app only (same path as an app-only watch), never on WhatsApp.
  const prefs = await getAlertPreferences(owner)
  // Several topics (the inbox digest is bills and replies): muted only when every one of them is off.
  const topics = Array.isArray(params.topic) ? params.topic : [params.topic || 'watches']
  if (topics.every(t => prefs.topics[t] === false)) return { state: 'app_only', accepted: true, providerId: null as string | null }
  let phone = ''
  const deadline = Date.now() + 30_000
  let governedRequest: ReturnType<typeof import('./governed-whatsapp-delivery').governedOutcomeMessage> = null
  const selectedForGovernance = async () => {
    if ((globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT !== '1') return false
    const selected = (await import('./governed-model-call')).selectedModelOwner(owner)
    if (selected.kind === 'invalid') throw new Error('watch_alert_governance_unavailable')
    return selected.kind === 'governed'
  }
  // A returned users row that names a different owner is never this owner's recipient.
  const foreignRow = (row: any) => row?.telegram_id != null && String(row.telegram_id) !== owner
  const ready = async () => {
    const { data, error } = await supabaseAdmin.from('agent_watchers').select('active,condition_json,next_check_at')
      .eq('id', params.watcherId).eq('telegram_id', owner).maybeSingle()
    if (error) throw new Error('watch_alert_owner_read_failed')
    if (data?.active !== true || JSON.stringify(data.condition_json) !== JSON.stringify(params.condition)) return false
    if (params.requireScheduled && (!data.next_check_at || Date.parse(data.next_check_at) > Date.now())) return false
    const { data: latest, error: latestError } = await supabaseAdmin.from('users')
      .select('telegram_id,whatsapp_id,access_status').eq('telegram_id', owner).maybeSingle()
    if (latestError || foreignRow(latest) || !latest?.whatsapp_id || String(latest.whatsapp_id) !== phone) return false
    if (!governedRequest && !params.requireScheduled) return true
    if (String(latest.telegram_id ?? '') !== owner || latest.access_status !== 'active') return false
    const currentPrefs = await getAlertPreferences(owner)
    const { isSuppressed } = await import('@/lib/bot/handlers/reminder-optout')
    return topics.some(t => currentPrefs.topics[t] !== false) && !await isSuppressed(owner, phone) && Date.now() < deadline
  }
  const status = await deliverNotification({
    key: params.key, source: 'watch_alert', owner, channel: 'whatsapp', due: params.due, deadline,
    prepare: async token => {
      const { data, error } = await supabaseAdmin.from('users').select('telegram_id,whatsapp_id,access_status').eq('telegram_id', owner).maybeSingle()
      if (error || foreignRow(data) || !data?.whatsapp_id) throw new Error('watch_alert_recipient_unavailable')
      phone = String(data.whatsapp_id)
      if (await selectedForGovernance()) {
        if (String(data.telegram_id ?? '') !== owner || data.access_status !== 'active') throw new Error('watch_alert_recipient_unavailable')
        const { governedOutcomeMessage } = await import('./governed-whatsapp-delivery')
        governedRequest = governedOutcomeMessage(phone, params.message, token, undefined, 'watch')
        if (!governedRequest) throw new Error('watch_alert_governed_request_invalid')
      }
    },
    ready,
    accepted: async () => {
      if (!governedRequest) await recordCostEvent({telegramId:params.owner,category:'whatsapp_outbound',metadata:{source:'background_gogo',watcher_id:params.watcherId}}).catch(()=>{})
    },
    send: async token => {
      if (governedRequest) {
        const { sendGovernedOutcomeMessage } = await import('./governed-whatsapp-delivery')
        return sendGovernedOutcomeMessage({owner,to:phone,text:params.message,token,request:governedRequest,purpose:'watch',authorize:ready})
      }
      if (await selectedForGovernance()) throw new Error('watch_alert_governance_changed')
      return String((await sendWhatsApp(phone, params.message, null, token))?.sid || '')
    },
  })
  const { data, error } = await supabaseAdmin.from('notification_deliveries').select('state,provider_id')
    .eq('delivery_key', params.key).eq('owner_id', owner).maybeSingle()
  if (error) throw new Error('watch_alert_receipt_read_failed')
  const state = String(data?.state || status)
  const accepted = ['provider_accepted', 'delivered', 'read'].includes(state)
  // 7 Nov: a proactive message is a turn in the conversation and opens a thread for the replies to it.
  if (accepted && !data?.provider_id?.startsWith?.('dup')) await import('./open-thread').then(m => typeof m?.openThread === 'function' ? m.openThread(params.owner, { kind: params.thread?.kind || 'watch_alert', message: params.message, data: (params.thread?.data as any) || {} }) : undefined).catch(() => {})
  return { state, accepted, providerId: data?.provider_id || null }
}
