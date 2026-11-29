import { extractServerlessPdfText } from '@/lib/services/pdf-js-serverless'
import { workspaceSopCommand } from './governed-sop'

const maxPdfBytes = 256 * 1024
const maxRequestBytes = maxPdfBytes + 4096

export async function readWorkspaceSopUpload(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > maxRequestBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }

  let form: FormData
  try {
    form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': request.headers.get('content-type') || '' } }).formData()
  } catch { return null }
  const file = form.get('source')
  const slug = form.get('slug')
  const date = form.get('effective')
  if ([...form].length !== 3 || !file || typeof file === 'string' || typeof slug !== 'string' ||
    typeof date !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(slug) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/\.pdf$/i.test(file.name) || !file.size || file.size > maxPdfBytes) return null
  const payload = Buffer.from(await file.arrayBuffer())
  if (!payload.subarray(0, 5).equals(Buffer.from('%PDF-'))) return null
  let content: string
  try { content = await extractServerlessPdfText(payload, 2001, 3) } catch { return null }
  if (!content || content.length > 2000) return null
  const filename = file.name.replace(/[^\p{L}\p{N}_. -]/gu, '_').slice(0, 120)
  const command = workspaceSopCommand('propose sop ' + slug + ' effective ' + date + ' source File ' + filename + ' | ' + content)
  return command?.action === 'propose' ? command : null
}
