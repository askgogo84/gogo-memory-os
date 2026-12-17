import { randomUUID } from 'node:crypto'
import { deliveryRpc } from './reminder-delivery'
import { GovernedWhatsAppBlocked, isDefiniteProviderRejection } from './delivery-state'
import { supabaseAdmin } from '@/lib/supabase-admin'

// Owner IDs are PostgreSQL BIGINTs. Never pass a rounded JS number into the
// receipt ledger or the owner-scoped recipient lookup. Strings retain exact digits.
export function exactNotificationOwnerId(value: string | number): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value === 0) throw new Error('notification_owner_invalid')
    value = String(value)
  }
  if (typeof value !== 'string' || !/^-?[1-9]\d*$/.test(value)) throw new Error('notification_owner_invalid')
  try {
    const owner = BigInt(value)
    if (owner < BigInt('-9223372036854775808') || owner > BigInt('9223372036854775807')) throw new Error('notification_owner_invalid')
  } catch {
    throw new Error('notification_owner_invalid')
  }
  return value
}

export async function deliverNotification(p: {
  key: string; source: 'briefing' | 'followup' | 'price_comparison' | 'travel_research' | 'watch_alert' | 'run_outcome' | 'browser_notice' | 'proactive_notice'; owner: number | string; channel: 'whatsapp' | 'email'; due: string
  prepare: (token: string) => Promise<void>; ready: () => Promise<boolean>; send: (token: string) => Promise<string>
  accepted?: (id: string) => Promise<void>; deadline: number
  /** Trusted producer hooks still use the same receipt ledger; no model receives these. */
  claim?: (token: string) => Promise<boolean>; begin?: (token: string) => Promise<boolean>
  deferUntil?: () => Promise<string | null>
}): Promise<string> {
  const exactOwner = exactNotificationOwnerId(p.owner)
  const token = randomUUID()
  let claimed = false, started = false, returned = false
  try {
    if (Date.now() >= p.deadline) return 'deferred'
    claimed = p.claim ? await p.claim(token) : await deliveryRpc('claim_notification_delivery', { p_key: p.key, p_source: p.source, p_owner: typeof p.owner === 'number' ? p.owner : exactOwner,
      p_channel: p.channel, p_due: p.due, p_token: token })
    if (!claimed) return 'skipped'
    await p.prepare(token)
    const deferUntil = await p.deferUntil?.()
    if (deferUntil) {
      if (!await deliveryRpc('defer_notification_delivery', { p_key: p.key, p_token: token, p_until: deferUntil })) throw new Error('deferral_write_failed')
      return 'deferred'
    }
    if (Date.now() >= p.deadline) return 'deferred' // unstarted lease recovers
    if (!await p.ready()) {
      if (!await deliveryRpc('finish_notification_delivery', { p_key: p.key, p_token: token, p_state: 'suppressed' })) throw new Error('suppression_write_failed')
      return 'suppressed'
    }
    if (Date.now() >= p.deadline) return 'deferred'
    if (!(p.begin ? await p.begin(token) : await deliveryRpc('begin_notification_delivery', { p_key: p.key, p_token: token }))) return 'skipped'
    started = true
    const id = await p.send(token)
    returned = true
    if (!id) throw new Error('provider_id_missing')
    if (!await deliveryRpc('finish_notification_delivery', { p_key: p.key, p_token: token, p_state: 'provider_accepted', p_provider_id: id })) throw new Error('acceptance_write_failed')
    await deliveryRpc('reconcile_delivery_receipt', { p_sid: id })
    await p.accepted?.(id)
    return 'provider_accepted'
  } catch (error) {
    if (claimed && !returned && (!started || error instanceof GovernedWhatsAppBlocked || isDefiniteProviderRejection(error))) {
      try { await deliveryRpc('retry_notification_delivery', { p_key: p.key, p_token: token, p_definite: started }) }
      catch { return 'persistence_failed' }
      return 'failed'
    }
    return started ? 'outcome_unknown' : 'persistence_failed'
  }
}

// Provider read-back is evidence; a successful POST/ID is not. Poll only a bounded
// oldest-checked set using the existing briefing invocation, never another scheduler.
export async function reconcileBriefingEmailReceipts(deadline: number) {
  const { data, error } = await supabaseAdmin.from('notification_deliveries').select('delivery_key, provider_id, claim_token')
    .eq('channel', 'email').eq('state', 'provider_accepted').order('receipt_checked_at', { ascending: true, nullsFirst: true }).limit(10)
  if (error) throw new Error('email_receipt_queue_failed')
  let failures = 0
  for (const job of data || []) {
    if (Date.now() >= deadline) break
    try {
      const id = String(job.provider_id || '').replace(/^resend:/, '')
      const response = await fetch('https://api.resend.com/emails/' + encodeURIComponent(id), {
        headers: { Authorization: 'Bearer ' + (process.env.RESEND_API_KEY || '') }, signal: AbortSignal.timeout(5000) })
      if (!response.ok) throw new Error('email_receipt_provider_unavailable')
      const body = await response.json()
      if (body.id !== id) throw new Error('email_receipt_id_mismatch')
      const state = ['delivered', 'opened', 'clicked'].includes(body.last_event) ? 'delivered'
        : ['bounced', 'failed', 'suppressed'].includes(body.last_event) ? 'failed' : null
      if (state) {
        await deliveryRpc('record_delivery_receipt', { p_sid: job.provider_id, p_status: state, p_verified: true,
          p_token: job.claim_token, p_chunk: 1, p_chunks: 1 })
        await deliveryRpc('reconcile_delivery_receipt', { p_sid: job.provider_id })
      }
    } catch { failures++ }
    const { error: updateError } = await supabaseAdmin.from('notification_deliveries')
      .update({ receipt_checked_at: new Date().toISOString() }).eq('delivery_key', job.delivery_key)
    if (updateError) failures++
  }
  return failures
}
