import Anthropic from '@anthropic-ai/sdk'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { CONSENT_VERSION, SYSTEM, parseConsultation, verifyEnvelope, readBoundedBody, subjectDigest } from '@/lib/askdivine/consultation-boundary'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 30
function reply(status:number, body:Record<string,unknown>){return Response.json(body,{status,headers:{'Cache-Control':'no-store'}})}

export async function POST(req:Request) {
  // A dedicated credential and an explicit flag are both required. Never fall back to the general AskGogo key.
  const secret=process.env.ASKDIVINE_CONSULT_SHARED_SECRET||''
  const apiKey=process.env.ASKDIVINE_ANTHROPIC_API_KEY||''
  if(process.env.ASKDIVINE_CONSULT_ENABLED!=='true'||secret.length<32||!apiKey)return reply(503,{error:'consultation_unavailable'})
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type')||''))return reply(415,{error:'unsupported_media_type'})
  const timestamp=req.headers.get('x-ad-timestamp')||'',nonce=req.headers.get('x-ad-nonce')||'',signature=req.headers.get('x-ad-signature')||''
  const raw=await readBoundedBody(req)
  if(raw===null)return reply(413,{error:'invalid_body'})
  if(!verifyEnvelope(secret,raw,timestamp,nonce,signature))return reply(401,{error:'unauthorized'})
  const input=parseConsultation(raw)
  if(!input)return reply(400,{error:'invalid_consultation',consentVersion:CONSENT_VERSION})
  // Caller is a trusted AskDivine server only. It MUST verify the user's own session, consent and authoritative chart calculations
  // before signing. No browser or public caller ever receives this shared secret.
  // Atomic DB reservation before model invocation: fail closed on missing migration, replay or quota exhaustion.
  try{
    const {data,error}=await supabaseAdmin.rpc('askdivine_reserve_consultation_v1',{p_subject:subjectDigest(secret,input.subject),p_nonce:nonce.toLowerCase()})
    if(error)return reply(503,{error:'consultation_unavailable'})
    if(data!==true)return reply(429,{error:'consultation_limit'})
  }catch{return reply(503,{error:'consultation_unavailable'})}
  try{
    const client=new Anthropic({apiKey,maxRetries:0,timeout:20000})
    const result=await client.messages.create({model:'claude-haiku-4-5',max_tokens:650,system:SYSTEM,messages:[{role:'user',content:JSON.stringify({language:input.language,question:input.question,history:input.history,chartFacts:input.chartFacts})}]})
    const answer=result.content.filter(x=>x.type==='text').map(x=>x.text).join('\n').trim()
    if(!answer)return reply(502,{error:'model_unavailable'})
    return reply(200,{answer,mode:'generative',model:result.model,grounding:input.chartFacts.length?'broker_supplied_calculations':'general_guidance'})
  }catch{return reply(502,{error:'model_unavailable'})}
}
