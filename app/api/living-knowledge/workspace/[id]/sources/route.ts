import {requireAgentSession,isAgentSession,requireAgentMutationOrigin} from '@/lib/agent/session'
import {knowledgeWorkspaceEnabled} from '@/lib/living-knowledge/workspace'
import {readStoredKnowledge,writeStoredKnowledge} from '@/lib/living-knowledge/store'
import {knowledgeJson,readKnowledgeJson} from '@/lib/living-knowledge/http'
import {WorkspaceError,requireWorkspaceRole} from '@/lib/workspaces/access'
export const dynamic='force-dynamic'
export async function GET(request:Request,{params}:{params:Promise<{id:string}>}){
  const session=await requireAgentSession(request);if(!isAgentSession(session))return session
  const {id}=await params;if(!knowledgeWorkspaceEnabled(id)||process.env.GOGO_LIVING_KNOWLEDGE_STORE!=='1')return knowledgeJson({error:'unavailable'},404)
  try{
    const member=await requireWorkspaceRole(session.telegramId,id,'view')
    const rows=await readStoredKnowledge(session.telegramId,id)
    return knowledgeJson({canPublish:['owner','admin'].includes(member.role),bounded:rows.length>20,sources:rows.slice(0,20).map(({body,...row})=>row)})
  }catch{return knowledgeJson({error:'unavailable'},404)}
}
export async function POST(request:Request,{params}:{params:Promise<{id:string}>}){
  const session=await requireAgentSession(request);if(!isAgentSession(session))return session
  const origin=requireAgentMutationOrigin(request);if(origin)return origin
  const {id}=await params;if(!knowledgeWorkspaceEnabled(id)||process.env.GOGO_LIVING_KNOWLEDGE_STORE!=='1')return knowledgeJson({error:'unavailable'},404)
  const data=await readKnowledgeJson(request,100000);if(!data)return knowledgeJson({error:'invalid_input'},400)
  try{return knowledgeJson(await writeStoredKnowledge(session.telegramId,id,data))}
  catch(err){
    const code=err instanceof WorkspaceError?err.code:'workspace_unavailable'
    return knowledgeJson({error:code==='workspace_forbidden'?'unavailable':code},code==='workspace_forbidden'?404:code==='knowledge_revision_conflict'?409:code==='invalid_question'?400:503)
  }
}
