import { supabaseAdmin } from '@/lib/supabase-admin'
import { refreshAccessToken, updateCalendarEvent, fetchPrimaryCalendarAccount, fetchPrimaryCalendarEventResponse } from '@/lib/google-calendar'
import { buildApprovalBinding, assertApprovalBinding } from './approval-binding'
import { capabilityPermissionLevel } from './adaptive-autonomy'
import { recordDecisionLearning } from './decision-learning'
import { rememberTypedObjects } from './typed-object-context'
import { evaluateAgentExecutionPolicy } from './policy'
import { evaluateAgentSentinel } from './sentinel'
import type { AgentActor } from './actor'
import {createHash} from 'node:crypto'
import {calendarCreateReadbackMatches,calendarCreateWireBody,exactCalendarAccount} from './governed-calendar-create'
import {googleRequestShape,PRIMARY_CALENDAR_EVENTS,PRIMARY_CALENDAR_IDENTITY} from './governed-connector-shapes'
import {decryptGoogleToken} from '@/lib/security/google-token-crypto'
import {exactSessionOwnerId} from '@/lib/dashboard/owner-identity'
import {bindGovernedForegroundOwner, currentGovernedForeground, currentGovernedRun, withGovernedForeground} from './governed-run-context'

type CalendarDraft={eventId:string;title:string;startIso:string;endIso:string;timezone:string;secondaryCalendar?:string;calendarAccount?:string;calendarCredentialKey?:string;governanceVersion?:'calendar-move-v1'|'calendar-move-v2'|'calendar-create-v1'}
export type CalendarUpdate=CalendarDraft&{operation?:'delete'|'create';oldStart?:string;oldEnd?:string;etag?:string}
const reply=(text:string,status:string,runId='')=>({text,status,runId,handledBy:'calendar-update',capability:'calendar' as const,risk:'medium' as const})
const binding=(runId:string,draft:CalendarUpdate)=>({missionId:runId,stepId:'update',capability:'calendar',actionType:'calendar_change',target:`google_calendar:primary:${draft.eventId}`,payload:draft})
export function governedCalendarSelected(actor:AgentActor){const env=(globalThis as any).process?.env||{};return env.GOGO_HACHI_ENFORCEMENT==='1'&&String(env.GOGO_HACHI_PERSONAL_OWNERS||'').split(',').map((v:string)=>v.trim()).includes(String(actor.legacyTelegramId))}
function exactCalendarOwnerQuery(owner:string, actorId:string){
  return supabaseAdmin.from('users')
    .select('id,telegram_id::text,access_status,google_calendar_connected,google_refresh_token,timezone')
    .eq('telegram_id',owner).eq('id',actorId).maybeSingle()
}
function exactCalendarOwnerMatches(data:unknown, owner:string, actorId:string){
  if (!data || typeof data !== 'object') return false
  return 'id' in data && data.id===actorId && 'telegram_id' in data &&
    typeof data.telegram_id==='string' && exactSessionOwnerId(data.telegram_id)===owner &&
    'access_status' in data && data.access_status==='active'
}
export async function calendarAccessForUpdate(actor:AgentActor,readOnly=false,secondaryCalendar?:string,exactPrimaryCreate=false){
  const level=await capabilityPermissionLevel(actor.legacyTelegramId,'calendar')
  if(level==='off'||(!readOnly&&(level==='read'||level==='draft')))throw new Error('permission_insufficient')
  const governed=governedCalendarSelected(actor)
  const exact=governed||exactPrimaryCreate
  const owner=actor.legacyTelegramId
  const ownerId=exact?exactSessionOwnerId(owner):null
  if(exact&&(!actor.userId||!ownerId))throw new Error('calendar_owner_unverified')
  if(governed&&ownerId&&currentGovernedForeground())bindGovernedForegroundOwner(ownerId,true)
  const query=supabaseAdmin.from('users')
  const {data,error}=await (ownerId
    ? exactCalendarOwnerQuery(ownerId,actor.userId)
    : query.select('google_calendar_connected,google_refresh_token,timezone').eq('telegram_id',owner).maybeSingle())
  if(error)throw new Error('calendar_account_read_failed')
  if(ownerId&&!exactCalendarOwnerMatches(data,ownerId,actor.userId)){
    throw new Error('calendar_owner_unverified')
  }
  let refreshToken=data?.google_calendar_connected ? data.google_refresh_token : null
  if(secondaryCalendar){
    if(!governed||!ownerId)throw Error('calendar_owner_unverified')
    const extra=await supabaseAdmin.from('google_calendar_accounts').select('email,refresh_token').eq('telegram_id',ownerId).eq('email',secondaryCalendar).maybeSingle()
    if(extra.error||extra.data?.email!==secondaryCalendar)throw Error('calendar_not_connected')
    refreshToken=extra.data.refresh_token
  }
  if(!refreshToken)throw new Error('calendar_not_connected')
  const credential=exact?decryptGoogleToken(refreshToken):null
  if(exact&&!credential)throw Error('calendar_token_unavailable')
  const credentialKey=credential?createHash('sha256').update(credential).digest('hex'):null
  const token=await refreshAccessToken(refreshToken)
  if(!token)throw new Error('calendar_token_unavailable')
  return {token,timezone:String(data.timezone||'Asia/Kolkata'),level,credentialKey}
}
export async function readCalendarIdentity(token:string,owner:string) {
  const { governedGoogleFetch } = await import('./governed-google-read')
  const response=await governedGoogleFetch('google.calendar.read',PRIMARY_CALENDAR_IDENTITY,{
    headers:{Authorization:'Bearer '+token},cache:'no-store',
  },owner)
  if(!response.ok)return null
  const id=(await response.json())?.id
  return typeof id==='string'&&id.length<=254&&exactCalendarAccount.test(id)?id.toLowerCase():null
}
export async function readExactCalendarEvent(token:string,eventId:string){
  const r=await fetchPrimaryCalendarEventResponse(token,eventId)
  if(!r.ok)throw new Error('calendar_event_unavailable')
  const event=await r.json()
  if(event.id!==eventId||event.status==='cancelled')throw new Error('calendar_event_identity_mismatch')
  return event
}
function isDeletablePrimaryEvent(event:any):boolean{
  return event?.organizer?.self===true&&!event.attendeesOmitted&&
    (event.attendees===undefined||Array.isArray(event.attendees)&&event.attendees.length===0)&&
    !event.recurringEventId&&(!event.recurrence||Array.isArray(event.recurrence)&&event.recurrence.length===0)&&
    (!event.eventType||event.eventType==='default')
}
export async function stageCalendarCreation(actor:AgentActor,input:{title:string;startIso:string;endIso:string;secondaryCalendar?:string},text:string,surface:string){
  const eventId='g0g0'+createHash('sha256').update(JSON.stringify([String(actor.legacyTelegramId),input.title,input.startIso,input.endIso,input.secondaryCalendar||'primary'])).digest('hex').slice(0,32)
  return stageCalendarUpdate(actor,{operation:'create',eventId,...input,timezone:'UTC'},text,surface)
}
export async function stageCalendarUpdate(actor:AgentActor,draft:CalendarUpdate,text:string,surface:string,sourceCredentialKey?:string){
  const sentinel=evaluateAgentSentinel({capability:'calendar',mode:'execute',risk:'medium',irreversible:true,approved:false,instruction:text,actionCount:1})
  if(!sentinel.allowed&&sentinel.reason!=='approval_missing')throw new Error(`sentinel_${sentinel.reason}`)
  const deleting=draft.operation==='delete',creating=draft.operation==='create',verb=creating?'Create':deleting?'Delete':'Move'
  const governed=governedCalendarSelected(actor)
  if((deleting||draft.secondaryCalendar)&&!governed)throw Error('calendar_fresh_exact_approval_required')
  const access=await calendarAccessForUpdate(actor,false,draft.secondaryCalendar,creating)
  if(governed!==governedCalendarSelected(actor))throw Error('calendar_fresh_exact_approval_required')
  if(governed||creating){
    if(draft.secondaryCalendar&&!creating&&(!sourceCredentialKey||access.credentialKey!==sourceCredentialKey))throw Error('calendar_approval_source_unverified')
    const account=creating||draft.secondaryCalendar?await readCalendarIdentity(access.token,String(actor.legacyTelegramId)):(await fetchPrimaryCalendarAccount(access.token))?.trim().toLowerCase()
    if(!account||!access.credentialKey||draft.secondaryCalendar&&draft.secondaryCalendar!==account)throw Error('calendar_approval_source_unverified')
    if(draft.operation==='create'){
      if(!googleRequestShape('google.calendar.create',PRIMARY_CALENDAR_EVENTS,{method:'POST',headers:{Authorization:'Bearer validation'},body:JSON.stringify(calendarCreateWireBody('00000000-0000-4000-8000-000000000000',draft))}))throw Error('calendar_create_payload_invalid')
    }else{
      const current=await readExactCalendarEvent(access.token,draft.eventId)
      if(current.etag!==draft.etag||current.summary!==draft.title||current.start?.dateTime!==draft.oldStart||current.end?.dateTime!==draft.oldEnd||(deleting||draft.secondaryCalendar)&&!isDeletablePrimaryEvent(current))throw Error('calendar_approval_source_unverified')
    }
    draft={...draft,calendarAccount:account,calendarCredentialKey:access.credentialKey,governanceVersion:governed?'calendar-move-v2':'calendar-create-v1'}
  }
  const candidates=supabaseAdmin.from('agent_runs').select('id,status,metadata_json').eq('telegram_id',String(actor.legacyTelegramId)).eq('type','calendar_update').in('status',['running','outcome_unknown','waiting_approval','queued']).eq('metadata_json->draft->>eventId',draft.eventId)
  const accountFilter='metadata_json->draft->>secondaryCalendar'
  const scoped=draft.secondaryCalendar?candidates.eq(accountFilter,draft.secondaryCalendar):candidates.is(accountFilter,null)
  const {data:prior,error:priorError}=await scoped.order('started_at',{ascending:false}).limit(1).maybeSingle()
  if(priorError)throw new Error('calendar_update_history_unavailable')
  if(prior){
    const previous=prior.metadata_json?.draft
    const superseded=!!draft.governanceVersion&&['waiting_approval','queued'].includes(prior.status)&&
      (previous?.governanceVersion!==draft.governanceVersion||previous.calendarCredentialKey!==draft.calendarCredentialKey)
    if(!superseded)return reply('This event already has a pending or unresolved Calendar update. Review that action before requesting another; I will not retry an unknown outcome.',prior.status,prior.id)
    const tg=String(actor.legacyTelegramId)
    const {data:paused,error:pauseError}=await supabaseAdmin.from('agent_runs').update({
      status:'paused',summary:'The Calendar credential or approval format has changed. A fresh approval is required.',updated_at:new Date().toISOString(),
    }).eq('id',prior.id).eq('telegram_id',tg).eq('status',prior.status).select('id').maybeSingle()
    if(pauseError||!paused)throw Error('calendar_update_history_unavailable')
    const {error:expireError}=await supabaseAdmin.from('agent_approvals').update({status:'expired'})
      .eq('run_id',prior.id).eq('telegram_id',tg).eq('action_type','calendar_change').in('status',['pending','approved'])
    if(expireError)throw Error('calendar_update_history_unavailable')
  }
  const now=new Date().toISOString()
  const {data:run,error}=await supabaseAdmin.from('agent_runs').insert({telegram_id:String(actor.legacyTelegramId),type:'calendar_update',capability:'calendar',status:'waiting_approval',title:`${verb} ${draft.title}`.slice(0,160),summary:'Waiting for approval before updating Google Calendar.',progress:25,source:surface,started_at:now,updated_at:now,metadata_json:{plan_type:'calendar_update',draft,learning_text:text}}).select('id').single()
  if(error||!run?.id)throw new Error('calendar_update_stage_failed')
  const when=deleting?null:new Intl.DateTimeFormat('en-IN',{timeZone:draft.timezone,dateStyle:'medium',timeStyle:'short'}).format(new Date(draft.startIso))
  const {data:approval,error:ae}=await supabaseAdmin.from('agent_approvals').insert({telegram_id:String(actor.legacyTelegramId),run_id:run.id,action_type:'calendar_change',title:`${verb} ${draft.title}`.slice(0,160),description:creating?'Create the exact timed Calendar event after approval.':deleting?'Delete the exact selected Calendar event after approval.':'Update the exact selected Calendar event after approval.',payload_preview:[...(draft.calendarAccount?[{label:'Calendar',value:draft.calendarAccount}]:[]),...(draft.calendarAccount&&draft.operation!=='create'?[{label:'Previous start',value:draft.oldStart},{label:'Previous end',value:draft.oldEnd}]:[]),{label:'Event',value:draft.title},...(when?[{label:'New time',value:when},...(draft.calendarAccount?[{label:'New end',value:draft.endIso}]:[])]:[]),{label:'Timezone',value:draft.timezone}],execution_payload:{plan_type:'calendar_update'},risk_level:'medium',status:'pending',...buildApprovalBinding(binding(run.id,draft))}).select('id').single()
  if(ae||!approval?.id){
    await supabaseAdmin.from('agent_runs').update({status:'paused',summary:'Approval could not be staged; no provider mutation attempted.'}).eq('id',run.id).eq('telegram_id',String(actor.legacyTelegramId))
    throw new Error('calendar_update_approval_stage_failed')
  }
  await recordDecisionLearning({actor,text,domain:'calendar',handler:'calendar-update',decisionId:run.id,outcome:'blocked',verified:false,objectKind:'calendar_event',objectRef:draft.eventId}).catch(()=>{})
  if(creating)return {...reply('Ready to create “'+draft.title+'”.\nCalendar: '+draft.calendarAccount+'\nTime: '+draft.startIso+' – '+draft.endIso+'\nReply APPROVE or REJECT.','waiting_approval',run.id),approvalId:approval.id,approvalRequired:true}
  if(deleting)return {...reply(`Ready to delete “${draft.title}”.
Calendar: ${draft.calendarAccount}
Time: ${draft.oldStart} – ${draft.oldEnd}
Reply APPROVE to delete this event or REJECT to leave it unchanged.`,'waiting_approval',run.id),approvalId:approval.id,approvalRequired:true}
  return {...reply(`Ready to move “${draft.title}” to ${when} (${draft.timezone}).${draft.calendarAccount?`\nCalendar: ${draft.calendarAccount}\nOld: ${draft.oldStart} – ${draft.oldEnd}\nNew: ${draft.startIso} – ${draft.endIso}`:''}\nNothing has changed. Reply APPROVE to move it or REJECT to leave it unchanged.`,'waiting_approval',run.id),approvalId:approval.id,approvalRequired:true}
}
export async function executeApprovedCalendarUpdate({actor,runId}:{actor:AgentActor;runId:string}){
  const tg=String(actor.legacyTelegramId),governed=governedCalendarSelected(actor)
  if(governed){
    if(currentGovernedForeground())bindGovernedForegroundOwner(tg,true)
    else if(!currentGovernedRun())return withGovernedForeground(async()=>{bindGovernedForegroundOwner(tg,true);return executeApprovedCalendarUpdate({actor,runId})})
  }
  const [{data:run,error},{data:approval,error:ae}]=await Promise.all([
    supabaseAdmin.from('agent_runs').select('id,status,metadata_json').eq('telegram_id',tg).eq('id',runId).maybeSingle(),
    supabaseAdmin.from('agent_approvals').select('id,status,action_hash,policy_version').eq('telegram_id',tg).eq('run_id',runId).order('requested_at',{ascending:false}).limit(1).maybeSingle(),
  ])
  if(error||ae||!run||!approval||approval.status!=='approved')throw new Error('approval_required')
  if(!['queued','waiting_approval'].includes(run.status))throw new Error('agent_run_already_claimed')
  const draft:CalendarUpdate=run.metadata_json?.draft
  if(run.metadata_json?.plan_type!=='calendar_update'||!draft?.eventId||draft.operation!=='create'&&!draft.etag)throw new Error('calendar_update_payload_invalid')
  const deleting=draft.operation==='delete',creating=draft.operation==='create'
  const exactPrimaryCreate=creating&&!governed
  if(governed
    ? draft.governanceVersion!=='calendar-move-v2'||!draft.calendarAccount||!draft.calendarCredentialKey
    : !!currentGovernedRun()||currentGovernedForeground()?.governanceRequired||
      (exactPrimaryCreate
        ? draft.governanceVersion!=='calendar-create-v1'||!draft.calendarAccount||!draft.calendarCredentialKey
        : !!draft.governanceVersion)) throw Error('calendar_fresh_exact_approval_required')
  if(deleting&&!governed)throw Error('calendar_fresh_exact_approval_required')
  assertApprovalBinding(binding(runId,draft),approval)
  if(draft.secondaryCalendar&&(!governed||draft.secondaryCalendar!==draft.calendarAccount))throw Error('calendar_approval_source_unverified')
  const {token,level,credentialKey}=await calendarAccessForUpdate(actor,false,draft.secondaryCalendar,exactPrimaryCreate)
  if((governed||exactPrimaryCreate)&&(credentialKey!==draft.calendarCredentialKey||(creating||draft.secondaryCalendar?await readCalendarIdentity(token,tg):(await fetchPrimaryCalendarAccount(token))?.trim().toLowerCase())!==draft.calendarAccount))throw Error('calendar_approved_account_changed')
  const policy=evaluateAgentExecutionPolicy({capability:'calendar',permissionLevel:level,mode:'execute',risk:'medium',irreversible:true,approvalStatus:'approved'})
  if(!policy.allowed)throw new Error(`policy_${policy.reason}`)
  const sentinel=evaluateAgentSentinel({capability:'calendar',mode:'execute',risk:'medium',irreversible:true,approved:true,instruction:String(run.metadata_json.learning_text||''),actionCount:1})
  if(!sentinel.allowed)throw new Error(`sentinel_${sentinel.reason}`)
  const current=creating?null:await readExactCalendarEvent(token,draft.eventId)
  if(current&&(current.etag!==draft.etag||current.start?.dateTime!==draft.oldStart||current.end?.dateTime!==draft.oldEnd||((deleting||draft.secondaryCalendar)&&!isDeletablePrimaryEvent(current)))){
    await supabaseAdmin.from('agent_runs').update({status:'paused',summary:'Event changed after preview; new approval required.'}).eq('id',runId).eq('telegram_id',tg)
    await supabaseAdmin.from('agent_approvals').update({status:'expired'}).eq('id',approval.id).eq('telegram_id',tg)
    return reply('The Calendar event changed after the preview. Nothing was changed; ask again to review and approve its current details.','paused',runId)
  }
  const {data:claim,error:ce}=await supabaseAdmin.from('agent_runs').update({status:'running',updated_at:new Date().toISOString()}).eq('id',runId).eq('telegram_id',tg).in('status',['queued','waiting_approval']).select('id').maybeSingle()
  if(ce||!claim)throw new Error('agent_run_already_claimed')
  let verified=false,rejected=false,denied=false,patchAccepted=false
  try{
    let approvedFetch:typeof fetch|undefined
    if(governed||exactPrimaryCreate){
      const {governedApprovedCalendarMoveFetch,governedApprovedCalendarDeleteFetch,governedApprovedCalendarCreateFetch}=await import('./governed-google-read')
      const {isApprovalExpired}=await import('./approval-ttl')
      const expectedUrl='https://www.googleapis.com/calendar/v3/calendars/primary/events/'+encodeURIComponent(draft.eventId)
      const expectedBody=JSON.stringify({start:{dateTime:draft.startIso,timeZone:draft.timezone},end:{dateTime:draft.endIso,timeZone:draft.timezone}})
      const authorize=async()=>{
        const [fresh,grant]=await Promise.all([
          supabaseAdmin.from('agent_runs').select('id,status,error,metadata_json').eq('id',runId).eq('telegram_id',tg).maybeSingle(),
          supabaseAdmin.from('agent_approvals').select('id,status,action_hash,policy_version,requested_at,execution_payload').eq('id',approval.id).eq('telegram_id',tg).eq('run_id',runId).maybeSingle()
        ])
        if(fresh.error||grant.error||fresh.data?.status!=='running'||fresh.data.error==='user_cancelled'||fresh.data.metadata_json?.plan_type!=='calendar_update'||grant.data?.status!=='approved'||grant.data.action_hash!==approval.action_hash||isApprovalExpired(grant.data))return false
        try{
          assertApprovalBinding(binding(runId,fresh.data.metadata_json.draft),grant.data)
          const nowLevel=await capabilityPermissionLevel(actor.legacyTelegramId,'calendar')
          if(!['ask','auto'].includes(nowLevel)||governedCalendarSelected(actor)!==governed)return false
          if(governed)return true
          const {data,error}=await exactCalendarOwnerQuery(tg,actor.userId)
          if(error||!exactCalendarOwnerMatches(data,tg,actor.userId)||data?.google_calendar_connected!==true)return false
          const credential=decryptGoogleToken(data.google_refresh_token)
          return !!credential&&createHash('sha256').update(credential).digest('hex')===credentialKey
        }catch{return false}
      }
      if(creating){
        if(!credentialKey)throw Error('calendar_create_credential_invalid')
        const expected=calendarCreateWireBody(runId,draft),wire=JSON.stringify(expected)
        const init:RequestInit={
          method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:wire,cache:'no-store',
          redirect:'error',signal:AbortSignal.timeout(15_000),
        }
        if(exactPrimaryCreate&&(!googleRequestShape('google.calendar.create',PRIMARY_CALENDAR_EVENTS,init)||!await authorize())){
          throw Error('calendar_exact_approval_unavailable')
        }
        const receipt=governed
          ? await governedApprovedCalendarCreateFetch(PRIMARY_CALENDAR_EVENTS,init,tg,{actorId:actor.userId,credentialKey,expectedUrl:PRIMARY_CALENDAR_EVENTS,expectedBody:wire,secondaryCalendar:draft.secondaryCalendar,authorize})
          : await fetch(PRIMARY_CALENDAR_EVENTS,init)
        patchAccepted=receipt.ok
        rejected=[400,401,403,404,412,422,429].includes(receipt.status)
        if(!rejected){
          const readback=await fetchPrimaryCalendarEventResponse(token,draft.eventId)
          verified=readback.ok&&calendarCreateReadbackMatches(await readback.json(),expected)
        }
      }else if(deleting){
        if(!credentialKey||!draft.etag)throw Error('calendar_delete_credential_invalid')
        const deleteUrl=expectedUrl+'?sendUpdates=none'
        const receipt=await governedApprovedCalendarDeleteFetch(deleteUrl,{
          method:'DELETE',headers:{Authorization:`Bearer ${token}`,'If-Match':draft.etag},cache:'no-store',
        },tg,{actorId:actor.userId,credentialKey,expectedUrl:deleteUrl,expectedEtag:draft.etag,secondaryCalendar:draft.secondaryCalendar,authorize})
        patchAccepted=receipt.status===204
        rejected=!patchAccepted&&[400,401,403,409,412,422,429].includes(receipt.status)
        if(patchAccepted){
          const readback=await fetchPrimaryCalendarEventResponse(token,draft.eventId)
          const removed=readback.ok?await readback.json():null
          verified=readback.status===404||readback.status===410||removed?.id===draft.eventId&&removed.status==='cancelled'
        }
      }else{
        approvedFetch=(async(input,init)=>{
          if(typeof input!=='string'||!init||!credentialKey||!draft.etag)throw Error('calendar_move_shape_invalid')
          const receipt=await governedApprovedCalendarMoveFetch(input,init,tg,{actorId:actor.userId,credentialKey,expectedUrl,expectedBody,expectedEtag:draft.etag,secondaryCalendar:draft.secondaryCalendar,authorize})
          patchAccepted=receipt.ok
          return receipt
        }) as typeof fetch
      }
    }
    if(!deleting&&!creating){
      const result=await updateCalendarEvent(token,draft.eventId,{startTime:draft.startIso,endTime:draft.endIso,ifMatch:draft.etag,timezone:draft.timezone},approvedFetch)
      verified=result.ok&&result.verification==='verified';rejected=result.verification==='rejected'
    }
  }catch(e){
    const reason=String((e as Error)?.message||'')
    denied=!patchAccepted&&(reason==='calendar_exact_approval_unavailable'||
      governed&&/^governed_model_(?:not_authorized|authorization_revoked|authorization_unavailable|reservation_unavailable|unavailable|breach|deadline|duplicate|steps|cost|tokens|unresolved|policy_unavailable|price_unavailable|connector_scope_mismatch|connector_identity_mismatch|exact_calendar_approval_required|unreviewed_connector_shape)$/.test(reason))
    rejected=denied
  }
  const now=new Date().toISOString(),status=verified?'completed':rejected?'failed':'outcome_unknown'
  // A claimed request stays non-retriable even if these bookkeeping writes fail.
  await supabaseAdmin.from('agent_runs').update({status,completed_at:verified||rejected?now:null,updated_at:now,summary:verified?'Calendar update verified by exact provider read-back.':rejected?'Google rejected the update; a new request requires a fresh approval.':'Calendar update outcome unknown; do not retry.'}).eq('id',runId).eq('telegram_id',tg)
  await supabaseAdmin.from('agent_approvals').update({status:rejected?'failed':'executed',executed_at:now}).eq('id',approval.id).eq('telegram_id',tg)
  await recordDecisionLearning({actor,text:String(run.metadata_json.learning_text||''),domain:'calendar',handler:'calendar-update',decisionId:runId,objectKind:'calendar_event',objectRef:draft.eventId,outcome:verified?'verified_success':rejected?'failed':'unknown',verified,executionEvidence:{source:'google_calendar',kind:'provider_readback',objectRef:draft.eventId,providerRef:draft.eventId,verified}}).catch(()=>{})
  if(denied)return reply('The Calendar approval, account, permission or execution budget could not be verified before dispatch. Nothing was changed.','failed',runId)
  if(rejected)return reply('Google rejected this Calendar update. It was not applied and will not be retried automatically. Ask again to review the current event and give a fresh approval.','failed',runId)
  if(!verified)return reply('The Calendar update was attempted, but I could not verify the resulting event state from Google. Its outcome is unknown. I will not retry automatically. Check Google Calendar before any further change.','outcome_unknown',runId)
  if(deleting)return reply(`Deleted “${draft.title}” and verified removal with Google Calendar.`,'completed',runId)
  if(!draft.secondaryCalendar)await rememberTypedObjects(actor.legacyTelegramId,'calendar',[{id:draft.eventId,title:draft.title}]).catch(()=>{})
  if(creating)return reply('Created “'+draft.title+'” and verified the exact start and end with Google Calendar.','completed',runId)
  return reply(`Moved “${draft.title}” and verified the exact event and time with Google Calendar. New time: ${new Intl.DateTimeFormat('en-IN',{timeZone:draft.timezone,dateStyle:'medium',timeStyle:'short'}).format(new Date(draft.startIso))} (${draft.timezone}).`,'completed',runId)
}
