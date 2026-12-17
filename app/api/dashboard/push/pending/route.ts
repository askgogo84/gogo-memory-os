import { NextResponse } from 'next/server'
import { getSession } from '@/lib/dashboard/session'
import { takePushMessages } from '@/lib/push/web-push'

export const dynamic = 'force-dynamic'
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' }

// Called by the app's service worker when a push wakes it: what to show, for the signed-in person only.
export async function GET() {
  const session = await getSession()
  if (!session) return NextResponse.json({ ok: false, messages: [] }, { status: 401, headers })
  try {
    return NextResponse.json({ ok: true, messages: await takePushMessages(session.telegramId) }, { headers })
  } catch {
    return NextResponse.json({ ok: false, messages: [] }, { status: 503, headers })
  }
}
