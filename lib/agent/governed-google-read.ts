// Native Google read/refresh boundary. No model can supply credentials, grant
// permission or execute a mutation. Each token is checked against the current
// authenticated owner, including refreshed calendar tokens that are not stored.
import {createHash} from 'node:crypto'
import {supabaseAdmin} from '@/lib/supabase-admin'
import {decryptGoogleToken} from '@/lib/security/google-token-crypto'
import {exactSessionOwnerId} from '@/lib/dashboard/owner-identity'
import {capabilityPermissionLevel} from './adaptive-autonomy'
import type {AgentCapability} from './policy'
import {gmailConsentState} from './gmail-consent'
import {selectedModelOwner,GovernedModelError} from './governed-model-call'
import {currentGovernedRun,currentGovernedForeground,foregroundRuntime,foregroundInTime,withGovernedForeground,bindGovernedForegroundOwner,withGovernedPersonalRun} from './governed-run-context'
import {openPersonalGovernedRuntimeForOwner,type GovernedRuntime} from './governed-runtime'
import {exactCalendarAccount} from './governed-calendar-create'
import {googleRequestShape,type GoogleOperation,type GoogleRequest} from './governed-connector-shapes'
type Family='calendar'|'workspace'
type TokenBinding={owner:string;family:Family;sourceHash:string;expiresAt:number}
type CredentialSnapshot={refreshHashes:ReadonlySet<string>;accessHashes:ReadonlySet<string>}
const hash=(value:string)=>createHash('sha256').update(value).digest('hex')
const family=(op:GoogleOperation):Family=>op.startsWith('google.calendar.')?'calendar':'workspace'
const minted=new WeakMap<GovernedRuntime,Map<string,TokenBinding>>()
const allowedLevel=(x:unknown)=>['read','draft','ask','auto'].includes(String(x))
function nonemptyHash(raw:unknown):string|null{
  try{const token=decryptGoogleToken(typeof raw==='string'?raw:'');return token?hash(token):null}catch{return null}
}
function addHash(set:Set<string>,value:unknown){const key=nonemptyHash(value);if(key)set.add(key)}
async function readCredentialSnapshot(owner:string,which:Family):Promise<CredentialSnapshot|null>{
  const r=await supabaseAdmin.from('users').select('telegram_id::text,access_status,google_calendar_connected,google_refresh_token,gmail_connected,gmail_refresh_token,gmail_access_token').eq('telegram_id',owner).maybeSingle()
  if(r.error||typeof r.data?.telegram_id!=='string'||exactSessionOwnerId(r.data.telegram_id)!==owner||r.data.access_status!=='active')return null
  const refreshHashes=new Set<string>(),accessHashes=new Set<string>()
  if(which==='calendar'){
    if(r.data.google_calendar_connected===true)addHash(refreshHashes,r.data.google_refresh_token)
    const rows=await supabaseAdmin.from('google_calendar_accounts').select('refresh_token').eq('telegram_id',owner).limit(21)
    if(rows.error||!Array.isArray(rows.data)||rows.data.length>20)return null
    for(const row of rows.data)addHash(refreshHashes,row.refresh_token)
  }else{
    if(r.data.gmail_connected===true){addHash(refreshHashes,r.data.gmail_refresh_token);addHash(accessHashes,r.data.gmail_access_token)}
    const rows=await supabaseAdmin.from('gmail_accounts').select('refresh_token,access_token').eq('telegram_id',owner).is('disconnected_at',null).limit(21)
    if(rows.error||!Array.isArray(rows.data)||rows.data.length>20)return null
    for(const row of rows.data){addHash(refreshHashes,row.refresh_token);addHash(accessHashes,row.access_token)}
  }
  return {refreshHashes,accessHashes}
}
export function credentialAuthorized(request:GoogleRequest,owner:string,snapshot:CredentialSnapshot,binding:TokenBinding|undefined,now:number):boolean{
  if(!Number.isFinite(now)||exactSessionOwnerId(owner)!==owner)return false
  const key=hash(request.credential)
  if(request.operation.endsWith('.refresh'))return snapshot.refreshHashes.has(key)
  if(snapshot.accessHashes.has(key))return true
  return !!binding&&binding.owner===owner&&binding.family===family(request.operation)&&binding.expiresAt>now&&snapshot.refreshHashes.has(binding.sourceHash)
}
async function permission(owner:string,op:GoogleOperation):Promise<boolean>{
  const permitted=async(c:AgentCapability)=>allowedLevel(await capabilityPermissionLevel(owner,c))
  if(op==='google.calendar.move'||op==='google.calendar.delete'||op==='google.calendar.booking.create'||op==='google.calendar.create')return ['ask','auto'].includes(String(await capabilityPermissionLevel(owner,'calendar')))
  if(op.startsWith('google.calendar.'))return permitted('calendar')
  if(op==='google.gmail.read')return (await gmailConsentState(owner))==='on'&&await permitted('email')
  if(op==='google.gmail.send')return (await gmailConsentState(owner))==='on'&&['draft','ask','auto'].includes(String(await capabilityPermissionLevel(owner,'email')))
  if(op==='google.drive.read')return permitted('files')
  if(op==='google.contacts.read')return permitted('contacts')
  // Workspace's refresh credential may also authorize Drive/Contacts. Gmail
  // read consent is still required before any mailbox call.
  return await permitted('files')||await permitted('contacts')||(await gmailConsentState(owner))==='on'&&await permitted('email')
}
// One owner-bound allowance for a whole background mailbox read, including
// token refresh. Recheck Gmail-specific consent even on the shared refresh API.
export async function withGovernedGmailReadBatch<T>(rawOwner: string | number, work: () => Promise<T>): Promise<T> {
  const owner = exactSessionOwnerId(rawOwner)
  if (!owner) throw new GovernedModelError('connector_identity_mismatch')
  const selected = selectedModelOwner(owner)
  if (selected.kind === 'legacy') return work()
  if (selected.kind !== 'governed' || selected.owner !== owner) throw new GovernedModelError('connector_identity_mismatch')
  return withGovernedForeground(async () => {
    bindGovernedForegroundOwner(owner, true)
    const parent = currentGovernedRun()
    const inTime = () => foregroundInTime(owner) && (!parent || parent.inTime())
    const runtime = parent?.runtime ?? await foregroundRuntime(owner, () => openPersonalGovernedRuntimeForOwner(owner))
    if (!runtime) throw new GovernedModelError('policy_unavailable')
    return withGovernedPersonalRun(owner, runtime, inTime, work, () => permission(owner, 'google.gmail.read'))
  }, 25_000)
}
type SendAuthority={actorId:string;senderAccount:string;expectedBody:string;authorize:()=>Promise<boolean>}
type BookingAuthority={actorId:string;credentialKey:string;expectedUrl:string;expectedBody:string;authorize:()=>Promise<boolean>}
type CreateAuthority=BookingAuthority&{secondaryCalendar?:string}
type MoveAuthority=CreateAuthority&{expectedEtag:string}
type DeleteAuthority=Omit<MoveAuthority,'expectedBody'>
type WriteAuthority=({kind:'gmail'}&SendAuthority)|({kind:'calendar'}&MoveAuthority)|({kind:'calendar_booking'}&BookingAuthority)|({kind:'calendar_create'}&CreateAuthority)|({kind:'calendar_delete';expectedBody:undefined}&DeleteAuthority)
async function calendarMutationSnapshot(owner:string,actorId:string,credentialKey:string,secondaryCalendar?:string):Promise<CredentialSnapshot|null>{
  const r=await supabaseAdmin.from('users').select('id,telegram_id::text,access_status,google_calendar_connected,google_refresh_token').eq('id',actorId).eq('telegram_id',owner).maybeSingle()
  if(r.error||r.data?.id!==actorId||typeof r.data.telegram_id!=='string'||exactSessionOwnerId(r.data.telegram_id)!==owner||r.data.access_status!=='active')return null
  if(secondaryCalendar){
    const extra=await supabaseAdmin.from('google_calendar_accounts').select('email,refresh_token').eq('telegram_id',owner).eq('email',secondaryCalendar).maybeSingle()
    if(extra.error||extra.data?.email!==secondaryCalendar||nonemptyHash(extra.data.refresh_token)!==credentialKey)return null
  }else if(r.data.google_calendar_connected!==true||nonemptyHash(r.data.google_refresh_token)!==credentialKey)return null
  return {refreshHashes:new Set([credentialKey]),accessHashes:new Set<string>()}
}
async function primarySendSnapshot(owner:string,actorId:string,senderAccount:string):Promise<CredentialSnapshot|null>{
  const r=await supabaseAdmin.from('users').select('id,telegram_id::text,access_status,gmail_connected,gmail_send_connected,gmail_email,gmail_refresh_token,gmail_access_token').eq('id',actorId).eq('telegram_id',owner).maybeSingle()
  if(r.error||r.data?.id!==actorId||typeof r.data.telegram_id!=='string'||exactSessionOwnerId(r.data.telegram_id)!==owner||r.data.access_status!=='active'||r.data.gmail_connected!==true||r.data.gmail_send_connected!==true||String(r.data.gmail_email||'').trim().toLowerCase()!==senderAccount)return null
  const refreshHashes=new Set<string>(),accessHashes=new Set<string>()
  addHash(refreshHashes,r.data.gmail_refresh_token);addHash(accessHashes,r.data.gmail_access_token)
  return {refreshHashes,accessHashes}
}
type Deps={
  selection:()=>ReturnType<typeof selectedModelOwner>
  open:()=>Promise<GovernedRuntime|null>
  now:()=>number
  permission:(owner:string,op:GoogleOperation)=>Promise<boolean>
  snapshot:(owner:string,family:Family)=>Promise<CredentialSnapshot|null>
  fetcher:typeof fetch
}
export async function governedGoogleFetch(operation:GoogleOperation,url:string,init:RequestInit={},explicit?:string|number,deps?:Deps):Promise<Response>{
  if(operation==='google.gmail.send'||operation==='google.calendar.move'||operation==='google.calendar.delete'||operation==='google.calendar.booking.create'||operation==='google.calendar.create')throw new GovernedModelError('exact_send_approval_required')
  return governedGoogleRequest(operation,url,init,explicit,deps)
}
// Only the existing claimed Gmail send executor may provide this trusted
// callback and exact wire body. Read connectors cannot invoke this lane.
export async function governedApprovedGmailFetch(url:string,init:RequestInit,owner:string,authority:SendAuthority,deps?:Deps):Promise<Response>{
  if(!authority?.actorId||typeof authority.senderAccount!=='string'||!authority.senderAccount.trim()||typeof authority.expectedBody!=='string'||typeof authority.authorize!=='function'||init.body!==authority.expectedBody)throw new GovernedModelError('exact_send_approval_required')
  return governedGoogleRequest('google.gmail.send',url,init,owner,deps,{...authority,kind:'gmail'})
}
export async function governedApprovedCalendarMoveFetch(url:string,init:RequestInit,owner:string,authority:MoveAuthority,deps?:Deps):Promise<Response>{
  if(!authority?.actorId||!(/^[a-f0-9]{64}$/).test(authority.credentialKey)||url!==authority.expectedUrl||init.body!==authority.expectedBody||new Headers(init.headers).get('if-match')!==authority.expectedEtag||typeof authority.authorize!=='function')throw new GovernedModelError('exact_calendar_approval_required')
  validateSecondaryCalendar(authority.secondaryCalendar)
  return governedGoogleRequest('google.calendar.move',url,init,owner,deps,{...authority,kind:'calendar'})
}
export async function governedApprovedBookingCalendarFetch(url:string,init:RequestInit,owner:string,authority:BookingAuthority,deps?:Deps):Promise<Response>{
  if(!authority?.actorId||!/^[a-f0-9]{64}$/.test(authority.credentialKey)||url!==authority.expectedUrl||init.body!==authority.expectedBody||typeof authority.authorize!=='function')throw new GovernedModelError('exact_calendar_approval_required')
  return governedGoogleRequest('google.calendar.booking.create',url,init,owner,deps,{...authority,kind:'calendar_booking'})
}
export async function governedApprovedCalendarCreateFetch(url:string,init:RequestInit,owner:string,authority:CreateAuthority,deps?:Deps):Promise<Response>{
  if(!authority?.actorId||!/^[a-f0-9]{64}$/.test(authority.credentialKey)||url!==authority.expectedUrl||init.body!==authority.expectedBody||typeof authority.authorize!=='function')throw new GovernedModelError('exact_calendar_approval_required')
  validateSecondaryCalendar(authority.secondaryCalendar)
  return governedGoogleRequest('google.calendar.create',url,init,owner,deps,{...authority,kind:'calendar_create'})
}
export async function governedApprovedCalendarDeleteFetch(url:string,init:RequestInit,owner:string,authority:DeleteAuthority,deps?:Deps):Promise<Response>{
  if(!authority?.actorId||!/^[a-f0-9]{64}$/.test(authority.credentialKey)||url!==authority.expectedUrl||
    init.body!==undefined||new Headers(init.headers).get('if-match')!==authority.expectedEtag||typeof authority.authorize!=='function')throw new GovernedModelError('exact_calendar_approval_required')
  validateSecondaryCalendar(authority.secondaryCalendar)
  return governedGoogleRequest('google.calendar.delete',url,init,owner,deps,{...authority,kind:'calendar_delete',expectedBody:undefined})
}
function validateSecondaryCalendar(account:string|undefined){
  if(account!==undefined&&(typeof account!=='string'||account.length>254||!exactCalendarAccount.test(account)||account!==account.toLowerCase()))throw new GovernedModelError('exact_calendar_approval_required')
}
async function governedGoogleRequest(operation:GoogleOperation,url:string,init:RequestInit={},explicit?:string|number,deps?:Deps,write?:WriteAuthority):Promise<Response>{
  const select=()=>deps?deps.selection():selectedModelOwner(explicit)
  const selected=select()
  const parent=currentGovernedRun(),foreground=currentGovernedForeground()
  if(parent&&(selected.kind!=='governed'||selected.owner!==parent.owner||!parent.inTime()))throw new GovernedModelError('connector_scope_mismatch')
  if(selected.kind==='legacy'){
    if(write||foreground?.governanceRequired)throw new GovernedModelError('connector_scope_mismatch')
    return (deps?.fetcher||fetch)(url,init)
  }
  if(selected.kind!=='governed')throw new GovernedModelError('connector_identity_mismatch')
  const owner=selected.owner,now=deps?.now||Date.now
  const pinned:RequestInit={...init,headers:new Headers(init.headers),body:init.body instanceof URLSearchParams?new URLSearchParams(init.body):init.body,redirect:'error'}
  const request=googleRequestShape(operation,url,pinned)
  if(!request)throw new GovernedModelError('unreviewed_connector_shape')
  const runtime=parent?parent.runtime:foreground?await foregroundRuntime(owner,()=>deps?deps.open():openPersonalGovernedRuntimeForOwner(owner)):deps?await deps.open():null
  if(!runtime)throw new GovernedModelError('policy_unavailable')
  const deadline=now()+15_000,which=family(operation)
  const stillGoverned=()=>{
    const latest=select()
    return latest.kind==='governed'&&latest.owner===owner
  }
  const check=async()=>{
    if(!stillGoverned())return false
    if(write&&(pinned.body!==write.expectedBody||await write.authorize()!==true||write.kind==='gmail'&&operation!=='google.gmail.send'||write.kind==='calendar'&&(operation!=='google.calendar.move'||request.url!==write.expectedUrl||new Headers(pinned.headers).get('if-match')!==write.expectedEtag)||write.kind==='calendar_delete'&&(operation!=='google.calendar.delete'||request.url!==write.expectedUrl||new Headers(pinned.headers).get('if-match')!==write.expectedEtag)||write.kind==='calendar_booking'&&(operation!=='google.calendar.booking.create'||request.url!==write.expectedUrl)||write.kind==='calendar_create'&&(operation!=='google.calendar.create'||request.url!==write.expectedUrl)))return false
    if(parent&&await parent.authorize()!==true)return false
    if(!(await (deps?.permission||permission)(owner,operation)))return false
    const current=deps?await deps.snapshot(owner,which):write?.kind==='gmail'?await primarySendSnapshot(owner,write.actorId,write.senderAccount):write?await calendarMutationSnapshot(owner,write.actorId,write.credentialKey,write.kind==='calendar_booking'?undefined:write.secondaryCalendar):await readCredentialSnapshot(owner,which)
    return !!current&&credentialAuthorized(request,owner,current,minted.get(runtime)?.get(hash(request.credential)),now())&&(!parent||await parent.authorize()===true)&&(!write||await write.authorize()===true)&&stillGoverned()
  }
  const inTime=()=>now()<deadline&&!pinned.signal?.aborted&&(parent?parent.inTime():foreground?foregroundInTime(owner):!!deps)
  const r=await runtime.boundedConnector(operation,request.url,request.method,check,async()=>{
    const signal=AbortSignal.timeout(12_000)
    const response=await (deps?.fetcher||fetch)(request.url,{...pinned,signal:pinned.signal?AbortSignal.any([pinned.signal,signal]):signal})
    // Definite provider rejection is a completed HTTP attempt, not successful
    // work. Transport errors and ambiguous server outcomes remain reserved.
    if(!response.ok&&![400,401,403,404,409,410,412,422,429].includes(response.status))throw Error('google_transport_outcome_unverified')
    if(response.ok&&operation==='google.calendar.delete'&&response.status!==204)throw Error('calendar_delete_receipt_unverified')
    if(response.ok&&operation==='google.calendar.create'){
      const value=await response.clone().json().catch(()=>null)
      if(value?.id!==JSON.parse(String(pinned.body)).id||value?.status!=='confirmed')throw Error('calendar_create_receipt_unverified')
    }
    if(response.ok&&operation==='google.calendar.move'){
      const value=await response.clone().json().catch(()=>null)
      const id=decodeURIComponent(new URL(request.url).pathname.split('/').at(-1)||'')
      if(value?.id!==id||value?.status==='cancelled')throw Error('calendar_move_receipt_unverified')
    }
    if(response.ok&&operation==='google.gmail.send'){
      const value=await response.clone().json().catch(()=>null)
      if(typeof value?.id!=='string'||!value.id||value.id.length>200||typeof value?.threadId!=='string'||!value.threadId||value.threadId.length>200)throw Error('gmail_send_receipt_unverified')
    }
    if(response.ok&&operation.endsWith('.refresh')){
      const value=await response.clone().json().catch(()=>null) as {access_token?:unknown;expires_in?:unknown}|null
      if(typeof value?.access_token!=='string'||!value.access_token||value.access_token.length>8192||typeof value.expires_in!=='number'||!Number.isFinite(value.expires_in)||value.expires_in<=0)throw Error('google_refresh_receipt_invalid')
      const tokens=minted.get(runtime)||new Map<string,TokenBinding>()
      if(tokens.size>=50)throw Error('google_refresh_scope_limit')
      tokens.set(hash(value.access_token),{owner,family:which,sourceHash:hash(request.credential),expiresAt:now()+Math.min(value.expires_in,3600)*1000})
      minted.set(runtime,tokens)
    }
    return response
  },inTime)
  if(r.state!=='completed')throw new GovernedModelError(r.reason)
  return r.value
}
