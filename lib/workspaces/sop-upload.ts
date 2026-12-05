import { Readable } from 'node:stream'
import { extractServerlessPdfText } from '@/lib/services/pdf-js-serverless'
import { readExportedMailPlainText } from '@/lib/email/mime'
import { workspaceSopCommand } from './governed-sop'

const maxFileBytes = 256 * 1024
const maxRequestBytes = maxFileBytes + 4096

const xmlEntities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

async function readWordSopText(bytes: Buffer): Promise<string> {
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(bytes)
  const document = zip.file('word/document.xml')
  if (!document || !zip.file('[Content_Types].xml')) return ''
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of new Readable().wrap(document.nodeStream())) {
    if (!Buffer.isBuffer(chunk)) return ''
    size += chunk.length
    if (size > 256 * 1024) return ''
    chunks.push(chunk)
  }
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  if (/<!(?:DOCTYPE|ENTITY)|<w:(?:ins|del|moveFrom|moveTo|altChunk)\b/i.test(xml)) return ''
  const opening = /<w:body(?:\s[^<>]{0,512})?>/.exec(xml)
  if (!opening) return ''
  const bodyStart = opening.index + opening[0].length
  const bodyEnd = xml.indexOf('</w:body>', bodyStart)
  if (bodyEnd < 0) return ''
  const paragraphs: string[] = []
  for (const paragraph of xml.slice(bodyStart, bodyEnd).split('</w:p>').slice(0, -1)) {
    const start = /<w:p(?:\s[^<>]{0,512})?>/.exec(paragraph)
    if (!start) continue
    const text = Array.from(paragraph.slice(start.index + start[0].length).matchAll(/<w:t(?:\s[^<>]{0,512})?>([^<]*)<\/w:t>|<w:(tab|br|cr)\b[^<>]{0,512}\/>/g), part => {
      if (part[2]) return part[2] === 'tab' ? '\t' : '\n'
      return part[1].replace(/&([^;\s]{1,30});/g, (match, entity: string) => {
        if (/^#(?:x[0-9a-fA-F]{1,6}|\d{1,7})$/.test(entity)) {
          const code = entity[1] === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1))
          return String.fromCodePoint(code)
        }
        return Object.hasOwn(xmlEntities, entity) ? xmlEntities[entity] : match
      })
    }).join('').trim()
    if (text) paragraphs.push(text)
  }
  return paragraphs.join('\n')
}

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
  const extension = file && typeof file !== 'string' ? /\.(pdf|docx|eml)$/i.exec(file.name)?.[1].toLowerCase() : null
  if ([...form].length !== 3 || !file || typeof file === 'string' || typeof slug !== 'string' ||
    typeof date !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(slug) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) || !extension || !file.size || file.size > maxFileBytes) return null
  const payload = Buffer.from(await file.arrayBuffer())
  let content: string
  try {
    switch (extension) {
      case 'pdf':
        if (payload.subarray(0, 5).toString('latin1') !== '%PDF-') return null
        content = await extractServerlessPdfText(payload, 2001, 3)
        break
      case 'docx':
        if (payload.subarray(0, 4).toString('latin1') !== 'PK\x03\x04') return null
        content = await readWordSopText(payload)
        break
      default:
        content = readExportedMailPlainText(payload.toString('latin1'))
    }
  } catch { return null }
  if (!content || content.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content)) return null
  const filename = file.name.replace(/[^\p{L}\p{N}_. -]/gu, '_').slice(0, 120)
  const command = workspaceSopCommand('propose sop ' + slug + ' effective ' + date + ' source File ' + filename + ' | ' + content)
  return command?.action === 'propose' ? command : null
}
