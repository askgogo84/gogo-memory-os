export const noStore = { 'Cache-Control': 'no-store' }

export function crmJson(body: unknown, status = 200) {
  return Response.json(body, { status, headers: noStore })
}

export async function readCrmJson(request: Request): Promise<Record<string, unknown> | null> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return null
  const reader = request.body?.getReader()
  if (!reader) return null
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0
  let raw = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 4096) {
        await reader.cancel()
        return null
      }
      raw += decoder.decode(value, { stream: true })
    }
    const parsed: unknown = JSON.parse(raw + decoder.decode())
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
  return null
}
