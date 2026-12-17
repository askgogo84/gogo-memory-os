// Trigger lifecycle for any Composio toolkit: turn live updates on, pause them, or remove them for one person.
// A trigger is created only for an ACTIVE connected account that belongs to that person (matched on our own Composio
// user id for them, as an exact string), and only for the trigger slugs the toolkit's handler lists.
// Composio API v3.1: POST /trigger_instances/{slug}/upsert, PATCH and DELETE /trigger_instances/manage/{id}.
// 5 Dec production: the project has two-factor authentication on, so Composio requires user_id on every create or
// update ("user_id is required to create or update"). It is our own id for the person, the same one the account
// lookup matched on.
// A created trigger is a registration, not proof of delivery: last_event_at stays empty until a real event arrives.
import { supabaseAdmin } from '@/lib/supabase-admin'
import { composioRequest, composioUserId } from './composio-gmail'
import { toolkitHandler } from './connector-registry'

export type TriggerSummary = { slug: string; triggerId: string; delivery: 'webhook' | 'poll' | null; pollingMinutes: number | null; fallbackReason: string | null }
export type LifecycleResult =
  | { ok: true; toolkit: string; account: string; triggers: TriggerSummary[] }
  | { ok: false; reason: 'unknown_toolkit' | 'owner_invalid' | 'not_connected' | 'provider_failed' | 'store_failed'; detail?: string }

type Deps = {
  request?: typeof composioRequest
  saveTrigger?: (row: Record<string, unknown>) => Promise<boolean>
  listTriggers?: (owner: string, toolkit: string) => Promise<Array<{ trigger_id: string; status: string }>>
  setStatus?: (owner: string, triggerId: string, status: 'active' | 'paused' | 'disabled') => Promise<boolean>
}
const OWNER = /^-?(?:0|[1-9]\d{0,18})$/
const text = (value: unknown, limit = 300) => typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : null

async function saveTriggerRow(row: Record<string, unknown>) {
  const { error } = await supabaseAdmin.from('connector_triggers').upsert(row, { onConflict: 'trigger_id' })
  return !error
}
async function listTriggerRows(owner: string, toolkit: string) {
  const { data, error } = await supabaseAdmin.from('connector_triggers').select('trigger_id,status').eq('telegram_id', owner).eq('toolkit', toolkit).neq('status', 'disabled')
  if (error) throw new Error('connector_trigger_read_failed')
  return (data || []) as Array<{ trigger_id: string; status: string }>
}
async function setTriggerStatus(owner: string, triggerId: string, status: 'active' | 'paused' | 'disabled') {
  const { error } = await supabaseAdmin.from('connector_triggers').update({ status, updated_at: new Date().toISOString() }).eq('telegram_id', owner).eq('trigger_id', triggerId)
  return !error
}

/** The person's ACTIVE connected account for a toolkit, or null. The user id must match exactly. */
export async function activeConnectedAccount(owner: string, toolkit: string, request: typeof composioRequest = composioRequest): Promise<{ id: string; authConfigId: string | null } | null> {
  const userId = composioUserId(owner)
  const out = await request('/connected_accounts', { query: { user_ids: userId, toolkit_slugs: toolkit, statuses: 'ACTIVE', limit: '5' } })
  const item = (Array.isArray(out?.items) ? out.items : []).find((a: any) => a?.status === 'ACTIVE' && !a?.is_disabled && a?.user_id === userId && text(a?.id, 200))
  return item ? { id: String(item.id), authConfigId: text(item?.auth_config?.id, 200) || text(item?.auth_config_id, 200) } : null
}

export async function enableLiveUpdates(ownerInput: string | number, toolkit: string, deps: Deps = {}): Promise<LifecycleResult> {
  const owner = String(ownerInput ?? '').trim()
  if (typeof ownerInput === 'number' && !Number.isSafeInteger(ownerInput)) return { ok: false, reason: 'owner_invalid' }
  if (!OWNER.test(owner)) return { ok: false, reason: 'owner_invalid' }
  const handler = toolkitHandler(toolkit)
  if (!handler) return { ok: false, reason: 'unknown_toolkit' }
  const request = deps.request || composioRequest
  let account: { id: string; authConfigId: string | null } | null
  try { account = await activeConnectedAccount(owner, toolkit, request) } catch (err: any) { return { ok: false, reason: 'provider_failed', detail: String(err?.message || '').slice(0, 80) } }
  if (!account) return { ok: false, reason: 'not_connected' }
  const triggers: TriggerSummary[] = []
  for (const slug of handler.triggers) {
    let out: any
    try { out = await request(`/trigger_instances/${encodeURIComponent(slug)}/upsert`, { method: 'POST', body: { connected_account_id: account.id, user_id: composioUserId(owner), trigger_config: {} } }) }
    catch (err: any) { return { ok: false, reason: 'provider_failed', detail: slug + ':' + String(err?.message || '').slice(0, 80) } }
    const triggerId = text(out?.trigger_id, 200)
    if (!triggerId) return { ok: false, reason: 'provider_failed', detail: slug + ':no_trigger_id' }
    const delivery = out?.type === 'webhook' || out?.type === 'poll' ? out.type : null
    const pollingMinutes = Number.isInteger(out?.polling_interval) && out.polling_interval >= 1 && out.polling_interval <= 1440 ? out.polling_interval : null
    const fallbackReason = text(out?.fallback_reason, 300)
    const saved = await (deps.saveTrigger || saveTriggerRow)({ telegram_id: owner, provider: 'composio', toolkit, trigger_slug: slug, trigger_id: triggerId, connected_account_id: account.id, auth_config_id: account.authConfigId,
      delivery_type: delivery, polling_interval_minutes: pollingMinutes, fallback_reason: fallbackReason, status: 'active', updated_at: new Date().toISOString() }).catch(() => false)
    if (!saved) return { ok: false, reason: 'store_failed', detail: slug }
    triggers.push({ slug, triggerId, delivery, pollingMinutes, fallbackReason })
  }
  return { ok: true, toolkit, account: account.id, triggers }
}

/** Pause keeps the registration; remove deletes it at Composio. Either way our record stops accepting events first. */
export async function stopLiveUpdates(ownerInput: string | number, toolkit: string, mode: 'pause' | 'remove', deps: Deps = {}): Promise<{ ok: boolean; changed: number; failed: number }> {
  const owner = String(ownerInput ?? '').trim()
  if (!OWNER.test(owner) || !toolkitHandler(toolkit)) return { ok: false, changed: 0, failed: 0 }
  const request = deps.request || composioRequest
  const rows = await (deps.listTriggers || listTriggerRows)(owner, toolkit)
  let changed = 0, failed = 0
  for (const row of rows) {
    // Our record first: from this moment the webhook refuses this trigger, whatever Composio does next.
    if (!await (deps.setStatus || setTriggerStatus)(owner, row.trigger_id, mode === 'pause' ? 'paused' : 'disabled')) { failed++; continue }
    try {
      if (mode === 'pause') await request(`/trigger_instances/manage/${encodeURIComponent(row.trigger_id)}`, { method: 'PATCH', body: { status: 'disable', user_id: composioUserId(owner) } })
      else await request(`/trigger_instances/manage/${encodeURIComponent(row.trigger_id)}`, { method: 'DELETE' })
      changed++
    } catch { failed++ }
  }
  return { ok: failed === 0, changed, failed }
}
