import { supabaseAdmin } from '@/lib/supabase-admin'
import type { JevShadowResult } from '@/lib/typesafe/jev-shadow'

export type JevPromotedIntent =
  | 'watcher'
  | 'reminder_read'
  | 'reminder_mutation'
  | 'calendar_read'
  | 'calendar_mutation'
  | 'email_read'
  | 'email_mutation'
  | 'list_task'
  | 'memory_context'
  | 'travel_research'
  | 'browser_action'

const PROMOTABLE = new Set<JevPromotedIntent>([
  'watcher',
  'reminder_read',
  'reminder_mutation',
  'calendar_read',
  'calendar_mutation',
  'email_read',
  'email_mutation',
  'list_task',
  'memory_context',
  'travel_research',
  'browser_action',
])

export function promotedJevIntent(jev:JevShadowResult|null|undefined):JevPromotedIntent|null{
  if(!jev?.ok)return null
  const intent=String(jev.intent?.choice||'') as JevPromotedIntent
  const confidence=Number(jev.intent?.confidence||0)
  if(!PROMOTABLE.has(intent)||confidence<0.9)return null

  const readiness=String(jev.decisionReadiness?.choice||'')
  const readinessConfidence=Number(jev.decisionReadiness?.confidence||0)
  if(readiness==='clarify'&&readinessConfidence>=0.7)return null

  const referent=String(jev.referentKind?.choice||'none')
  const referentConfidence=Number(jev.referentKind?.confidence||0)
  if(referent!=='none'&&referentConfidence<0.75)return null
  if(jev.contextual&&referent==='none'&&referentConfidence<0.75)return null

  return intent
}

export async function recordJevRoutingHint(params:{
  telegramId:string|number
  eventId?:string|null
  intent:JevPromotedIntent
  handler:string
  confidence:number|null
  latencyMs:number|null
}){
  const {error}=await supabaseAdmin.from('agent_activity').insert({
    telegram_id:String(params.telegramId),
    event_type:'jev_routing_hint_used',
    message:'Jev semantic routing hint selected a specialist for first refusal.',
    metadata_json:{
      event_id:params.eventId||null,
      intent:params.intent,
      handler:params.handler,
      confidence:params.confidence,
      latency_ms:params.latencyMs,
      authority:'first_refusal_only',
      execution_authority:false,
      router_version:'jev-router-v1.3',
    },
  })
  if(error)console.error('JEV_ROUTING_HINT_ACTIVITY_FAILED:',error.message)
}


const DOC_NOUN=/\b(?:this|the|my)\s+(business\s+plan|plan|document|doc|deck|pitch\s+deck|pdf|file|proposal|contract|report|draft|essay|cv|resume|résumé|spreadsheet|sheet)\b/i

export function jevClarificationReply(jev:JevShadowResult|null|undefined,text?:string|null):string|null{
  if(!jev?.ok||!jev.contextual)return null
  // 29 Oct live (Muse 23): "Ask Claude to review this business plan…" with nothing attached got "I'm not certain which
  // item you mean". What is missing is the document itself: ask for it.
  // 2 Nov live: "summarise the PDF attached to my latest email" was asked to send the PDF. A document the person
  // places in their email, Drive or a saved file is one Gogo can fetch, so it never asks for it to be sent.
  const sourced=/\b(?:e-?mails?|gmail|inbox|mail|drive|google\s+docs?|attached\s+to|in\s+my\s+(?:files|documents|vault))\b/i.test(String(text||''))
  const readOnly=/\b(?:review|summari[sz]e|read|check|look\s+(?:at|over)|what\s+does|tell\s+me\s+what)\b/i.test(String(text||''))
    &&!/\b(?:delete|remove|send|forward|reply|share|move|archive|trash)\b/i.test(String(text||''))
  if(sourced&&readOnly&&DOC_NOUN.test(String(text||'')))return null
  const doc=String(text||'').match(DOC_NOUN)
  if(doc&&/\b(?:review|summari[sz]e|check|read|look\s+(?:at|over)|feedback|critique|improve|proofread|edit)\b/i.test(String(text||'')))
    return `Send me the ${doc[1].toLowerCase()} first: paste the text here or attach the file. I'll review it and summarise the feedback.`
  // The guard exists so Gogo never acts on the wrong object. Reading or searching acts on nothing: listing
  // every match ("find my Amsterdam flight ticket" with three saved) beats asking which one first.
  const mode=String(jev.actionMode?.choice||'')
  if((mode==='read'||mode==='research')&&Number(jev.actionMode?.confidence||0)>=0.6)return null
  const readiness=String(jev.decisionReadiness?.choice||'')
  const readinessConfidence=Number(jev.decisionReadiness?.confidence||0)
  if(readiness!=='clarify'||readinessConfidence<0.9)return null

  const referent=String(jev.referentKind?.choice||'other_context')
  const referentConfidence=Number(jev.referentKind?.confidence||0)
  const noun=referentConfidence>=0.6
    ? referent==='reminder'?'reminder'
      :referent==='calendar_event'?'meeting or calendar event'
        :referent==='watcher'?'monitor or watcher'
          :referent==='travel_option'?'travel option'
            :referent==='mission'?'task or mission'
              :'item'
    :'item'

  return `I’m not certain which ${noun} you mean, and I don’t want to act on the wrong one. Please name it or give me one identifying detail.`
}

export function sameChatReminderCommand(text: string): string | null {
  const command = text.trim().match(/^((?:please\s+)?remind me\s+[^.!?;]+[.!?])\s+deliver it back in this chat,\s*once,\s*and do not email or contact anyone else[.!?]*$/i)
  return command?.[1] ?? null
}

/**
 * A reminder command whose target is grounded state, not semantic ambiguity ("move it" right after a
 * reminder was created, "what reminders do I have"). The clarification guard must never discard these.
 * Same rules the WhatsApp route applies before its guard.
 */
export function isGroundedReminderCommand(text:string):boolean{
  const t=String(text||'')
  if(/\b(?:meeting|meetings|calendar|event|events|appointment|appointments)\b/i.test(t))return false
  return /^(?:what|which|show|list|display|my|pending|active|upcoming)\b.*\breminders?\b/i.test(t)||
    /^(?:show|find|when|what time|how many)\b.*\b(?:reminder|reminders|remind me|calling)\b/i.test(t)||
    /^(?:move|reschedule|change|update)\b.*(?:\breminder\b|\bit\b|\bthat\b|\bthis\b)/i.test(t)
}
