// Pure protocol constraints. The operation is chosen by existing trusted
// server adapters, never from a model's URL or an arbitrary HTTP tool.
export const GOOGLE_OPERATIONS=['google.calendar.refresh','google.calendar.read','google.calendar.move','google.calendar.delete','google.calendar.create','google.calendar.booking.create','google.workspace.refresh','google.gmail.read','google.gmail.send','google.drive.read','google.contacts.read'] as const
export type GoogleOperation=typeof GOOGLE_OPERATIONS[number]
export const VOICE_OPERATIONS=['bolna.call.v1','bolna.execution.read.v1'] as const
export type VoiceOperation=typeof VOICE_OPERATIONS[number]
export const WHATSAPP_OPERATIONS=['whatsapp.twilio.outcome.send','whatsapp.meta.outcome.send','whatsapp.meta.outcome.template','whatsapp.twilio.outcome.template','whatsapp.twilio.watch.send','whatsapp.meta.watch.send','whatsapp.twilio.reminder.send','whatsapp.meta.reminder.send','whatsapp.twilio.reminder.template','whatsapp.meta.reminder.template','whatsapp.twilio.followup.template','whatsapp.meta.followup.template','whatsapp.twilio.briefing.template','whatsapp.meta.briefing.template','whatsapp.twilio.pulse.template','whatsapp.meta.pulse.template','whatsapp.twilio.reengage.template','whatsapp.meta.reengage.template'] as const
export type WhatsAppOperation=typeof WHATSAPP_OPERATIONS[number]
export const CONNECTOR_OPERATIONS=[...GOOGLE_OPERATIONS,...VOICE_OPERATIONS,...WHATSAPP_OPERATIONS,'swiggy.instamart.checkout.read','swiggy.instamart.order.read','browserbase.control.read','browserbase.context.create','browserbase.session.standard','browserbase.session.extended'] as const
export type ConnectorOperation=typeof CONNECTOR_OPERATIONS[number]
export type GoogleRequest={operation:GoogleOperation;url:string;method:'GET'|'POST'|'PATCH'|'DELETE';credential:string}
const ID='[A-Za-z0-9_.@%+-]{1,1024}'
export const PRIMARY_CALENDAR_IDENTITY='https://www.googleapis.com/calendar/v3/calendars/primary?fields=id'
const calendar=new RegExp('^/calendar/v3/calendars/primary/events(?:/'+ID+')?$')
const gmail=new RegExp('^/gmail/v1/users/me/(?:profile|messages(?:/'+ID+'(?:/attachments/'+ID+')?)?|threads(?:/'+ID+')?)$')
const drive=new RegExp('^/drive/v3/files(?:/'+ID+'(?:/export)?)?$')
const contacts=/^\/v1\/people:searchContacts$/
const urlParams:Record<string,string[]>={
  'google.calendar.read':['timeMin','timeMax','singleEvents','orderBy','maxResults','fields','pageToken','timeZone','showDeleted','q'],
  'google.gmail.read':['maxResults','labelIds','q','pageToken','format','metadataHeaders','fields','includeSpamTrash'],
  'google.drive.read':['q','fields','pageSize','pageToken','orderBy','spaces','alt','mimeType','supportsAllDrives','includeItemsFromAllDrives','corpora','driveId'],
  'google.contacts.read':['query','readMask','pageSize','sources']
}
function boundedInt(raw:string|null,max:number){return raw===null||/^[1-9]\d{0,3}$/.test(raw)&&Number(raw)<=max}
export const PRIMARY_CALENDAR_EVENTS='https://www.googleapis.com/calendar/v3/calendars/primary/events'
function validCalendarTime(x:any){
  return !!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===2&&
    typeof x.dateTime==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(x.dateTime)&&Number.isFinite(Date.parse(x.dateTime))&&
    typeof x.timeZone==='string'&&x.timeZone.length<=100&&!!new Intl.DateTimeFormat('en',{timeZone:x.timeZone}).resolvedOptions().timeZone
}
export function googleRequestShape(operation:GoogleOperation,raw:string,init:RequestInit={}):GoogleRequest|null{
  if(!(GOOGLE_OPERATIONS as readonly string[]).includes(operation)||typeof raw!=='string'||raw.length>16_000)return null
  let u:URL
  try{u=new URL(raw)}catch{return null}
  if(u.protocol!=='https:'||u.username||u.password||u.hash||u.port||/%(?:2f|5c|00|0a|0d)/i.test(u.pathname))return null
  const method=String(init.method||'GET').toUpperCase()
  if(operation.endsWith('.refresh')){
    if(method!=='POST'||u.href!=='https://oauth2.googleapis.com/token')return null
    const body=init.body instanceof URLSearchParams?new URLSearchParams(init.body):typeof init.body==='string'?new URLSearchParams(init.body):null
    if(!body||body.toString().length>16_000)return null
    const keys=[...body.keys()]
    if(keys.length!==4||new Set(keys).size!==4||!keys.every(k=>['refresh_token','client_id','client_secret','grant_type'].includes(k))||body.get('grant_type')!=='refresh_token'||!body.get('client_id')||!body.get('client_secret'))return null
    const token=body.get('refresh_token')
    return token&&token.length<=8192?{operation,url:u.href,method:'POST',credential:token}:null
  }
  if(operation==='google.calendar.delete'){
    if(method!=='DELETE'||u.origin!=='https://www.googleapis.com'||!calendar.test(u.pathname)||
      u.pathname==='/calendar/v3/calendars/primary/events'||u.search!=='?sendUpdates=none'||init.body!=null)return null
    try{
      const headers=new Headers(init.headers),etag=headers.get('if-match')
      const credential=/^Bearer ([^\s]{1,8192})$/.exec(headers.get('authorization')||'')?.[1]
      if(!credential||!etag||etag.length>500||!/^"[^"\r\n]+"$/.test(etag))return null
      return {operation,url:u.href,method:'DELETE',credential}
    }catch{return null}
  }
  if(operation==='google.calendar.move'){
    if(method!=='PATCH'||u.hostname!=='www.googleapis.com'||!calendar.test(u.pathname)||u.pathname==='/calendar/v3/calendars/primary/events'||u.search||typeof init.body!=='string'||init.body.length>2000)return null
    try{
      const headers=new Headers(init.headers),etag=headers.get('if-match'),token=/^Bearer ([^\s]{1,8192})$/.exec(headers.get('authorization')||'')?.[1]
      if(!etag||etag==='*'||etag.length>500||!/^(?:W\/)?"[^"\r\n]+"$/.test(etag)||!token)return null
      const body=JSON.parse(init.body)
      if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==2||!validCalendarTime(body.start)||!validCalendarTime(body.end)||body.start.timeZone!==body.end.timeZone||Date.parse(body.end.dateTime)<=Date.parse(body.start.dateTime))return null
      return {operation,url:u.href,method:'PATCH',credential:token}
    }catch{return null}
  }
  if(operation==='google.calendar.booking.create'||operation==='google.calendar.create'){
    const booking=operation==='google.calendar.booking.create'
    if(method!=='POST'||u.href!==PRIMARY_CALENDAR_EVENTS||typeof init.body!=='string'||init.body.length>3000)return null
    try{
      const body=JSON.parse(init.body),props=body?.extendedProperties?.private
      if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['id','summary','location','start','end','extendedProperties'].includes(key))||
        typeof body.id!=='string'||!(booking?/^gogo[a-f0-9]{32}$/:/^g0g0[a-f0-9]{32}$/).test(body.id)||typeof body.summary!=='string'||!body.summary.trim()||body.summary.length>240||
        (body.location!==undefined&&(typeof body.location!=='string'||body.location.length>300))||
        !validCalendarTime(body.start)||!validCalendarTime(body.end)||body.start.timeZone!==body.end.timeZone||Date.parse(body.end.dateTime)<=Date.parse(body.start.dateTime)||
        !props||typeof props!=='object'||Array.isArray(props)||Object.keys(body.extendedProperties).length!==1||Object.keys(props).length!==(booking?3:2)||props.askgogo_source!==(booking?'booking_event_calendar':'calendar_update')||
        typeof props.askgogo_run_id!=='string'||!/^[a-f0-9-]{36}$/.test(props.askgogo_run_id)||
        (booking?(typeof props.askgogo_life_event_id!=='string'||!/^[a-f0-9-]{36}$/.test(props.askgogo_life_event_id)):(body.location!==undefined||u.search!=='')))return null
      const token=/^Bearer ([^\s]{1,8192})$/.exec(new Headers(init.headers).get('authorization')||'')?.[1]
      return token?{operation,url:u.href,method:'POST',credential:token}:null
    }catch{return null}
  }
  if(operation==='google.gmail.send'){
    if(method!=='POST'||u.href!=='https://gmail.googleapis.com/gmail/v1/users/me/messages/send'||typeof init.body!=='string'||init.body.length>25000)return null
    try{
      const b=JSON.parse(init.body)
      if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['raw','threadId'].includes(k))||
        typeof b.raw!=='string'||!/^[A-Za-z0-9_-]{1,24000}$/.test(b.raw)||
        (b.threadId!==undefined&&(typeof b.threadId!=='string'||!/^[A-Za-z0-9_-]{1,200}$/.test(b.threadId))))return null
      const token=/^Bearer ([^\s]{1,8192})$/.exec(new Headers(init.headers).get('authorization')||'')?.[1]
      return token?{operation,url:u.href,method:'POST',credential:token}:null
    }catch{return null}
  }
  if(method!=='GET'||init.body!=null)return null
  let accepted=false
  if(operation==='google.calendar.read')accepted=u.href===PRIMARY_CALENDAR_IDENTITY||u.hostname==='www.googleapis.com'&&calendar.test(u.pathname)&&boundedInt(u.searchParams.get('maxResults'),250)
  if(operation==='google.gmail.read')accepted=u.hostname==='gmail.googleapis.com'&&gmail.test(u.pathname)&&boundedInt(u.searchParams.get('maxResults'),100)
  if(operation==='google.drive.read')accepted=u.hostname==='www.googleapis.com'&&drive.test(u.pathname)&&boundedInt(u.searchParams.get('pageSize'),100)
  if(operation==='google.contacts.read')accepted=u.hostname==='people.googleapis.com'&&contacts.test(u.pathname)&&boundedInt(u.searchParams.get('pageSize'),30)
  if(!accepted||[...u.searchParams.keys()].some(k=>!(urlParams[operation]||[]).includes(k)))return null
  for(const [key,value] of u.searchParams)if(value.length>6000||!['metadataHeaders','labelIds','sources'].includes(key)&&u.searchParams.getAll(key).length>1)return null
  let auth:string|null
  try{auth=new Headers(init.headers).get('authorization')}catch{return null}
  const token=/^Bearer ([^\s]{1,8192})$/.exec(auth||'')?.[1]
  return token?{operation,url:u.href,method:'GET',credential:token}:null
}
export function googleReadOperation(url:string):GoogleOperation|null{
  try{
    const u=new URL(url)
    if(u.origin==='https://gmail.googleapis.com')return 'google.gmail.read'
    if(u.origin==='https://people.googleapis.com')return 'google.contacts.read'
    if(u.origin==='https://www.googleapis.com'&&u.pathname.startsWith('/drive/v3/'))return 'google.drive.read'
    if(u.origin==='https://www.googleapis.com'&&u.pathname.startsWith('/calendar/v3/'))return 'google.calendar.read'
  }catch{}
  return null
}
