import { createHash } from 'crypto'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { fetchPrimaryCalendarAccount, fetchPrimaryCalendarEventResponse, refreshAccessToken } from '@/lib/google-calendar'
import type { AgentActor } from './actor'
import { buildApprovalBinding, assertApprovalBinding } from './approval-binding'
import { reconcileGoogleCalendarEvent, shouldTreatMutationFailureAsUnknown } from './outcome-reconciliation'
import { calendarAccessForUpdate } from './calendar-update'
import { isApprovalExpired } from './approval-ttl'
import { bindGovernedForegroundOwner, currentGovernedRun, withGovernedForeground } from './governed-run-context'
import { selectedModelOwner } from './governed-model-call'
import { googleRequestShape, PRIMARY_CALENDAR_EVENTS } from './governed-connector-shapes'
import { bookingCalendarReadbackMatches, bookingCalendarWireBody } from './governed-calendar-booking'
import { governedApprovedBookingCalendarFetch } from './governed-google-read'

const PLAN_TYPE = 'booking_event_calendar'

function bookingCalendarApprovalInput(runId:string,input:BookingCalendarInput){
  return {
    missionId:runId,
    stepId:'calendar-create',
    capability:'calendar',
    actionType:'calendar_change',
    target:'life_event:'+String(input.lifeEventId),
    payload:{
      title:String(input.title||''),
      startAt:String(input.startAt||''),
      endAt:String(input.endAt||''),
      timezone:String(input.timezone||''),
      location:String(input.location||''),
      provider:String(input.provider||''),
      endEstimated:Boolean(input.endEstimated),
      ...(input.calendarAccount?{calendarAccount:input.calendarAccount,calendarCredentialKey:input.calendarCredentialKey,wireBody:bookingCalendarWireBody(runId,bookingCalendarEventId(input.lifeEventId),input)}:{}),
    },
  }
}
function safe(v: unknown, max = 600) { return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max) }
function validIso(v: unknown) { const s=String(v||'').trim(); return s&&Number.isFinite(Date.parse(s))?s:'' }
export function bookingCalendarEventId(lifeEventId:string){return `gogo${createHash('sha256').update(`booking-life-event:${lifeEventId}`).digest('hex').slice(0,32)}`}

export type BookingCalendarInput={lifeEventId:string;lifeEventActionId?:string;title:string;startAt:string;endAt:string;timezone:string;location?:string|null;provider?:string|null;sourceUrl?:string|null;endEstimated?:boolean;calendarAccount?:string|null;calendarCredentialKey?:string|null}

async function withBookingCalendarAuthority<T>(actor:AgentActor,work:(governed:boolean)=>Promise<T>){
  const selected=selectedModelOwner(actor.legacyTelegramId)
  if(selected.kind==='invalid')throw Error('booking_calendar_authority_unavailable')
  if(selected.kind==='legacy')return work(false)
  if(currentGovernedRun())return work(true)
  return withGovernedForeground(()=>{
    bindGovernedForegroundOwner(selected.owner,true)
    return work(true)
  })
}

async function existingPending(actor:AgentActor,lifeEventId:string){
  const {data:runs}=await supabaseAdmin.from('agent_runs').select('id,status,metadata_json').eq('telegram_id',String(actor.legacyTelegramId)).eq('source','booking_closure').in('status',['waiting_approval','queued','running']).order('updated_at',{ascending:false}).limit(30)
  for(const r of runs||[]){
    const m:any=r.metadata_json||{}
    if(m.plan_type!==PLAN_TYPE||String(m.life_event_id||'')!==lifeEventId)continue
    const{data:a}=await supabaseAdmin.from('agent_approvals').select('id,status,execution_payload,action_hash,policy_version').eq('run_id',r.id).eq('telegram_id',String(actor.legacyTelegramId)).in('status',['pending','approved']).limit(1).maybeSingle()
    if(a?.id)return{runId:String(r.id),approvalId:String(a.id),status:r.status,metadata:m,executionPayload:(a.execution_payload as any)||{},actionHash:(a as any).action_hash||null,policyVersion:(a as any).policy_version||null}
  }
  return null
}

async function relinkExistingPending(params:{actor:AgentActor;input:BookingCalendarInput;existing:any}){
  const tg=String(params.actor.legacyTelegramId),now=new Date().toISOString()
  const priorMeta:any=params.existing.metadata||{}
  if(params.existing.status==='running'&&(params.input.calendarAccount||priorMeta.proposedEvent?.calendarAccount))return true
  const proposedEvent:BookingCalendarInput={...(priorMeta.proposedEvent||{}),...params.input,lifeEventActionId:params.input.lifeEventActionId}
  const currentBinding=buildApprovalBinding(bookingCalendarApprovalInput(params.existing.runId,proposedEvent))
  if(!params.existing.actionHash||currentBinding.action_hash!==String(params.existing.actionHash)){
    await Promise.all([
      supabaseAdmin.from('agent_approvals').update({status:'expired',resolved_at:now,resolution_note:'Material booking calendar details changed after approval request.'}).eq('id',params.existing.approvalId).eq('telegram_id',tg).in('status',['pending','approved']),
      supabaseAdmin.from('agent_runs').update({status:'paused',summary:'Booking details changed. A fresh Calendar approval is required.',updated_at:now}).eq('id',params.existing.runId).eq('telegram_id',tg).eq('status',params.existing.status),
    ])
    return false
  }
  if(!params.input.lifeEventActionId)return true
  const priorExecution:any=params.existing.executionPayload||{}
  const [{error:runError},{error:approvalError}]=await Promise.all([
    supabaseAdmin.from('agent_runs').update({
      metadata_json:{...priorMeta,life_event_action_id:params.input.lifeEventActionId,proposedEvent},
      updated_at:now,
    }).eq('id',params.existing.runId).eq('telegram_id',tg).eq('status',params.existing.status),
    supabaseAdmin.from('agent_approvals').update({
      execution_payload:{...priorExecution,plan_type:PLAN_TYPE,action:'create_booking_calendar_event',lifeEventId:params.input.lifeEventId,lifeEventActionId:params.input.lifeEventActionId},
    }).eq('id',params.existing.approvalId).eq('telegram_id',tg),
  ])
  if(runError)throw new Error(`booking_calendar_relink_run_failed:${runError.message}`)
  if(approvalError)throw new Error(`booking_calendar_relink_approval_failed:${approvalError.message}`)
  const { error: activityError } = await supabaseAdmin.from('agent_activity').insert({
    telegram_id:tg,run_id:params.existing.runId,event_type:'approval_relinked',
    message:'Existing calendar approval linked to the current life-event action.',
    metadata_json:{approval_id:params.existing.approvalId,life_event_id:params.input.lifeEventId,life_event_action_id:params.input.lifeEventActionId,source:PLAN_TYPE},
  })
  if(activityError)console.error('BOOKING_CALENDAR_ACTIVITY_FAILED:',activityError.message)
  return true
}

export async function prepareBookingCalendarApproval(params:{actor:AgentActor;input:BookingCalendarInput}){
  return withBookingCalendarAuthority(params.actor,governed=>prepareBookingCalendarApprovalForAccount(params,governed))
}

async function prepareBookingCalendarApprovalForAccount(params:{actor:AgentActor;input:BookingCalendarInput},governed:boolean){
  const start=validIso(params.input.startAt),end=validIso(params.input.endAt);if(!start||!end||Date.parse(end)<=Date.parse(start))return null
  let calendarAccount:string|null=null,calendarCredentialKey:string|null=null
  if(governed){
    const candidate=bookingCalendarWireBody('00000000-0000-4000-8000-000000000000',bookingCalendarEventId(params.input.lifeEventId),{...params.input,startAt:start,endAt:end})
    if(!googleRequestShape('google.calendar.booking.create',PRIMARY_CALENDAR_EVENTS,{method:'POST',headers:{Authorization:'Bearer validation'},body:JSON.stringify(candidate)}))throw Error('booking_calendar_event_invalid')
    const access=await calendarAccessForUpdate(params.actor)
    if(!access.credentialKey)throw Error('booking_calendar_authority_unavailable')
    calendarCredentialKey=access.credentialKey
    calendarAccount=(await fetchPrimaryCalendarAccount(access.token))?.trim().toLowerCase()||null
    if(!calendarAccount)throw Error('booking_calendar_account_unverified')
  }
  params={...params,input:{...params.input,startAt:start,endAt:end,calendarAccount,calendarCredentialKey}}
  const existing=await existingPending(params.actor,params.input.lifeEventId)
  if(existing){const reused=await relinkExistingPending({actor:params.actor,input:params.input,existing});if(reused)return{runId:existing.runId,approvalId:existing.approvalId}}
  const tg=String(params.actor.legacyTelegramId),now=new Date().toISOString()
  const{data:run,error}=await supabaseAdmin.from('agent_runs').insert({telegram_id:tg,type:'life_event',capability:'calendar',status:'waiting_approval',title:`Add ${safe(params.input.title,140)} to calendar`,summary:'Booking details are resolved. Waiting for approval to block the calendar.',progress:90,why:'A confirmed booking should become a calendar commitment after user approval.',source:'booking_closure',metadata_json:{plan_type:PLAN_TYPE,life_event_id:params.input.lifeEventId,life_event_action_id:params.input.lifeEventActionId||null,proposedEvent:params.input},started_at:now,updated_at:now}).select('id').single();if(error||!run?.id)throw new Error(`booking_calendar_run_create_failed:${error?.message||'unknown'}`)
  const binding=buildApprovalBinding(bookingCalendarApprovalInput(String(run.id),{...params.input,startAt:start,endAt:end}))
  const{data:approval,error:ae}=await supabaseAdmin.from('agent_approvals').insert({telegram_id:tg,run_id:String(run.id),action_type:'calendar_change',title:'Block calendar for this booking',description:'Create the confirmed event on Google Calendar. No purchase, cancellation or provider change will be made.',payload_preview:[{label:'Event',value:safe(params.input.title,180)},{label:'Starts',value:start},{label:'Ends',value:`${end}${params.input.endEstimated?' (estimated)':''}`},{label:'Venue',value:safe(params.input.location||'Not provided',180)},...(calendarAccount?[{label:'Calendar',value:calendarAccount}]:[])],execution_payload:{plan_type:PLAN_TYPE,action:'create_booking_calendar_event',lifeEventId:params.input.lifeEventId,lifeEventActionId:params.input.lifeEventActionId||null},risk_level:'medium',status:'pending',...binding}).select('id').single();if(ae||!approval?.id)throw new Error(`booking_calendar_approval_create_failed:${ae?.message||'unknown'}`)
  const { error: activityError } = await supabaseAdmin.from('agent_activity').insert({telegram_id:tg,run_id:String(run.id),event_type:'approval_requested',message:'Approval required before blocking Google Calendar for the confirmed booking.',metadata_json:{approval_id:approval.id,life_event_id:params.input.lifeEventId,life_event_action_id:params.input.lifeEventActionId||null,source:PLAN_TYPE}})
  if(activityError)console.error('BOOKING_CALENDAR_ACTIVITY_FAILED:',activityError.message)
  return{runId:String(run.id),approvalId:String(approval.id)}
}

async function calendarToken(actor:AgentActor){const{data,error}=await supabaseAdmin.from('users').select('google_calendar_connected,google_refresh_token').eq('telegram_id',actor.legacyTelegramId).maybeSingle();if(error)throw new Error(`booking_calendar_credentials_failed:${error.message}`);if(!data?.google_calendar_connected||!data.google_refresh_token)throw new Error('calendar_not_connected');const token=await refreshAccessToken(String(data.google_refresh_token));if(!token)throw new Error('calendar_reconnect_required');return token}

export async function executeApprovedBookingCalendar(params:{actor:AgentActor;runId:string}){
  return withBookingCalendarAuthority(params.actor,governed=>executeApprovedBookingCalendarForAccount(params,governed))
}

async function executeApprovedBookingCalendarForAccount(params:{actor:AgentActor;runId:string},governed:boolean){
  const tg=String(params.actor.legacyTelegramId)
  const{data:run,error}=await supabaseAdmin.from('agent_runs').select('metadata_json,status').eq('id',params.runId).eq('telegram_id',tg).maybeSingle();if(error)throw new Error(`booking_calendar_run_read_failed:${error.message}`);if(!run)throw new Error('agent_run_not_found')
  const meta:any=run.metadata_json||{};if(String(meta.plan_type||'')!==PLAN_TYPE)throw new Error('not_booking_calendar_plan');const ev:BookingCalendarInput=meta.proposedEvent;if(!ev||!validIso(ev.startAt)||!validIso(ev.endAt))throw new Error('booking_calendar_event_invalid')
  const{data:approval,error:ae}=await supabaseAdmin.from('agent_approvals').select('id,status,execution_payload,action_hash,policy_version,requested_at').eq('run_id',params.runId).eq('telegram_id',tg).eq('action_type','calendar_change').eq('status','approved').order('resolved_at',{ascending:false}).limit(1).maybeSingle();if(ae)throw new Error(`booking_calendar_approval_read_failed:${ae.message}`);if(!approval||(approval.execution_payload as any)?.action!=='create_booking_calendar_event')throw new Error('approval_required')
  const executionPayload:any=approval.execution_payload||{}
  const lifeEventActionId=ev.lifeEventActionId||executionPayload.lifeEventActionId||meta.life_event_action_id||undefined
  const linkedEvent:BookingCalendarInput={...ev,lifeEventActionId}
  if(governed!==Boolean(linkedEvent.calendarAccount))throw Error('approval_required')
  assertApprovalBinding(bookingCalendarApprovalInput(params.runId,linkedEvent),approval)
  const eventId=bookingCalendarEventId(linkedEvent.lifeEventId)
  let data:any={},reused=false
  if(governed){
    if(isApprovalExpired(approval)||!['queued','waiting_approval'].includes(run.status))throw Error('approval_required')
    const access=await calendarAccessForUpdate(params.actor)
    if(!access.credentialKey||access.credentialKey!==linkedEvent.calendarCredentialKey||(await fetchPrimaryCalendarAccount(access.token))?.trim().toLowerCase()!==linkedEvent.calendarAccount)throw Error('booking_calendar_approved_account_changed')
    const expected=bookingCalendarWireBody(params.runId,eventId,linkedEvent),expectedBody=JSON.stringify(expected)
    const {data:claimed,error:claimError}=await supabaseAdmin.from('agent_runs').update({status:'running',updated_at:new Date().toISOString()}).eq('id',params.runId).eq('telegram_id',tg).in('status',['queued','waiting_approval']).select('id').maybeSingle()
    if(claimError||!claimed)throw Error('agent_run_already_claimed')
    const authorize=async()=>{
      const [fresh,grant]=await Promise.all([
        supabaseAdmin.from('agent_runs').select('status,error,metadata_json').eq('id',params.runId).eq('telegram_id',tg).maybeSingle(),
        supabaseAdmin.from('agent_approvals').select('id,status,execution_payload,action_hash,policy_version,requested_at').eq('id',approval.id).eq('run_id',params.runId).eq('telegram_id',tg).maybeSingle(),
      ])
      if(fresh.error||grant.error||fresh.data?.status!=='running'||fresh.data.error==='user_cancelled'||fresh.data.metadata_json?.plan_type!==PLAN_TYPE||grant.data?.status!=='approved'||grant.data.action_hash!==approval.action_hash||isApprovalExpired(grant.data))return false
      if(grant.data.execution_payload?.action!=='create_booking_calendar_event'||grant.data.execution_payload?.lifeEventId!==linkedEvent.lifeEventId)return false
      try{assertApprovalBinding(bookingCalendarApprovalInput(params.runId,fresh.data.metadata_json.proposedEvent),grant.data);return true}catch{return false}
    }
    const init={method:'POST',headers:{Authorization:`Bearer ${access.token}`,'Content-Type':'application/json'},body:expectedBody,cache:'no-store' as const}
    const response=await governedApprovedBookingCalendarFetch(PRIMARY_CALENDAR_EVENTS,init,tg,{actorId:params.actor.userId,credentialKey:access.credentialKey,expectedUrl:PRIMARY_CALENDAR_EVENTS,expectedBody,authorize}).catch(()=>null)
    reused=response?.status===409
    const rejected=response&&!response.ok&&!reused&&!shouldTreatMutationFailureAsUnknown(response.status)
    if(!rejected){
      const readback=await fetchPrimaryCalendarEventResponse(access.token,eventId).catch(()=>null)
      const candidate=readback?.ok?await readback.json().catch(()=>null):null
      if(bookingCalendarReadbackMatches(candidate,expected))data={id:eventId,htmlLink:typeof candidate.htmlLink==='string'?candidate.htmlLink:''}
    }
    if(!data.id){
      const at=new Date().toISOString(),status=rejected?'failed' as const:'outcome_unknown' as const
      const summary=rejected?'Google Calendar refused the approved booking event.':'Google Calendar did not return an exact verified booking event. No repeat was attempted.'
      await supabaseAdmin.from('agent_runs').update({status,summary,completed_at:at,updated_at:at,metadata_json:{...meta,calendarExecution:{eventId,attemptedAt:at}}}).eq('id',params.runId).eq('telegram_id',tg).eq('status','running')
      return {runId:params.runId,status,capability:'calendar' as const,risk:'medium' as const,handledBy:'booking-event-calendar' as const,text:summary}
    }
  }else{
  const token=await calendarToken(params.actor)
  const endpoint='https://www.googleapis.com/calendar/v3/calendars/primary/events',body={id:eventId,summary:linkedEvent.title,location:linkedEvent.location||undefined,description:[linkedEvent.provider?`Provider: ${linkedEvent.provider}`:'',linkedEvent.sourceUrl?`Booking source: ${linkedEvent.sourceUrl}`:'',linkedEvent.endEstimated?'End time is estimated by AskGogo because the provider did not expose a duration.':'','Saved by AskGogo booking closure.'].filter(Boolean).join('\n'),start:{dateTime:linkedEvent.startAt,timeZone:linkedEvent.timezone||'Asia/Kolkata'},end:{dateTime:linkedEvent.endAt,timeZone:linkedEvent.timezone||'Asia/Kolkata'},extendedProperties:{private:{askgogo_run_id:params.runId,askgogo_life_event_id:linkedEvent.lifeEventId,askgogo_source:PLAN_TYPE}}}
  let response:Response|null=null
  let mutationFailureStatus:number|null=null
  try{
    response=await fetch(endpoint,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store'})
    mutationFailureStatus=response.status
    data=await response.json().catch(()=>({}))
  }catch{
    mutationFailureStatus=null
  }

  if(response?.status===409){
    const reconciled=await reconcileGoogleCalendarEvent({accessToken:token,eventId})
    if(reconciled.state==='verified_completed'){
      data={id:String(reconciled.evidence.eventId||eventId),htmlLink:String(reconciled.evidence.htmlLink||'')}
      reused=true
      response=new Response(null,{status:200})
    }else if(reconciled.state==='still_unknown'){
      const at=new Date().toISOString()
      await supabaseAdmin.from('agent_runs').update({
        status:'outcome_unknown',progress:95,
        summary:'Google Calendar may have created this booking event, but AskGogo could not verify the final provider state. It will reconcile before any retry.',
        error:'calendar_outcome_unknown',updated_at:at,
        metadata_json:{...meta,calendarExecution:{eventId,reconciliation:reconciled,attemptedAt:at}},
      }).eq('id',params.runId).eq('telegram_id',tg)
      return{runId:params.runId,status:'outcome_unknown' as const,capability:'calendar' as const,risk:'medium' as const,handledBy:'booking-event-calendar' as const,text:'I lost reliable confirmation from Google Calendar. I will not create another event until I can verify whether this one already exists.'}
    }
  }

  if(!response?.ok && shouldTreatMutationFailureAsUnknown(mutationFailureStatus)){
    const reconciled=await reconcileGoogleCalendarEvent({accessToken:token,eventId})
    if(reconciled.state==='verified_completed'){
      data={id:String(reconciled.evidence.eventId||eventId),htmlLink:String(reconciled.evidence.htmlLink||'')}
      reused=true
      response=new Response(null,{status:200})
    }else if(reconciled.state==='verified_absent'){
      try{
        response=await fetch(endpoint,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store'})
        data=await response.json().catch(()=>({}))
        mutationFailureStatus=response.status
      }catch{
        response=null
        mutationFailureStatus=null
      }
    }
  }

  if(!response?.ok){
    if(response&&(response.status===401||response.status===403))throw new Error('calendar_reconnect_required')
    if(shouldTreatMutationFailureAsUnknown(response?.status??mutationFailureStatus)){
      const reconciled=await reconcileGoogleCalendarEvent({accessToken:token,eventId})
      if(reconciled.state==='verified_completed'){
        data={id:String(reconciled.evidence.eventId||eventId),htmlLink:String(reconciled.evidence.htmlLink||'')}
        reused=true
      }else{
        const at=new Date().toISOString()
        await supabaseAdmin.from('agent_runs').update({
          status:'outcome_unknown',progress:95,
          summary:'Google Calendar may have created this booking event, but AskGogo could not verify the final provider state. It will reconcile before any retry.',
          error:'calendar_outcome_unknown',updated_at:at,
          metadata_json:{...meta,calendarExecution:{eventId,reconciliation:reconciled,attemptedAt:at}},
        }).eq('id',params.runId).eq('telegram_id',tg)
        return{runId:params.runId,status:'outcome_unknown' as const,capability:'calendar' as const,risk:'medium' as const,handledBy:'booking-event-calendar' as const,text:'I lost reliable confirmation from Google Calendar. I will not create another event until I can verify whether this one already exists.'}
      }
    }else{
      throw new Error(`booking_calendar_create_failed:${response?.status||'network'}`)
    }
  }
  }
  const now=new Date().toISOString(),{data:eventRow}=await supabaseAdmin.from('life_events').select('metadata_json').eq('id',linkedEvent.lifeEventId).eq('telegram_id',tg).maybeSingle(),nextMeta={...((eventRow?.metadata_json as any)||{}),calendar:{eventId:data.id||eventId,htmlLink:data.htmlLink||'',createdAt:now}}
  const updateRun=supabaseAdmin.from('agent_runs').update({status:'completed',progress:100,summary:'Booking added to Google Calendar.',completed_at:now,updated_at:now,metadata_json:{...meta,life_event_action_id:lifeEventActionId||null,proposedEvent:linkedEvent,calendarExecution:{eventId:data.id||eventId,htmlLink:data.htmlLink||'',reused,executedAt:now}}}).eq('id',params.runId).eq('telegram_id',tg)
  if(governed){
    const {data:completed,error:completeError}=await updateRun.eq('status','running').select('id').maybeSingle()
    if(completeError||!completed)throw Error('booking_calendar_completion_not_recorded')
  }
  const writes:any[]=[
    ...(!governed?[updateRun]:[]),
    supabaseAdmin.from('agent_approvals').update({status:'executed',executed_at:now}).eq('id',approval.id).eq('run_id',params.runId).eq('telegram_id',tg).eq('status','approved'),
    supabaseAdmin.from('life_events').update({metadata_json:nextMeta,updated_at:now}).eq('id',linkedEvent.lifeEventId).eq('telegram_id',tg),
  ]
  if(lifeEventActionId)writes.push(supabaseAdmin.from('life_event_actions').update({status:'completed',updated_at:now,payload_json:{calendarEventId:data.id||eventId,calendarUrl:data.htmlLink||'',completedAt:now}}).eq('id',lifeEventActionId).eq('life_event_id',linkedEvent.lifeEventId).eq('telegram_id',tg))
  const results=await Promise.all(writes)
  const failed=results.find((result:any)=>result?.error)
  if(failed?.error)throw new Error(`booking_calendar_persistence_failed:${failed.error.message}`)
  const { error: activityError } = await supabaseAdmin.from('agent_activity').insert({telegram_id:tg,run_id:params.runId,event_type:'booking_calendar_created',message:'Confirmed booking added to Google Calendar.',metadata_json:{life_event_id:linkedEvent.lifeEventId,life_event_action_id:lifeEventActionId||null,event_id:data.id||eventId,reused}})
  if(activityError)console.error('BOOKING_CALENDAR_ACTIVITY_FAILED:',activityError.message)
  return{runId:params.runId,status:'completed' as const,capability:'calendar' as const,risk:'medium' as const,handledBy:'booking-event-calendar' as const,text:`Done. I blocked your calendar for *${safe(linkedEvent.title,180)}*. Your saved ticket/QR stays attached to the same event.`,eventId:String(data.id||eventId),eventUrl:data.htmlLink||undefined}
}
