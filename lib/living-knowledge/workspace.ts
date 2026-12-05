import { getWorkspaceDetail, getSharedArtifact, requireWorkspaceRole, shareableSections, UUID_RE, WorkspaceError } from '@/lib/workspaces/access'
import { artifactSections } from '@/lib/agent/artifact-presentation'
import { projectWorkspace } from './workspace-projection.mjs'

export function knowledgeWorkspaceEnabled(id: string) {
  return UUID_RE.test(id) && process.env.GOGO_LIVING_KNOWLEDGE_ENABLED === '1'
    && (process.env.GOGO_LIVING_KNOWLEDGE_WORKSPACES || '').split(',').map(s=>s.trim()).includes(id)
}
export async function readWorkspaceKnowledge(actor: string, workspaceId: string, query: string) {
  if (!/^-?[1-9]\d{0,18}$/.test(actor) || !knowledgeWorkspaceEnabled(workspaceId)) throw new WorkspaceError('workspace_forbidden')
  if (typeof query !== 'string' || !query.trim() || query.length > 256) throw new WorkspaceError('invalid_question')
  await requireWorkspaceRole(actor,workspaceId,'view')
  const detail = await getWorkspaceDetail(actor,workspaceId)
  const selected = detail.artifacts.slice(0,10)
  const read = async () => Promise.all(selected.map(async artifact => {
    const view = await getSharedArtifact(actor,workspaceId,artifact.artifactId)
    return {id:view.artifactId,sections:shareableSections(artifactSections(view.contentJson)).shown}
  }))
  const initial = await read()
  // Re-resolve each source through the existing consent/ownership boundary. Never persist a derived copy.
  const current = await read()
  if (JSON.stringify(initial) !== JSON.stringify(current)) throw new WorkspaceError('workspace_unavailable')
  await requireWorkspaceRole(actor,workspaceId,'view')
  const result = projectWorkspace({scope:workspaceId,actor,now:Date.now(),reports:current,query})
  return {...result,bounded:result.bounded || detail.artifacts.length > 10}
}
