// Turns one verified Composio event into at most one durable, de-duplicated row. No mailbox or other provider is
// read here: this only records "something changed" so a worker can fetch it later, under consent.
// Ownership comes from OUR record of the trigger (created when the person connected the tool), never from the event.
import type { ComposioEvent } from './composio-events'
import { routeEvent, toolkitHandler, type ConnectorSignal } from './connector-registry'

export type TriggerRecord = { triggerId: string; owner: string; toolkit: string; triggerSlug: string; connectedAccountId: string; status: 'active' | 'paused' | 'disabled' }
export type IngestStore = {
  findTrigger: (triggerId: string) => Promise<TriggerRecord | null>
  /** 'on' only after the person's own yes for that kind of data. A read error must throw (fail closed). */
  consent: (owner: string, kind: 'gmail' | 'calendar' | 'files' | 'chat') => Promise<'on' | 'off' | 'missing'>
  /** Inserts once per event id. 'duplicate' when that id is already stored. */
  saveEvent: (row: { eventId: string; triggerId: string; owner: string; toolkit: string; triggerSlug: string; status: 'pending' | 'ignored'; ignoreReason: string | null; signal: ConnectorSignal | null; occurredAt: string | null }) => Promise<'stored' | 'duplicate'>
  touchTrigger: (triggerId: string, at: string) => Promise<void>
}
export type IngestOutcome =
  | { http: 200; result: 'stored' | 'duplicate' | 'ignored'; reason?: string; owner?: string }
  | { http: 403 | 404 | 409; result: 'rejected'; reason: 'unknown_trigger' | 'trigger_not_active' | 'account_mismatch' | 'toolkit_mismatch' | 'slug_mismatch' }

export async function ingestComposioEvent(event: ComposioEvent, store: IngestStore, now: () => number = Date.now): Promise<IngestOutcome> {
  const trigger = await store.findTrigger(event.triggerId)
  if (!trigger) return { http: 404, result: 'rejected', reason: 'unknown_trigger' }
  if (trigger.status !== 'active') return { http: 409, result: 'rejected', reason: 'trigger_not_active' }
  if (trigger.toolkit !== event.toolkit) return { http: 403, result: 'rejected', reason: 'toolkit_mismatch' }
  if (trigger.triggerSlug !== event.triggerSlug) return { http: 403, result: 'rejected', reason: 'slug_mismatch' }
  // When the event names an account, it must be the one this trigger was created for.
  if (event.claimed.connectedAccountId && event.claimed.connectedAccountId !== trigger.connectedAccountId) return { http: 403, result: 'rejected', reason: 'account_mismatch' }
  const base = { eventId: event.eventId, triggerId: trigger.triggerId, owner: trigger.owner, toolkit: trigger.toolkit, triggerSlug: trigger.triggerSlug, occurredAt: event.occurredAt }
  const handler = toolkitHandler(trigger.toolkit)
  const routed = routeEvent(event)
  if (!handler || routed.status === 'ignored') {
    const reason = routed.status === 'ignored' ? routed.reason : 'unknown_toolkit'
    const saved = await store.saveEvent({ ...base, status: 'ignored', ignoreReason: reason, signal: null })
    return { http: 200, result: saved === 'duplicate' ? 'duplicate' : 'ignored', reason }
  }
  // Consent is checked now and again by the worker before anything is read or kept.
  if (await store.consent(trigger.owner, handler.consent) !== 'on') {
    const saved = await store.saveEvent({ ...base, status: 'ignored', ignoreReason: 'consent_off', signal: null })
    return { http: 200, result: saved === 'duplicate' ? 'duplicate' : 'ignored', reason: 'consent_off' }
  }
  const saved = await store.saveEvent({ ...base, status: 'pending', ignoreReason: null, signal: routed.signal })
  if (saved === 'stored') await store.touchTrigger(trigger.triggerId, new Date(now()).toISOString()).catch(() => {})
  // The owner from our own trigger record, so the route can bring that person's inbox check forward.
  return saved === 'stored' ? { http: 200, result: saved, owner: trigger.owner } : { http: 200, result: saved }
}
