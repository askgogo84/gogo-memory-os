// Live updates for a connected tool, for the signed-in person only. OFF unless COMPOSIO_EVENTS_ENABLED=1.
// GET  → what is registered for this person (status only, no content).
// POST {toolkit, action: 'enable' | 'pause' | 'remove'} → create, pause or delete this person's triggers.
// The owner always comes from the session; nothing in the request can name another person.
import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/dashboard/session'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { knownToolkits, toolkitHandler } from '@/lib/connectors/connector-registry'
import { enableLiveUpdates, stopLiveUpdates } from '@/lib/connectors/connector-triggers'
import { gmailConsentState } from '@/lib/agent/gmail-consent'

export const dynamic = 'force-dynamic'
const on = () => process.env.COMPOSIO_EVENTS_ENABLED === '1'

function sameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get('origin')
  if (!origin) return false
  try { return new URL(origin).host === req.nextUrl.host } catch { return false }
}

export async function GET() {
  const session = await getSession()
  if (!session?.telegramId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const owner = String(session.telegramId)
  const { data, error } = await supabaseAdmin.from('connector_triggers').select('toolkit,trigger_slug,status,delivery_type,polling_interval_minutes,fallback_reason,created_at,last_event_at,last_success_at').eq('telegram_id', owner).neq('status', 'disabled')
  return NextResponse.json({ enabled: on(), ready: !error, toolkits: knownToolkits().map(t => ({ toolkit: t.toolkit, label: t.label })), triggers: error ? [] : data || [] }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest) {
  if (!on()) return NextResponse.json({ error: 'not_enabled' }, { status: 404 })
  if (!sameOrigin(req)) return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  const session = await getSession()
  if (!session?.telegramId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const owner = String(session.telegramId)
  const body = await req.json().catch(() => null) as { toolkit?: unknown; action?: unknown } | null
  const toolkit = typeof body?.toolkit === 'string' ? body.toolkit : ''
  const action = body?.action === 'enable' || body?.action === 'pause' || body?.action === 'remove' ? body.action : null
  const handler = toolkitHandler(toolkit)
  if (!handler || !action) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  if (action !== 'enable') return NextResponse.json(await stopLiveUpdates(owner, toolkit, action))
  // Live updates read the person's data, so their own yes for that kind of data comes first.
  if (handler.consent !== 'gmail' || await gmailConsentState(owner) !== 'on') return NextResponse.json({ ok: false, reason: 'consent_required' }, { status: 409 })
  const result = await enableLiveUpdates(owner, toolkit)
  if (result.ok === false) return NextResponse.json(result, { status: result.reason === 'not_connected' ? 409 : 502 })
  return NextResponse.json(result)
}
