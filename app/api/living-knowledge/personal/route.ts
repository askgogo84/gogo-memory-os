import {isAgentSession,requireAgentSession,requireAgentMutationOrigin} from '@/lib/agent/session'
import {knowledgeJson,readKnowledgeJson} from '@/lib/living-knowledge/http'
import {readPersonalKnowledge} from '@/lib/living-knowledge/personal'
export const dynamic='force-dynamic'
export async function POST(request:Request){
  const session=await requireAgentSession(request);if(!isAgentSession(session))return session
  const origin=requireAgentMutationOrigin(request);if(origin)return origin
  const actor=Number(session.telegramId)
  if(!Number.isSafeInteger(actor)||String(actor)!==session.telegramId)return knowledgeJson({error:'invalid_session'},401)
  const data=await readKnowledgeJson(request)
  if(!data||typeof data.query!=='string'||!data.query.trim()||data.query.length>256)return knowledgeJson({error:'invalid_query'},400)
  return knowledgeJson({answer:await readPersonalKnowledge(actor,data.query)})
}
