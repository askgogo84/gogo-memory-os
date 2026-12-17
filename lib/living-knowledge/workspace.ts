import { getWorkspaceDetail, getSharedArtifact, requireWorkspaceRole, shareableSections, UUID_RE, WorkspaceError } from '@/lib/workspaces/access'
import { artifactSections } from '@/lib/agent/artifact-presentation'
import { projectWorkspace } from './workspace-projection.mjs'
import { projectStoredSources, buildEvidenceGraph } from './stored-projection.mjs'
import { readStoredKnowledge } from './store'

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
  const stored = process.env.GOGO_LIVING_KNOWLEDGE_STORE==='1'
    ? projectStoredSources({scope:workspaceId,actor,now:Date.now(),rows:await readStoredKnowledge(actor,workspaceId),query})
    : {matches:[],bounded:false}
  await requireWorkspaceRole(actor,workspaceId,'view')
  const prefix='/dashboard/business/'+encodeURIComponent(workspaceId)
  const matches=[
    ...stored.matches.map(m=>({...m,citationPath:prefix+'/knowledge/source/'+encodeURIComponent(m.sourceId)})),
    ...result.matches.map(m=>({...m,kind:'shared_report',reviewRequired:false,citationPath:prefix+'/shared/'+encodeURIComponent(m.artifactId)}))
  ].slice(0,40)
  return {...result,mode:'workspace_evidence_only',matches,graph:buildEvidenceGraph(matches),bounded:result.bounded || stored.bounded || detail.artifacts.length > 10 || stored.matches.length+result.matches.length>40}
}
