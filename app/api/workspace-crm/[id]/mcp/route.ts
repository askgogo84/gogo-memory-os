import { createHash, timingSafeEqual } from 'node:crypto'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { dashboardAccountIsActive } from '@/lib/dashboard/session-access'
import { crmJson, noStore, readCrmJson } from '@/lib/workspace-crm/http'
import { readWorkspaceCrm, workspaceCrmEnabled } from '@/lib/workspace-crm/store'

const version = '2025-11-25'
const tool = {
  name: 'crm_list_synthetic_cases',
  description: 'Read the sample inbox, contacts, pipeline and delivery states for this workspace.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
}
const versions = [version, '2025-06-18', '2025-03-26']

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const tokenHash = process.env.WORKSPACE_CRM_MCP_TOKEN_SHA256 ?? ''
  const actor = process.env.WORKSPACE_CRM_MCP_ACTOR
  if (!workspaceCrmEnabled(id) || id !== process.env.WORKSPACE_CRM_MCP_WORKSPACE ||
      !actor || !/^[a-f0-9]{64}$/.test(tokenHash)) return crmJson({ error: 'not_found' }, 404)
  // The pilot accepts server-side MCP clients. Browser origins are disallowed.
  if (request.headers.has('origin')) return crmJson({ error: 'forbidden' }, 403)
  const auth = request.headers.get('authorization') ?? ''
  if (!/^Bearer [A-Za-z0-9_-]{43,128}$/.test(auth) ||
      !timingSafeEqual(createHash('sha256').update(auth.slice(7)).digest(), Buffer.from(tokenHash, 'hex'))) {
    return crmJson({ error: 'unauthorized' }, 401)
  }
  const body = await readCrmJson(request)
  const rpcId = body?.id
  const fail = (code: number, message: string) => crmJson({
    jsonrpc: '2.0', id: typeof rpcId === 'string' || typeof rpcId === 'number' ? rpcId : null,
    error: { code, message },
  })
  const success = (result: object) => crmJson({ jsonrpc: '2.0', id: rpcId, result })
  if (body?.jsonrpc !== '2.0' || typeof body.method !== 'string') return fail(-32600, 'Invalid Request')
  const requestedVersion = request.headers.get('mcp-protocol-version')
  if (requestedVersion && !versions.includes(requestedVersion)) return crmJson({ error: 'unsupported_version' }, 400)
  const args = body.params as Record<string, unknown> | undefined

  try {
    const active = await dashboardAccountIsActive(actor, async owner =>
      await supabaseAdmin.from('users').select('access_status').eq('telegram_id', owner).maybeSingle())
    if (!active) return crmJson({ error: 'forbidden' }, 403)
    const snapshot = await readWorkspaceCrm(id, actor)
    if (!snapshot) return crmJson({ error: 'forbidden' }, 403)
    if (rpcId === undefined && body.method === 'notifications/initialized') return new Response(null, { status: 202, headers: noStore })
    if (typeof rpcId !== 'string' && (typeof rpcId !== 'number' || !Number.isSafeInteger(rpcId))) return fail(-32600, 'Invalid Request')
    switch (body.method) {
      case 'initialize': {
        const protocolVersion = args?.protocolVersion
        if (typeof protocolVersion !== 'string') return fail(-32602, 'Invalid params')
        return success({
          protocolVersion: versions.includes(protocolVersion) ? protocolVersion : version,
          serverInfo: { name: '8mynd-workspace-crm-pilot', version: '0.1.0' },
          capabilities: { tools: {} },
        })
      }
      case 'ping':
        return success({})
      case 'tools/list':
        return success({ tools: [tool] })
      case 'tools/call': {
        const input = args?.arguments
        if (args?.name !== tool.name || (input !== undefined &&
            (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length > 0))) {
          return fail(-32602, 'Invalid tool or arguments')
        }
        const data = { mode: 'synthetic', ...snapshot }
        return success({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] })
      }
      default:
        return fail(-32601, 'Method not found')
    }
  } catch {
    return crmJson({ error: 'unavailable' }, 503)
  }
}

export function GET() {
  return new Response(null, { status: 405, headers: { ...noStore, Allow: 'POST' } })
}
