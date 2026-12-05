import { parseBatch, tokenMatches } from '@/lib/intelligence/contracts'
import { processBatch } from '@/lib/intelligence/store'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' }
  if (process.env.INTELLIGENCE_ENABLED !== '1' || !tokenMatches(request, process.env.INTELLIGENCE_INGEST_TOKEN)) {
    return Response.json({ error: 'unauthorized' }, { status: 401, headers })
  }
  const reader = request.body?.getReader()
  if (!reader) return Response.json({ error: 'invalid_batch' }, { status: 400, headers })
  const chunks: Uint8Array[] = []
  let length = 0
  let batch
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > 200_000) {
        await reader.cancel()
        return Response.json({ error: 'batch_too_large' }, { status: 413, headers })
      }
      chunks.push(value)
    }
    batch = parseBatch(JSON.parse(Buffer.concat(chunks).toString('utf-8')))
  } catch {
    return Response.json({ error: 'invalid_batch' }, { status: 400, headers })
  }
  try {
    const receipt = await processBatch(batch, request.headers.get('x-intelligence-retry-analysis') === '1')
    return Response.json(receipt, { status: receipt.status === 'running' ? 409 : 200, headers })
  } catch {
    return Response.json({ error: 'storage_unavailable' }, { status: 503, headers })
  }
}
