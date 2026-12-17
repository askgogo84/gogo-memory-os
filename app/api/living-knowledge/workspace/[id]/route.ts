import { isAgentSession, requireAgentSession, requireAgentMutationOrigin } from '@/lib/agent/session'
import { knowledgeWorkspaceEnabled, readWorkspaceKnowledge } from '@/lib/living-knowledge/workspace'
import { WorkspaceError } from '@/lib/workspaces/access'

export const dynamic = 'force-dynamic'
const headers = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}
const fail = (error:string,status:number) => Response.json({error},{status,headers})
export async function POST(request: Request, {params}:{params:Promise<{id:string}>}) {
  const session = await requireAgentSession(request)
  if (!isAgentSession(session)) return session
  const origin = requireAgentMutationOrigin(request)
  if (origin) return origin
  const {id} = await params
  if (!knowledgeWorkspaceEnabled(id)) return fail('unavailable',404)
  if (!request.body) return fail('invalid_question',400)
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let raw = '', bytes = 0
  try {
    for (;;) {
      const {done,value} = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 2048) { await reader.cancel(); return fail('invalid_question',400) }
      raw += decoder.decode(value,{stream:true})
    }
    raw += decoder.decode()
    const body = JSON.parse(raw)
    if (typeof body?.query !== 'string' || !body.query.trim() || body.query.length > 256) return fail('invalid_question',400)
    const result = await readWorkspaceKnowledge(session.telegramId,id,body.query)
    return Response.json(result,{headers})
  } catch (error) {
    if (error instanceof SyntaxError) return fail('invalid_question',400)
    if (error instanceof WorkspaceError && ['workspace_forbidden','workspace_not_found','artifact_not_found'].includes(error.code)) return fail('unavailable',404)
    return fail('temporarily_unavailable',503)
  } finally { reader.releaseLock() }
}
