// Composio event webhooks for ANY toolkit (Gmail first). Pure: no network, no database, no environment reads.
// Contract (docs.composio.dev, webhook verification and "Trigger message", V3):
//   headers  webhook-id, webhook-timestamp (unix seconds), webhook-signature ("v1,<base64>")
//   signed   HMAC-SHA256 over `${webhook-id}.${webhook-timestamp}.${rawBody}` with the subscription secret
//   body     {id, timestamp, type: "composio.trigger.message", metadata: {trigger_slug, trigger_id, ...}, data}
// Identity in the body is never trusted: the caller looks the trigger id up in its own registry.
// The `data` of an event is content from someone else's system (an email, a chat message). It is carried as data
// and never interpreted here.
import { createHmac, timingSafeEqual } from 'node:crypto'

export const COMPOSIO_MAX_BODY_BYTES = 512 * 1024
export const COMPOSIO_TOLERANCE_SECONDS = 300

export type SignatureCheck = { ok: true } | { ok: false; reason: 'no_secret' | 'missing_header' | 'bad_timestamp' | 'stale' | 'mismatch' }

/** Strict and first: anything unsigned, wrongly signed, or older than the tolerance is refused. */
export function verifyComposioSignature(input: { id: string | null; timestamp: string | null; signature: string | null; rawBody: string; secret: string | undefined; nowMs?: number; toleranceSeconds?: number }): SignatureCheck {
  const secret = (input.secret || '').trim()
  if (!secret) return { ok: false, reason: 'no_secret' }
  const id = (input.id || '').trim(), stamp = (input.timestamp || '').trim(), header = (input.signature || '').trim()
  if (!id || !stamp || !header || id.length > 200 || header.length > 2000) return { ok: false, reason: 'missing_header' }
  if (!/^\d{9,11}$/.test(stamp)) return { ok: false, reason: 'bad_timestamp' }
  const tolerance = input.toleranceSeconds ?? COMPOSIO_TOLERANCE_SECONDS
  const age = Math.abs(Math.floor((input.nowMs ?? Date.now()) / 1000) - Number(stamp))
  if (tolerance > 0 && age > tolerance) return { ok: false, reason: 'stale' }
  const expected = createHmac('sha256', secret).update(`${id}.${stamp}.${input.rawBody}`, 'utf8').digest()
  // The header may carry several space-separated signatures (secret rotation); any one valid "v1," entry passes.
  for (const part of header.split(/\s+/).slice(0, 8)) {
    const value = part.startsWith('v1,') ? part.slice(3) : part.includes(',') ? '' : part
    if (!value || !/^[A-Za-z0-9+/=_-]{20,200}$/.test(value)) continue
    const given = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    if (given.length === expected.length && timingSafeEqual(given, expected)) return { ok: true }
  }
  return { ok: false, reason: 'mismatch' }
}

export type ComposioEvent = {
  /** msg_… — stable across delivery retries; the idempotency key. */
  eventId: string
  type: 'composio.trigger.message'
  triggerSlug: string
  triggerId: string
  /** Lower-case toolkit taken from the trigger slug ("GMAIL_NEW_GMAIL_MESSAGE" → "gmail"). Routing only. */
  toolkit: string
  /** What the payload claims. Compared with our own record of the trigger; never used on its own. */
  claimed: { connectedAccountId: string | null; userId: string | null }
  occurredAt: string | null
  data: Record<string, unknown>
}
export type ParseResult = { ok: true; event: ComposioEvent } | { ok: false; reason: 'not_object' | 'unsupported_type' | 'missing_id' | 'missing_trigger' | 'bad_data'; type?: string }

const text = (value: unknown, limit: number) => typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : null

/** Slugs look like TOOLKIT_SOMETHING. Composio toolkits with two-word names are listed so they are not cut short. */
const TWO_WORD_TOOLKITS = ['GOOGLE_CALENDAR', 'GOOGLE_DRIVE', 'GOOGLE_DOCS', 'GOOGLE_SHEETS', 'GOOGLE_SLIDES', 'GOOGLE_TASKS', 'GOOGLE_MEET', 'MICROSOFT_TEAMS', 'ONE_DRIVE', 'SHARE_POINT']
export function toolkitOfTrigger(slug: string): string | null {
  const upper = String(slug || '').trim().toUpperCase()
  if (!/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(upper) || upper.length > 120) return null
  const two = TWO_WORD_TOOLKITS.find(name => upper.startsWith(name + '_'))
  return (two ? two.replace('_', '') : upper.slice(0, upper.indexOf('_'))).toLowerCase()
}

/** V3 only (the version our subscription is created with). Anything else is refused by name, never guessed at. */
export function parseComposioEvent(body: unknown): ParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'not_object' }
  const raw = body as Record<string, any>
  if (raw.type !== 'composio.trigger.message') return { ok: false, reason: 'unsupported_type', type: text(raw.type, 80) || undefined }
  const eventId = text(raw.id, 200)
  if (!eventId) return { ok: false, reason: 'missing_id' }
  const meta = raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata) ? raw.metadata : {}
  const triggerSlug = text(meta.trigger_slug, 120), triggerId = text(meta.trigger_id, 200)
  const toolkit = triggerSlug ? toolkitOfTrigger(triggerSlug) : null
  if (!triggerSlug || !triggerId || !toolkit) return { ok: false, reason: 'missing_trigger' }
  if (!raw.data || typeof raw.data !== 'object' || Array.isArray(raw.data)) return { ok: false, reason: 'bad_data' }
  const stamp = text(raw.timestamp, 40)
  return { ok: true, event: { eventId, type: 'composio.trigger.message', triggerSlug: triggerSlug.toUpperCase(), triggerId, toolkit,
    claimed: { connectedAccountId: text(meta.connected_account_id, 200), userId: text(meta.user_id, 200) },
    occurredAt: stamp && Number.isFinite(Date.parse(stamp)) ? new Date(stamp).toISOString() : null, data: raw.data as Record<string, unknown> } }
}
