import { supabaseAdmin } from '@/lib/supabase-admin'
import { capabilityPermissionLevel } from './adaptive-autonomy'
import { buildApprovalBinding, assertApprovalBinding } from './approval-binding'
import { evaluateAgentExecutionPolicy } from './policy'
import { evaluateAgentSentinel } from './sentinel'
import { recordDecisionLearning } from './decision-learning'
import { rememberTypedObjects } from './typed-object-context'
import type { AgentActor } from './actor'

type DeliveredReminderVersion={providerSid:string;sentAt:string;recipient:string;chatId:string|number;status:string|null}
type ReminderUpdate={reminderId:string;title:string;oldTime:string;newTime:string;timezone:string;delivery?:DeliveredReminderVersion;replacementMessage?:string}
const binding=(runId:string,draft:ReminderUpdate)=>({missionId:runId,stepId:'update',capability:'reminders',actionType:'reminder_change',target:`reminder:${draft.reminderId}`,payload:draft})
const reply=(text:string,status:string,runId='')=>({text,status,runId,capability:'reminders' as const,risk:'low' as const,handledBy:'reminder-update'})
export async function pendingReminderUpdate(actor:AgentActor,reminderId:string){
  const {data,error}=await supabaseAdmin.from('agent_runs').select('id,status').eq('telegram_id',String(actor.legacyTelegramId)).eq('type','reminder_update').in('status',['waiting_approval','queued','running','outcome_unknown']).eq('metadata_json->draft->>reminderId',reminderId).order('started_at',{ascending:false}).limit(1).maybeSingle()
  if(error)throw new Error('reminder_update_history_unavailable')
  return data?reply('This reminder has a pending or unresolved update. Review that action first; an unknown outcome will not be retried.',data.status,data.id):null
}
export async function stageReminderUpdate(actor:AgentActor,draft:ReminderUpdate,text:string,surface:string){
  const level=await capabilityPermissionLevel(actor.legacyTelegramId,'reminders')
  if(level!=='ask'&&level!=='auto')throw new Error('permission_insufficient')
  const sentinel=evaluateAgentSentinel({capability:'reminders',mode:'execute',risk:'low',irreversible:false,approved:false,instruction:text,actionCount:1})
  if(!sentinel.allowed)throw new Error(`sentinel_${sentinel.reason}`)
  const prior=await pendingReminderUpdate(actor,draft.reminderId);if(prior)return prior
  const tg=String(actor.legacyTelegramId),now=new Date().toISOString()
  const {data:run,error}=await supabaseAdmin.from('agent_runs').insert({telegram_id:tg,type:'reminder_update',capability:'reminders',status:'waiting_approval',title:`Move reminder: ${draft.title}`.slice(0,160),summary:'Waiting for approval before moving the reminder.',progress:25,source:surface,started_at:now,updated_at:now,metadata_json:{plan_type:'reminder_update',draft,learning_text:text}}).select('id').single()
  if(error||!run?.id)throw new Error('reminder_update_stage_failed')
  const when=new Intl.DateTimeFormat('en-IN',{timeZone:draft.timezone,dateStyle:'medium',timeStyle:'short'}).format(new Date(draft.newTime))
  const {data:approval,error:ae}=await supabaseAdmin.from('agent_approvals').insert({telegram_id:tg,run_id:run.id,action_type:'reminder_change',title:`Move reminder: ${draft.title}`.slice(0,160),description:'Move the exact reminder after approval.',payload_preview:[{label:'Reminder',value:draft.title},{label:'New time',value:when},{label:'Timezone',value:draft.timezone}],execution_payload:{plan_type:'reminder_update'},risk_level:'low',status:'pending',...buildApprovalBinding(binding(run.id,draft))}).select('id').single()
  if(ae||!approval?.id){await supabaseAdmin.from('agent_runs').update({status:'paused'}).eq('id',run.id).eq('telegram_id',tg);throw new Error('reminder_approval_stage_failed')}
  await recordDecisionLearning({actor,text,domain:'reminders',handler:'reminder-update',decisionId:run.id,outcome:'blocked',objectKind:'reminder',objectRef:draft.reminderId}).catch(()=>{})
  return {...reply(`Ready to move reminder “${draft.title}” to ${when} (${draft.timezone}). Nothing has changed. Reply APPROVE or REJECT.`,'waiting_approval',run.id),approvalId:approval.id,approvalRequired:true}
}
async function deliveredSuccessorMessage(actor:AgentActor,draft:ReminderUpdate&{delivery:DeliveredReminderVersion}){
  const recipient=draft.delivery.recipient.replace(/^whatsapp:/i,'')
  const {data,error}=await supabaseAdmin.from('reminders').select('id,message,remind_at,delivery_state,is_recurring')
    .eq('telegram_id',actor.legacyTelegramId).eq('chat_id',draft.delivery.chatId).in('whatsapp_to',[recipient,`whatsapp:${recipient}`])
    .eq('sent',false).gt('remind_at',new Date().toISOString()).order('remind_at',{ascending:true}).limit(101)
  if(error||!Array.isArray(data)||data.length>100)throw new Error('reminder_successor_inventory_unverified')
  const subject=(message:string)=>String(message||'').split('\n')[0].split(' — starts ')[0].normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim()
  const wanted=subject(draft.title)
  const matches=data.filter(row=>wanted&&subject(row.message)===wanted)
  if(!matches.length)return null
  const match=matches[0]
  if(matches.length===1&&match.is_recurring===false&&match.delivery_state==='pending'&&Date.parse(match.remind_at)===Date.parse(draft.newTime)){
    const when=new Intl.DateTimeFormat('en-IN',{timeZone:draft.timezone,dateStyle:'medium',timeStyle:'short'}).format(new Date(draft.newTime))
    return `You already have a reminder for ${when} (${draft.timezone}).`
  }
  return 'I found a future reminder for the same subject. Please select it before moving the alert.'
}
async function applyReminderUpdate(actor:AgentActor,draft:ReminderUpdate){
  if(!draft.delivery){
    const {data,error}=await supabaseAdmin.from('reminders').update({remind_at:draft.newTime}).eq('telegram_id',actor.legacyTelegramId).eq('id',draft.reminderId).eq('remind_at',draft.oldTime).eq('sent',false).select('id,remind_at').maybeSingle()
    return {data,error,existingReminder:null}
  }
  if(!Number.isSafeInteger(actor.legacyTelegramId)||actor.legacyTelegramId===0||!(Date.parse(draft.newTime)>Date.now()))return {data:null,error:null,existingReminder:null}
  const delivery=draft.delivery
  const phone=(value:string)=>value.replace(/^whatsapp:/i,'')
  if(String(delivery.chatId)!==String(actor.legacyTelegramId)||phone(delivery.recipient)!==phone(actor.whatsappId)||delivery.status==='completed'||delivery.status==='cancelled')return {data:null,error:null,existingReminder:null}
  const existingReminder=await deliveredSuccessorMessage(actor,{...draft,delivery})
  if(existingReminder)return {data:null,error:null,existingReminder}
  // reminder_delivery_compat resets the old attempt on sent:true -> false.
  // Keeping the original row and fencing the delivery version prevent a replay
  // or a late provider receipt from scheduling another reminder.
  const change=supabaseAdmin.from('reminders').update({remind_at:draft.newTime,sent:false,fail_attempts:0,last_failed_at:null,
    ...(draft.replacementMessage?{message:draft.replacementMessage}:{})})
    .eq('id',draft.reminderId).eq('telegram_id',actor.legacyTelegramId).eq('chat_id',delivery.chatId).eq('whatsapp_to',delivery.recipient)
    .eq('message',draft.title).eq('timezone',draft.timezone).eq('remind_at',draft.oldTime).eq('sent',true)
    .eq('sent_at',delivery.sentAt).eq('twilio_sid',delivery.providerSid).in('delivery_state',['delivered','read'])
    .eq('is_recurring',false).is('recurring_pattern',null).is('next_occurrence_id',null).is('recurrence_parent_id',null)
  const {data,error}=await (delivery.status===null?change.is('status',null):change.eq('status',delivery.status))
    .select('id,remind_at,message,sent,delivery_state,sent_at,twilio_sid,claim_token,send_started_at').maybeSingle()
  if(data&&(data.sent!==false||data.delivery_state!=='pending'||data.sent_at||data.twilio_sid||data.claim_token||data.send_started_at||data.message!==(draft.replacementMessage||draft.title))){
    return {data:null,error:new Error('reminder_delivery_reset_unverified'),existingReminder:null}
  }
  return {data,error,existingReminder:null}
}
export async function moveDeliveredReminder(actor:AgentActor,draft:ReminderUpdate&{delivery:DeliveredReminderVersion},text:string,surface:string){
  const level=await capabilityPermissionLevel(actor.legacyTelegramId,'reminders')
  if(level!=='auto'&&level!=='ask')return reply('Your reminder permission does not allow changes.','paused')
  if(level==='ask'){
    const existingReminder=await deliveredSuccessorMessage(actor,draft)
    return existingReminder?reply(existingReminder,'paused'):stageReminderUpdate(actor,draft,text,surface)
  }
  const sentinel=evaluateAgentSentinel({capability:'reminders',mode:'execute',risk:'low',irreversible:false,approved:false,instruction:text,actionCount:1})
  if(!sentinel.allowed)return reply('I could not safely move that reminder.','paused')
  const prior=await pendingReminderUpdate(actor,draft.reminderId)
  if(prior)return prior
  const {data,error,existingReminder}=await applyReminderUpdate(actor,draft)
  if(existingReminder)return reply(existingReminder,'paused')
  if(error||!data||data.id!==draft.reminderId||Date.parse(data.remind_at)!==Date.parse(draft.newTime))return reply('I could not verify the move. Check your reminders before trying again.','paused')
  await rememberTypedObjects(actor.legacyTelegramId,'reminders',[{id:draft.reminderId,title:draft.replacementMessage||draft.title}]).catch(()=>{})
  const when=new Intl.DateTimeFormat('en-IN',{timeZone:draft.timezone,weekday:'short',day:'numeric',month:'short',hour:'numeric',minute:'2-digit',hour12:true}).format(new Date(draft.newTime))
  return reply(`Moved your reminder “${draft.title.replace(/\s+/g,' ').slice(0,220)}” to ${when} (${draft.timezone}).`,'completed')
}
export async function executeApprovedReminderUpdate({actor,runId}:{actor:AgentActor;runId:string}){
  const tg=String(actor.legacyTelegramId)
  const [{data:run,error},{data:approval,error:ae}]=await Promise.all([
    supabaseAdmin.from('agent_runs').select('id,status,metadata_json').eq('telegram_id',tg).eq('id',runId).maybeSingle(),
    supabaseAdmin.from('agent_approvals').select('id,status,action_hash,policy_version').eq('telegram_id',tg).eq('run_id',runId).order('requested_at',{ascending:false}).limit(1).maybeSingle(),
  ])
  if(error||ae||!run||approval?.status!=='approved')throw new Error('approval_required')
  if(!['waiting_approval','queued'].includes(run.status))throw new Error('agent_run_already_claimed')
  const draft:ReminderUpdate=run.metadata_json?.draft
  if(run.metadata_json?.plan_type!=='reminder_update'||!draft?.reminderId)throw new Error('reminder_update_payload_invalid')
  assertApprovalBinding(binding(runId,draft),approval)
  const level=await capabilityPermissionLevel(actor.legacyTelegramId,'reminders')
  const policy=evaluateAgentExecutionPolicy({capability:'reminders',permissionLevel:level,mode:'execute',risk:'low',irreversible:false,approvalStatus:'approved'})
  const sentinel=evaluateAgentSentinel({capability:'reminders',mode:'execute',risk:'low',irreversible:false,approved:true,instruction:run.metadata_json.learning_text,actionCount:1})
  if(!policy.allowed||!sentinel.allowed)throw new Error('reminder_update_policy_blocked')
  const {data:claim,error:ce}=await supabaseAdmin.from('agent_runs').update({status:'running',updated_at:new Date().toISOString()}).eq('id',runId).eq('telegram_id',tg).in('status',['waiting_approval','queued']).select('id').maybeSingle()
  if(ce||!claim)throw new Error('agent_run_already_claimed')
  let verified=false,unchanged=false,existingReminder:string|null=null
  try{
    const result=await applyReminderUpdate(actor,draft)
    const {data,error:ue}=result
    existingReminder=result.existingReminder
    verified=!ue&&data?.id===draft.reminderId&&Date.parse(data.remind_at)===Date.parse(draft.newTime)
    unchanged=!ue&&!data
  }catch{}
  const status=verified?'completed':unchanged?'failed':'outcome_unknown',now=new Date().toISOString()
  await supabaseAdmin.from('agent_runs').update({status,updated_at:now,completed_at:verified||unchanged?now:null}).eq('id',runId).eq('telegram_id',tg)
  await supabaseAdmin.from('agent_approvals').update({status:unchanged?'failed':'executed',executed_at:now}).eq('id',approval.id).eq('telegram_id',tg)
  await recordDecisionLearning({actor,text:run.metadata_json.learning_text,domain:'reminders',handler:'reminder-update',decisionId:runId,outcome:verified?'verified_success':unchanged?'failed':'unknown',verified,objectKind:'reminder',objectRef:draft.reminderId,readEvidence:verified?{verified:true,source:'canonical_reminders',kind:'canonical_state',objectKind:'reminder',objectRef:draft.reminderId}:undefined}).catch(()=>{})
  if(unchanged)return reply(existingReminder||'The reminder changed after the preview. Nothing was updated. Ask again to review and approve its current time.','failed',runId)
  if(!verified)return reply('I could not verify the reminder update. Its outcome is unknown and it will not be retried automatically.','outcome_unknown',runId)
  const updatedTitle=draft.replacementMessage||draft.title
  await rememberTypedObjects(actor.legacyTelegramId,'reminders',[{id:draft.reminderId,title:updatedTitle}]).catch(()=>{})
  return reply(`Reminder updated: ${updatedTitle}. New time: ${new Intl.DateTimeFormat('en-IN',{timeZone:draft.timezone,dateStyle:'medium',timeStyle:'short'}).format(new Date(draft.newTime))}.`,'completed',runId)
}
