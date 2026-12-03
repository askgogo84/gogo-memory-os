// AskGogo Feature Intent Router
// Existing deterministic routing remains byte-for-byte in feature-intents-legacy.
// Muse-style Agent handling runs ONLY when legacy routing declines the turn.

import { routeFeatureIntent as routeLegacyFeatureIntent } from '@/lib/feature-intents-legacy'
import { isConnectMailAsk } from './email/connect-phrases'
import { isPlainInfoQuestion } from '@/lib/agent/plain-question'
import { tryFoodComparison } from '@/lib/agent/food-comparison'
import { isFoodComparisonRequest } from '@/lib/agent/food-comparison-intent'
import { tryRunWhatsAppAgent } from '@/lib/agent/whatsapp-bridge'
import { dispatchThroughSameBrain } from '@/lib/agent/same-brain'
import { isEventCredentialRetrieval, retrieveEventCredential, upcomingEventDetails } from '@/lib/agent/booking-closure'
import { queueBookingClosure } from '@/lib/agent/booking-queue'
import { buildGmailConnectUrl } from '@/lib/google-gmail'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { isBookingOrEventLinkText } from '@/lib/services/whatsapp-preview-routing'
import { sendWhatsAppMediaMessage } from '@/lib/channels/whatsapp'
import { addToListDetailed, formatAddResult, formatList, getList, normalizeListName } from '@/lib/lists'
import { normalizeNaturalReminderSave, parseNumberedChecklist, saveNaturalReminder, isReminderReadQuery as isNaturalReminderRead } from '@/lib/bot/handlers/natural-command-routing'
import { normalizeUserInputForRouting } from '@/lib/bot/input-normalizer'
import { clearFollowupState, getLatestFollowupState, isStrictlyFreshFollowupState, saveFollowupState } from '@/lib/bot/handlers/followup-state'
import { isActiveListShow, parseActiveListAdd, parseExplicitListShow } from '@/lib/bot/handlers/list-conversation-context'
import { parseCalendarCreate, getCalendarTokens, createCalendarConflictEvent } from '@/lib/bot/handlers/calendar-actions'
import { resolvePendingCalendar, looksLikeNewCommand } from '@/lib/bot/pending-followup'
import { fetchPrimaryCalendarEvents } from '@/lib/google-calendar'
import type { JevShadowResult } from '@/lib/typesafe/jev-shadow'
import { mayClaim } from '@/lib/agent/semantic-gate'
import { getAllCalendarAccountAccess, getAccessTokenForCalendarAccount, pickCalendarAccountFromText, mergeAccountEvents, findConflictingEvent, describeConflict } from '@/lib/services/google-calendar-accounts'
import { RESERVED_SHOW_NAMES } from '@/lib/data/reserved-names'
import type { ResolvedUser } from '@/lib/bot/resolve-user'
import { isGmailReplyCommand, tryRunGmailSendCommand } from '@/lib/agent/gmail-send'
import { capabilityIsOff, parseAutonomyCommand, tryRunAdaptiveAutonomyCommand } from '@/lib/agent/adaptive-autonomy'
import { isAdaptiveTrustQuery, tryRunAdaptiveTrustCommand } from '@/lib/agent/adaptive-trust'

import { isDriveWriteRequest, DRIVE_WRITE_REPLY } from '@/lib/bot/drive-write-request'
import { isCommodityAlertRequest, COMMODITY_ALERT_REPLY } from '@/lib/bot/commodity-alert'

// Request timing (see app/api/dashboard/chat/route.ts): steps >= TIMING_THRESHOLD_MS (120) log one TIMING line.
function startTrace(surface: string) {
  const threshold = Number((typeof process !== 'undefined' && process.env?.TIMING_THRESHOLD_MS) || 120)
  const started = Date.now(); let last = started
  return { mark(step: string) { const now = Date.now(), ms = now - last; last = now; if (ms >= threshold) console.log('TIMING:', JSON.stringify({ surface, step, ms, total: now - started })) } }
}


function isSimpleWorkspaceRead(text:string) {
  const t=String(text||'')
  const gmail=/\b(email|emails|gmail|inbox|mail)\b/i.test(t) && /\b(find|show|read|latest|recent|unread|search|look for|check|attached|attachment|brief)\b/i.test(t) && !/\b(send|forward|compose)\b/i.test(t)
  const contact=/\b(contact|contacts|email address|phone number|how do i reach|address for)\b/i.test(t) && /\b(find|show|look up|search|resolve|get|what is|what's)\b/i.test(t)
  const drive=/\b(google drive|drive file|google doc|google sheet|in drive)\b/i.test(t) && /\b(find|show|read|search|open|use|look for|get)\b/i.test(t)
  return gmail||contact||drive
}

function isWorkspaceConnect(text:string) {
  const t=String(text||'').toLowerCase()
  // 6 Nov: "connect another gmail", "connect goverdhan@tipplr.in", "disconnect <address>" belong here too.
  return (/\b(connect|link|reconnect|refresh|add|disconnect|unlink|remove)\b/.test(t) && /\b(gmail|google workspace|google account|email|mailbox|inbox)\b/.test(t))
    || /^\s*(?:connect|add|link|disconnect|unlink|remove|stop reading)\s+[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\s*[.!]*$/.test(t)
    || isConnectMailAsk(t)
}

function normListItem(value:unknown){return String(value||'').trim().toLowerCase().replace(/\s+/g,' ')}

async function setActiveList(telegramId:number,listName:string){
  await saveFollowupState(telegramId,'active_list',{listName,created_at:new Date().toISOString()})
}

async function getActiveListName(telegramId:number){
  const state=await getLatestFollowupState(telegramId,'active_list')
  if(!state||!isStrictlyFreshFollowupState(state,30))return null
  const name=normalizeListName(String(state.payload?.listName||''))
  return name||null
}

function parseSnoozeDuration(text:string): { ms:number; label:string } | null {
  const raw=String(text||'').trim().toLowerCase()
  const match=raw.match(/^snooze\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i)
  if(match){
    const amount=Math.max(1,Number(match[1]))
    const unit=match[2].toLowerCase()
    if(['m','min','mins','minute','minutes'].includes(unit)) return {ms:amount*60*1000,label:`in ${amount} minute${amount===1?'':'s'}`}
    if(['h','hr','hrs','hour','hours'].includes(unit)) return {ms:amount*60*60*1000,label:`in ${amount} hour${amount===1?'':'s'}`}
    if(['d','day','days'].includes(unit)) return {ms:amount*24*60*60*1000,label:amount===1?'tomorrow':`in ${amount} days`}
  }
  return null
}

async function tryHandleSnoozeCommand(telegramId:number,phone:string,text:string):Promise<string|null>{
  const parsed=parseSnoozeDuration(text)
  if(!parsed)return null

  // A fired reminder may already have been re-armed with sent=false while retaining sent_at.
  // Bind snooze to the most recently fired reminder by sent_at, regardless of current sent state.
  const thirtyMinsAgo=new Date(Date.now()-30*60*1000).toISOString()
  const {data:recentFired,error}=await supabaseAdmin
    .from('reminders')
    .select('id,message,is_recurring,recurring_pattern,whatsapp_to,timezone,chat_id,telegram_id,sent_at')
    .eq('telegram_id',telegramId)
    .gte('sent_at',thirtyMinsAgo)
    .order('sent_at',{ascending:false})
    .limit(1)
  if(error){console.error('SNOOZE_RECENT_REMINDER_LOOKUP_FAILED:',error.message);return null}
  const reminder=recentFired?.[0]
  if(!reminder)return null

  const newRemindAt=new Date(Date.now()+parsed.ms).toISOString()

  if(reminder.is_recurring){
    // Red #1174: one snooze per fired occurrence. A replayed or concurrent "snooze 10m", or a retry after an insert
    // whose outcome is unknown, must not create a second one-off copy. The claim is taken synchronously (no await
    // between check and set) so parallel calls in one instance cannot both pass; snooze_key + its unique index
    // (migration 20261109201000_reminders_snooze_key) makes it durable across instances.
    const snoozeKey=`snooze:${reminder.id}:${reminder.sent_at}`
    const claims:Map<string,number>=((globalThis as any).__gogoSnoozeClaims ??= new Map())
    const now=Date.now()
    for(const [k,at] of claims)if(now-at>30*60*1000)claims.delete(k)
    if(claims.has(snoozeKey))return `I've already handled a snooze for *${reminder.message}*. Check *my reminders* before snoozing it again.`
    claims.set(snoozeKey,now)
    // Keep the normal recurrence intact. Snooze creates a one-off replay only.
    const {error:insertError}=await supabaseAdmin.from('reminders').insert({
      snooze_key:snoozeKey,
      telegram_id:reminder.telegram_id,
      chat_id:reminder.chat_id ?? reminder.telegram_id,
      message:reminder.message,
      remind_at:newRemindAt,
      sent:false,
      is_recurring:false,
      recurring_pattern:null,
      whatsapp_to:reminder.whatsapp_to || phone,
      timezone:reminder.timezone || 'Asia/Kolkata',
    })
    if(insertError){
      if((insertError as any).code==='23505')return `I've already handled a snooze for *${reminder.message}*. Check *my reminders* before snoozing it again.`
      // The claim is kept: the insert may have committed before the error reached us, so a blind retry could duplicate.
      console.error('RECURRING_SNOOZE_INSERT_FAILED:',reminder.id,insertError.message)
      return `I couldn't snooze that reminder just now. Check *my reminders* to see whether it was saved.`
    }
  }else{
    const {error:updateError}=await supabaseAdmin
      .from('reminders')
      .update({remind_at:newRemindAt,sent:false})
      .eq('id',reminder.id)
    if(updateError){
      console.error('REMINDER_SNOOZE_UPDATE_FAILED:',reminder.id,updateError.message)
      return `I couldn't snooze that reminder just now. Please try once more.`
    }
  }

  return `⏰ Snoozed! I'll remind you about *${reminder.message}* again *${parsed.label}*.`
}

type CalendarApprovalPayload={
  title:string
  startIso:string
  endIso:string
  displayTime:string
  created_at:string
  accountEmail?:string
}

function istOffsetIso(parts:{year:number;month:number;day:number;hour:number;minute:number}){
  const yyyy=String(parts.year)
  const mm=String(parts.month).padStart(2,'0')
  const dd=String(parts.day).padStart(2,'0')
  const hh=String(parts.hour).padStart(2,'0')
  const min=String(parts.minute).padStart(2,'0')
  return `${yyyy}-${mm}-${dd}T${hh}:${min}:00+05:30`
}

function calendarDisplay(iso:string){
  return new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',weekday:'short',day:'numeric',month:'short',hour:'numeric',minute:'2-digit',hour12:true}).format(new Date(iso))
}

// Shows the real length of the event. Inlined (not imported) because this file's test harnesses pin its imports.
function eventDurationLabel(startIso?: string, endIso?: string): string {
  const minutes = Math.round((Date.parse(String(endIso)) - Date.parse(String(startIso))) / 60000)
  if (!Number.isFinite(minutes) || minutes <= 0) return '30 mins'
  if (minutes < 60) return minutes + ' mins'
  const hours = Math.floor(minutes / 60), rest = minutes % 60
  return hours + (hours === 1 ? ' hr' : ' hrs') + (rest ? ' ' + rest + ' mins' : '')
}

function approvalReply(payload:CalendarApprovalPayload,conflict?:string){
  return (
    `📅 *Ready to add — approval required*\n\n`+
    `${payload.title}\n${payload.displayTime}\nDuration: ${eventDurationLabel(payload.startIso,payload.endIso)}\n`+
    (payload.accountEmail?`Calendar: ${payload.accountEmail}\n`:'')+
    (conflict?`\n⚠️ Conflict: ${conflict}\n`:'')+
    `\nNothing has been added yet.\nReply *yes* to add it, or *cancel* to leave your calendar unchanged.`
  )
}

async function stageCalendarApproval(telegramId:number,payload:CalendarApprovalPayload,accessToken:string){
  let conflict:string|undefined
  try{
    const start=new Date(payload.startIso)
    const dayStart=new Date(start);dayStart.setUTCHours(0,0,0,0)
    const dayEnd=new Date(dayStart);dayEnd.setUTCDate(dayEnd.getUTCDate()+1)
    // The clash can sit on any linked account, not only the one the event is going to.
    const accounts=(await getAllCalendarAccountAccess(telegramId).catch(()=>[])).filter(a=>a.email)
    const sources=accounts.length>1?accounts:[{email:payload.accountEmail||null,accessToken}]
    const settled=await Promise.allSettled(sources.map(async a=>({email:a.email,events:await fetchPrimaryCalendarEvents(a.accessToken,dayStart.toISOString(),dayEnd.toISOString(),'GCAL_APPROVAL_CONFLICT_CHECK_FAILED'),hasMore:false})))
    const ok=settled.filter((r):r is PromiseFulfilledResult<{email:string|null;events:any[];hasMore:boolean}>=>r.status==='fulfilled').map(r=>r.value)
    const merged=mergeAccountEvents(ok).events
    const hit=findConflictingEvent(merged,new Date(payload.startIso).getTime(),new Date(payload.endIso).getTime())
    if(hit)conflict=describeConflict(hit,sources.length>1)
  }catch(err){console.error('CALENDAR_APPROVAL_CONFLICT_CHECK_FAILED:',err)}
  await saveFollowupState(telegramId,'calendar_create_approval',payload)
  return approvalReply(payload,conflict)
}

/**
 * With two or more linked Google accounts the user says which one gets the event. A message that
 * names an account ("... on my tipplr calendar") is taken as the answer; otherwise ask.
 */
async function routeCalendarCreate(telegramId:number,payload:CalendarApprovalPayload,primaryToken:string,text:string){
  const accounts=(await getAllCalendarAccountAccess(telegramId).catch(()=>[])).filter(a=>a.email)
  if(accounts.length>1){
    const named=pickCalendarAccountFromText(accounts,text)
    if(named)return await stageCalendarApproval(telegramId,{...payload,accountEmail:named.email!},named.accessToken)
    await saveFollowupState(telegramId,'calendar_create_account_choice',{...payload,created_at:new Date().toISOString()})
    return `📅 *Which calendar should I add this to?*\n\n${accounts.map((a,i)=>`${i+1}. ${a.email}${a.primary?' (primary)':''}`).join('\n')}\n\n*${payload.title}* · ${payload.displayTime}\n\nReply *1* or *2*, or *cancel*. Nothing has been added yet.`
  }
  return await stageCalendarApproval(telegramId,payload,primaryToken)
}

async function tryHandleCalendarAccountChoice(telegramId:number,text:string):Promise<string|null>{
  const pending=await getLatestFollowupState(telegramId,'calendar_create_account_choice')
  if(!pending||!isStrictlyFreshFollowupState(pending,15)||!pending.payload?.startIso||pending.payload?.consumed)return null
  const answer=String(text||'').replace(/^[\s↩️↪️✅☑️✔️❌✖️🗓️📅]+/u,'').trim()
  if(/^(cancel|no|never mind|nevermind)$/i.test(answer)){
    await clearFollowupState(telegramId,'calendar_create_account_choice')
    return `❌ Cancelled — nothing was added to your calendar.`
  }
  const accounts=(await getAllCalendarAccountAccess(telegramId).catch(()=>[])).filter(a=>a.email)
  const numbered=answer.match(/^([1-9])[.)]?$/)
  // 17 Oct live: "draft an email to <gmail> saying ..." was taken as choosing the Gmail calendar. A reply that
  // picks a calendar is short ("1", "the gmail one", "goverdhan.md@gmail.com"); a new request is not an answer.
  if(!numbered&&(answer.split(/\s+/).length>5||looksLikeNewCommand(answer)||/^(?:draft|write|send|email|mail|compose|reply|remind|book|find|search|compare|show|what|how|create|add|make)\b/i.test(answer)))return null
  const chosen=numbered?accounts[Number(numbered[1])-1]:pickCalendarAccountFromText(accounts,answer)
  if(!chosen)return null
  await clearFollowupState(telegramId,'calendar_create_account_choice')
  const {created_at:_ignored,consumed:_c,...rest}=pending.payload
  return await stageCalendarApproval(telegramId,{...(rest as CalendarApprovalPayload),accountEmail:chosen.email!,created_at:new Date().toISOString()},chosen.accessToken)
}

async function tryHandleCalendarApproval(telegramId:number,text:string):Promise<string|null>{
  const accountChoice=await tryHandleCalendarAccountChoice(telegramId,text)
  if(accountChoice)return accountChoice
  const raw=String(text||'').trim()
  // WhatsApp quick-reply titles include presentation emoji (e.g. "✅ Yes, add it").
  // Normalize those before approval matching so the calendar capability owns the
  // approval turn instead of letting it fall through to a generic/LLM handler.
  const approvalText=raw.replace(/^[\s↩️↪️✅☑️✔️❌✖️🗓️📅]+/u,'').trim()
  const cancel=/^(cancel|no|don't add|do not add|leave it)$/i.test(approvalText)
  if(cancel){
    const pending=await getLatestFollowupState(telegramId,'calendar_create_approval')
    if(pending&&isStrictlyFreshFollowupState(pending,15)&&pending.payload?.startIso&&!pending.payload?.consumed){
      await clearFollowupState(telegramId,'calendar_create_approval')
      return `❌ Cancelled — nothing was added to your calendar.`
    }
  }

  const confirm=/^(yes(?:,?\s+add it)?|yeah|yep|approve|approved|confirm|confirmed|add it|go ahead)$/i.test(approvalText)
  if(confirm){
    const pending=await getLatestFollowupState(telegramId,'calendar_create_approval')
    if(pending&&isStrictlyFreshFollowupState(pending,15)&&pending.payload?.startIso&&!pending.payload?.consumed){
      // Consume before the external write. A successful Google POST followed by
      // an uncertain readback must never leave a replayable approval that can duplicate.
      await saveFollowupState(telegramId,'calendar_create_approval',{consumed:true,created_at:new Date().toISOString()})
      const reply=await createCalendarConflictEvent(telegramId,pending.payload)
      if(reply){
        // Preserve actionable non-success responses from the create layer (limits,
        // provider errors, reconnect guidance) rather than disguising them as verify failures.
        const successShaped=/^\s*✅\s*\*?Calendar event added/i.test(reply)
        if(!successShaped)return reply
        // The feature-intent approval path is independent of the Agent approval
        // orchestrator. Verify the exact staged event against Google before consuming
        // approval or returning any success-shaped copy.
        const verifyToken=pending.payload.accountEmail?await getAccessTokenForCalendarAccount(telegramId,String(pending.payload.accountEmail)):(await getCalendarTokens(telegramId)).accessToken
        if(!verifyToken)return `I couldn't verify that calendar change, so I won't claim it was added.`
        const start=new Date(pending.payload.startIso)
        const dayStart=new Date(start.getTime());dayStart.setUTCHours(0,0,0,0)
        const dayEnd=new Date(dayStart.getTime());dayEnd.setUTCDate(dayEnd.getUTCDate()+1)
        let verified=false
        try{
          const events=await fetchPrimaryCalendarEvents(verifyToken,dayStart.toISOString(),dayEnd.toISOString(),'GCAL_FEATURE_APPROVAL_VERIFY_FAILED')
          const norm=(v:string)=>String(v||'').toLowerCase().replace(/["“”']/g,'').replace(/[^a-z0-9]+/g,' ').replace(/\s+/g,' ').trim()
          const wanted=norm(String(pending.payload.title||''))
          const wantedStart=new Date(pending.payload.startIso).getTime()
          verified=(events||[]).some((ev:any)=>{
            const sameTitle=norm(String(ev?.summary||''))===wanted
            const actualStart=ev?.start?.dateTime?new Date(ev.start.dateTime).getTime():NaN
            return sameTitle&&Number.isFinite(actualStart)&&Math.abs(actualStart-wantedStart)<60000
          })
        }catch(err){console.error('CALENDAR_FEATURE_APPROVAL_VERIFY_FAILED:',err)}
        if(!verified){
          return `⚠️ I couldn't verify this event in Google Calendar, so I won't claim it was scheduled. Please don't retry yet.`
        }
        return reply
      }
      return `I couldn't add that calendar event just now. Please try again.`
    }
  }

  const tokens=await getCalendarTokens(telegramId)
  if(!tokens.connected||!tokens.accessToken)return null

  if(!looksLikeNewCommand(text)){
    const pendingCalendar=await getLatestFollowupState(telegramId,'pending_calendar')
    if(pendingCalendar&&isStrictlyFreshFollowupState(pendingCalendar,15)){
      const resolved=resolvePendingCalendar(pendingCalendar.payload||{},text)
      if(resolved?.remindAtIso){
        const start=new Date(resolved.remindAtIso)
        const end=new Date(start.getTime()+30*60*1000)
        const payload:CalendarApprovalPayload={
          title:String(pendingCalendar.payload?.title||'Meeting'),
          startIso:start.toISOString(),
          endIso:end.toISOString(),
          displayTime:calendarDisplay(start.toISOString()),
          created_at:new Date().toISOString(),
        }
        return await routeCalendarCreate(telegramId,payload,tokens.accessToken,text)
      }
    }
  }

  const createIntent:any=parseCalendarCreate(text)
  if(!createIntent||createIntent.needsTime||!createIntent.start||!createIntent.end)return null
  const payload:CalendarApprovalPayload={
    title:String(createIntent.title||'Meeting'),
    startIso:istOffsetIso(createIntent.start),
    endIso:istOffsetIso(createIntent.end),
    displayTime:calendarDisplay(istOffsetIso(createIntent.start)),
    created_at:new Date().toISOString(),
  }
  return await routeCalendarCreate(telegramId,payload,tokens.accessToken,text)
}

export async function routeFeatureIntent(
  phone: string,
  text: string,
  extra?: { telegramId?: number; caption?: string; semantic?: JevShadowResult | null; surface?: 'web' | 'whatsapp' },
): Promise<string | null> {
  const __trace = startTrace('feature')
  const normalized=normalizeUserInputForRouting(text)
  if(normalized.changed) console.info('INPUT_NORMALIZED_FOR_FEATURE_ROUTING:',{reasons:normalized.reasons,originalLength:String(text||'').length,normalizedLength:normalized.text.length})
  text=normalized.text
  // A named secondary Gmail revocation must run before legacy/agent routing and
  // before the generic Workspace "connect" link branch below. Never turn an
  // explicit stop-reading command into an OAuth connect URL.
  if (extra?.telegramId && /^\s*(?:please\s+)?(?:disconnect|remove|unlink|stop\s+reading)\b/i.test(text)) {
    const { REMOVE_ACCOUNT_RE } = await import('@/lib/agent/gmail-accounts')
    if (REMOVE_ACCOUNT_RE.test(text)) {
      const { buildGmailConnectReply } = await import('@/lib/bot/handlers/gmail-read')
      return buildGmailConnectReply(extra.telegramId, text)
    }
  }
  if(extra?.telegramId&&(/^\s*(?:compare grocery prices for\s|(?:show|check)\s+(?:my|the)\s+(?:food|grocery) comparison(?: status)?[.!]?\s*$)/i.test(text)||isFoodComparisonRequest(text)||/\b[1-9]\d{5}\b/.test(text)||/^(?:stop|cancel) (?:the )?food comparison/i.test(text))){
    const food=await tryFoodComparison({telegramId:extra.telegramId,text})
    __trace.mark('food')
    if(food)return food.text
  }

  // Autonomy controls must run before reminder/list/calendar specialists so
  // commands like "set calendar autonomy to auto" cannot be stolen by a noun router.
  if(extra?.telegramId){
    const actor={userId:String(extra.telegramId),legacyTelegramId:extra.telegramId,whatsappId:phone,name:'Gogo'}
    const autonomy=parseAutonomyCommand(text)
    if(autonomy){
      const result=await tryRunAdaptiveAutonomyCommand({actor,text})
      __trace.mark('result')
      if(result?.text)return result.text
    }
    if(isAdaptiveTrustQuery(text)){
      const trust=await tryRunAdaptiveTrustCommand({actor,text})
      __trace.mark('trust')
      if(trust?.text)return trust.text
    }
  }

  // A delivered reminder is concrete context for "move this tmrw 4.30pm".
  // Read the current Calendar state before a model can invent an action directive.
  if(extra?.telegramId!==undefined && /^\s*(?:please\s+)?(?:move|reschedule|shift|postpone)\s+(?:this|that|it)(?:\s+(?:meeting|call))?\s+(?:to\s+)?(?:tomorrow|tmrw|tmw)\s*(?:at\s+)?\d/i.test(text)) {
    try {
      const contextual=await import('@/lib/agent/contextual-meeting-reschedule')
      if(contextual.isContextualMeetingMove(text)) {
        const answer=await contextual.tryContextualMeetingReschedule({telegramId:extra.telegramId,phone,text,surface:extra.surface==='web'?'web':'whatsapp'})
        if(answer){__trace.mark('contextualMeetingMove');return answer}
      }
    } catch {return 'I couldn’t verify that meeting reminder change. Please check your reminders; I haven’t retried the write.'}
  }

  // A reminder's description may mention its meeting and forbid a duplicate.
  // Those words must not divert an explicit reminder edit into calendar prep.
  if(extra?.telegramId!==undefined && /^\s*(?:please\s+)?(?:move|reschedule|change|update|make)\b/i.test(text) && /\breminder\b/i.test(text)) {
    try {
      const reminders=await import('@/lib/agent/compound-planner')
      if(reminders.isExplicitReminderMutationCommand(text)) {
        if(!Number.isSafeInteger(extra.telegramId)||extra.telegramId===0)return 'I couldn’t verify the reminder owner. Nothing was changed.'
        if(await capabilityIsOff(extra.telegramId,'reminders'))return 'Reminders are currently off in your Gogo autonomy settings. Say *set reminders autonomy to auto* (or *ask*) to turn them back on.'
        const actor={userId:String(extra.telegramId),legacyTelegramId:extra.telegramId,whatsappId:phone,name:'Gogo'}
        const result=await reminders.tryRunExpiryReminderPlan({actor,surface:extra.surface==='web'?'web':'whatsapp',text})
        __trace.mark('reminderMutation')
        return result?.text || 'I couldn’t verify that reminder update. Please check your reminders; I haven’t retried or created another.'
      }
    } catch(error:any) {
      console.error('REMINDER_MUTATION_FIRST_FAILED:',String(error?.code||error?.name||'error').slice(0,60))
      return 'I couldn’t verify that reminder update. Please check your reminders; I haven’t retried or created another.'
    }
  }

  if(extra?.telegramId){
    const snoozeReply=await tryHandleSnoozeCommand(extra.telegramId,phone,text)
    __trace.mark('snoozeReply')
    if(snoozeReply)return snoozeReply

    const calendarApprovalReply=await tryHandleCalendarApproval(extra.telegramId,text)
    __trace.mark('calendarApprovalReply')
    if(calendarApprovalReply)return calendarApprovalReply
  }

  if (extra?.telegramId && isEventCredentialRetrieval(text)) {
    const ticket = await retrieveEventCredential(extra.telegramId, text)
    __trace.mark('ticket')
    // On the dashboard the ticket is shown there; nothing is pushed to WhatsApp from a dashboard request.
    if (ticket && extra?.surface === 'web') return `${ticket.caption}\n\nOpen the ticket (link valid for 10 minutes): ${ticket.mediaUrl}`
    if (ticket) {
      await sendWhatsAppMediaMessage(phone, ticket.caption, ticket.mediaUrl).catch((err:any) => console.error('EVENT_TICKET_MEDIA_SEND_FAILED:', err?.message || err))
      return `Sent the provider-issued ticket/QR for *${ticket.title}*. It stays attached to the same Life Event.`
    }
    // No saved QR: the upcoming booking's details, never an older ticket from the photo library.
    const upcoming = await upcomingEventDetails(extra.telegramId, text).catch(() => null)
    __trace.mark('ticket-upcoming')
    if (upcoming) return upcoming
  }

  if (extra?.telegramId && isBookingOrEventLinkText(text)) {
    const queued = await queueBookingClosure({ telegramId: extra.telegramId, text, whatsappTo: phone })
    __trace.mark('queued')
    if (queued) return queued.text
  }

  if (extra?.telegramId && normalizeNaturalReminderSave(text) && mayClaim(isNaturalReminderRead(text) ? 'reminder_edit' : 'reminder_create', text, extra?.semantic, isNaturalReminderRead(text) ? 'natural_reminder_read' : 'natural_reminder_save')) {
    if(await capabilityIsOff(extra.telegramId,'reminders')){
      return 'Reminders are currently off in your Gogo autonomy settings. Say *set reminders autonomy to auto* (or *ask*) to turn them back on.'
    }
    try {
      return await saveNaturalReminder({ telegramId: extra.telegramId, whatsappTo: phone, text })
    } catch (err:any) {
      console.error('NATURAL_REMINDER_SAVE_FAILED:', err?.message || err)
      return `I understood this as a reminder, but I couldn't save it just now. Please try once more — I won't save it as a note instead.`
    }
  }

  const checklist = extra?.telegramId ? parseNumberedChecklist(text) : null
  if (extra?.telegramId && checklist && mayClaim('list', text, extra?.semantic, 'numbered_checklist')) {
    if(await capabilityIsOff(extra.telegramId,'lists')){
      return 'Lists are currently off in your Gogo autonomy settings. Say *set lists autonomy to auto* (or *ask*) to turn them back on.'
    }
    try {
      const listName = normalizeListName(checklist.listName)
      const result = await addToListDetailed(extra.telegramId, listName, checklist.items)
      __trace.mark('result')
      const stored = await getList(extra.telegramId, listName)
      __trace.mark('stored')
      const storedItems = Array.isArray(stored?.items) ? stored.items : []
      const pendingText = new Set(storedItems.filter((x:any)=>!x?.done).map((x:any)=>normListItem(x?.text)))
      const missing = checklist.items.filter(item=>!pendingText.has(normListItem(item)))
      if (missing.length) throw new Error(`checklist_persistence_incomplete:${missing.length}`)
      await setActiveList(extra.telegramId,listName)
      return formatAddResult(listName, { ...result, items: storedItems })
    } catch (err:any) {
      console.error('NUMBERED_CHECKLIST_SAVE_FAILED:', err?.message || err)
      return `I recognised this as a checklist, but I couldn't save every item just now. Please try once more — I won't turn it into an unrelated note.`
    }
  }

  if(extra?.telegramId&&isGmailReplyCommand(text)){
    // Legacy feature routing happens before the shared agent-user resolution below.
    // The numeric owner is NOT users.id (UUID). Resolve the persisted exact row
    // instead of manufacturing an actor that would fail Gmail's UUID/consent guard.
    const owner=extra.telegramId
    if(!Number.isSafeInteger(owner)||owner===0)
      return 'I could not verify the account for this Gmail request. Nothing was drafted or sent.'
    const {data:gmailUser,error:gmailUserError}=await supabaseAdmin.from('users')
      .select('id,telegram_id,whatsapp_id,name').eq('telegram_id',String(owner)).maybeSingle()
    if(gmailUserError||!gmailUser?.id||String(gmailUser.telegram_id??'')!==String(owner))
      return 'I could not verify the account for this Gmail request. Nothing was drafted or sent.'
    const actor={userId:String(gmailUser.id),legacyTelegramId:owner,whatsappId:String(gmailUser.whatsapp_id||phone),name:String(gmailUser.name||'Gogo')}
    const gmail=await tryRunGmailSendCommand({actor,text})
    __trace.mark('gmail')
    if(gmail?.text)return gmail.text
  }

  // Explicit list display establishes short-lived conversational list context.
  // No LLM/memory inference is allowed here.
  if(extra?.telegramId){
    const explicitRaw=parseExplicitListShow(text)
    if(explicitRaw){
      const listName=normalizeListName(explicitRaw)
      if(listName&&!RESERVED_SHOW_NAMES.has(listName)){
        const list=await getList(extra.telegramId,listName)
        __trace.mark('list')
        if(list){await setActiveList(extra.telegramId,list.list_name);return formatList(list.list_name,list.items||[])}
      }
    }

    const followupItems=parseActiveListAdd(text)
    if(followupItems){
      if(await capabilityIsOff(extra.telegramId,'lists')){
        return 'Lists are currently off in your Gogo autonomy settings. Say *set lists autonomy to auto* (or *ask*) to turn them back on.'
      }
      const listName=await getActiveListName(extra.telegramId)
      __trace.mark('listName')
      if(listName){
        const result=await addToListDetailed(extra.telegramId,listName,followupItems)
        __trace.mark('result')
        await setActiveList(extra.telegramId,listName)
        return formatAddResult(listName,result)
      }
    }

    if(isActiveListShow(text)){
      const listName=await getActiveListName(extra.telegramId)
      __trace.mark('listName')
      if(listName){
        const list=await getList(extra.telegramId,listName)
        __trace.mark('list')
        if(list){await setActiveList(extra.telegramId,list.list_name);return formatList(list.list_name,list.items||[])}
      }
    }
  }

  const legacy = await routeLegacyFeatureIntent(phone, text, extra)
  __trace.mark('legacy')
  if (legacy) return legacy
  if (!extra?.telegramId) return null

  try {
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('id,telegram_id,whatsapp_id,name,tier,timezone,platform')
      .eq('telegram_id', extra.telegramId)
      .maybeSingle()
    if (error) {
      console.error('WHATSAPP_AGENT_USER_LOOKUP_FAILED:', error.message)
      return null
    }
    if (!data?.id) return null

    const user: ResolvedUser = {
      id: data.id,
      channel: 'whatsapp',
      externalUserId: phone,
      telegramId: Number(data.telegram_id),
      whatsappId: String(data.whatsapp_id || phone),
      name: String(data.name || 'Friend'),
      tier: String(data.tier || 'free'),
      platform: 'whatsapp',
      timezone: String(data.timezone || 'Asia/Kolkata'),
      rawUser: data,
    }
    const actor={ userId:String(user.id),legacyTelegramId:user.telegramId, whatsappId:String(user.whatsappId||phone),name:String(user.name||'Gogo') }

    if (isWorkspaceConnect(text)) {
      // 7 Nov live (dashboard): "connect gmail" handed out a fresh connect link although Gmail was connected. The
      // WhatsApp handler already answers with the connected state, the extra accounts and the add/remove commands.
      const shared = await import('@/lib/bot/handlers/gmail-read').then(m => m.buildGmailConnectReply(user.telegramId, text), () => null).catch(() => null)
      if (shared) return shared
      const url=buildGmailConnectUrl(user.telegramId)
      return url
        ? `Connect Google Workspace here:\n${url}\n\nThis gives Gogo only the read-only Gmail, Contacts and Drive context you approve. Sending email, changing files or scheduling still requires the normal approval boundary.`
        : 'Google Workspace connection is temporarily unavailable. Please try again shortly.'
    }

    if (isDriveWriteRequest(text)) return DRIVE_WRITE_REPLY
    if (isCommodityAlertRequest(text)) return COMMODITY_ALERT_REPLY

    if (isSimpleWorkspaceRead(text)) {
      const result=await dispatchThroughSameBrain({actor,text})
      __trace.mark('result')
      return result.text || null
    }

    // Calendar/meeting/event/appointment commands belong to processIncomingMessage's
    // calendar handlers. Do not re-enter the generic agent bridge here: reminder
    // mutation parsing is intentionally broad and would otherwise steal reschedules.
    const hasCalendarNoun = /\b(?:meeting|meetings|calendar|event|events|appointment|appointments)\b/i.test(text)
    // A plain information question skips the agent's ~45 matchers (20 Oct: 5.9s, then it declined);
    // processIncomingMessage still answers it.
    if (!hasCalendarNoun && !isPlainInfoQuestion(text)) {
      const agent = await tryRunWhatsAppAgent({ user, text })
      __trace.mark('agent')
      if(agent?.text)return agent.text
    }

    if(normalized.changed){
      const repaired=await dispatchThroughSameBrain({actor,text})
      __trace.mark('repaired')
      return repaired.text||null
    }
    return null
  } catch (err: any) {
    console.error('WHATSAPP_AGENT_BRIDGE_FAILED:', err?.message || err)
    // Infrastructure/execution failure is not a routing non-match. Fail closed
    // instead of falling through to processIncomingMessage/plain LLM.
    return 'I hit a problem while running that AskGogo action, so I stopped instead of guessing or falling back to an unverified answer. Please try again shortly.'
  }
}
