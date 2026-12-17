// Supabase-backed store for the connector tables (migration 20261205120000_connector_core.sql).
// Service role only. A missing table reads as "nothing connected", so deploying code before the migration is safe.
import { supabaseAdmin } from '@/lib/supabase-admin'
import { gmailConsentState } from '@/lib/agent/gmail-consent'
import type { IngestStore, TriggerRecord } from './connector-ingest'

const missingTable = (error: any) => error?.code === '42P01' || /relation .* does not exist|could not find the table/i.test(String(error?.message || ''))

export const connectorStore: IngestStore = {
  async findTrigger(triggerId) {
    const { data, error } = await supabaseAdmin.from('connector_triggers').select('trigger_id,telegram_id,toolkit,trigger_slug,connected_account_id,status').eq('trigger_id', triggerId).maybeSingle()
    if (error) { if (missingTable(error)) return null; throw new Error('connector_trigger_read_failed') }
    if (!data) return null
    return { triggerId: String(data.trigger_id), owner: String(data.telegram_id), toolkit: String(data.toolkit), triggerSlug: String(data.trigger_slug), connectedAccountId: String(data.connected_account_id), status: data.status } as TriggerRecord
  },
  async consent(owner, kind) {
    // Only Gmail has a consent switch today. Every other kind stays off until its own switch exists.
    return kind === 'gmail' ? gmailConsentState(owner) : 'missing'
  },
  async saveEvent(row) {
    const { error } = await supabaseAdmin.from('connector_events').insert({ event_id: row.eventId, trigger_id: row.triggerId, telegram_id: row.owner, toolkit: row.toolkit, trigger_slug: row.triggerSlug,
      status: row.status, ignore_reason: row.ignoreReason, kind: row.signal?.kind ?? null, subject_id: row.signal?.subjectId ?? null, group_id: row.signal?.groupId ?? null, occurred_at: row.occurredAt })
    if (!error) return 'stored'
    if (error.code === '23505') return 'duplicate'
    throw new Error('connector_event_write_failed')
  },
  async touchTrigger(triggerId, at) {
    await supabaseAdmin.from('connector_triggers').update({ last_event_at: at }).eq('trigger_id', triggerId)
  },
}
