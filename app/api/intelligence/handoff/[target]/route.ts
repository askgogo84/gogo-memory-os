import { proposals, tokenMatches } from '@/lib/intelligence/contracts'
import { latestIntelligence } from '@/lib/intelligence/store'

export const dynamic = 'force-dynamic'

export async function GET(request: Request, { params }: { params: Promise<{ target: string }> }) {
  const headers = { 'Cache-Control': 'no-store' }
  const { target } = await params
  if (target !== 'journal' && target !== 'hachi') return Response.json({ error: 'unavailable' }, { status: 404, headers })
  const token = target === 'journal' ? process.env.INTELLIGENCE_JOURNAL_TOKEN : process.env.INTELLIGENCE_HACHI_TOKEN
  if (process.env.INTELLIGENCE_ENABLED !== '1' || !tokenMatches(request, token)) {
    return Response.json({ error: 'unauthorized' }, { status: 401, headers })
  }
  try {
    const current = await latestIntelligence()
    if (!current) return Response.json({ error: 'no_current_run' }, { status: 503, headers })
    return Response.json({ version: 1, day: current.day, source_health: current.batch.health,
      proposals: proposals(current.batch.evidence, target) }, { headers })
  } catch {
    return Response.json({ error: 'storage_unavailable' }, { status: 503, headers })
  }
}
