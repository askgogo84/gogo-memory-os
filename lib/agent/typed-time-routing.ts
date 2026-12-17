import { tryRunGmailContextCommand, tryRunGmailSendCommand } from './gmail-send'
import { tryStopWatcherFromCommand } from './watch-command'
import { randomUUID } from 'node:crypto'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { fetchPrimaryCalendarEvents, fetchPrimaryCalendarEventsPage } from '@/lib/google-calendar'
import { normalizeTimezone, parseLocalDateTime } from '@/lib/timezone'
import { capabilityPermissionLevel } from './adaptive-autonomy'
import { latestTypedContext, rememberTypedObjects, normalizedObjectTitle, selectedTypedObject, typedOrdinal, typedMutationOwner } from './typed-object-context'
import { calendarAccessForUpdate, governedCalendarSelected, readExactCalendarEvent, stageCalendarUpdate, executeApprovedCalendarUpdate } from './calendar-update'
import { recordDecisionLearning } from './decision-learning'
import { captureExplicitRoutingCorrection } from './decision-feedback'
import { evaluateAgentSentinel } from './sentinel'
import { pendingReminderUpdate, stageReminderUpdate, executeApprovedReminderUpdate } from './reminder-update'
import { guardApprovalFreshness } from './approval-guard'
import type { AgentActor } from './actor'

export function parseTypedTimeRequest(raw:string){
  const text=raw.trim().replace(/^please\s+/i,'')
  // 28 Oct run: "Make a grocery list with milk … and remind me to buy them at 6 pm today" read as
  // "move <object> to 6 pm". Creating something, or asking for a new reminder, is never a time change.
  if(/\bremind\s+me\b/i.test(text)||/^(?:make|change|update)\s+(?:a|an|me|new)\b/i.test(text))return null
  const m=text.match(/^(?:move|reschedule|resched|postpone|push|shift|change|update|make)\s+(.+?)(?:\s+(?:to|for|at)\s+|\s+)(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)(?:\s+(?:instead|today|tomorrow))?[.!?]*$/i)
  if(!m)return null
  const target=m[1].replace(/^the\s+/i,'').replace(/\s+(?:time|to|for|at)$/i,'').trim()
  return {text,target,clock:m[2].trim(),day:/\btomorrow\b/i.test(text)?'tomorrow':/\btoday\b/i.test(text)?'today':null}
}
/** "11:30 am, Sat 24 Oct" in the owner's zone, never a raw ISO string (23 Oct live). A repeating event whose
 * series began in the past is answered with its time only. */
export function readableStart(start:string,timezone:string,repeating=false,now=Date.now()):string{
  if(!start)return 'no time set'
  if(/^\d{4}-\d{2}-\d{2}$/.test(start))return `all day, ${new Intl.DateTimeFormat('en-IN',{timeZone:'UTC',weekday:'short',day:'numeric',month:'short'}).format(new Date(start+'T00:00:00Z'))}`
  const at=new Date(start)
  if(!Number.isFinite(at.getTime()))return start
  const time=new Intl.DateTimeFormat('en-IN',{timeZone:timezone,hour:'numeric',minute:'2-digit',hour12:true}).format(at).replace(/\s?([ap])\.?m\.?/i,(_,m)=>` ${m.toLowerCase()}m`)
  if(repeating&&at.getTime()<now)return `${time} (repeats)`
  const day=new Intl.DateTimeFormat('en-IN',{timeZone:timezone,weekday:'short',day:'numeric',month:'short'}).format(at)
  return `${time}, ${day}`
}

export function movedTime(clock:string,start:string,end:string|undefined,timezone:string,day:string|null){
  const time=clock.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i)
  if(!time||!Number.isFinite(Date.parse(start)))return null
  let h=Number(time[1]);const minute=Number(time[2]||0),ampm=time[3]?.toLowerCase()
  if(minute>59||h>23||(ampm&&(h<1||h>12)))return null
  const zone=normalizeTimezone(timezone),date=new Date(day?Date.now():start)
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'}).formatToParts(date)
  const part=(type:string)=>parts.find(p=>p.type===type)!.value
  let key=`${part('year')}-${part('month')}-${part('day')}`
  if(day==='tomorrow'){const d=new Date(key+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+1);key=d.toISOString().slice(0,10)}
  if(ampm)h=h%12+(ampm==='pm'?12:0)
  else if(h>=1&&h<=12){const oldHour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:zone,hour:'2-digit',hourCycle:'h23'}).format(new Date(start)));h=h%12+(oldHour>=12?12:0)}
  const startIso=parseLocalDateTime({date:key,time:`${String(h).padStart(2,'0')}:${String(minute).padStart(2,'0')}`,timezone:zone}).dueAtUtcISO
  const duration=end?Date.parse(end)-Date.parse(start):30*60000
  if(!Number.isFinite(duration)||duration<=0)return null
  return {startIso,endIso:new Date(Date.parse(startIso)+duration).toISOString()}
}
const response=(text:string,status='paused',domain='other')=>({text,status,handledBy:'typed-object-routing',capability:domain,runId:''})

async function approvalTurn(actor:AgentActor,text:string){
  if(!/^(?:approve|reject)$/i.test(text.trim()))return null
  const {data,error}=await supabaseAdmin.from('agent_approvals').select('id,run_id,title,action_type,risk_level,status,requested_at,execution_payload').eq('telegram_id',String(actor.legacyTelegramId)).eq('status','pending').order('requested_at',{ascending:false}).limit(2)
  if(error)throw new Error('approval_read_failed')
  const pending=data?.[0]
  const planType=pending?.execution_payload?.plan_type
  if(!['calendar_update','reminder_update'].includes(planType))return null
  const label=planType==='calendar_update'?'Calendar event':'reminder'
  if(data.length!==1)return response('More than one approval is pending. Open Gogo Agent and approve the exact update.')
  // Same freshness guard as the WhatsApp bridge and the dashboard: an expired card is closed, never executed.
  const fresh=await guardApprovalFreshness({telegramId:actor.legacyTelegramId,row:pending,surface:'typed'})
  if(fresh.expired)return response(fresh.text,'expired',planType==='calendar_update'?'calendar':'reminders')
  const reject=/^reject$/i.test(text.trim())
  const {data:claimed,error:ce}=await supabaseAdmin.from('agent_approvals').update({status:reject?'rejected':'approved',resolved_at:new Date().toISOString()}).eq('id',pending.id).eq('telegram_id',String(actor.legacyTelegramId)).eq('status','pending').select('id').maybeSingle()
  if(ce||!claimed)return response('That approval has already been handled. Nothing was retried.')
  if(reject){await supabaseAdmin.from('agent_runs').update({status:'paused',summary:'Rejected by you. Nothing was done.'}).eq('id',pending.run_id).eq('telegram_id',String(actor.legacyTelegramId));return response(`Update rejected. The ${label} is unchanged.`,'paused',planType==='calendar_update'?'calendar':'reminders')}
  return planType==='calendar_update'?executeApprovedCalendarUpdate({actor,runId:pending.run_id}):executeApprovedReminderUpdate({actor,runId:pending.run_id})
}

async function stageSecondaryCalendarChange(p:{actor:AgentActor;text:string;surface:string},text:string){
  const [command,rawAccount,...extra]=text.split('|').map(part=>part.trim())
  const account=rawAccount.toLowerCase()
  const {exactCalendarAccount}=await import('./governed-calendar-create')
  const move=/^(?:move|reschedule)\s+(.{1,200}?)\s+to\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)(?:\s+(today|tomorrow))?$/i.exec(command)
  const deletion=/^delete calendar event (.{1,200})$/i.exec(command)
  const calendarReply=(message:string)=>response(message,'paused','calendar')
  if(extra.length||account.length>254||!exactCalendarAccount.test(account)||(!move&&!deletion)){
    return calendarReply('Use “move TITLE to 4 pm tomorrow | ACCOUNT_EMAIL” or “delete calendar event TITLE | ACCOUNT_EMAIL”. Use the exact event title.')
  }
  if(!governedCalendarSelected(p.actor))return calendarReply('This account cannot stage changes on a secondary Calendar.')
  const sentinel=evaluateAgentSentinel({capability:'calendar',mode:'read',risk:'low',irreversible:false,approved:false,instruction:p.text,actionCount:1})
  if(!sentinel.allowed)return calendarReply('This Calendar request was blocked by the execution policy.')
  try{
    const {readCalendarIdentity}=await import('./calendar-update')
    const {fetchPrimaryCalendarEventsPage}=await import('@/lib/google-calendar')
    const access=await calendarAccessForUpdate(p.actor,true,account)
    if(!access.credentialKey||await readCalendarIdentity(access.token,String(p.actor.legacyTelegramId))!==account){
      return calendarReply('I could not verify the connected Calendar account.')
    }
    const now=Date.now()
    const page=await fetchPrimaryCalendarEventsPage(access.token,new Date(now-86400000).toISOString(),new Date(now+31*86400000).toISOString(),'TYPED_CALENDAR_READ_FAILED',100)
    if(page.hasMore)return calendarReply('The Calendar returned more than 100 events in the search window. I cannot confirm a unique match.')
    const title=(value:string)=>value.normalize('NFKC').trim().toLowerCase()
    const target=title((deletion||move)![1])
    const matches=page.events.filter(event=>typeof event.summary==='string'&&title(event.summary)===target)
    if(matches.length!==1)return calendarReply('I need one exact title match on that Calendar between yesterday and 31 days from now.')
    const event=matches[0]
    if(!event.id||!event.etag||!event.start?.dateTime||!event.end?.dateTime){
      return calendarReply('I need a timed Calendar event with a current Google event version.')
    }
    const timezone=normalizeTimezone(page.timezone||access.timezone)
    const times=move?movedTime(move[2].trim(),event.start.dateTime,event.end.dateTime,timezone,move[3]?.toLowerCase()||null):{startIso:event.start.dateTime,endIso:event.end.dateTime}
    if(!times)return calendarReply('Please give a valid new time for that Calendar event.')
    return await stageCalendarUpdate(p.actor,{
      ...(deletion?{operation:'delete' as const}:{}),eventId:event.id,title:event.summary,etag:event.etag,
      oldStart:event.start.dateTime,oldEnd:event.end.dateTime,timezone,secondaryCalendar:account,...times,
    },p.text,p.surface,access.credentialKey)
  }catch{
    return calendarReply('I could not stage an approval. Check that the Calendar is connected and writable, and that the event is owned by that account, has no guests and does not repeat.')
  }
}

export async function tryTypedTimeRouting(p:{actor:AgentActor;text:string;surface:string;messageId?:string|null}){
  const original=p.text
  // A real explicit correction is bound to the previous identified production decision.
  const text=original.replace(/^no[,!]\s*(?:i meant\s+)?/i,'').trim().replace(/^please\s+/i,'')
  if(/^create calendar event\b/i.test(text)&&(/\|/.test(text)||governedCalendarSelected(p.actor))){
    const {parseCalendarCreation}=await import('./governed-calendar-create')
    const request=parseCalendarCreation(text)
    if(!request)return response('Use create calendar event TITLE | YYYY-MM-DDTHH:MMZ | YYYY-MM-DDTHH:MMZ. Provide both UTC times. To use a connected secondary account, append | ACCOUNT_EMAIL.','paused','calendar')
    try{
      const {stageCalendarCreation}=await import('./calendar-update')
      return await stageCalendarCreation(p.actor,request,original,p.surface)
    }catch(error){
      const reason = error instanceof Error ? error.message : ''
      if (reason === 'permission_insufficient') return response('Set Google Calendar to Ask me in Settings → Permissions to prepare this approval.','paused','calendar')
      if (reason === 'calendar_not_connected' || reason === 'calendar_token_unavailable') return response('Reconnect the requested Google Calendar in Settings → Connections, then ask again.','paused','calendar')
      if (reason === 'calendar_approval_source_unverified') return response('I could not verify which Google Calendar would receive the event. In WhatsApp, ask “connect my calendar” and reconnect the intended account before retrying.','paused','calendar')
      const internalReason = ['calendar_owner_unverified','calendar_account_read_failed','calendar_create_payload_invalid','calendar_update_history_unavailable','calendar_update_stage_failed','calendar_update_approval_stage_failed'].includes(reason) ? reason : 'unknown'
      console.warn('CALENDAR_CREATE_APPROVAL_UNAVAILABLE', internalReason)
      return response('I could not stage the Calendar approval. No event was created. Try again shortly.','paused','calendar')
    }
  }
  if(text.includes('|')&&/^(?:move|reschedule|delete calendar event)\b/i.test(text)){
    return stageSecondaryCalendarChange(p,text)
  }
  const request=parseTypedTimeRequest(text)
  const deletion=/^delete calendar event (.{1,200})$/i.exec(text)?.[1]?.trim()
  const deleteTarget=deletion&&governedCalendarSelected(p.actor)?deletion:null
  const read=text.match(/^(?:what time is|when is|when does)\s+(.+?)(?:\s+(?:today|tomorrow))?[?.!]*$/i)
  const selection=/^(?:select|open|show)\s+(?:the\s+)?(?:first|second|third|fourth|fifth|\d+(?:st|nd|rd|th)?)\s+(?:one|event|meeting|reminder)[?.!]*$/i.test(text)
  const approval=/^(?:approve|reject)$/i.test(text)
  const reference=text.match(/^(open|show(?: me)?|read|summari[sz]e|select|move|reschedule|resched|shift|postpone|continue|resume|stop|cancel|restart|send|book|check|do)\s+((?:(?:the|that|this)\s+)?(?:first|second|third|fourth|fifth|\d+(?:st|nd|rd|th)?)\s+one|(?:it|that|this)(?:\s+one)?)[.!?]*$/i)
  if(!request&&!deleteTarget&&!read&&!selection&&!approval&&!reference)return null
  const clarify=async(message:string)=>{
    await recordDecisionLearning({actor:p.actor,text:original,domain:'other',handler:'typed-object-routing',decisionId:p.messageId||randomUUID(),outcome:'clarified',verified:false}).catch(()=>{})
    return response(message)
  }
  try{
    if(approval)return await approvalTurn(p.actor,text)
    const sentinel=evaluateAgentSentinel({capability:'calendar',mode:'read',risk:'low',irreversible:false,approved:false,instruction:original,actionCount:1})
    if(!sentinel.allowed)return response(`Gogo Sentinel blocked this request: ${sentinel.reason}`)
    const correction=await captureExplicitRoutingCorrection(p.actor,original)
    const context=await latestTypedContext(p.actor.legacyTelegramId)
    if(reference&&!request&&!deleteTarget&&!read){
      const action=reference[1].toLowerCase(),selected=selectedTypedObject(context,text)
      // The email specialist binds its own durable search/draft; no null result
      // may escape this boundary into a generic executor or semantic guess.
      if(context?.domain==='email'&&(/^(?:open|show|read|summari[sz]e)$/.test(action)||/^send it[.!?]*$/i.test(text))){
        const owned=/^send/i.test(text)?await tryRunGmailSendCommand({actor:p.actor,text:text.replace(/[.!?]+$/,'')}):await tryRunGmailContextCommand({actor:p.actor,text})
        return owned||await clarify('Please select the Gmail message or draft again. This reference could not be bound to a current email object.')
      }
      // 11 Nov live: "book it" after flight results got "Book what exactly?". After a flight result, a booking reply
      // belongs to the flight-booking handler, which binds it to that result (and asks for approval before anything).
      if(action==='book'&&context?.domain==='travel'){
        // Only when the travel item in context is the latest flight result (not a hotel search or another run).
        const fb=await import('./flight-booking')
        const last=await fb.loadLastFlightResult(p.actor).catch(()=>null)
        // Also when a newer flight search is still running or just failed: the booking handler then says so
        // ("still searching…" / "didn't get live fares") instead of "Book what exactly?". It never books an older one.
        const newer=last&&context.items.some(i=>String(i.id)===String(last.runId))?null:await fb.newerFlightSearchPending(p.actor,last?.startedAt||null).catch(()=>null)
        if((last&&context.items.some(i=>String(i.id)===String(last.runId)))||newer){
          const booking=await fb.tryFlightBooking({actor:p.actor,surface:p.surface as any,text:original})
          if(booking)return booking as any
        }
      }
      if(!context||!selected)return clarify("I'm not sure which one you mean. Tell me its name or pick it from the list again. Nothing has changed.")
      if(/^(?:open|show|show me|read|select)$/.test(action)){
        await rememberTypedObjects(p.actor.legacyTelegramId,context.domain,context.items,selected.id)
        return response(`Got it: ${selected.title}. What would you like to do with it?`,'completed',context.domain)
      }
      if(context.domain==='watchers'&&/^(?:stop|cancel)$/.test(action))return await tryStopWatcherFromCommand({actor:p.actor,text:'stop monitoring that'})
      // 29 Oct live: "Book it" right after a reminder got "The selected object is … (reminders). Please specify the reminders action".
      return clarify(`${reference[1].replace(/^\w/,c=>c.toUpperCase())} what exactly? The last thing we discussed was "${selected.title}" (${context.domain==='reminders'?'a reminder':context.domain==='calendar'?'a calendar event':context.domain}). Tell me what to ${reference[1].toLowerCase()} and I'll do it. Nothing has changed yet.`)
    }
    if(selection){
      if(!context||!['calendar','reminders'].includes(context.domain))return null
      const selected=selectedTypedObject(context,text)
      if(!selected)return response('That result number is not in the current typed selection. Please show the list again.')
      await rememberTypedObjects(p.actor.legacyTelegramId,context.domain,context.items,selected.id)
      return response(`Selected ${context.domain==='calendar'?'Calendar event':'reminder'}: ${selected.title}.`,'completed',context.domain)
    }
    const target=deleteTarget||request?.target||read![1],explicitCalendar=!!deleteTarget||/\b(?:calendar|meeting|event|appointment)\b/i.test(target),explicitReminder=!deleteTarget&&/\breminder\b/i.test(target)
    const referential=!deleteTarget&&(/^(?:(?:the|my)\s+)?(?:it|that|this|selected)(?:\s+(?:one|meeting|event|appointment|reminder))?$/i.test(target)||typedOrdinal(target)!==null)
    const owner=deleteTarget?'calendar':referential?typedMutationOwner(context,target):null
    if(owner&&!['calendar','reminders'].includes(owner))return response(`The selected object belongs to ${owner}. I won't reinterpret it as a Calendar event or reminder. Please name the intended object or use its ${owner} action.`)
    if(owner&&((explicitCalendar&&owner!=='calendar')||(explicitReminder&&owner!=='reminders')))return response('The requested object type conflicts with the active selection. Please select or name the intended object.')
    const selected=referential?selectedTypedObject(context,target):null
    if(referential&&!selected)return clarify('Which Calendar event or reminder do you mean? Please name it or select it from a current list.')
    const literalTitle=(value:string)=>String(value||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim()
    const titles=new Set([normalizedObjectTitle(target),normalizedObjectTitle(target.replace(/^(?:the|my)\s+/i,'').replace(/\s+(?:reminder|event|meeting)$/i,''))])
    const namedMatches=(items:any[],label:(item:any)=>string)=>{
      const exact=items.filter(item=>literalTitle(label(item))===literalTitle(target))
      return exact.length?exact:items.filter(item=>titles.has(normalizedObjectTitle(label(item))))
    }
    let calendar:any=null,reminder:any=null
    let seenEvents:any[]=[],seenReminders:any[]=[]
    let access:Awaited<ReturnType<typeof calendarAccessForUpdate>>|null=null
    if(owner!=='reminders'){
      // Reads used to resolve identity do not authorize a mutation. Permissions are
      // checked again before staging and immediately before provider execution.
      try{access=await calendarAccessForUpdate(p.actor,true)}catch(e:any){if(explicitCalendar||owner==='calendar'||e?.message!=='calendar_not_connected')throw e}
      if(access){
        const timeMin=new Date(Date.now()-86400000).toISOString()
        const timeMax=new Date(Date.now()+31*86400000).toISOString()
        const deletionPage=deleteTarget?await fetchPrimaryCalendarEventsPage(access.token,timeMin,timeMax,'TYPED_CALENDAR_READ_FAILED',100):null
        if(deletionPage?.hasMore)return clarify('I could not check every Calendar result for that title. Nothing has changed. Open Calendar to identify the exact event.')
        const events=selected?[await readExactCalendarEvent(access.token,selected.id)]:deletionPage?.events??await fetchPrimaryCalendarEvents(access.token,timeMin,timeMax,'TYPED_CALENDAR_READ_FAILED')
        seenEvents=events
        let matches=selected?events:deleteTarget?events.filter(e=>literalTitle(e.summary)===literalTitle(target)):namedMatches(events,e=>e.summary)
        // Preserve deterministic current-time selectors without reviving fuzzy
        // mutation routing. More than one matching event still requires a choice.
        const currentClock=target.match(/^(?:my\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s+(?:meeting|event|appointment)$/i)
        if(!deleteTarget&&!matches.length&&currentClock&&Number(currentClock[1])>=1&&Number(currentClock[1])<=12&&Number(currentClock[2]||0)<60){
          const hour=Number(currentClock[1])%12+(currentClock[3].toLowerCase()==='pm'?12:0),minute=Number(currentClock[2]||0)
          matches=events.filter((event:any)=>{
            if(!event.start?.dateTime)return false
            const parts=new Intl.DateTimeFormat('en-GB',{timeZone:normalizeTimezone(access!.timezone),hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(event.start.dateTime))
            return Number(parts.find(p=>p.type==='hour')?.value)===hour&&Number(parts.find(p=>p.type==='minute')?.value)===minute
          })
        }
        if(!deleteTarget&&matches.length>1&&context?.domain==='calendar'&&matches.some(e=>String(e.id)===context.selectedId))matches=matches.filter(e=>String(e.id)===context.selectedId)
        if(matches.length>1)return clarify('Multiple Calendar events have that exact title. Show your calendar and select the intended event.')
        calendar=matches[0]||null
      }
    }
    if(owner!=='calendar'){
      const {data,error}=await supabaseAdmin.from('reminders').select('id,message,remind_at,timezone,sent').eq('telegram_id',p.actor.legacyTelegramId).eq('sent',false).order('remind_at',{ascending:true}).limit(100)
      if(error)throw new Error('typed_reminders_read_failed')
      seenReminders=data||[]
      let matches=selected?(data||[]).filter(r=>String(r.id)===selected.id):namedMatches(data||[],r=>r.message)
      if(matches.length>1&&context?.domain==='reminders'&&matches.some(r=>String(r.id)===context.selectedId))matches=matches.filter(r=>String(r.id)===context.selectedId)
      if(matches.length>1)return clarify('Multiple reminders have that exact title. List your reminders and select the intended one.')
      reminder=matches[0]||null
    }
    if(calendar&&reminder){
      if(context?.selectedId===String(calendar.id)&&context.domain==='calendar')reminder=null
      else if(context?.selectedId===String(reminder.id)&&context.domain==='reminders')calendar=null
      else{
        const exactCalendar=literalTitle(calendar.summary)===literalTitle(target),exactReminder=literalTitle(reminder.message)===literalTitle(target)
        if(!exactCalendar&&!exactReminder&&explicitCalendar&&!explicitReminder)reminder=null
        else if(!exactCalendar&&!exactReminder&&explicitReminder&&!explicitCalendar)calendar=null
        else return clarify('Both a Calendar event and a reminder match that title. Do you mean the Calendar event or the reminder? Name it with the object type; nothing has changed.')
      }
    }
    if(!calendar&&!reminder){
      if(!request&&!deleteTarget)return null
      // 17 Dec live: plain words and the 2-3 closest items (reminders, Calendar events, follow-ups) instead of
      // "could not resolve an exact Calendar event or reminder". Off with GOGO_FOLLOWUP_ITEMS=off (old text).
      const near=await import('./follow-up-items').then(m=>m.closestItemsText(String(p.actor.legacyTelegramId),target,[
        ...seenReminders.map((r:any)=>({title:String(r.message||''),kind:'Reminder' as const})),
        ...seenEvents.filter((e:any)=>typeof e?.summary==='string').map((e:any)=>({title:String(e.summary),kind:'Calendar event' as const})),
      ]),()=>null).catch(()=>null)
      return clarify(near||'I could not resolve an exact Calendar event or reminder. Please name or select the intended object; nothing has changed.')
    }
    const domain=calendar?'calendar':'reminders',object=calendar?{id:String(calendar.id),title:String(calendar.summary)}:{id:String(reminder.id),title:String(reminder.message)}
    await rememberTypedObjects(p.actor.legacyTelegramId,domain,[object])
    if(read){
      const start=calendar?.start?.dateTime||calendar?.start?.date||reminder.remind_at
      await recordDecisionLearning({actor:p.actor,text:original,domain,handler:calendar?'calendar-named-read':'reminder-query',decisionId:p.messageId||randomUUID(),outcome:'verified_success',verified:true,objectKind:calendar?'calendar_event':'reminder',objectRef:object.id,readEvidence:{verified:true,source:calendar?'google_calendar':'canonical_reminders',kind:'read',objectKind:calendar?'calendar_event':'reminder',objectRef:object.id}}).catch(()=>{})
      return response(`${object.title}: ${readableStart(start,normalizeTimezone(calendar?access?.timezone:reminder?.timezone),!!calendar?.recurrence||!!calendar?.recurringEventId)}`,'completed',domain)
    }
    const timezone=normalizeTimezone(calendar?access!.timezone:reminder.timezone)
    if(calendar&&(!calendar.start?.dateTime||!calendar.end?.dateTime))return clarify('All-day events need an explicit date and duration before they can become timed events. Nothing has changed.')
    if(deleteTarget){
      if(!calendar.etag)return response('Google did not return the event version. I cannot stage this deletion.')
      return await stageCalendarUpdate(p.actor,{operation:'delete',eventId:object.id,title:object.title,oldStart:calendar.start.dateTime,oldEnd:calendar.end.dateTime,
        startIso:calendar.start.dateTime,endIso:calendar.end.dateTime,etag:calendar.etag,timezone},original,p.surface)
    }
    const times=movedTime(request!.clock,calendar?.start?.dateTime||reminder?.remind_at,calendar?.end?.dateTime,timezone,request!.day)
    if(!times)return response('Please give a valid time for the selected object. All-day events need an explicit date and duration.')
    let result:any
    if(calendar){
      if(!calendar.etag)return response('Google did not return the event version. I cannot safely stage this update.')
      result=await stageCalendarUpdate(p.actor,{eventId:object.id,title:object.title,oldStart:calendar.start.dateTime,oldEnd:calendar.end.dateTime,startIso:times.startIso,endIso:times.endIso,etag:calendar.etag,timezone},original,p.surface)
    }else{
      const level=await capabilityPermissionLevel(p.actor.legacyTelegramId,'reminders')
      if(level!=='auto'&&level!=='ask')return response('Your reminder permission does not allow changes. No reminder was moved.','paused','reminders')
      const prior=await pendingReminderUpdate(p.actor,object.id);if(prior)return prior
      if(level==='ask')result=await stageReminderUpdate(p.actor,{reminderId:object.id,title:object.title,oldTime:reminder.remind_at,newTime:times.startIso,timezone},original,p.surface)
      else{
      const {data,error}=await supabaseAdmin.from('reminders').update({remind_at:times.startIso}).eq('telegram_id',p.actor.legacyTelegramId).eq('id',reminder.id).eq('remind_at',reminder.remind_at).eq('sent',false).select('id,remind_at').maybeSingle()
      if(error||!data||Date.parse(data.remind_at)!==Date.parse(times.startIso))return response('The reminder changed or its update could not be verified. Nothing will be retried automatically.')
      await recordDecisionLearning({actor:p.actor,text:original,domain:'reminders',handler:'reminder-update',decisionId:p.messageId||randomUUID(),outcome:'verified_success',verified:true,objectKind:'reminder',objectRef:object.id,readEvidence:{verified:true,source:'canonical_reminders',kind:'canonical_state',objectKind:'reminder',objectRef:object.id}}).catch(()=>{})
      result=response(`Reminder updated: ${object.title}. New time: ${new Intl.DateTimeFormat('en-IN',{timeZone:timezone,dateStyle:'medium',timeStyle:'short'}).format(new Date(times.startIso))}.`,'completed','reminders')
      }
    }
    if(correction&&['waiting_approval','completed'].includes(result.status)&&correction.handler!==(calendar?'calendar-update':'reminder-update')){
      await recordDecisionLearning({actor:p.actor,text:correction.text,domain:correction.domain,handler:correction.handler,decisionId:correction.decisionId,outcome:'corrected',firstRouteCorrect:false,correction:'explicit correction resolved by typed object'}).catch(()=>{})
      await recordDecisionLearning({actor:p.actor,text:correction.text,domain:correction.domain,handler:calendar?'calendar-update':'reminder-update',decisionId:correction.decisionId,outcome:'replacement',correction:'typed replacement selected; not provider completion'}).catch(()=>{})
    }
    return result
  }catch{return response('I could not safely resolve or verify that typed action. Nothing will be retried automatically. Please check the provider or select the object again.')}
}
