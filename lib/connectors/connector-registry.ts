// One place that says which Composio toolkits AskGogo understands and what an event from each one means.
// Adding a tool = one entry here plus its handler. Connecting, the webhook, storage, consent and audit are shared.
// Rule kept everywhere: connecting a tool lets AskGogo READ from it. Nothing here can send, post, delete or pay.
import type { ComposioEvent } from './composio-events'

/** What an event becomes inside AskGogo: a pointer to something that changed, never the content itself. */
export type ConnectorSignal = {
  toolkit: string
  kind: string
  /** The provider's own id for the thing that changed (a Gmail message id, a calendar event id). */
  subjectId: string
  /** A second id that groups related things (a Gmail thread id). */
  groupId: string | null
  occurredAt: string | null
}
export type ToolkitHandler = {
  toolkit: string
  label: string
  /** Which consent switch must be on for this toolkit's data to be read at all. */
  consent: 'gmail' | 'calendar' | 'files' | 'chat'
  /** The only trigger slugs accepted for this toolkit. An event with any other slug is stored as ignored. */
  triggers: readonly string[]
  /** Pure. Returns null when the event carries nothing usable; it must never throw on odd input. */
  signal: (event: ComposioEvent) => ConnectorSignal | null
}

const id = (value: unknown, limit = 256) => typeof value === 'string' && /^[A-Za-z0-9_.:@-]{1,256}$/.test(value) && value.length <= limit ? value : null
const first = (data: Record<string, unknown>, keys: string[]) => { for (const key of keys) { const found = id(data[key]); if (found) return found } return null }

const gmail: ToolkitHandler = {
  toolkit: 'gmail', label: 'Gmail', consent: 'gmail',
  triggers: ['GMAIL_NEW_GMAIL_MESSAGE', 'GMAIL_EMAIL_SENT_TRIGGER'],
  // Field names are not yet confirmed against a real delivery, so the common spellings are accepted. Only ids are
  // taken: the message itself is fetched later, under consent, through the governed Gmail read.
  signal(event) {
    const subjectId = first(event.data, ['message_id', 'messageId', 'id'])
    if (!subjectId) return null
    return { toolkit: 'gmail', kind: event.triggerSlug === 'GMAIL_EMAIL_SENT_TRIGGER' ? 'message.sent' : 'message.received', subjectId, groupId: first(event.data, ['thread_id', 'threadId']), occurredAt: event.occurredAt }
  },
}

const HANDLERS: Record<string, ToolkitHandler> = { gmail }

export function toolkitHandler(toolkit: string): ToolkitHandler | null { return Object.prototype.hasOwnProperty.call(HANDLERS, toolkit) ? HANDLERS[toolkit] : null }
export function knownToolkits(): ToolkitHandler[] { return Object.values(HANDLERS) }

export type Routed = { status: 'accepted'; signal: ConnectorSignal } | { status: 'ignored'; reason: 'unknown_toolkit' | 'unlisted_trigger' | 'no_subject' }
/** Pure routing for one verified event. */
export function routeEvent(event: ComposioEvent): Routed {
  const handler = toolkitHandler(event.toolkit)
  if (!handler) return { status: 'ignored', reason: 'unknown_toolkit' }
  if (!handler.triggers.includes(event.triggerSlug)) return { status: 'ignored', reason: 'unlisted_trigger' }
  let signal: ConnectorSignal | null = null
  try { signal = handler.signal(event) } catch { signal = null }
  return signal ? { status: 'accepted', signal } : { status: 'ignored', reason: 'no_subject' }
}
