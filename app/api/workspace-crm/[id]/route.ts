import { getSession } from '@/lib/dashboard/session'
import { verifySameOrigin } from '@/lib/dashboard/guard'
import { requireWorkspaceRole, WorkspaceError } from '@/lib/workspaces/access'
import { crmCommands, type CrmCommand } from '@/lib/workspace-crm/contracts'
import { crmJson, readCrmJson } from '@/lib/workspace-crm/http'
import { readWorkspaceCrm, runWorkspaceCrm, workspaceCrmEnabled } from '@/lib/workspace-crm/store'

type Context = { params: Promise<{ id: string }> }

export async function GET(_request: Request, { params }: Context) {
  const { id } = await params
  if (!workspaceCrmEnabled(id)) return crmJson({ error: 'not_found' }, 404)
  const session = await getSession()
  if (!session) return crmJson({ error: 'unauthorized' }, 401)
  try {
    const member = await requireWorkspaceRole(session.telegramId, id, 'view')
    const snapshot = await readWorkspaceCrm(id, member.telegramId)
    return crmJson({ role: member.role, snapshot })
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === 'workspace_forbidden') return crmJson({ error: 'forbidden' }, 403)
    return crmJson({ error: 'unavailable' }, 503)
  }
}

export async function POST(request: Request, { params }: Context) {
  const { id } = await params
  if (!workspaceCrmEnabled(id)) return crmJson({ error: 'not_found' }, 404)
  const blocked = verifySameOrigin(request)
  if (blocked) return blocked
  const session = await getSession()
  if (!session) return crmJson({ error: 'unauthorized' }, 401)
  const body = await readCrmJson(request)
  const command = body?.command as CrmCommand
  const caseId = body?.caseId
  const revision = body?.revision
  if (!body || !crmCommands.includes(command) || typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0 || revision > 2147483647 ||
      (command === 'seed' ? caseId !== '' : caseId !== 'sample-current' && caseId !== 'sample-expired')) {
    return crmJson({ error: 'invalid_command' }, 400)
  }
  try {
    const result = await runWorkspaceCrm(id, session.telegramId, command, caseId as string, revision)
    if ('error' in result) {
      const status = result.error === 'forbidden' ? 403 : result.error === 'not_found' ? 404 : 409
      return crmJson(result, status)
    }
    return crmJson(result)
  } catch {
    return crmJson({ error: 'unavailable' }, 503)
  }
}
