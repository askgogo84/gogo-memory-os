// Composio event webhook, for every connected tool (Gmail first). OFF unless COMPOSIO_EVENTS_ENABLED=1 and
// COMPOSIO_WEBHOOK_SECRET are both set: until then every request gets 404 and nothing is read or stored.
// Order: size → signature over the raw body (also rejects stale deliveries) → parse → our own trigger record decides
// whose event this is → one de-duplicated row → 200. Nothing is fetched from the provider in this request, and the
// event's content is never logged or stored; only ids are kept. Duplicate deliveries return 200 without a second row.
import { after, NextRequest, NextResponse } from 'next/server'
import { COMPOSIO_MAX_BODY_BYTES, parseComposioEvent, verifyComposioSignature } from '@/lib/connectors/composio-events'
import { ingestComposioEvent } from '@/lib/connectors/connector-ingest'
import { connectorStore } from '@/lib/connectors/connector-store'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(req: NextRequest) {
  const secret = process.env.COMPOSIO_WEBHOOK_SECRET
  if (process.env.COMPOSIO_EVENTS_ENABLED !== '1' || !secret) return new NextResponse('Not Found', { status: 404 })
  const declared = req.headers.get('content-length')
  if (declared !== null && (!/^\d+$/.test(declared.trim()) || Number(declared) > COMPOSIO_MAX_BODY_BYTES)) return new NextResponse('Payload Too Large', { status: 413 })
  const raw = await req.text().catch(() => '')
  const signed = verifyComposioSignature({ id: req.headers.get('webhook-id'), timestamp: req.headers.get('webhook-timestamp'), signature: req.headers.get('webhook-signature'), rawBody: raw, secret })
  if (!signed.ok) return new NextResponse('Forbidden', { status: 403 })
  if (Buffer.byteLength(raw, 'utf8') > COMPOSIO_MAX_BODY_BYTES) return new NextResponse('Payload Too Large', { status: 413 })
  let body: unknown
  try { body = JSON.parse(raw) } catch { return new NextResponse('Bad Request', { status: 400 }) }
  const parsed = parseComposioEvent(body)
  if (parsed.ok === false) {
    // Other event types (connection expiry, trigger disabled) are acknowledged so Composio does not retry them.
    console.log('COMPOSIO_EVENT_SKIPPED:', JSON.stringify({ reason: parsed.reason, type: parsed.type || null }))
    return parsed.reason === 'unsupported_type' ? NextResponse.json({ ok: true, skipped: true }) : new NextResponse('Bad Request', { status: 400 })
  }
  // The signed id and the body id must be the same delivery.
  if (parsed.event.eventId !== (req.headers.get('webhook-id') || '').trim()) return new NextResponse('Bad Request', { status: 400 })
  try {
    const outcome = await ingestComposioEvent(parsed.event, connectorStore)
    console.log('COMPOSIO_EVENT:', JSON.stringify({ toolkit: parsed.event.toolkit, slug: parsed.event.triggerSlug, result: outcome.result, reason: 'reason' in outcome ? outcome.reason || null : null }))
    // 6 Dec: a new Gmail message brings that person's inbox alert check forward, after the 200 is sent.
    if (outcome.http === 200 && outcome.result === 'stored' && outcome.owner && parsed.event.toolkit === 'gmail' && parsed.event.triggerSlug === 'GMAIL_NEW_GMAIL_MESSAGE') {
      const owner = outcome.owner
      after(async () => {
        const state = await import('@/lib/agent/watchers').then(m => m.checkInboxWatcherNow(owner)).catch((err: any) => 'failed:' + String(err?.message || err).slice(0, 80))
        console.log('COMPOSIO_INBOX_CHECK:', JSON.stringify({ state }))
      })
    }
    return outcome.http === 200 ? NextResponse.json({ ok: true, result: outcome.result }) : new NextResponse('Rejected', { status: outcome.http })
  } catch (err: any) {
    // A storage failure answers 500 so Composio redelivers; the event id makes the retry safe.
    console.error('COMPOSIO_EVENT_FAILED:', String(err?.message || err).slice(0, 120))
    return new NextResponse('Server Error', { status: 500 })
  }
}
