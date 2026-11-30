import { isMetaMessageId } from '@/lib/channels/whatsapp-provider/provider'
import { isInternalPlanStepReminder } from '@/lib/bot/reminder-dedup'
import { getCalendarAccountAccess, fetchMergedCalendarEventsPage } from '@/lib/services/google-calendar-accounts'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { formatInTimezone, getLocalParts, isValidTimezone, zonedLocalTimeToUtc } from '@/lib/timezone'
import { capabilityPermissionLevel } from './adaptive-autonomy'
import { moveDeliveredReminder } from './reminder-update'
import type { AgentActor } from './actor'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const CLARIFY = 'Which reminder should I move? Reply directly to its WhatsApp message with the new time.'
const UNVERIFIED = 'I couldn’t verify the reminder change. Check your reminders before trying again.'
const MOVE = /^(?:please\s+)?(move|moved|reschedule|rescheduled|shift|shifted)\s+(?:((?:this|that|the|my)\s+reminder)\s+)?to\s+(today|tomorrow|tmrw|tmw)\s+(?:at\s+)?(\d{1,2})(?:[.:](\d{2}))?\s*(am|pm)(?:\s+(IST|UTC))?[.!]?$/i
const CANDIDATE = /^(?:please\s+)?(?:move|moved|reschedule|rescheduled|shift|shifted)\s+(?:(?:this|that|the|my)\s+reminder\s+)?to\s+(?:today|tomorrow|tmrw|tmw)\b/i
const phone = (value: unknown) => String(value || '').replace(/^whatsapp:/i, '')
const words = (text: unknown): string[] => String(text || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []

export function isDeliveredReminderMove(text: string) { return CANDIDATE.test(text.trim()) }

function exactLocalTime(now: number, zone: string, clock: RegExpMatchArray) {
  const hour = Number(clock[4]), minute = Number(clock[5] || 0)
  if (hour < 1 || hour > 12 || minute > 59) return null
  const local = getLocalParts(new Date(now), zone)
  const day = new Date(Date.UTC(local.year, local.month - 1, local.day + (clock[3].toLowerCase() === 'today' ? 0 : 1)))
  const parts = {year:day.getUTCFullYear(), month:day.getUTCMonth()+1, day:day.getUTCDate(), hour:hour%12+(clock[6].toLowerCase()==='pm'?12:0), minute}
  const at = zonedLocalTimeToUtc({...parts, timezone:zone}).getTime()
  const matches = (time: number) => {
    const actual = getLocalParts(new Date(time), zone)
    return actual.year===parts.year && actual.month===parts.month && actual.day===parts.day && actual.hour===parts.hour && actual.minute===parts.minute
  }
  return at > now && matches(at) && ![-120,-60,-30,30,60,120].some(offset=>matches(at+offset*MINUTE)) ? at : null
}

async function calendarMeetingLead(owner: number, anchors: string[], oldAlert: number, sent: number, requested: number, timezone: string, recordedStart: string | undefined) {
  if (anchors.length < 2 || await capabilityPermissionLevel(owner,'calendar')==='off') return null
  const {data:user,error}=await supabaseAdmin.from('users').select('google_calendar_connected,google_refresh_token').eq('telegram_id',owner).maybeSingle()
  if(error||!user||(user.google_calendar_connected&&!user.google_refresh_token)) return null
  let incomplete=false
  const accounts=await getCalendarAccountAccess(owner,user.google_calendar_connected?user.google_refresh_token:null,()=>{incomplete=true})
  if(incomplete||!accounts.length) return null
  const calendar=await fetchMergedCalendarEventsPage(accounts,new Date(Math.min(oldAlert,requested)-MINUTE).toISOString(),new Date(Math.max(oldAlert,requested)+8*HOUR).toISOString(),'DELIVERED_REMINDER_MEETING_CONTEXT',100)
  if(calendar.hasMore||calendar.accountsRead!==calendar.accountsTotal) return null
  const matches=calendar.events.filter(event=>{
    const start=Date.parse(event.start?.dateTime||'')
    if(event.status==='cancelled'||!Number.isFinite(start)||start%MINUTE!==0||!(Date.parse(event.end?.dateTime||'')>start)) return false
    if(start!==requested&&!(start>=oldAlert&&start<=oldAlert+8*HOUR)) return false
    const identity=new Set(words(`${event.summary||''} ${event.location||''}`))
    return anchors.every(word=>identity.has(word))
  })
  if(matches.length!==1) return null
  const event=matches[0], start=Date.parse(event.start.dateTime)
  const normalizeClockText=(text:string)=>text.trim().toLowerCase().replace(/\s+/g,' ').replace(/^0(?=\d)/,'')
  const agreesWithReminder=(at:number)=>!recordedStart||normalizeClockText(recordedStart)===normalizeClockText(formatInTimezone(new Date(at),timezone))
  if(start!==requested){
    // The old occurrence cannot be inferred from a newer Calendar edit.
    if(!agreesWithReminder(start)||(!recordedStart&&Date.parse(event.updated||'')>sent)) return null
    return start-oldAlert
  }
  // When Calendar already reflects the move, an explicit single popup offset
  // supplies the alert time. Defaults or competing popup offsets are ambiguous.
  const overrides=(event.reminders?.overrides||[]).filter((item:{method?:string})=>item.method==='popup')
  const minutes=overrides.length===1?overrides[0].minutes:null
  return event.reminders?.useDefault===false&&Number.isInteger(minutes)&&minutes>=0&&minutes<=480&&agreesWithReminder(oldAlert+minutes*MINUTE)?minutes*MINUTE:null
}

export async function tryDeliveredReminderReschedule(p: {actor:AgentActor;phone:string;text:string;replyToSid:string;signed:boolean}): Promise<string|null> {
  const text=p.text.trim()
  if(!isDeliveredReminderMove(text)) return null
  const clock=text.match(MOVE)
  if(!clock) return 'Please give one new time, for example “Move this reminder to tomorrow at 8:30 am”.'
  const owner=p.actor.legacyTelegramId, recipient=phone(p.phone)
  if(!p.signed||!Number.isSafeInteger(owner)||owner===0||!/^\+\d{8,15}$/.test(recipient)||phone(p.actor.whatsappId)!==recipient) return CLARIFY
  if(p.replyToSid&&(p.replyToSid.length>256||!(/^(?:SM|MM)[a-f0-9]{32}$/i.test(p.replyToSid)||isMetaMessageId(p.replyToSid)))) return CLARIFY
  try{
    const now=Date.now(), cutoff=now-(p.replyToSid?24*HOUR:15*MINUTE)
    const delivered=supabaseAdmin.from('reminders').select('id,message,remind_at,sent_at,twilio_sid,whatsapp_to,chat_id,timezone,status,is_recurring,recurring_pattern,next_occurrence_id,recurrence_parent_id')
      .eq('telegram_id',owner).eq('sent',true).in('delivery_state',['delivered','read']).gte('sent_at',new Date(cutoff).toISOString())
    const {data:recent,error}=await (p.replyToSid?delivered.eq('twilio_sid',p.replyToSid):delivered).order('sent_at',{ascending:false}).limit(2)
    if(error) return UNVERIFIED
    if(recent?.length!==1) return CLARIFY
    const source=recent[0], sent=Date.parse(source.sent_at), oldAlert=Date.parse(source.remind_at)
    if(!Number.isFinite(sent)||sent<=cutoff||sent>now||!Number.isFinite(oldAlert)||phone(source.whatsapp_to)!==recipient||String(source.chat_id)!==String(owner)||!source.twilio_sid) return CLARIFY
    if(source.is_recurring!==false||source.recurring_pattern||source.recurrence_parent_id||source.next_occurrence_id||source.status==='completed'||source.status==='cancelled'||isInternalPlanStepReminder(source.message)) return 'This reminder is closed or repeats. Name the specific occurrence you want to change.'
    const {data:receipt,error:receiptError}=await supabaseAdmin.from('delivery_receipts').select('receipt_verified,status,chunk,chunks')
      .eq('provider_sid',source.twilio_sid).maybeSingle()
    if(receiptError) return UNVERIFIED
    if(receipt?.receipt_verified!==true||!['delivered','read'].includes(receipt.status)||receipt.chunk!==1||receipt.chunks!==1) return CLARIFY
    if(!p.replyToSid){
      const {data:turns,error:turnError}=await supabaseAdmin.from('conversations').select('created_at')
        .eq('telegram_id',owner).in('role',['assistant','user']).gte('created_at',source.sent_at).limit(1)
      if(turnError) return UNVERIFIED
      if(turns?.length) return CLARIFY
    }
    const timezone=source.timezone
    if(typeof timezone!=='string'||!isValidTimezone(timezone)) return 'What timezone should I use for the new reminder time?'
    const canonical=(zone:string)=>new Intl.DateTimeFormat('en',{timeZone:zone}).resolvedOptions().timeZone
    if(clock[7]&&canonical(clock[7].toUpperCase()==='IST'?'Asia/Kolkata':'UTC')!==canonical(timezone)) return 'Please confirm the timezone for the reminder time.'
    const target=exactLocalTime(now,timezone,clock)
    if(!target) return 'Please give one future time that is valid in your timezone.'
    const oldName=String(source.message||'').trim()
    if(!oldName) return CLARIFY
    const embedded=oldName.match(/^([^\n]+?) — starts ([^\n]+)/i)
    const title=(embedded?.[1]||oldName).replace(/\s+/g,' ').slice(0,220)
    const meeting=oldName.match(/^(?:meet|meeting(?:\s+with)?|catch\s+up\s+with)\s+(.+?)(?:\s+(?:about|regarding|to\s+discuss)\b|[\n(]|$)/i)
    const explicitMeetingClock=clock[1].toLowerCase().endsWith('ed')&&!clock[2]&&Boolean(meeting||embedded)
    let due=target
    if(explicitMeetingClock){
      const identity=embedded?.[1]||meeting?.[1]
      const anchors=[...new Set(words(identity).filter(word=>word.length>=3&&!['the','with','meet','meeting'].includes(word)))].slice(0,8)
      const lead=await calendarMeetingLead(owner,anchors,oldAlert,sent,target,timezone,embedded?.[2])
      if(lead===null) return `I found your reminder “${title}”. How long before the meeting should I remind you? To set an exact alert time, reply to the reminder with “Move this reminder to tomorrow at 8:30 am”.`
      due=target-lead
      if(due<=now) return 'That alert time has already passed. Please give a new reminder time.'
    }
    const replacementMessage=explicitMeetingClock&&embedded?source.message.replace(/^(\s*[^\n]+? — starts )[^\n]+/i,(_line:string,prefix:string)=>prefix+formatInTimezone(new Date(target),timezone)):undefined
    const result=await moveDeliveredReminder(p.actor,{reminderId:String(source.id),title:source.message,oldTime:source.remind_at,newTime:new Date(due).toISOString(),timezone,...(replacementMessage?{replacementMessage}:{}),
      delivery:{providerSid:source.twilio_sid,sentAt:source.sent_at,recipient:source.whatsapp_to,chatId:source.chat_id,status:source.status??null}},text,'whatsapp')
    if(explicitMeetingClock&&result.status==='completed') return `Got it. I’ll remind you ${formatInTimezone(new Date(due),timezone)} for “${title}”. The meeting time you gave is ${formatInTimezone(new Date(target),timezone)}.`
    return result.text
  }catch{return UNVERIFIED}
}
