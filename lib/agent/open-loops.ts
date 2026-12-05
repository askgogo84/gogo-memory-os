import { createHash } from 'node:crypto'
import { supabaseAdmin } from '@/lib/supabase-admin'
import type { AgentActor } from './actor'
import type { JevShadowResult } from '@/lib/typesafe/jev-shadow'
import { decryptGoogleToken } from '@/lib/security/google-token-crypto'
import { fetchGmailAttentionThreads, refreshGmailAccessToken } from '@/lib/services/google-gmail'
import { formatEmailSnippet } from './google-workspace-read'
import { scoreEmail as scoreAttentionEmail } from '@/lib/email/attention'
import { retiredRunReason, isTaskInventoryQuestion, isRelevantOpenLoop, openLoopStatus } from './task-lifecycle'

export type OpenLoopKind='followup'|'waiting_on'|'commitment'|'approval'|'mission'|'life_event'|'meeting_action'|'other'

export type OpenLoopInput={
  telegramId:string|number
  kind:OpenLoopKind
  title:string
  summary?:string
  priority?:number
  dueAt?:string|null
  nextCheckAt?:string|null
  sourceType:string
  sourceId?:string|null
  sourceRefs?:Record<string,unknown>[]
  evidence?:Record<string,unknown>
  observedAt?:string|null
}

// 22 Nov (review of #1566): rows were saved with HTML entities from email text. Decoding here fixes every write
// and every reply in this file (list, close, snooze, guidance); the list also decodes rows saved before this.
// Same rules as lib/security/email-redaction decodeHtmlEntities, kept local so this module gains no import.
function decodeHtmlEntities(value:string){
  return String(value||'').replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&quot;/gi,'"')
    .replace(/&#(?:39|x27);/gi,"'").replace(/&#(\d+);/g,(_m,n)=>{const cp=Number(n);return Number.isFinite(cp)&&cp>0&&cp<=0x10ffff?String.fromCodePoint(cp):''})
}
function clean(value:unknown,max=500){
  return decodeHtmlEntities(String(value??'')).replace(/\s+/g,' ').trim().slice(0,max)
}
function normalize(value:unknown){
  return clean(value,500).toLowerCase().replace(/[^a-z0-9]+/g,' ').replace(/\s+/g,' ').trim()
}
function normalizedPhone(value:unknown){
  return String(value||'').replace(/^whatsapp:/i,'').replace(/\D/g,'').slice(-15)
}
function hash(value:string){
  return createHash('sha256').update(value).digest('hex').slice(0,40)
}
function fingerprintFor(input:OpenLoopInput){
  const stable=input.sourceId
    ? [input.kind,input.sourceType,input.sourceId].join('|')
    : [input.kind,input.sourceType,normalize(input.title)].join('|')
  return hash(stable)
}
function isoPlusHours(hours:number){
  return new Date(Date.now()+Math.max(1,hours)*3600_000).toISOString()
}
function isoPlusHoursFrom(base:string|null|undefined,hours:number){
  const start=Date.parse(String(base||''))
  return new Date((Number.isFinite(start)?start:Date.now())+Math.max(1,hours)*3600_000).toISOString()
}
function clampPriority(value:number|undefined,fallback=0.75){
  const n=Number(value)
  return Number.isFinite(n)?Math.max(0,Math.min(1,n)):fallback
}

export function parseExplicitOpenLoop(text:string):{
  kind:'followup'|'waiting_on'|'commitment'
  title:string
  summary:string
  priority:number
}|null{
  const raw=clean(text,1200)
  if(!raw||isTaskInventoryQuestion(raw))return null

  const waiting=raw.match(/\b(?:still\s+)?waiting\s+(?:on|for)\s+(.{3,240})/i)
  if(waiting?.[1]){
    const subject=clean(waiting[1].replace(/[.?!]+$/,''),220)
    if(subject)return {kind:'waiting_on',title:`Waiting on ${subject}`,summary:raw,priority:0.86}
  }

  const follow=raw.match(/\b(?:need\s+to\s+|have\s+to\s+|should\s+|please\s+)?follow\s*up\s+with\s+(.{2,220})/i)
  if(follow?.[1]){
    const subject=clean(follow[1].replace(/[.?!]+$/,''),200)
    if(subject)return {kind:'followup',title:`Follow up with ${subject}`,summary:raw,priority:0.9}
  }

  const noReply=raw.match(/^(.{2,100}?)\s+(?:hasn't|has not|haven't|have not)\s+(?:replied|responded)(?:\s+yet)?\b/i)
  if(noReply?.[1]){
    const subject=clean(noReply[1],100)
    if(subject)return {kind:'followup',title:`Follow up with ${subject}`,summary:raw,priority:0.9}
  }

  const commitment=raw.match(/\b(?:i\s+need\s+to|i\s+have\s+to|i\s+must|i\s+should)\s+(.{3,240})/i)
  if(commitment?.[1]){
    const action=clean(commitment[1].replace(/[.?!]+$/,''),220)
    if(/^(?:send|call|reply|respond|submit|review|share|check|finish|complete|prepare|book|pay|renew|follow|update|finalize|finalise|confirm|schedule)\b/i.test(action)){
      return {kind:'commitment',title:`Need to ${action}`,summary:raw,priority:0.82}
    }
  }

  const noResponse=raw.match(/^(?:still\s+)?no\s+(?:reply|response|update)\s+from\s+(.{2,120})[.?!]*$/i)
  if(noResponse?.[1]){
    const subject=clean(noResponse[1],110)
    if(subject)return {kind:'followup',title:`Follow up with ${subject}`,summary:raw,priority:0.92}
  }

  const asked=raw.match(/\bi\s+(?:asked|requested)\s+(.{2,80}?)\s+to\s+(.{3,220})/i)
  if(asked?.[1]&&asked?.[2]){
    const subject=clean(asked[1],80)
    const action=clean(asked[2].replace(/[.?!]+$/,''),200)
    if(subject&&action)return {kind:'waiting_on',title:`Waiting on ${subject} to ${action}`,summary:raw,priority:0.86}
  }

  const promised=raw.match(/^(.{2,90}?)\s+(?:said\s+(?:he|she|they)?\s*(?:will|'ll|would)?|will|is\s+going\s+to)\s+(send|share|resend|reply|respond|get\s+back|confirm|approve|review|deliver|update|call)\s+(.{2,220})/i)
  if(promised?.[1]&&promised?.[2]){
    const subject=clean(promised[1].replace(/^(?:and\s+)?/i,''),90)
    const action=clean(`${promised[2]} ${promised[3]||''}`.replace(/[.?!]+$/,''),220)
    if(subject&&!/^(?:i|we|you)$/i.test(subject)&&action){
      return {kind:'waiting_on',title:`Waiting on ${subject} to ${action}`,summary:raw,priority:0.87}
    }
  }

  const expected=raw.match(/^(.{3,120}?)\s+is\s+expected\s+(?:today|tomorrow|by\s+.+?)[.?!]*$/i)
  if(expected?.[1]){
    const subject=clean(expected[1],110)
    if(subject)return {kind:'waiting_on',title:`Waiting on ${subject}`,summary:raw,priority:0.84}
  }

  return null
}

const COMPLETION_STEMS:Record<string,string>={
  sent:'send',sending:'send',shared:'share',sharing:'share',resend:'send',resent:'send',
  replied:'reply',responded:'respond',response:'respond',confirmed:'confirm',approved:'approve',
  reviewed:'review',delivered:'deliver',updated:'update',called:'call',received:'receive',
  completed:'complete',finished:'finish',resolved:'resolve',submitted:'submit',signed:'sign',
}
const LOOP_STOPWORDS=new Set(['waiting','follow','up','with','to','need','the','a','an','on','for','about','and','or','is','are','was','were','my','our','your','their','this','that','still','please','after','before','by','today','tomorrow'])

function loopTokens(value:unknown){
  return normalize(value).split(' ').map(token=>COMPLETION_STEMS[token]||token)
    .filter(token=>token.length>2&&!LOOP_STOPWORDS.has(token))
}

export function isUncertainOrNegatedCompletion(text:string){
  const raw=clean(text,1200).replace(/[’‘]/g,"'")
  if(/[?]\s*$/.test(raw))return true
  if(/^(?:did|has|have|was|can|could|would|will|is|are|do|does|verify|confirm|show|give me|check|tell me|do you know)\b/i.test(raw))return true
  if(/\b(?:hasn't|has not|haven't|have not|didn't|did not|not yet|still waiting|no reply|no response|no update|waiting on|waiting for|if|whether)\b/i.test(raw))return true
  // A matching completion word is not evidence when its statement is denied,
  // tentative or future-facing. This also dominates a conflicting semantic guess.
  if(/\b(?:isn't|is not|wasn't|was not|weren't|were not|aren't|are not|never|cannot|can't|won't|will not|not sure|unsure|uncertain|perhaps|maybe|possibly|probably)\b/i.test(raw))return true
  if(/\bnot\s+(?:(?:been|yet|fully|actually|really|successfully|completely|ever)\s+)*(?:sent|shared|replied|responded|confirmed|approved|reviewed|delivered|updated|called|received|completed|finished|resolved|submitted|signed|arrived)\b/i.test(raw))return true
  if(/\b(?:may|might|could|would|should|will)\s+(?:(?:already|still|yet|not|possibly|probably)\s+)*(?:have|be|send|share|reply|respond|confirm|approve|review|deliver|update|call|receive|complete|finish|resolve|submit|sign|get|arrive)\b/i.test(raw))return true
  if(/\b(?:no\s+(?!(?:worries|problem)\b)|nothing\b|none\b)[^.!?;,]{0,160}\b(?:received|delivered|sent|shared|replied|responded|confirmed|approved|reviewed|updated|called|completed|finished|resolved|submitted|signed|arrived)\b|\b(?:received|delivered|sent|got)\s+(?:no|nothing|none)\b/i.test(raw))return true
  // A third party's claim or reported status is not owner-verified completion.
  // Never auto-close a pending loop for "Vendor says it was sent" without actual evidence.
  if(/\b(?:claimed|claiming|alleges|alleged|allegedly|purported|purportedly|supposedly|reportedly|reported)\b/i.test(raw))return true
  // Bare claim / reports are often deliverable nouns, e.g. insurance claims or quarterly reports.
  if(/\b(?:claims|reports)\s+(?:that|they|the|it|he|she)\b/i.test(raw))return true
  if(/\b(?:said|says|told(?: me| us)?)\b[^.!?;,]{0,120}\b(?:sent|shared|replied|responded|confirmed|approved|reviewed|delivered|updated|called|received|completed|finished|resolved|submitted|signed|arrived)\b/i.test(raw))return true
  if(/\b(?:i think|i believe|i suspect|it seems|it looks like|apparently)\b/i.test(raw))return true
  if(/\byet\s+to\b|\b(?:going|about)\s+to\b|\b(?:failed|unable)\s+to\b/i.test(raw))return true
  if(/\b(?:remains?|still|is|are)\s+(?:undelivered|unreceived|unresolved|incomplete|pending)\b/i.test(raw))return true
  return false
}

function looksLikeCompletionStatement(text:string){
  if(isUncertainOrNegatedCompletion(text))return false
  return /\b(sent|shared|resent|replied|responded|got\s+back|confirmed|approved|reviewed|delivered|updated|called|received|got\s+(?:the|it)|completed|finished|resolved|submitted|signed|came\s+through|has\s+arrived|arrived)\b/i.test(text)
}

export async function autoResolveOpenLoopsFromTurn(params:{actor:AgentActor;text:string;jev?:JevShadowResult|null}){
  const raw=clean(params.text,1200)
  if(isUncertainOrNegatedCompletion(raw))return []
  const semanticCompletion=Boolean(
    params.jev?.ok &&
    String(params.jev.attentionState?.choice||'')==='completed' &&
    Number(params.jev.attentionState?.confidence||0)>=0.93
  )
  if(!raw||(!looksLikeCompletionStatement(raw)&&!semanticCompletion))return []
  const {data,error}=await supabaseAdmin.from('agent_open_loops')
    .select('id,kind,title,summary,source_type,updated_at')
    .eq('telegram_id',String(params.actor.legacyTelegramId))
    .eq('status','active')
    .in('kind',['followup','waiting_on','commitment','meeting_action'])
    .order('updated_at',{ascending:false})
    .limit(30)
  if(error)throw new Error(`open_loop_auto_resolve_read_failed:${error.message}`)
  const textTokens=new Set(loopTokens(raw))
  if(textTokens.size<2)return []

  const ranked=(data||[]).map((loop:any)=>{
    const tokens=loopTokens(`${loop.title} ${loop.summary||''}`)
    const unique=[...new Set(tokens)]
    const overlap=unique.filter(token=>textTokens.has(token))
    const score=unique.length?overlap.length/Math.min(unique.length,Math.max(3,textTokens.size)):0
    return {loop,overlap,score}
  }).filter((item:any)=>item.overlap.length>=2&&item.score>=0.55)
    .sort((a:any,b:any)=>b.score-a.score)

  if(!ranked.length)return []
  // Fail closed on ambiguity: a completion statement must identify one loop clearly.
  if(ranked[1]&&Math.abs(ranked[0].score-ranked[1].score)<0.12)return []

  const winner=ranked[0]
  const at=new Date().toISOString()
  const {error:updateError}=await supabaseAdmin.from('agent_open_loops').update({
    status:'resolved',resolved_at:at,updated_at:at,
    evidence_json:{auto_resolved_from:'conversation',completion_text:raw.slice(0,500),match_score:winner.score,matched_tokens:winner.overlap.slice(0,12)},
  }).eq('id',winner.loop.id).eq('telegram_id',String(params.actor.legacyTelegramId)).eq('status','active')
  if(updateError)throw new Error(`open_loop_auto_resolve_failed:${updateError.message}`)
  await supabaseAdmin.from('agent_activity').insert({
    telegram_id:String(params.actor.legacyTelegramId),
    event_type:'open_loop_auto_resolved',
    message:`Gogo resolved an open loop from new completion evidence: ${clean(winner.loop.title,180)}`,
    metadata_json:{open_loop_id:String(winner.loop.id),score:winner.score,matched_tokens:winner.overlap.slice(0,12)},
  }).then(({error})=>{if(error)console.error('OPEN_LOOP_AUTO_RESOLVE_ACTIVITY_FAILED:',error.message)})
  return [String(winner.loop.id)]
}

async function upsertOpenLoop(input:OpenLoopInput){
  if(input.sourceType==='conversation'&&isTaskInventoryQuestion(input.summary||input.title))return null
  const telegramId=String(input.telegramId)
  const fingerprint=fingerprintFor(input)

  if(input.sourceType==='conversation'){
    const {data:similar,error:similarError}=await supabaseAdmin.from('agent_open_loops')
      .select('id,title,status,resolved_at,last_seen_at,fingerprint')
      .eq('telegram_id',telegramId)
      .eq('source_type','conversation')
      .eq('kind',input.kind)
      .eq('status','active')
      .order('updated_at',{ascending:false})
      .limit(20)
    if(similarError)throw new Error(`open_loop_similarity_read_failed:${similarError.message}`)
    const incomingTokens=[...new Set(loopTokens(input.title))]
    const best=(similar||[]).map((row:any)=>{
      const existingTokens=[...new Set(loopTokens(row.title))]
      const overlap=incomingTokens.filter(token=>existingTokens.includes(token))
      const union=new Set([...incomingTokens,...existingTokens]).size
      return {row,overlap,score:union?overlap.length/union:0}
    }).filter((item:any)=>item.overlap.length>=2&&item.score>=0.62)
      .sort((a:any,b:any)=>b.score-a.score)[0]
    if(best?.row?.id){
      const {error:updateError}=await supabaseAdmin.from('agent_open_loops').update({
        title:clean(input.title,240),
        summary:clean(input.summary||input.title,1200),
        priority:Math.max(clampPriority(input.priority),0.7),
        next_check_at:input.nextCheckAt||null,
        due_at:input.dueAt||null,
        source_refs:input.sourceRefs||[],
        evidence_json:{...(input.evidence||{}),semantic_dedupe_score:best.score},
        last_seen_at:input.observedAt||new Date().toISOString(),
        updated_at:new Date().toISOString(),
      }).eq('id',best.row.id).eq('telegram_id',telegramId).eq('status','active')
      if(updateError)throw new Error(`open_loop_similarity_update_failed:${updateError.message}`)
      return {id:String(best.row.id),fingerprint:String(best.row.fingerprint),updated:true,semanticDedupe:true}
    }
  }
  const observedAt=input.observedAt&&Number.isFinite(Date.parse(input.observedAt))?input.observedAt:new Date().toISOString()
  const {data:existing,error:readError}=await supabaseAdmin.from('agent_open_loops')
    .select('id,status,resolved_at,last_seen_at,evidence_json')
    .eq('telegram_id',telegramId)
    .eq('fingerprint',fingerprint)
    .maybeSingle()
  if(readError)throw new Error(`open_loop_read_failed:${readError.message}`)

  if(existing?.id){
    if(input.sourceType==='gmail_service_notice'&&['resolved','dismissed'].includes(String(existing.status))
      &&existing.evidence_json?.last_message_id===input.evidence?.last_message_id)return{id:String(existing.id),fingerprint,ignoredHistorical:true}
    const resolvedAt=existing.resolved_at?Date.parse(String(existing.resolved_at)):NaN
    const evidenceAt=Date.parse(observedAt)
    if(['resolved','dismissed'].includes(String(existing.status))&&Number.isFinite(resolvedAt)&&Number.isFinite(evidenceAt)&&evidenceAt<=resolvedAt){
      return {id:String(existing.id),fingerprint,ignoredHistorical:true}
    }
    const {error}=await supabaseAdmin.from('agent_open_loops').update({
      kind:input.kind,
      title:clean(input.title,240),
      summary:clean(input.summary||input.title,1200),
      status:'active',
      priority:clampPriority(input.priority),
      due_at:input.dueAt||null,
      next_check_at:input.nextCheckAt||null,
      source_type:clean(input.sourceType,80),
      source_id:input.sourceId?clean(input.sourceId,180):null,
      source_refs:input.sourceRefs||[],
      evidence_json:input.evidence||{},
      last_seen_at:observedAt,
      resolved_at:null,
      updated_at:new Date().toISOString(),
    }).eq('id',existing.id).eq('telegram_id',telegramId)
    if(error)throw new Error(`open_loop_update_failed:${error.message}`)
    return {id:String(existing.id),fingerprint,updated:true}
  }

  const {data,error}=await supabaseAdmin.from('agent_open_loops').insert({
    telegram_id:telegramId,
    kind:input.kind,
    title:clean(input.title,240),
    summary:clean(input.summary||input.title,1200),
    status:'active',
    priority:clampPriority(input.priority),
    due_at:input.dueAt||null,
    next_check_at:input.nextCheckAt||null,
    source_type:clean(input.sourceType,80),
    source_id:input.sourceId?clean(input.sourceId,180):null,
    source_refs:input.sourceRefs||[],
    evidence_json:input.evidence||{},
    fingerprint,
    last_seen_at:observedAt,
    updated_at:new Date().toISOString(),
  }).select('id').single()
  if(error||!data?.id)throw new Error(`open_loop_insert_failed:${error?.message||'unknown'}`)
  return {id:String(data.id),fingerprint,created:true}
}

// Exact owner (P0.1): same rule as readGmailAttention; the returned row must belong to this owner.
async function userConnection(telegramId:string|number){
  if(typeof telegramId==='number'&&!Number.isSafeInteger(telegramId))throw new Error('open_loop_owner_invalid')
  const owner=String(telegramId??'').trim(),legacy=Number(owner)
  if(!/^-?(?:0|[1-9]\d{0,18})$/.test(owner))throw new Error('open_loop_owner_invalid')
  const key:string|number=Number.isSafeInteger(legacy)&&String(legacy)===owner?legacy:owner
  const {data,error}=await supabaseAdmin.from('users')
    .select('whatsapp_id,telegram_id')
    .eq('telegram_id',key)
    .maybeSingle()
  if(error)throw new Error(`open_loop_user_read_failed:${error.message}`)
  if(data&&data.telegram_id!=null&&String(data.telegram_id)!==owner)return null
  return data||null
}

async function syncFollowups(telegramId:string,current:Set<string>){
  const user=await userConnection(telegramId)
  const phone=normalizedPhone(user?.whatsapp_id)
  if(!phone)return
  const variants=[phone,`+${phone}`,`whatsapp:+${phone}`,`whatsapp:${phone}`]
  const {data,error}=await supabaseAdmin.from('followups')
    .select('id,contact_name,context,check_at,status,created_at,whatsapp_id')
    .in('whatsapp_id',variants)
    .in('status',['pending','fired'])
    .order('check_at',{ascending:true})
    .limit(50)
  if(error)throw new Error(`open_loop_followup_read_failed:${error.message}`)
  for(const row of data||[]){
    const input:OpenLoopInput={
      telegramId,kind:'followup',
      title:`Follow up with ${clean(row.contact_name,160)}`,
      summary:clean(row.context||`Waiting to follow up with ${row.contact_name}`,1000),
      priority:Date.parse(String(row.check_at||''))<=Date.now()?0.96:0.88,
      dueAt:row.check_at||null,
      nextCheckAt:row.check_at||null,
      sourceType:'followup',sourceId:String(row.id),
      sourceRefs:[{type:'followup',id:String(row.id)}],
      evidence:{status:row.status},
      observedAt:row.created_at||null,
    }
    const fp=fingerprintFor(input);current.add(fp);await upsertOpenLoop(input)
  }
}

async function syncApprovals(telegramId:string,current:Set<string>){
  const {data,error}=await supabaseAdmin.from('agent_approvals')
    .select('id,title,description,risk_level,requested_at,action_type')
    .eq('telegram_id',telegramId).eq('status','pending')
    .order('requested_at',{ascending:true}).limit(30)
  if(error)throw new Error(`open_loop_approval_read_failed:${error.message}`)
  for(const row of data||[]){
    const input:OpenLoopInput={
      telegramId,kind:'approval',title:clean(row.title,220),
      summary:clean(row.description||'Gogo is waiting for your approval.',1000),
      priority:1,nextCheckAt:new Date().toISOString(),
      sourceType:'approval',sourceId:String(row.id),
      sourceRefs:[{type:'agent_approval',id:String(row.id)}],
      evidence:{risk_level:row.risk_level,action_type:row.action_type},
      observedAt:row.requested_at||null,
    }
    const fp=fingerprintFor(input);current.add(fp);await upsertOpenLoop(input)
  }
}

function suppressRun(row:any){
  // Only suppress pauses that have a known terminal/recovered provider outcome.
  // Generic paused runs may still be waiting for user input or a resumable handoff
  // (for example train/general-plan flows), so age alone must never resolve them.
  return Boolean(retiredRunReason(row))
}

async function syncRuns(telegramId:string,current:Set<string>){
  const rows:any[]=[]
  const pageSize=200
  for(let from=0;;from+=pageSize){
    const {data,error}=await supabaseAdmin.from('agent_runs')
      .select('id,status,title,summary,error,updated_at,started_at,capability,metadata_json')
      .eq('telegram_id',telegramId)
      .in('status',['waiting_approval','paused','outcome_unknown'])
      .order('updated_at',{ascending:false})
      .range(from,from+pageSize-1)
    if(error)throw new Error(`open_loop_run_read_failed:${error.message}`)
    rows.push(...(data||[]))
    if((data||[]).length<pageSize)break
  }
  for(const row of rows){
    if(suppressRun(row))continue
    const status=String(row.status)
    const input:OpenLoopInput={
      telegramId,kind:'mission',title:clean(row.title,220),
      summary:clean(row.summary||`Mission is ${status}.`,1000),
      priority:status==='outcome_unknown'?0.97:status==='waiting_approval'?0.96:0.8,
      nextCheckAt:status==='paused'?isoPlusHours(6):new Date().toISOString(),
      sourceType:'agent_run',sourceId:String(row.id),
      sourceRefs:[{type:'agent_run',id:String(row.id)}],
      evidence:{status,capability:row.capability,error:row.error||null},
      observedAt:row.updated_at||row.started_at||null,
    }
    const fp=fingerprintFor(input);current.add(fp);await upsertOpenLoop(input)
  }
}

async function syncLifeActions(telegramId:string,current:Set<string>){
  const {data,error}=await supabaseAdmin.from('life_event_actions')
    .select('id,life_event_id,action_key,title,status,due_at,requires_approval,updated_at,capability')
    .eq('telegram_id',telegramId)
    .in('status',['waiting_approval','blocked'])
    .order('updated_at',{ascending:false}).limit(30)
  if(error)throw new Error(`open_loop_life_action_read_failed:${error.message}`)
  for(const row of data||[]){
    const input:OpenLoopInput={
      telegramId,kind:'life_event',title:clean(row.title,220),
      summary:String(row.status)==='blocked'?'A life-event step is blocked and needs attention.':'A life-event step is waiting for your approval.',
      priority:row.requires_approval?0.95:0.84,
      dueAt:row.due_at||null,nextCheckAt:row.due_at||new Date().toISOString(),
      sourceType:'life_event_action',sourceId:String(row.id),
      sourceRefs:[{type:'life_event_action',id:String(row.id)},{type:'life_event',id:String(row.life_event_id)}],
      evidence:{status:row.status,action_key:row.action_key,capability:row.capability},
      observedAt:row.updated_at||null,
    }
    const fp=fingerprintFor(input);current.add(fp);await upsertOpenLoop(input)
  }
}

function headerEmail(value:unknown){
  const raw=clean(value,240).toLowerCase()
  const angle=raw.match(/<([^>]+@[^>]+)>/)
  if(angle?.[1])return angle[1].trim()
  const direct=raw.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i)
  return direct?.[0]?.toLowerCase()||''
}

function headerName(value:unknown){
  const raw=clean(value,180)
  const before=raw.split('<')[0]?.replace(/^["']|["']$/g,'').trim()
  return before||headerEmail(raw)||'the sender'
}

function looksLikeReplyExpected(text:string){
  return /\?|\b(?:please|could you|can you|would you|let me know|confirm|confirmation|share|send|update|status|review|approve|approval|feedback|thoughts|when can|when will|follow(?:ing)? up|revert|respond|reply)\b/i.test(text)
}

function looksLikeIncomingAction(text:string){
  return /\b(?:action required|please|could you|can you|need you to|kindly|confirm|approve|approval|review|sign|send|share|reply|respond|provide|submit|complete|urgent|by today|by tomorrow|deadline)\b/i.test(text)
}

// Automated service-risk notices need a private action item, not a reply to a
// no-reply sender. This grants no authority to pay or change the account.
export function isServiceRiskNotice(message:any):boolean{
  const text=clean(`${message?.subject||''} ${message?.snippet||''}`,1200)
  if(message?.listId||message?.listUnsubscribe||(message?.labelIds||[]).includes('CATEGORY_PROMOTIONS'))return false
  return /\b(?:payment\s+(?:failed|declined)|billing\s+(?:failed|overdue)|overdue\s+invoice)\b/i.test(text)
    && /\b(?:shutdown|shut\s*down|suspend(?:ed|ing)?|suspension|service\s+interruption|action\s+required)\b/i.test(text)
    && !/\b(?:otp|one[- ]time password|promo\s+code|coupon)\b/i.test(text)
}

export async function captureGmailServiceNotices(telegramId:string|number,messages:any[]){
  let captured=0
  for(const message of messages){
    if(!message?.id||!message?.threadId||!isServiceRiskNotice(message))continue
    const date=Number(message.internalDate)||Date.parse(String(message.date||''))
    const observedAt=Number.isFinite(date)&&date>0?new Date(date).toISOString():undefined
    await upsertOpenLoop({telegramId,kind:'commitment',title:`Review service billing notice — ${clean(message.subject,180)}`,
      summary:formatEmailSnippet(message.snippet||'Check this service billing warning directly with the provider. No payment or account change is authorized.',700),
      priority:0.98,sourceType:'gmail_service_notice',sourceId:String(message.threadId),
      sourceRefs:[{type:'gmail_thread',id:String(message.threadId)},{type:'gmail_message',id:String(message.id)}],
      evidence:{last_message_id:String(message.id),thread_id:String(message.threadId),sender:headerEmail(message.from),direction:'inbound_service_action',approvalRequired:true},
      observedAt,
    })
    captured++
  }
  return captured
}

function looksLikeIncomingPromise(text:string){
  return /\b(?:i(?:'ll| will)|we(?:'ll| will)|i\s+can|we\s+can)\s+(?:send|share|resend|reply|respond|confirm|approve|review|deliver|update|call|get\s+back|revert)\b/i.test(text)
}

export function isAutomatedGmailMessage(message:any){
  const from=headerEmail(message?.from)
  // 8 Nov Spaces live test: AskGogo's own product mail ("Gogo from AskGogo") and sign-up welcomes ("Thanks for signing
  // up for Cofounder… I meet with users 1:1") showed as emails to reply to.
  if(/@(?:[\w-]+\.)*askgogo\.(?:in|com|ai)$/i.test(from))return true
  if(/\bthanks?\s+(?:you\s+)?for\s+(?:signing\s+up|joining|registering|subscribing)\b|\b(?:i|we)\s+meet\s+with\s+(?:users|customers|founders)\b/i.test(clean(`${message?.subject||''} ${message?.snippet||''}`,600)))return true
  if(/(?:^|[._+-])(no-?reply|do-?not-?reply|newsletter|digest|notifications?|alerts?|instaalerts?|mailers?|marketing|promotions?|offers|updates|feedback|surveys?|bounces?)(?:[._+-]|@)/i.test(from))return true
  // Bank transaction alerts, OTPs and feedback surveys never need a reply (HDFC "Rs.2249.38 debited", JioFiber "Share your experience").
  const text=clean(`${message?.subject||''} ${message?.snippet||''}`,600)
  if(/\b(?:debited|credited)\b.{0,80}\b(?:a\/c|account|card|upi)\b|\b(?:a\/c|account|card)\b.{0,80}\b(?:debited|credited)\b|\bone[- ]time password\b|\bOTP\b|\bshare your (?:experience|feedback)\b|\brate (?:us|your (?:experience|order))\b|\bhow (?:was|did we do)\b/i.test(text))return true
  if(clean(message?.listId,240))return true
  // 16 Oct live pulse: a ResellerClub price notice, a marketing "you're signed up" mail and a demat statement were
  // offered as emails to reply to. Gmail's own Promotions/Updates/Social/Forums tabs and an unsubscribe header mark bulk mail.
  const labels=Array.isArray(message?.labelIds)?message.labelIds:[]
  if(labels.some((l:string)=>['CATEGORY_PROMOTIONS','CATEGORY_UPDATES','CATEGORY_SOCIAL','CATEGORY_FORUMS'].includes(l)))return true
  if(clean(message?.listUnsubscribe,400))return true
  if(/\b(?:statement of (?:your )?|account statement|price revision|redeem|unsubscribe|% (?:off|of your first)|promo code|coupon)\b/i.test(text))return true
  if(/\b(?:bulk|list|junk)\b/i.test(clean(message?.precedence,80)))return true
  const auto=clean(message?.autoSubmitted,120).toLowerCase()
  if(auto&&auto!=='no')return true
  return false
}

/** Attention candidates are evidence to review, never authority to act on email. */
export function isActionableGmailMessage(message:{subject?:unknown;snippet?:unknown}){
  if(isServiceRiskNotice(message))return true
  if(isAutomatedGmailMessage(message))return false
  return looksLikeIncomingAction(clean(`${message?.subject||''} ${message?.snippet||''}`,1200))
}

/**
 * A Gmail thread having any new message is NOT proof that its task is complete.
 * Preserve old open loops for auto-acknowledgments, vague human replies and
 * promised/future actions. Only a human-authored, affirmative, already-completed
 * action in the latest message may enter the existing source-thread reconciliation.
 * This is a conservative evidence gate, NOT authority to send/reply/submit.
 */
export function isGmailThreadCompletionEvidence(message:any):boolean{
  if(isAutomatedGmailMessage(message))return false
  const body=clean(message?.snippet,1100).replace(/[’‘]/g,"'")
  if(!body||isUncertainOrNegatedCompletion(body))return false
  // "We received your email" and "Thanks for your message" are acknowledgments,
  // not delivery or completion of the owner's open item.
  // Straight or curly "I've"/"We've" are equivalent to "I have"/"We have".
  return /\b(?:i(?:'ve)?|we(?:'ve)?|our team)\s+(?:(?:have|has|already)\s+){0,2}(?:sent|shared|resent|replied|responded|confirmed|approved|delivered|completed|finished|resolved|submitted|signed)\b/i.test(body)
}

async function resolveOtherGmailLoopsForThread(telegramId:string,threadId:string,keepFingerprint:string|null){
  const {data,error}=await supabaseAdmin.from('agent_open_loops')
    .select('id,fingerprint')
    .eq('telegram_id',telegramId)
    .eq('source_type','gmail_thread')
    .eq('source_id',threadId)
    .eq('status','active')
    .limit(10)
  if(error)throw new Error(`open_loop_gmail_existing_failed:${error.message}`)
  const ids=(data||[]).filter((row:any)=>!keepFingerprint||String(row.fingerprint)!==keepFingerprint).map((row:any)=>row.id)
  if(!ids.length)return 0
  const at=new Date().toISOString()
  const {error:updateError}=await supabaseAdmin.from('agent_open_loops').update({
    status:'resolved',resolved_at:at,updated_at:at,
  }).in('id',ids).eq('telegram_id',telegramId).eq('status','active')
  if(updateError)throw new Error(`open_loop_gmail_resolve_failed:${updateError.message}`)
  return ids.length
}

// Exact owner (P0.1): a rounded number is refused before any read; a safe id is queried as its exact number and an
// id above 2^53 as its exact decimal string, never through Number. A returned row must belong to this owner.
/** The owner's own connected Gmail (consent and owner checked), or why not. Read access only. */
export async function gmailAccessForOwner(telegramId:string|number):Promise<{reason:'disabled'|'disconnected'}|{accessToken:string;ownEmail:string}>{
  // Privileged Gmail and consent reads must use a canonical signed BIGINT identity, never a rounded alias.
  if(typeof telegramId!=='string'&&typeof telegramId!=='number')throw new Error('open_loop_gmail_owner_invalid')
  if(typeof telegramId==='number'&&(!Number.isSafeInteger(telegramId)||telegramId===0))throw new Error('open_loop_gmail_owner_invalid')
  const owner=String(telegramId)
  if(!/^-?[1-9]\d{0,18}$/.test(owner))throw new Error('open_loop_gmail_owner_invalid')
  const exact=BigInt(owner)
  if(exact<BigInt('-9223372036854775808')||exact>BigInt('9223372036854775807'))throw new Error('open_loop_gmail_owner_invalid')
  const legacy=Number(owner)
  const key:string|number=Number.isSafeInteger(legacy)&&String(legacy)===owner?legacy:owner
  const sameOwner=(value:unknown)=>typeof value==='string'?value===owner:
    typeof value==='number'&&Number.isSafeInteger(value)&&String(value)===owner
  const [{data:user,error:userError},{data:consent,error:consentError}]=await Promise.all([
    supabaseAdmin.from('users')
      .select('gmail_connected,gmail_email,gmail_access_token,gmail_refresh_token,telegram_id::text')
      .eq('telegram_id',key).maybeSingle(),
    supabaseAdmin.from('user_consent_settings')
      .select('gmail_enabled,telegram_id::text').eq('telegram_id',key).maybeSingle(),
  ])
  if(userError)throw new Error(`open_loop_gmail_user_failed:${userError.message}`)
  if(consentError)throw new Error(`open_loop_gmail_consent_failed:${consentError.message}`)
  if(consent&&!sameOwner(consent.telegram_id))return {reason:'disabled' as const}
  if(consent?.gmail_enabled===false)return {reason:'disabled' as const}
  if(user&&!sameOwner(user.telegram_id))return {reason:'disconnected' as const}
  if(!user?.gmail_connected)return {reason:'disconnected' as const}
  if(consent?.gmail_enabled!==true)return {reason:'disabled' as const} // 4 Nov: affirmative yes only

  const ownEmail=String(user.gmail_email||'').trim().toLowerCase()
  if(!ownEmail)return {reason:'disconnected' as const}

  let accessToken=''
  const refreshToken=decryptGoogleToken(user.gmail_refresh_token)
  if(refreshToken){
    accessToken=String(await refreshGmailAccessToken(refreshToken)||'')
  }
  if(!accessToken)accessToken=decryptGoogleToken(user.gmail_access_token)
  if(!accessToken)throw new Error('open_loop_gmail_token_unavailable')
  return {accessToken,ownEmail}
}

async function readGmailAttention(telegramId:string|number){
  const read = async () => {
    const access=await gmailAccessForOwner(telegramId)
    if('reason' in access)return {reason:access.reason}
    const threads=await fetchGmailAttentionThreads(access.accessToken,12)
    return {threads,ownEmail:access.ownEmail}
  }
  if (typeof process === 'undefined' || process.env.GOGO_HACHI_ENFORCEMENT !== '1') return read()
  return (await import('@/lib/agent/governed-google-read')).withGovernedGmailReadBatch(telegramId, read)
}

export function isInboxReplyReadQuery(text:string){
  const raw=clean(text,1200).replace(/[.?!]+$/,'')
    .replace(/(?:[.;]\s*|\s+)(?:do not|don't)\s+send\s+anything$/i,'').replace(/[.?!]+$/,'').trim()
  return /^(?:show|list|find)(?:\s+me)?(?:\s+(?:my|the))?\s+(?:emails?|messages?)(?:\s+that)?\s+(?:need|needs|require|requires)\s+(?:my|a)\s+(?:reply|response)$/i.test(raw)
    || /^(?:which|what)\s+emails?(?:\s+(?:do\s+i\s+need\s+to\s+reply\s+to|need\s+my\s+(?:reply|response)))$/i.test(raw)
}

// Always read current Gmail thread metadata. Never substitute reminders, old
// attention rows or model memory, and never write a draft or send a message.
export async function handleInboxReplyRead(params:{actor:AgentActor;text:string;minAgeDays?:number}){
  if(!isInboxReplyReadQuery(params.text))return null
  const base={runId:'inbox-reply-read',capability:'orchestrator' as const,risk:'low' as const,handledBy:'inbox-reply-read'}
  try{
    const read=await readGmailAttention(String(params.actor.legacyTelegramId))
    if('reason' in read)return {...base,status:'completed' as const,text:read.reason==='disabled'
      ? 'Email reading is turned off. Enable it in Connections to check emails needing a reply.'
      : 'Connect Gmail in Connections so I can check emails needing a reply.'}
    const candidates=read.threads.flatMap(thread=>{
      const last=[...thread.messages].sort((a,b)=>a.internalDate-b.internalDate).at(-1)
      if(!last||headerEmail(last.from)===read.ownEmail||isAutomatedGmailMessage(last))return []
      // "Waited more than 3 days for my reply" (6 Nov): only threads whose last message is at least that old.
      if(params.minAgeDays&&!(Number(last.internalDate)>0&&Date.now()-Number(last.internalDate)>=params.minAgeDays*86_400_000))return []
      const combined=clean(`${last.subject||thread.subject} ${last.snippet}`,900)
      // Subject words such as "Update" and promotional "Activate now" are
      // notifications, not requests for a human response.
      if((last.labelIds||[]).some(label=>['CATEGORY_PROMOTIONS','CATEGORY_SOCIAL'].includes(label)))return []
      const directRequest=/\b(?:reply|respond|please|kindly|could you|can you|would you|need you to|let me know|your (?:feedback|thoughts))\b/i.test(combined)
      if(!directRequest)return []
      if(looksLikeIncomingPromise(combined)&&!(/\?|\b(?:please|could you|can you|would you|need you to|kindly)\b/i.test(combined)))return []
      return [{threadId:thread.id,last}]
    }).slice(0,12)
    let timezone=params.actor.timezone||'Asia/Kolkata'
    try{new Intl.DateTimeFormat('en-GB',{timeZone:timezone})}catch{timezone='Asia/Kolkata'}
    const stamp=new Date().toLocaleString('en-GB',{timeZone:timezone})
    const lines=candidates.map(({last},index)=>{
      const received=Number.isFinite(last.internalDate)&&last.internalDate>0
        ? new Date(last.internalDate).toLocaleString('en-GB',{timeZone:timezone}) : 'date unavailable'
      return `${index+1}. ${formatEmailSnippet(headerName(last.from),100)} — ${formatEmailSnippet(last.subject,180)}\nReceived: ${received}\n${formatEmailSnippet(last.snippet,240)}`
    })
    const age=params.minAgeDays?` waiting ${params.minAgeDays}+ days`:''
    const result=lines.length ? `These may need your reply${age}:\n\n${lines.join('\n\n')}` : `No likely reply requests${age} found in the threads checked.`
    return {...base,status:'completed' as const,text:`Gmail checked at ${stamp} (${timezone}).\nChecked ${read.threads.length} recent threads from the last 14 days; this is a limited scan.\n\n${result}\n\nNothing sent.`,
      verification:{verified:true,source:'gmail_api',kind:'read',objectKind:'gmail_threads',objectRef:null}}
  }catch{
    return {...base,status:'failed' as const,text:'I could not complete a fresh Gmail read. Please check the Gmail connection and try again. I cannot confirm which emails need a reply. Nothing sent.'}
  }
}

async function syncGmailAttention(telegramId:string,current:Set<string>,gmailRead?:()=>ReturnType<typeof readGmailAttention>){
  const read=await (gmailRead?gmailRead():readGmailAttention(telegramId))
  if('reason' in read)return 'skip' as const
  const {threads,ownEmail}=read
  // The same attention judgement as the chat card (with the person's learned rules) keeps routine mail out of
  // "what needs my attention". Guarded so a missing module or rules read never blocks the sync.
  let attentionScore:((message:any)=>{picked:boolean}|null)=()=>null
  try{
    const {data:ruleRows}=await supabaseAdmin.from('email_attention_rules').select('kind,match_type,match_value,category,label,source').eq('telegram_id',(()=>{const n=Number(telegramId);return Number.isSafeInteger(n)&&String(n)===String(telegramId)?n:String(telegramId)})()).eq('active',true).limit(300)
    const rules=(Array.isArray(ruleRows)?ruleRows:[]).map((r:any)=>({kind:r.kind,matchType:r.match_type,matchValue:String(r.match_value||''),category:r.category,label:String(r.label||''),source:r.source}))
    if(typeof scoreAttentionEmail==='function')attentionScore=(message:any)=>{const r=scoreAttentionEmail(message,{rules,ownEmail});return r&&typeof r.score==='number'?r:null}
  }catch{}
  await captureGmailServiceNotices(telegramId,threads.flatMap(thread=>{
    const last=thread.messages?.at(-1)
    return last&&headerEmail(last.from)!==ownEmail?[{...last,threadId:thread.id}]:[]
  }))
  for(const thread of threads){
    const messages=thread.messages||[]
    if(!messages.length)continue
    const last=messages[messages.length-1]
    const fromEmail=headerEmail(last.from)
    const ownLast=fromEmail===ownEmail
    const ageHours=(Date.now()-Number(last.internalDate||0))/3600_000
    const subject=clean(last.subject||thread.subject||'(No subject)',180)
    const combined=clean(`${subject} ${last.snippet||''}`,700)

    if(ownLast){
      if(ageHours<24||!looksLikeReplyExpected(combined)){
        await resolveOtherGmailLoopsForThread(telegramId,String(thread.id),null)
        continue
      }
      const recipient=headerName(last.to)
      const input:OpenLoopInput={
        telegramId,kind:'waiting_on',
        title:`Waiting for reply from ${recipient} — ${subject}`,
        summary:clean(last.snippet||`You sent the latest message in this email thread and are still waiting for a reply.`,900),
        priority:ageHours>=72?0.94:ageHours>=48?0.9:0.86,
        nextCheckAt:isoPlusHours(12),
        sourceType:'gmail_thread',sourceId:String(thread.id),
        sourceRefs:[{type:'gmail_thread',id:String(thread.id)}],
        evidence:{last_message_id:last.id,last_message_from:last.from,last_message_to:last.to,last_internal_date:last.internalDate,direction:'outbound_waiting'},
        observedAt:new Date(Number(last.internalDate||Date.now())).toISOString(),
      }
      const fp=fingerprintFor(input);current.add(fp);await upsertOpenLoop(input)
      await resolveOtherGmailLoopsForThread(telegramId,String(thread.id),fp)
      continue
    }

    if(looksLikeIncomingPromise(combined)&&!isAutomatedGmailMessage(last)){
      const sender=headerName(last.from)
      const input:OpenLoopInput={
        telegramId,kind:'waiting_on',
        title:`Waiting on ${sender} — ${subject}`,
        summary:clean(last.snippet||'The sender committed to a follow-up or deliverable in this email thread.',900),
        priority:/\b(?:today|eod|urgent)\b/i.test(combined)?0.94:0.88,
        nextCheckAt:isoPlusHours(12),
        sourceType:'gmail_thread',sourceId:String(thread.id),
        sourceRefs:[{type:'gmail_thread',id:String(thread.id)}],
        evidence:{last_message_id:last.id,last_message_from:last.from,last_internal_date:last.internalDate,direction:'incoming_promise',unread:last.isUnread},
        observedAt:new Date(Number(last.internalDate||Date.now())).toISOString(),
      }
      const fp=fingerprintFor(input);current.add(fp);await upsertOpenLoop(input)
      await resolveOtherGmailLoopsForThread(telegramId,String(thread.id),fp)
      continue
    }

    if(looksLikeIncomingAction(combined)&&!isAutomatedGmailMessage(last)&&attentionScore(last)?.picked!==false){
      const sender=headerName(last.from)
      const input:OpenLoopInput={
        telegramId,kind:'commitment',
        title:`Reply to ${sender} — ${subject}`,
        summary:clean(last.snippet||'This email appears to ask for an action or response.',900),
        priority:/\b(?:urgent|action required|today|deadline)\b/i.test(combined)?0.96:(last.isUnread?0.9:0.87),
        nextCheckAt:isoPlusHours(6),
        sourceType:'gmail_thread',sourceId:String(thread.id),
        sourceRefs:[{type:'gmail_thread',id:String(thread.id)}],
        evidence:{last_message_id:last.id,last_message_from:last.from,last_internal_date:last.internalDate,direction:'inbound_action',unread:last.isUnread},
        observedAt:new Date(Number(last.internalDate||Date.now())).toISOString(),
      }
      const fp=fingerprintFor(input);current.add(fp);await upsertOpenLoop(input)
      await resolveOtherGmailLoopsForThread(telegramId,String(thread.id),fp)
      continue
    }

    // The absence of a new action request is not proof an earlier deliverable
    // arrived. Keep the source-bound loop open for auto-replies, acknowledgments,
    // ambiguous/negative/future text; do not infer completion from silence.
    if(!isGmailThreadCompletionEvidence(last))continue
    await resolveOtherGmailLoopsForThread(telegramId,String(thread.id),null)
  }
  return 'ok' as const
}

async function syncMeetingActionMemories(telegramId:string|number){
  // Service-role private-memory reads require lossless, canonical owner identity.
  // Already-rounded JS numbers, nondecimal forms and zero cannot authorize reads.
  if(typeof telegramId!=='string'&&typeof telegramId!=='number')return 0
  if(typeof telegramId==='number'&&(!Number.isSafeInteger(telegramId)||telegramId===0))return 0
  const owner=String(telegramId)
  if(!/^-?[1-9][0-9]*$/.test(owner))return 0
  let exactOwner:bigint
  try{exactOwner=BigInt(owner)}catch{return 0}
  if(exactOwner<BigInt('-9223372036854775808')||exactOwner>BigInt('9223372036854775807'))return 0
  telegramId=owner // exact decimal string from here on; every lookup below binds to it

  // Owner decision 9 Nov: memory is on unless the owner turned it off. Disabled, unreadable (thrown below) or
  // different-account consent stops the scan; a missing row is the default (on). Persisted owner verified when echoed.
  const {data:consent,error:consentError}=await supabaseAdmin.from('user_consent_settings')
    .select('telegram_id,memory_enabled').eq('telegram_id',owner).maybeSingle()
  if(consentError)throw new Error(`open_loop_meeting_consent_read_failed:${consentError.message}`)
  if(consent&&(consent.memory_enabled===false
      ||(consent.telegram_id!=null&&String(consent.telegram_id)!==owner)
      ||(typeof consent.telegram_id==='number'&&!Number.isSafeInteger(consent.telegram_id))))return 0

  const since=new Date(Date.now()-30*86400_000).toISOString()
  const {data,error}=await supabaseAdmin.from('memories')
    .select('id,telegram_id,content,created_at')
    .eq('telegram_id',telegramId)
    .gte('created_at',since)
    .order('created_at',{ascending:false})
    .limit(120)
  if(error)throw new Error(`open_loop_meeting_memory_read_failed:${error.message}`)
  let captured=0
  for(const row of data||[]){
    // A database adapter may return BIGINT as an unsafe rounded Number or a
    // mismatched owner despite a filtered query. Neither can be trusted.
    if((row.telegram_id!=null&&String(row.telegram_id)!==owner)
      ||(typeof row.telegram_id==='number'&&!Number.isSafeInteger(row.telegram_id)))continue
    let parsed:any=null
    try{parsed=JSON.parse(String(row.content||''))}catch{continue}
    if(parsed?.type!=='followup_state'||parsed?.kind!=='meeting_action_items')continue
    const items=Array.isArray(parsed?.payload?.items)?parsed.payload.items:[]
    for(let index=0;index<items.length;index++){
      const item=items[index]
      const message=clean(item?.message,220)
      if(!message)continue
      const due=String(item?.remindAtIso||'').trim()
      await upsertOpenLoop({
        telegramId:owner,kind:'meeting_action',
        title:message,
        summary:`Meeting action item: ${message}`,
        priority:0.87,
        dueAt:Number.isFinite(Date.parse(due))?due:null,
        nextCheckAt:Number.isFinite(Date.parse(due))?due:isoPlusHoursFrom(row.created_at,24),
        sourceType:'meeting_action',
        sourceId:`${row.id}:${index}`,
        sourceRefs:[{type:'meeting_action_state',id:String(row.id),index}],
        evidence:{memory_id:String(row.id),item_index:index},
        observedAt:row.created_at||null,
      })
      captured++
    }
  }
  return captured
}

async function syncConversationSignals(telegramId:string|number){
  // Postgres signed BIGINT owners must never transit through JS Number: adjacent
  // private account identifiers above 2^53 can otherwise alias before consent.
  // Reject already-rounded numeric input and malformed/noncanonical owner strings.
  if(typeof telegramId==='number'&&(!Number.isSafeInteger(telegramId)||telegramId===0))return 0
  if(typeof telegramId!=='string'&&typeof telegramId!=='number')return 0
  const owner=String(telegramId)
  if(!/^-?[1-9]\d*$/.test(owner))return 0
  let ownerBig:bigint
  try{ownerBig=BigInt(owner)}catch{return 0}
  if(ownerBig<BigInt('-9223372036854775808')||ownerBig>BigInt('9223372036854775807'))return 0
  telegramId=owner // exact decimal string from here on; every lookup below binds to it

  const {data:consent,error:consentError}=await supabaseAdmin.from('user_consent_settings')
    .select('telegram_id,memory_enabled').eq('telegram_id',telegramId).maybeSingle()
  if(consentError)throw new Error('open_loop_consent_read_failed:'+consentError.message)
  // Owner decision 9 Nov: memory is on unless the owner turned it off. A row for a different account, an explicit
  // false, or an unreadable consent table (thrown above) stops the scan; a missing row is the default (on).
  if(consent&&((consent.telegram_id!=null&&String(consent.telegram_id)!==owner)||consent.memory_enabled===false))return 0
  const since=new Date(Date.now()-7*86400_000).toISOString()
  const {data,error}=await supabaseAdmin.from('conversations')
    .select('id,telegram_id,content,created_at')
    .eq('telegram_id',telegramId).eq('role','user')
    .gte('created_at',since).order('created_at',{ascending:false}).limit(80)
  if(error)throw new Error('open_loop_conversation_read_failed:'+error.message)
  let captured=0
  for(const row of (data||[]).slice().reverse()){
    // An unsafe numeric echo or another owner's persisted row must not be
    // synthesized into this owner's open loops even if the query was scoped.
    if(row.telegram_id!=null&&String(row.telegram_id)!==owner)continue
    const parsed=parseExplicitOpenLoop(String(row.content||''))
    if(!parsed)continue
    await upsertOpenLoop({
      telegramId:owner,kind:parsed.kind,title:parsed.title,summary:parsed.summary,priority:parsed.priority,
      nextCheckAt:parsed.kind==='followup'||parsed.kind==='waiting_on'
        ? isoPlusHoursFrom(row.created_at,24)
        : isoPlusHoursFrom(row.created_at,12),
      sourceType:'conversation',sourceId:null,
      sourceRefs:[{type:'conversation',id:String(row.id)}],
      evidence:{conversation_id:String(row.id)},
      observedAt:row.created_at||null,
    })
    captured++
  }
  return captured
}

async function resolveMissingSourceLoops(telegramId:string,current:Set<string>,sourceTypes:string[]){
  if(!sourceTypes.length)return 0
  const {data,error}=await supabaseAdmin.from('agent_open_loops')
    .select('id,fingerprint,source_type')
    .eq('telegram_id',telegramId).eq('status','active').in('source_type',sourceTypes).limit(200)
  if(error)throw new Error(`open_loop_active_read_failed:${error.message}`)
  const stale=(data||[]).filter((row:any)=>!current.has(String(row.fingerprint)))
  if(!stale.length)return 0
  const now=new Date().toISOString()
  const ids=stale.map((row:any)=>row.id)
  const {error:updateError}=await supabaseAdmin.from('agent_open_loops')
    .update({status:'resolved',resolved_at:now,updated_at:now})
    .in('id',ids).eq('telegram_id',telegramId).eq('status','active')
  if(updateError)throw new Error(`open_loop_resolve_missing_failed:${updateError.message}`)
  return ids.length
}

// Duet brief (23 Oct): proactive check-ins discover genuine scheduling conflicts without a user-created watch.
// Only a COMPLETE Calendar read for the next 48 h counts; any gap skips (never infers availability). Each conflict
// is one deduped open loop with its event/ticket evidence, and it resolves itself once the calendar no longer
// shows it. The pulse surfaces it with the owner's quiet hours and topics, like every other open loop.
async function syncCalendarConflicts(telegramId:string,current:Set<string>,gmailRead?:()=>Promise<Awaited<ReturnType<typeof readGmailAttention>>>){
  const {data:user}=await supabaseAdmin.from('users').select('google_calendar_connected,timezone,name').eq('telegram_id',telegramId).maybeSingle()
  if(!user?.google_calendar_connected)throw new Error('skip:calendar_not_connected')
  const [{resolveAgentActor},{executeReadOnlyCalendarStep},{findScheduleConflicts}]=await Promise.all([import('./actor'),import('./calendar-read'),import('./calendar-conflicts')])
  const actor=await resolveAgentActor({telegramId,surface:'whatsapp'} as any)
  const tz=String(user.timezone||'Asia/Kolkata')
  const day=(offset:number)=>new Intl.DateTimeFormat('en-CA',{timeZone:tz}).format(new Date(Date.now()+offset*86_400_000))
  const instruction=`Show my calendar from ${day(0)} to ${day(2)} and check for conflicts`
  const read:any=await executeReadOnlyCalendarStep({actor,instruction,missionText:instruction})
  const out=read?.output||{}
  const events=Array.isArray(out.events)?out.events:[]
  if(out.complete!==true||Number(out.unknownIntervals||0)>0||Number(out.entryCount??events.length)!==events.length)throw new Error('skip:calendar_read_incomplete')
  const {data:tickets}=await supabaseAdmin.from('travel_tickets').select('id,flight_no,from_city,to_city,depart_at,passengers')
    .eq('telegram_id',telegramId).gte('depart_at',new Date().toISOString()).lte('depart_at',new Date(Date.now()+3*86_400_000).toISOString()).limit(20)
  const owner=String(user.name||'').toLowerCase().replace(/[^a-z]+/g,' ').trim()
  // A ticket counts only when the owner is a named passenger (another traveller's flight is not their conflict).
  const mine=(tickets||[]).filter((t:any)=>owner&&Array.isArray(t.passengers)&&t.passengers.some((p:unknown)=>String(p||'').toLowerCase().replace(/[^a-z]+/g,' ').trim()===owner))
  for(const c of findScheduleConflicts(events,mine,new Date(),tz)){
    const input:OpenLoopInput={telegramId,kind:'other',title:c.title,summary:c.summary,priority:c.kind==='flight'?0.95:0.9,dueAt:c.startsAt,
      nextCheckAt:isoPlusHours(6),sourceType:'calendar_conflict',sourceId:c.key,
      sourceRefs:[...c.evidence.eventIds.map(id=>({type:'calendar_event',id})),...(c.evidence.ticketId?[{type:'travel_ticket',id:c.evidence.ticketId}]:[])],
      evidence:{window:c.evidence.window,read:'google_calendar_complete'},observedAt:new Date().toISOString()}
    const fp=fingerprintFor(input);current.add(fp);await upsertOpenLoop(input)
  }
  // Pre-meeting intelligence: meetings with other people in the next ~18 h, with the email worth reading first.
  // Email context is optional (Gmail off or unreadable → the prep item says nothing was checked, never invents).
  const {findMeetingsNeedingPrep}=await import('./meeting-prep')
  const mail=gmailRead?await gmailRead().catch(()=>null):null
  const threads=mail&&!('reason' in mail)?mail.threads:[]
  const ownEmail=mail&&!('reason' in mail)?mail.ownEmail:''
  for(const m of findMeetingsNeedingPrep(events,threads as any,ownEmail,new Date(),tz)){
    const summary=mail&&!('reason' in mail)?m.summary:m.summary.replace(/ (?:Read first:.*|No recent email with them in the last two weeks\.)$/,' Gmail isn’t connected, so no email was checked.')
    const input:OpenLoopInput={telegramId,kind:'meeting_action',title:m.title,summary,priority:0.87,dueAt:m.startsAt,
      nextCheckAt:isoPlusHours(3),sourceType:'meeting_prep',sourceId:m.key,
      sourceRefs:[{type:'calendar_event',id:m.eventId},...m.threadIds.map(id=>({type:'gmail_thread',id}))],
      evidence:{read:'google_calendar_complete',attendees:m.attendees.length,emailChecked:Boolean(mail&&!('reason' in mail)),meetingName:m.meetingName,startsAt:m.startsAt,meetLink:m.meetLink},observedAt:new Date().toISOString()}
    const fp=fingerprintFor(input);current.add(fp);await upsertOpenLoop(input)
  }
}

export async function syncOpenLoopsForUser(telegramId:string|number){
  // PostgREST accepts exact decimal IDs. Never coerce a persisted BIGINT owner into an imprecise JS number.
  if(typeof telegramId==='number'&&!Number.isSafeInteger(telegramId))throw new Error('open_loop_owner_invalid:unsafe_number')
  const tg=String(telegramId??'').trim()
  if(!/^-?(?:0|[1-9]\d{0,18})$/.test(tg))throw new Error('open_loop_owner_invalid:format')
  // 19 digits can still exceed signed BIGINT (from #1210): reject before any lookup.
  if(BigInt(tg)<BigInt('-9223372036854775808')||BigInt(tg)>BigInt('9223372036854775807'))throw new Error('open_loop_owner_invalid:range')
  const current=new Set<string>()
  const sourceTypes=['followup','approval','agent_run','life_event_action','calendar_conflict'] as const
  // One Gmail read per sync, shared by email attention and meeting prep.
  let gmailPromise:ReturnType<typeof readGmailAttention>|null=null
  const gmailOnce=()=>(gmailPromise??=readGmailAttention(tg))
  const results=await Promise.allSettled([
    syncFollowups(tg,current),
    syncApprovals(tg,current),
    syncRuns(tg,current),
    syncLifeActions(tg,current),
    syncCalendarConflicts(tg,current,gmailOnce),
    syncGmailAttention(tg,current,gmailOnce),
    syncMeetingActionMemories(tg),
    syncConversationSignals(tg),
  ])
  // "skip:" rejections are deliberate (source not connected or not fully readable): no failure, no reconciliation.
  const failures=results.filter((x):x is PromiseRejectedResult=>x.status==='rejected').map(x=>clean(x.reason?.message||x.reason,180)).filter(x=>!x.startsWith('skip:'))
  const successfulSourceTypes:string[]=sourceTypes.filter((_,index)=>results[index]?.status==='fulfilled')
  // Meeting prep comes from the same complete calendar read as conflicts; past meetings drop out and resolve.
  if(results[4]?.status==='fulfilled')successfulSourceTypes.push('meeting_prep')
  // Reconcile only sources that were read successfully. A transient provider/DB
  // failure must never make an existing open loop disappear.
  let resolved=await resolveMissingSourceLoops(tg,current,successfulSourceTypes).catch(err=>{failures.push(clean(err?.message||err,180));return 0})
  // Loops made from automated mail before the sender filter existed go quietly; the Gmail read need not have succeeded.
  resolved+=await dismissAutomatedGmailLoops(tg).catch(err=>{failures.push(clean(err?.message||err,180));return 0})
  return {telegramId:tg,resolved,failures}
}

/** Pure: which active Gmail loops were made from mail we no longer treat as needing a reply (AskGogo's own mail,
 *  sign-up welcomes, no-reply senders). 9 Nov: the filter only stopped NEW loops; these were already on My Day. */
export function automatedGmailLoopIds(rows:{id:string|number;title?:string|null;summary?:string|null;evidence_json?:any}[]):string[]{
  const out:string[]=[]
  for(const r of rows){
    const from=String(r.evidence_json?.last_message_from||'')
    const subject=String(r.title||'').replace(/^(?:Reply to|Waiting on)\s+.*?\s+—\s+/,'')
    if(isAutomatedGmailMessage({from,subject,snippet:String(r.summary||'')}))out.push(String(r.id))
  }
  return out
}

async function dismissAutomatedGmailLoops(tg:string){
  const {data}=await supabaseAdmin.from('agent_open_loops').select('id,title,summary,evidence_json').eq('telegram_id',tg).eq('status','active').eq('source_type','gmail_thread').limit(200)
  const ids=automatedGmailLoopIds((data||[]) as any[])
  if(!ids.length)return 0
  const at=new Date().toISOString()
  const {error}=await supabaseAdmin.from('agent_open_loops').update({status:'dismissed',resolved_at:at,updated_at:at}).eq('telegram_id',tg).in('id',ids)
  if(error)throw new Error(`dismiss_automated_failed:${error.message}`)
  console.log('OPEN_LOOPS_AUTOMATED_DISMISSED:',JSON.stringify({telegramId:tg,count:ids.length}))
  return ids.length
}

export async function captureJevOpenLoopFromTurn(params:{actor:AgentActor;text:string;jev?:JevShadowResult|null;observedAt?:string|null}){
  if(isTaskInventoryQuestion(params.text))return null
  const jev=params.jev
  if(!jev?.ok)return null
  const choice=String(jev.attentionState?.choice||'')
  const confidence=Number(jev.attentionState?.confidence||0)
  if(confidence<0.93||!['waiting_on','followup','commitment'].includes(choice))return null
  if(parseExplicitOpenLoop(params.text))return null
  const {data:consent}=await supabaseAdmin.from('user_consent_settings')
    .select('memory_enabled').eq('telegram_id',params.actor.legacyTelegramId).maybeSingle()
  if(consent?.memory_enabled===false)return null
  const raw=clean(params.text,700)
  const kind=choice as 'waiting_on'|'followup'|'commitment'
  const title=kind==='waiting_on'
    ? `Waiting on: ${clean(raw,180)}`
    : kind==='followup'
      ? `Follow up: ${clean(raw,180)}`
      : `Need to follow through: ${clean(raw,180)}`
  return upsertOpenLoop({
    telegramId:params.actor.legacyTelegramId,
    kind,title,summary:raw,
    priority:kind==='followup'?0.88:kind==='waiting_on'?0.85:0.82,
    nextCheckAt:kind==='commitment'?isoPlusHours(12):isoPlusHours(24),
    sourceType:'conversation',
    sourceRefs:[{type:'whatsapp_turn',semantic:'jev'}],
    evidence:{surface:'whatsapp',jev_attention_state:choice,jev_confidence:confidence},
    observedAt:params.observedAt||new Date().toISOString(),
  })
}

export async function captureExplicitOpenLoopFromTurn(params:{actor:AgentActor;text:string;observedAt?:string|null}){
  const parsed=parseExplicitOpenLoop(params.text)
  if(!parsed)return null
  const {data:consent}=await supabaseAdmin.from('user_consent_settings')
    .select('memory_enabled').eq('telegram_id',params.actor.legacyTelegramId).maybeSingle()
  if(consent?.memory_enabled===false)return null
  return upsertOpenLoop({
    telegramId:params.actor.legacyTelegramId,
    kind:parsed.kind,title:parsed.title,summary:parsed.summary,priority:parsed.priority,
    nextCheckAt:parsed.kind==='followup'||parsed.kind==='waiting_on'?isoPlusHours(24):isoPlusHours(12),
    sourceType:'conversation',
    sourceRefs:[{type:'whatsapp_turn'}],
    evidence:{surface:'whatsapp'},
    observedAt:params.observedAt||new Date().toISOString(),
  })
}

export function isOpenLoopQuery(text:string){
  const t=clean(text,500).toLowerCase().replace(/[?!.]+$/g,'')
  // `pending tasks?` added so "show/list my pending tasks" reaches the authoritative
  // open-loops reader (missions/approvals/follow-ups) instead of freeform LLM text over
  // relevance-filtered memory. Requires a leading verb (what|which|show|list), so the
  // bare "my pending tasks" still routes to meeting-search and the anchored to-do-list
  // matcher ("tasks"/"my tasks"/"show tasks") is unaffected.
  return /^(?:what|which|show|list)\s+(?:are\s+)?(?:my\s+)?(?:open loops|pending follow[- ]?ups|follow[- ]?ups|things i(?:'m| am) waiting on|things still pending|pending items|unresolved items|pending tasks?)$/.test(t)
    || /^what\s+(?:am i waiting on|still needs follow[- ]?up|is still pending|needs my attention|needs attention|should i follow up on)$/.test(t)
    || /^(?:show|give)\s+me\s+(?:what\s+)?needs\s+my\s+attention$/.test(t)
    // 29 Oct live (Duet 03): "Which emails am I waiting on replies for?" was told Gmail is not connected.
    || /^(?:which|what)\s+(?:e-?mails?|mails?|messages?|threads?|replies)\s+(?:am\s+i|are\s+we)\s+(?:still\s+)?waiting\s+(?:on|for)(?:\s+(?:a\s+)?(?:replies|reply|responses?)(?:\s+(?:on|for|to))?)?$/.test(t)
    || /^who\s+(?:hasn'?t|has\s+not|didn'?t|did\s+not)\s+(?:replied|responded|got\s+back)(?:\s+to\s+(?:me|my\s+e-?mails?))?(?:\s+yet)?$/.test(t)
}

export function isOpenLoopResolutionCandidate(text:string){
  const raw=clean(text,400)
  return /^(?:mark|close|resolve|finish|dismiss)\s+(?:open\s+loop\s+)?#?\d{1,2}(?:\s+(?:done|resolved|complete|completed))?$/i.test(raw)
    || /^#?\d{1,2}\s+(?:is\s+)?(?:done|resolved|complete|completed)$/i.test(raw)
}

export function parseOpenLoopResolution(text:string,{allowGeneric=false}:{allowGeneric?:boolean}={}){
  const raw=clean(text,400)
  const explicit=raw.match(/^(?:mark|close|resolve|finish|dismiss)\s+open\s+loop\s+#?(\d{1,2})\s*(?:done|resolved|complete|completed)?$/i)
  if(explicit?.[1])return {index:Number(explicit[1]),mode:/dismiss/i.test(raw)?'dismissed' as const:'resolved' as const}
  if(!allowGeneric)return null
  const numbered=raw.match(/^dismiss\s+#?(\d{1,2})$/i)
    || raw.match(/^(?:mark|close|resolve|finish|dismiss)\s+#?(\d{1,2})\s+(?:done|resolved|complete|completed)$/i)
    || raw.match(/^#?(\d{1,2})\s+(?:is\s+)?(?:done|resolved|complete|completed)$/i)
  if(numbered?.[1])return {index:Number(numbered[1]),mode:/dismiss/i.test(raw)?'dismissed' as const:'resolved' as const}
  return null
}

async function recentOpenLoopListSnapshot(telegramId:string|number){
  const cutoff=new Date(Date.now()-10*60_000).toISOString()
  const {data,error}=await supabaseAdmin.from('agent_activity')
    .select('metadata_json,created_at')
    .eq('telegram_id',String(telegramId))
    .eq('event_type','open_loops_list_shown')
    .gte('created_at',cutoff)
    .order('created_at',{ascending:false})
    .limit(1)
    .maybeSingle()
  if(error)throw new Error(`open_loop_recent_list_read_failed:${error.message}`)
  const ids=Array.isArray((data as any)?.metadata_json?.open_loop_ids)
    ? (data as any).metadata_json.open_loop_ids.map((id:any)=>String(id||'')).filter(Boolean).slice(0,20)
    : []
  return ids.length?ids:null
}

async function recentOpenLoopListShown(telegramId:string|number){
  return Boolean(await recentOpenLoopListSnapshot(telegramId))
}

async function openLoopFromSnapshot(telegramId:string|number,index:number,snapshot:string[]){
  const id=snapshot[index-1]
  if(!id)return null
  const {data,error}=await supabaseAdmin.from('agent_open_loops')
    .select('id,kind,title,summary,priority,due_at,next_check_at,proactive_backoff_until,source_type,source_id,updated_at')
    .eq('id',id)
    .eq('telegram_id',String(telegramId))
    .eq('status','active')
    .maybeSingle()
  if(error)throw new Error(`open_loop_snapshot_target_failed:${error.message}`)
  return data||null
}

export async function listOpenLoops(telegramId:string|number,limit=10){
  await syncOpenLoopsForUser(telegramId)
  const fetchLimit=Math.max(limit,Math.min(80,limit*5))
  const {data,error}=await supabaseAdmin.from('agent_open_loops')
    .select('id,kind,title,summary,priority,due_at,next_check_at,source_type,source_id,evidence_json,last_seen_at,updated_at')
    .eq('telegram_id',String(telegramId)).eq('status','active')
    .order('priority',{ascending:false}).order('updated_at',{ascending:false}).limit(fetchLimit)
  if(error)throw new Error(`open_loop_list_failed:${error.message}`)
  const seen=new Set<string>()
  const deduped:any[]=[]
  for(const row of data||[]){
    if(!isRelevantOpenLoop(row))continue
    // Equal titles can refer to different flight legs or tasks. Only collapse the
    // same underlying record, never unrelated tasks with matching display text.
    const key=row.source_id?`${row.source_type}|${row.source_id}`:String(row.id)
    if(seen.has(key))continue
    seen.add(key)
    deduped.push(row)
    if(deduped.length>=limit)break
  }
  return deduped
}

export async function handleOpenLoopQuery(params:{actor:AgentActor;text:string}){
  if(!isOpenLoopQuery(params.text))return null
  // An email question is answered from Sent mail, fast and email-only; the general list is the fallback.
  if(/\b(?:e-?mails?|mails?|threads?|replies|replied|responded)\b/i.test(params.text)&&(globalThis as any).process?.env?.VERCEL_ENV){
    const gr:any=await import('@/lib/bot/handlers/gmail-read').catch(()=>null)
    const reply=gr?.awaitingRepliesReply?await Promise.race([
      Promise.resolve().then(()=>gr.awaitingRepliesReply(params.actor.legacyTelegramId)).catch((err:any)=>{console.error('AWAITING_REPLIES_FAILED:',clean(err?.message||err,160));return null}),
      new Promise(resolve=>setTimeout(()=>resolve(null),15_000)),
    ]):null
    if(typeof reply==='string'&&reply)return {runId:'awaiting-replies',status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,text:reply,handledBy:'open-loops'}
  }
  const loops=await listOpenLoops(params.actor.legacyTelegramId,12)
  if(!loops.length){
    return {runId:'open-loops-none',status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,text:'✅ You have no active open loops right now.',handledBy:'open-loops'}
  }
  const lines=loops.map((loop:any,index:number)=>{
    const badge=loop.kind==='approval'?'🛡️':loop.kind==='followup'?'📨':loop.kind==='waiting_on'?'⏳':loop.kind==='mission'?'🧠':loop.kind==='life_event'?'✈️':'•'
    const details=[openLoopStatus(loop)]
    // 22 Nov live: older email-derived rows were saved with HTML entities ("company&#39;s"); decode on display.
    const summary=clean(decodeHtmlEntities(String(loop.summary||'')),260)
    const title=clean(decodeHtmlEntities(String(loop.title||'')),180)
    if(summary&&summary.toLowerCase()!==title.toLowerCase())details.push(summary)
    const due=Date.parse(String(loop.due_at||''))
    if(Number.isFinite(due))details.push(`${due<Date.now()?'Past due; completion unconfirmed':'Due'}: ${new Date(due).toLocaleDateString('en-GB',{timeZone:'Asia/Kolkata'})}`)
    const observed=Date.parse(String(loop.last_seen_at||''))
    if(Number.isFinite(observed))details.push(`Source updated ${new Date(observed).toLocaleDateString('en-GB',{timeZone:'Asia/Kolkata'})}`)
    return `${index+1}. ${badge} ${title}\n   ${details.join(' · ')}`
  })
  await supabaseAdmin.from('agent_activity').insert({
    telegram_id:String(params.actor.legacyTelegramId),
    event_type:'open_loops_list_shown',
    message:'Gogo showed the current open-loop list.',
    metadata_json:{open_loop_ids:loops.map((loop:any)=>String(loop.id)).slice(0,12)},
  }).then(({error})=>{if(error)console.error('OPEN_LOOP_LIST_ACTIVITY_FAILED:',error.message)})
  const attentionWording=/needs\s+(?:my\s+)?attention|should\s+i\s+follow\s+up/i.test(params.text)
  return {
    runId:'open-loops-list',status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,
    text:`🧠 *${attentionWording?'What needs your attention':'Your open loops'}*\n\n${lines.join('\n\n')}\n\nSay *dismiss 2* to hide an attention item (this does not cancel its task), *snooze 2 for 4 hours* to pause nudges, *draft follow-up for 2* for a follow-up, or *mark 2 done* for a completed follow-up. Tasks awaiting approval must be approved or rejected through their action.`,
    handledBy:'open-loops',
  }
}

export function isOpenLoopActionCandidate(text:string){
  const raw=clean(text,500)
  return /^(?:snooze|pause)\s+(?:open\s+loop\s+)?#?\d{1,2}\s+(?:for\s+\d{1,3}\s*(?:hours?|days?)|until\s+tomorrow)$/i.test(raw)
    || /^draft\s+(?:a\s+)?follow[- ]?up\s+(?:for\s+)?(?:open\s+loop\s+)?#?\d{1,2}$/i.test(raw)
}

function parseOpenLoopSnooze(text:string,{allowGeneric=false}:{allowGeneric?:boolean}={}){
  const raw=clean(text,500)
  const explicit=raw.match(/^(?:snooze|pause)\s+open\s+loop\s+#?(\d{1,2})\s+(?:for\s+(\d{1,3})\s*(hours?|days?)|until\s+(tomorrow))$/i)
  const generic=allowGeneric
    ? raw.match(/^(?:snooze|pause)\s+#?(\d{1,2})\s+(?:for\s+(\d{1,3})\s*(hours?|days?)|until\s+(tomorrow))$/i)
    : null
  const match=explicit||generic
  if(!match)return null
  const index=Number(match[1])
  if(!Number.isInteger(index)||index<1||index>20)return null
  let hours=24
  if(match[2]){
    const unit=String(match[3]||'hours').toLowerCase()
    const rawAmount=Math.max(1,Number(match[2]))
    const amount=unit.startsWith('day')?Math.min(30,rawAmount):Math.min(30*24,rawAmount)
    hours=unit.startsWith('day')?amount*24:amount
  }
  return {index,hours}
}

function parseOpenLoopDraft(text:string,{allowGeneric=false}:{allowGeneric?:boolean}={}){
  const raw=clean(text,500)
  const explicit=raw.match(/^draft\s+(?:a\s+)?follow[- ]?up\s+(?:for\s+)?open\s+loop\s+#?(\d{1,2})$/i)
  const generic=allowGeneric
    ? raw.match(/^draft\s+(?:a\s+)?follow[- ]?up\s+(?:for\s+)?#?(\d{1,2})$/i)
    : null
  const match=explicit||generic
  if(!match)return null
  const index=Number(match[1])
  return Number.isInteger(index)&&index>=1&&index<=20?{index}:null
}

export function draftFromOpenLoop(loop:any){
  const title=clean(loop?.title,240)
  let person=''
  let topic=''
  const patterns=[
    /^Follow up with (.+?)(?: about (.+)| — (.+)|$)/i,
    /^Waiting on (.+?)(?: to (.+)| — (.+)|$)/i,
    /^Waiting for reply from (.+?)(?: — (.+)|$)/i,
    /^Reply to (.+?)(?: — (.+)|$)/i,
  ]
  for(const pattern of patterns){
    const match=title.match(pattern)
    if(!match)continue
    person=clean(match[1],100)
    topic=clean(match[2]||match[3]||'',180)
    break
  }
  if(!topic){
    topic=clean(loop?.summary,180)
      .replace(/^(?:meeting action item|waiting to follow up with)\s*:?\s*/i,'')
  }
  topic=clean(topic,180)
    .replace(/^(?:send|share|resend|reply|respond|confirm|review|deliver|update|call|get\s+back(?:\s+about)?)\s+(?:the\s+)?/i,'')
  if(!topic||topic.toLowerCase()===title.toLowerCase())topic=''
  const greeting=person?`Hi ${person},`:'Hi,'
  const subject=topic?` regarding ${topic}`:''
  return `${greeting} just following up${subject}. Please let me know when you get a chance. Thanks.`
}

export async function shouldHandleOpenLoopAction(params:{actor:AgentActor;text:string}){
  const raw=clean(params.text,500)
  if(!isOpenLoopActionCandidate(raw))return false
  if(/\bopen\s+loop\b/i.test(raw))return true
  return recentOpenLoopListShown(params.actor.legacyTelegramId)
}

export async function handleOpenLoopAction(params:{actor:AgentActor;text:string}){
  const raw=clean(params.text,500)
  const explicit=/\bopen\s+loop\b/i.test(raw)
  const snooze=parseOpenLoopSnooze(raw,{allowGeneric:!explicit})
  const draft=parseOpenLoopDraft(raw,{allowGeneric:!explicit})
  if(!snooze&&!draft)return null

  const snapshot=await recentOpenLoopListSnapshot(params.actor.legacyTelegramId)
  if(!snapshot){
    return explicit
      ? {runId:'open-loop-action-needs-list',status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,text:'Ask *what needs my attention?* first so I can bind the number to the exact item you saw.',handledBy:'open-loops'}
      : null
  }
  const index=snooze?.index||draft?.index||0
  const target=await openLoopFromSnapshot(params.actor.legacyTelegramId,index,snapshot) as any
  if(!target){
    return {runId:'open-loop-action-missing',status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,text:`Open loop #${index} changed or closed since I showed the list. Ask *what needs my attention?* again before acting on a number.`,handledBy:'open-loops'}
  }

  const sourceType=String(target.source_type||'')
  if(snooze){
    if(['approval','agent_run','life_event_action','meeting_action'].includes(sourceType)){
      const guidance=sourceType==='approval'
        ? 'This is a pending approval, so I cannot truthfully snooze its independent approval notification from the Attention queue.'
        : sourceType==='meeting_action'
          ? 'This meeting action may have its own reminder. Use the reminder controls if you want to snooze that notification.'
          : 'This item has its own mission/life-event notification path, so I cannot claim an Attention-only snooze will silence it.'
      return {
        runId:`open-loop-${target.id}`,status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,
        text:`⚠️ ${guidance}\n\n${clean(target.title,180)}`,
        handledBy:'open-loops',
      }
    }

    const until=new Date(Date.now()+snooze.hours*3600_000).toISOString()
    if(sourceType==='followup'&&target.source_id){
      const {error:followError}=await supabaseAdmin.from('followups').update({
        status:'pending',
        check_at:until,
      }).eq('id',target.source_id).in('status',['pending','fired'])
      if(followError)throw new Error(`open_loop_followup_snooze_failed:${followError.message}`)
    }
    const {error}=await supabaseAdmin.from('agent_open_loops').update({
      proactive_backoff_until:until,
      updated_at:new Date().toISOString(),
    }).eq('id',target.id).eq('telegram_id',String(params.actor.legacyTelegramId)).eq('status','active')
    if(error)throw new Error(`open_loop_snooze_failed:${error.message}`)
    const human=snooze.hours%24===0?`${snooze.hours/24} day${snooze.hours===24?'':'s'}`:`${snooze.hours} hour${snooze.hours===1?'':'s'}`
    return {
      runId:`open-loop-${target.id}`,status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,
      text:`😴 Snoozed proactive nudges for *${clean(target.title,180)}* for ${human}. It stays in your open-loop list.`,
      handledBy:'open-loops',
    }
  }

  if(['approval','agent_run','life_event_action'].includes(sourceType)){
    return {
      runId:`open-loop-${target.id}`,status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,
      text:`That item is a system action rather than a follow-up message. Ask *what are you working on for me?* to see its current state.`,
      handledBy:'open-loops',
    }
  }
  const draftable=target.kind==='followup'||target.kind==='waiting_on'||sourceType==='gmail_thread'
  if(!draftable){
    return {
      runId:`open-loop-${target.id}`,status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,
      text:`That item is something you need to do rather than a message you are waiting on. I won't invent a follow-up recipient.`,
      handledBy:'open-loops',
    }
  }
  const draftText=draftFromOpenLoop(target)
  return {
    runId:`open-loop-${target.id}`,status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,
    text:`📝 *Draft follow-up*\n\n${draftText}\n\n_Draft only — I haven't sent anything._`,
    handledBy:'open-loops',
  }
}

export async function shouldHandleOpenLoopResolution(params:{actor:AgentActor;text:string}){
  if(parseOpenLoopResolution(params.text))return true
  if(!isOpenLoopResolutionCandidate(params.text))return false
  return recentOpenLoopListShown(params.actor.legacyTelegramId)
}

export async function handleOpenLoopResolution(params:{actor:AgentActor;text:string}){
  const explicit=Boolean(parseOpenLoopResolution(params.text))
  let parsed=parseOpenLoopResolution(params.text)
  if(!parsed&&isOpenLoopResolutionCandidate(params.text)){
    parsed=parseOpenLoopResolution(params.text,{allowGeneric:true})
  }
  if(!parsed)return null
  const snapshot=await recentOpenLoopListSnapshot(params.actor.legacyTelegramId)
  if(!snapshot){
    return explicit
      ? {runId:'open-loop-resolve-needs-list',status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,text:'Ask *what are my open loops?* first so I can bind the number to the exact item you saw.',handledBy:'open-loops'}
      : null
  }
  const target=await openLoopFromSnapshot(params.actor.legacyTelegramId,parsed.index,snapshot) as any
  if(!target){
    return {runId:'open-loop-resolve-missing',status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,text:`Open loop #${parsed.index} changed or closed since I showed the list. Ask *what are my open loops?* again before acting on a number.`,handledBy:'open-loops'}
  }
  const sourceType=String(target.source_type||'')
  if(parsed.mode==='resolved'&&['approval','agent_run','life_event_action'].includes(sourceType)){
    const guidance=sourceType==='approval'
      ? 'This approval is still pending. Use *APPROVE* or *REJECT* so I can update the real action safely.'
      : 'The underlying task is still active. I won’t mark it complete just because the attention item was numbered.'
    return {runId:`open-loop-${target.id}`,status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,text:`⚠️ ${guidance}\n\n${clean(target.title,180)}`,handledBy:'open-loops'}
  }

  if(parsed.mode==='resolved'&&sourceType==='followup'&&target.source_id){
    const {error:followError}=await supabaseAdmin.from('followups').update({status:'resolved'}).eq('id',target.source_id).in('status',['pending','fired'])
    if(followError)throw new Error(`open_loop_followup_resolve_failed:${followError.message}`)
  }

  const at=new Date().toISOString()
  const {error}=await supabaseAdmin.from('agent_open_loops').update({
    status:parsed.mode,resolved_at:at,updated_at:at,
  }).eq('id',target.id).eq('telegram_id',String(params.actor.legacyTelegramId)).eq('status','active')
  if(error)throw new Error(`open_loop_resolve_failed:${error.message}`)
  return {runId:`open-loop-${target.id}`,status:'completed' as const,capability:'orchestrator' as const,risk:'low' as const,text:`✅ Closed: ${clean(target.title,180)}`,handledBy:'open-loops'}
}

export async function processOpenLoopScoutPass(limit=80){
  const since=new Date(Date.now()-72*3600_000).toISOString()
  const [conversationResult,approvalResult,runResult,lifeResult,followupResult,userResult,memoryResult]=await Promise.all([
    supabaseAdmin.from('conversations').select('telegram_id').eq('role','user').gte('created_at',since).order('created_at',{ascending:false}).limit(3000),
    supabaseAdmin.from('agent_approvals').select('telegram_id').eq('status','pending').limit(1000),
    supabaseAdmin.from('agent_runs').select('telegram_id').in('status',['waiting_approval','paused','outcome_unknown']).limit(1000),
    supabaseAdmin.from('life_event_actions').select('telegram_id').in('status',['waiting_approval','blocked']).limit(1000),
    supabaseAdmin.from('followups').select('whatsapp_id').in('status',['pending','fired']).limit(1000),
    supabaseAdmin.from('users').select('telegram_id,whatsapp_id,gmail_connected').limit(3000),
    supabaseAdmin.from('memories').select('telegram_id').gte('created_at',since).order('created_at',{ascending:false}).limit(3000),
  ])
  const ids=new Set<string>()
  for(const result of [conversationResult,approvalResult,runResult,lifeResult,memoryResult]){
    if(result.error)console.error('OPEN_LOOP_SCOUT_CANDIDATE_FAILED:',result.error.message)
    for(const row of result.data||[])if((row as any).telegram_id)ids.add(String((row as any).telegram_id))
  }
  const phoneToTelegram=new Map<string,string>()
  for(const user of userResult.data||[]){
    const phone=normalizedPhone((user as any).whatsapp_id)
    if(phone&&(user as any).telegram_id)phoneToTelegram.set(phone,String((user as any).telegram_id))
    if((user as any).gmail_connected&&(user as any).telegram_id)ids.add(String((user as any).telegram_id))
  }
  for(const follow of followupResult.data||[]){
    const tg=phoneToTelegram.get(normalizedPhone((follow as any).whatsapp_id))
    if(tg)ids.add(tg)
  }

  let processed=0,failed=0,resolved=0
  const failures:string[]=[]
  const sorted=Array.from(ids).sort()
  const pageSize=Math.max(1,Math.min(limit,sorted.length||1))
  const bucket=Math.floor(Date.now()/(30*60_000))
  // Advance by one full page every pass. Advancing by only one user would make
  // the tail of a large eligible population wait hundreds of cron cycles.
  const offset=sorted.length?(bucket*pageSize)%sorted.length:0
  const rotated=[...sorted.slice(offset),...sorted.slice(0,offset)].slice(0,pageSize)
  for(const telegramId of rotated){
    try{
      const result=await syncOpenLoopsForUser(telegramId)
      processed++;resolved+=result.resolved
      failures.push(...result.failures.map(x=>`${telegramId}:${x}`))
    }catch(err:any){
      failed++;failures.push(`${telegramId}:${clean(err?.message||err,140)}`)
    }
  }
  return {considered:ids.size,processed,failed,resolved,failures:failures.slice(0,20)}
}
