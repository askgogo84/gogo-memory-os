import { NextResponse } from 'next/server'
import { verifySameOrigin } from '@/lib/dashboard/guard'
import { getSession } from '@/lib/dashboard/session'
import { pushKeys, savePushSubscription } from '@/lib/push/web-push'

export const dynamic = 'force-dynamic'
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' }

// The public half of the push key, so the app can ask the phone for a subscription. Null while push is not set up.
export async function GET() {
  const session = await getSession()
  if (!session) return NextResponse.json({ ok: false }, { status: 401, headers })
  return NextResponse.json({ ok: true, publicKey: pushKeys()?.publicKey || null }, { headers })
}

export async function POST(request: Request) {
  const blocked = verifySameOrigin(request)
  if (blocked) return blocked
  const session = await getSession()
  if (!session) return NextResponse.json({ ok: false }, { status: 401, headers })
  let endpoint = ''
  try { endpoint = String((await request.json())?.endpoint || '') } catch { return NextResponse.json({ ok: false }, { status: 400, headers }) }
  try {
    const saved = await savePushSubscription(session.telegramId, endpoint)
    if (saved === 'saved') {
      // Proof it works, straight away: the first notification on this device.
      const { notifyOwner } = await import('@/lib/push/web-push')
      await notifyOwner(session.telegramId, { body: 'Notifications are on. Reminders and alerts from Gogo will show up here.' }).catch(() => 0)
      return NextResponse.json({ ok: true }, { headers })
    }
    return NextResponse.json({ ok: false, reason: saved }, { status: saved === 'off' ? 503 : 400, headers })
  } catch {
    return NextResponse.json({ ok: false }, { status: 503, headers })
  }
}
