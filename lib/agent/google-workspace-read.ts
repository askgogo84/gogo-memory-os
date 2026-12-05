import { currentGovernedForeground, currentGovernedRun } from './governed-run-context'

async function governedRead(operation:import('@/lib/agent/governed-connector-shapes').GoogleOperation,url:string,init:RequestInit={},owner?:string|number){
  if((globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT!=='1'&&!currentGovernedRun()&&!currentGovernedForeground()?.governanceRequired)return fetch(url,init)
  return (await import('@/lib/agent/governed-google-read')).governedGoogleFetch(operation,url,init,owner)
}
import {decodeHtmlEntities,formatEmailSnippet} from '@/lib/security/email-redaction'
export {decodeHtmlEntities,formatEmailSnippet,redactEmailAuthSecrets} from '@/lib/security/email-redaction'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { extractServerlessPdfText } from '@/lib/services/pdf-js-serverless'
import { refreshGmailAccessToken } from '@/lib/google-gmail'
import { redactSecretShapedText } from '@/lib/bot/memory-redaction'
import { decryptGoogleToken, encryptGoogleToken, hasGoogleTokenEncryptionKey, isEncryptedGoogleToken } from '@/lib/security/google-token-crypto'
import type { AgentActor } from './actor'

const MAX_EMAILS = 6
const MAX_CONTACTS = 8
const MAX_FILES = 8
const MAX_FILE_TEXT = 60_000
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
const MAX_ATTACHMENT_MESSAGES = 3

const STOP = new Set([
  'about','after','attached','attachment','attachments','before','brief','drive','email','emails','file','files','find','from','gmail','google','inbox','latest','message','messages','read','recent','search','show','the','this','with','workspace','unread','please','look','looking','need','meeting','document','documents','use','using',
  // 5 Dec production: "Find the latest email from Vercel and summarise it" searched Gmail for the words "and" and
  // "summarise" as well as the sender, so nothing matched. These are instructions to Gogo, not things in the mail.
  'and','then','summarise','summarize','summarised','summarized','tell','what','says','said','for','that','have','has','any','did','you','can','could','newest','got','get','give',
])

function clean(value: unknown, max = 1200) {
  return redactSecretShapedText(decodeHtmlEntities(String(value ?? '')).replace(/\s+/g, ' ').trim().slice(0, max))
}

export function workspaceSearchTerms(input: string, maxTerms = 6) {
  const quoted = Array.from(String(input || '').matchAll(/["“]([^"”]{2,80})["”]/g)).map((m) => m[1])
  const words = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9@._'-]+/g, ' ')
    .split(/\s+/)
    .map((x) => x.trim())
    .filter((x) => x.length > 2 && !STOP.has(x))
  const out:string[]=[]
  for (const term of [...quoted, ...words]) {
    const safe = clean(term, 80)
    if (safe && !out.some((x) => x.toLowerCase() === safe.toLowerCase())) out.push(safe)
    if (out.length >= maxTerms) break
  }
  return out
}

// "show my latest email from Google" names a sender. That is a Gmail from: constraint, not a keyword:
// a keyword search for "google" would match any mail that mentions Google, and dropping it returns the
// five newest messages of anyone. Returns the sender and the sentence without the "from X" clause.
export function extractEmailSender(input: string): { sender: string | null; rest: string } {
  const raw = String(input || '').replace(/\s+/g, ' ').trim()
  const m = raw.match(/\b(?:e-?mails?|mails?|messages?|notifications?|alerts?)\s+(?:sent\s+)?(?:from|by)\s+(?!(?:the\s+)?(?:last|past)\s+(?:2|two)\s+days\b)([A-Za-z0-9][A-Za-z0-9 .&'@_-]{0,40}?)(?=\s*(?:[?.!,;]|$|\b(?:about|regarding|with|containing|that|which|and|then|please|today|yesterday|last|this)\b))/i)
  if (!m) return { sender: null, rest: raw }
  const sender = m[1].replace(/\s+/g, ' ').trim().replace(/[()"\\]/g, '')
  if (!sender) return { sender: null, rest: raw }
  // "unread emails from today" (23 Oct live): a time, not a sender.
  if (/^(?:today|yesterday|tonight|this (?:morning|week|month)|last (?:week|night|month|\d+ days?)|the (?:last|past) \w+(?: days?)?|now)$/i.test(sender)) return { sender: null, rest: raw }
  return { sender, rest: raw.replace(m[0], ' ').replace(/\s+/g, ' ').trim() }
}

type ExtraAccount = import('./gmail-accounts').ExtraGmailAccount
async function credentials(actor: AgentActor, account?: ExtraAccount | null) {
  if (account) return { gmail_connected: true, gmail_email: account.email, gmail_access_token: account.accessToken, gmail_refresh_token: account.refreshToken } as any
  const { data, error } = await supabaseAdmin.from('users')
    .select('gmail_connected,gmail_access_token,gmail_refresh_token,gmail_email')
    .eq('telegram_id', actor.legacyTelegramId).maybeSingle()
  if (error) throw new Error(`workspace_credentials_failed:${error.message}`)
  if (!data?.gmail_connected) throw new Error('workspace_not_connected')
  if (!data.gmail_access_token && !data.gmail_refresh_token) throw new Error('workspace_reconnect_required')

  const accessStored=String(data.gmail_access_token||'')
  const refreshStored=String(data.gmail_refresh_token||'')
  const access=decryptGoogleToken(accessStored)
  const refresh=decryptGoogleToken(refreshStored)

  // Backward-compatible one-time migration for the two pre-encryption connections:
  // once the Vercel encryption key exists, the first Workspace read rewrites any
  // legacy plaintext token into authenticated ciphertext.
  if (hasGoogleTokenEncryptionKey() &&
      ((accessStored && !isEncryptedGoogleToken(accessStored)) ||
       (refreshStored && !isEncryptedGoogleToken(refreshStored)))) {
    const patch:any={}
    if(accessStored&&!isEncryptedGoogleToken(accessStored))patch.gmail_access_token=encryptGoogleToken(accessStored)
    if(refreshStored&&!isEncryptedGoogleToken(refreshStored))patch.gmail_refresh_token=encryptGoogleToken(refreshStored)
    const {error:migrateError}=await supabaseAdmin.from('users').update(patch).eq('telegram_id',actor.legacyTelegramId)
    if(migrateError)throw new Error(`workspace_token_migration_failed:${migrateError.message}`)
  }

  return {...data,gmail_access_token:access,gmail_refresh_token:refresh} as any
}

async function refresh(actor: AgentActor, refreshToken: string, account?: ExtraAccount | null) {
  const token = await refreshGmailAccessToken(refreshToken)
  if (!token) throw new Error('workspace_reconnect_required')
  if (account) {
    // Revocation can race this network refresh. Only issue a new Gmail read if
    // the exact owner's account is still connected when the token is persisted.
    // Unknown or failed persistence is NOT successful authorization.
    await import('./gmail-accounts').then(m => m.saveExtraAccessToken(actor.legacyTelegramId, account.id, token))
    return token
  }
  const { error } = await supabaseAdmin.from('users').update({ gmail_access_token: encryptGoogleToken(token) }).eq('telegram_id', actor.legacyTelegramId)
  if (error) console.error('WORKSPACE_ACCESS_TOKEN_PERSIST_FAILED:', error.message)
  return token
}

async function composioDriveFor(actor: AgentActor): Promise<((url:string)=>Promise<Response>)|null> {
  try{
    const c:any=await import('@/lib/connectors/composio-gmail')
    if(typeof c?.composioConfigured!=='function'||!c.composioConfigured())return null
    // Credential selection is owner-bound; raw phone numbers cannot expand accounts.
    const ids=[String(actor.legacyTelegramId)]
    const account=await c.activeDriveAccount(ids)
    if(!account)console.log('COMPOSIO_DRIVE_NONE:',JSON.stringify({ids:ids.map(v=>`${v.slice(0,1)}…${v.slice(-4)}`)}))
    return account?(url:string)=>c.composioDriveFetch(account,url):null
  }catch(err:any){console.error('COMPOSIO_DRIVE_LOOKUP_FAILED:',String(err?.message||err).slice(0,160));return null}
}

// A scan-local verifier may return a non-OK profile response so the existing
// refresh/error path applies, but may never substitute message data.
type MailboxVerifier = (token:string, savedAddress:unknown)=>Promise<Response|null>

function fixedWindowMailboxVerifier():MailboxVerifier {
  let expected:string|undefined
  const verified=new Map<string,Promise<Response|null>>()
  const address=(value:unknown)=>typeof value==='string'&&value.length<=254&&/^[^\s@]+@[^\s@]+$/.test(value.trim())?value.trim().toLowerCase():null
  return async (token,savedAddress)=>{
    const saved=address(savedAddress)
    if(!saved||!token||(expected!==undefined&&expected!==saved))throw new Error('workspace_email_mailbox_identity_mismatch')
    expected=saved
    let proof=verified.get(token)
    if(!proof){
      // Check the exact credential about to read messages; never reuse proof
      // from a different token or account, including after token refresh.
      proof=(async()=>{
        const response=await governedRead('google.gmail.read','https://gmail.googleapis.com/gmail/v1/users/me/profile',{
          headers:{Authorization:`Bearer ${token}`},cache:'no-store',redirect:'error',
        })
        if(!response.ok)return response
        const profile:any=await response.json().catch(()=>null)
        if(address(profile?.emailAddress)!==saved)throw new Error('workspace_email_mailbox_identity_mismatch')
        return null
      })()
      verified.set(token,proof)
    }
    return proof
  }
}

async function workspaceFetch(actor: AgentActor, url: string, init: RequestInit = {}, account?: ExtraAccount | null, onMailbox?: (address: string) => void, revalidateExtra = false, verifyMailbox?:MailboxVerifier) {
  if (!Number.isSafeInteger(actor.legacyTelegramId) || actor.legacyTelegramId === 0) throw new Error('workspace_owner_invalid')
  // OAuth reach and the user's read preference are separate. Check before even
  // loading credentials; Drive/Contacts retain their independent Workspace access.
  if(url.startsWith('https://gmail.googleapis.com/')){
    const {data:consent,error}=await supabaseAdmin.from('user_consent_settings')
      .select('gmail_enabled').eq('telegram_id',actor.legacyTelegramId).maybeSingle()
    if(error)throw new Error('workspace_email_consent_unavailable')
    // 4 Nov P1 hotfix: Gmail is read only after an affirmative yes (saved when the person connects Gmail).
    if(consent?.gmail_enabled===false)throw new Error('workspace_email_reading_disabled')
    if(consent?.gmail_enabled!==true)throw new Error('workspace_email_consent_missing')
  }
  // Google Drive while AskGogo's own Google verification is pending (24 Oct): use the person's Composio Drive
  // connection when there is one; their own Workspace token is still preferred when it works.
  // 24 Oct live: the native token existed (from a Gmail Send upgrade) but had no Drive scope, so Drive got 403 and
  // the Composio connection was never tried. Composio is now used when native is missing OR answers 401/403.
  let viaComposio:((url:string)=>Promise<Response>)|null=null
  if(url.startsWith('https://www.googleapis.com/drive/v3/')){
    // Unpriced Composio proxy requests must not bypass a selected owner's
    // native connector budget. Existing non-canary fallback is unchanged.
    const guarded=currentGovernedRun()||currentGovernedForeground()?.governanceRequired||
      ((globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT==='1'&&await import('./governed-model-call').then(m=>m.modelGoverned(actor.legacyTelegramId)))
    viaComposio=guarded?null:await composioDriveFor(actor)
    if(viaComposio){
      let native:any=null
      try{native=await credentials(actor)}catch{}
      if(!native&&!currentGovernedRun()&&!currentGovernedForeground()?.governanceRequired)return viaComposio(url)
    }
  }
  // Fixed-window scans must not reuse credentials captured by account discovery
  // after a disconnect or identity change. Keep legacy callers unchanged.
  const recheck = async () => {
    if (revalidateExtra && account) {
      account = await import('./gmail-accounts').then(m => m.revalidateExtraGmailAccount(actor.legacyTelegramId, account!))
    }
  }
  await recheck()
  const creds = await credentials(actor, account)
  let token = String(creds.gmail_access_token || '')
  const refreshForRead = async () => {
    const refreshed = await refresh(actor, String(creds.gmail_refresh_token), account)
    if (revalidateExtra && account) {
      await recheck()
      if (!account.accessToken) throw new Error('gmail_account_revalidation_no_access_token')
      return account.accessToken
    }
    return refreshed
  }
  if (!token && creds.gmail_refresh_token) token = await refreshForRead()

  const run = async (accessToken:string) => {
    const profileFailure=verifyMailbox?await verifyMailbox(accessToken,creds.gmail_email):null
    if(profileFailure)return profileFailure
    const request={...init,headers:{...(init.headers||{}),Authorization:`Bearer ${accessToken}`},cache:'no-store' as const}
    if((globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT!=='1'&&!currentGovernedRun()&&!currentGovernedForeground()?.governanceRequired)return fetch(url,request)
    const op=(await import('./governed-connector-shapes')).googleReadOperation(url)
    if(!op)throw Error('workspace_connector_shape_unreviewed')
    return governedRead(op,url,request,actor.legacyTelegramId)
  }
  let response = await run(token)
  if (response.status === 401 && creds.gmail_refresh_token) {
    token = await refreshForRead()
    response = await run(token)
  }
  if ((response.status === 403 || response.status === 401) && viaComposio && !currentGovernedRun() && !currentGovernedForeground()?.governanceRequired) return viaComposio(url)
  if (response.status === 403) {
    // 20 Nov: 123 of these in two days all read "workspace_scope_required", though a 403 is also a rate limit, a disabled
    // API or a Workspace admin block. The error thrown is unchanged; Google's own reason is logged so the next one can be told apart.
    console.error('WORKSPACE_403:', JSON.stringify(await google403Reason(response, url)))
    throw new Error('workspace_scope_required')
  }
  if(response.ok && onMailbox)onMailbox(String(creds.gmail_email || '').trim().toLowerCase())
  return response
}

/** Google's stated reason for a 403: API family, status and reason codes only. Never the message text, URL query or any token. Pure apart from reading the body. */
export async function google403Reason(response:{clone?:()=>any,text?:()=>Promise<string>}, url:string) {
  let api='other'
  try { const u=new URL(url); api=u.hostname.split('.')[0]+':'+(u.pathname.split('/').filter(Boolean).slice(0,2).join('/')) } catch {}
  let status='', reasons:string[]=[]
  try {
    const body=JSON.parse(String(await (response.clone?response.clone():response).text()).slice(0,4000))
    status=String(body?.error?.status||'').replace(/[^A-Z_]/g,'').slice(0,40)
    const found=[...(Array.isArray(body?.error?.errors)?body.error.errors.map((e:any)=>e?.reason):[]),...(Array.isArray(body?.error?.details)?body.error.details.map((d:any)=>d?.reason):[])]
    reasons=[...new Set(found.map((r:any)=>String(r||'').replace(/[^A-Za-z_]/g,'').slice(0,50)).filter(Boolean))].slice(0,4)
  } catch {}
  return {api:api.slice(0,60),status,reasons}
}

function header(headers:any[], name:string) {
  return String((headers || []).find((x:any) => String(x?.name || '').toLowerCase() === name.toLowerCase())?.value || '')
}

/** What the mail classifier needs beyond subject and sender: Gmail's own labels and whether list headers are present.
 * 20 Nov: without these a promotion from "mail@…" was read as a person waiting on a reply.
 * Presence only for the list headers: their values are often per-recipient tokenised links and are never needed. Pure. */
export function gmailClassifierFields(data:any) {
  const headers=Array.isArray(data?.payload?.headers)?data.payload.headers:[]
  return {
    labelIds:Array.isArray(data?.labelIds)?data.labelIds.map(String).slice(0,40):[] as string[],
    listUnsubscribe:header(headers,'List-Unsubscribe')?'present':null,
    listId:header(headers,'List-Id')?'present':null,
    precedence:clean(header(headers,'Precedence'),80)||null,
    autoSubmitted:clean(header(headers,'Auto-Submitted'),80)||null,
  }
}

async function gmailMetadata(actor:AgentActor, id:string, auditBody=false, account?:ExtraAccount|null, includeMailbox=false, requireExactId=false, revalidateExtra=false, verifyMailbox?:MailboxVerifier) {
  const url=`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=${auditBody?'full':'metadata'}&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=List-Unsubscribe&metadataHeaders=List-Id&metadataHeaders=Precedence&metadataHeaders=Auto-Submitted`
  let mailbox = ''
  const response=await workspaceFetch(actor,url,{},account,includeMailbox ? address => {mailbox=address} : undefined,revalidateExtra,verifyMailbox)
  if(!response.ok)throw new Error(`workspace_email_message_failed:${response.status}`)
  const data:any=await response.json()
  if(requireExactId && data?.id!==id)throw new Error('workspace_email_message_identity_mismatch')
  const headers=data?.payload?.headers||[]
  // Read inline text only: no attachment downloads, remote images or HTML execution.
  const parts=auditBody?flattenMimeParts(data?.payload).filter(p=>!p.filename&&p.body?.data):[]
  const plain=parts.filter(p=>p.mimeType==='text/plain')
  const selected=plain.length?plain:parts.filter(p=>p.mimeType==='text/html')
  const body=selected.slice(0,8).map(p=>decodeBase64Url(String(p.body.data).slice(0,90_000)).toString('utf8').slice(0,60_000)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]+>/g,' ')).join(' ')
  return {
    id:String(data?.id||id),
    threadId:String(data?.threadId||''),
    subject:formatEmailSnippet(header(headers,'Subject')||'(No subject)',240),
    from:formatEmailSnippet(header(headers,'From')||'Unknown sender',240),
    to:formatEmailSnippet(header(headers,'To'),240),
    date:clean(header(headers,'Date'),120),
    snippet:formatEmailSnippet(data?.snippet||''),
    ...gmailClassifierFields(data),
    ...(account?{account:account.email}:{}),
    ...(includeMailbox && mailbox ? { mailbox } : {}),
    ...(auditBody?{evidence:formatEmailSnippet(body||data?.snippet||'',5000)}:{}),
  }
}

// Every Google account the person connected (6 Nov, owner: gmail.com and tipplr.in): the primary (null) first,
// then the extras. An extra account that fails is logged and skipped, never a reason to lose the primary's results.
type ExtraAccountDiscoveryStatus = import('./gmail-accounts').ExtraGmailDiscoveryStatus
async function allAccounts(actor:AgentActor,onDiscovery?:(status:ExtraAccountDiscoveryStatus)=>void):Promise<(ExtraAccount|null)[]> {
  const extras:ExtraAccount[]=await import('./gmail-accounts').then(async m=>{
    if(onDiscovery&&typeof m?.listExtraGmailAccountsWithCoverage==='function'){
      const result=await m.listExtraGmailAccountsWithCoverage(actor.legacyTelegramId)
      onDiscovery(result.status)
      return result.accounts
    }
    return typeof m?.listExtraGmailAccounts==='function'?m.listExtraGmailAccounts(actor.legacyTelegramId):[]
  }).catch(()=>[])
  return [null,...extras]
}
async function acrossAccounts<T>(actor:AgentActor, read:(account:ExtraAccount|null)=>Promise<T[]>,onDiscovery?:(status:ExtraAccountDiscoveryStatus)=>void):Promise<T[]> {
  // The primary first: its consent and connection checks decide whether any mail is read at all.
  const out:T[]=await read(null)
  const extras=(await allAccounts(actor,onDiscovery)).filter((a):a is ExtraAccount=>!!a)
  const settled=await Promise.allSettled(extras.map(read))
  settled.forEach((s,i)=>{
    if(s.status==='fulfilled')out.push(...s.value)
    else console.error('WORKSPACE_EXTRA_ACCOUNT_FAILED:',JSON.stringify({email:extras[i]?.email,error:String(s.reason?.message||s.reason).slice(0,100)}))
  })
  return out
}

/** Read-only provider check for the self-diagnostic (21 Nov): one GET of the primary account's Gmail profile through the
 *  same consent gate and credentials as every Gmail read. Returns the address Google reports, never message content. */
export async function probeWorkspaceGmail(actor:AgentActor):Promise<{email:string|null;checkedAt:string}> {
  const response=await workspaceFetch(actor,'https://gmail.googleapis.com/gmail/v1/users/me/profile')
  if(!response.ok)throw new Error(`workspace_gmail_profile_failed:${response.status}`)
  const data:any=await response.json().catch(()=>null)
  return {email:typeof data?.emailAddress==='string'?data.emailAddress.slice(0,200):null,checkedAt:new Date().toISOString()}
}

/** Messages for an exact Gmail query (newest first), metadata only. */
export async function searchWorkspaceEmailsByQuery(actor:AgentActor, q:string, maxResults=5) {
  const params=new URLSearchParams({maxResults:String(Math.max(1,Math.min(10,Math.floor(maxResults||5)))),q})
  const messages=await acrossAccounts(actor,async account=>{
    const response=await workspaceFetch(actor,`https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`,{},account)
    if(!response.ok)throw new Error(`workspace_email_search_failed:${response.status}`)
    const data:any=await response.json()
    const ids=(Array.isArray(data?.messages)?data.messages:[]).map((x:any)=>String(x?.id||'')).filter(Boolean)
    return Promise.all(ids.map((id:string)=>gmailMetadata(actor,id,false,account)))
  })
  return messages.filter(Boolean).sort((a:any,b:any)=>(Date.parse(b.date||'')||0)-(Date.parse(a.date||'')||0))
}

// Coverage describes only the bounded page of each discovered account, never the
// whole inbox or project. Legacy account discovery is best-effort; a null accountId
// denotes the primary slot for this read, not a durable mailbox identity.
type InboxPageCoverage = {
  accountId: string | null
  status: 'read' | 'failed'
  listed: number | null
  metadataRead: number | null
  metadataFailed: number | null
  notAttempted: number | null
  hasMore: boolean | null
}

type InboxQueryWindow = Readonly<{afterEpochSeconds:number;beforeEpochSeconds:number}>

// Opt-in catch-up is bounded per account and per invocation. A caller can
// replay the same absolute Gmail query after a restart; these are provider
// query bounds, not proof of a complete mailbox or exact message timestamps.
// No cursor or checkpoint is persisted here. Existing callers stay relative.
export async function listRecentWorkspaceInbox(actor:AgentActor, maxResults = 12, maxPages = 1, window?:InboxQueryWindow) {
  if(!Number.isInteger(maxPages)||maxPages<1||maxPages>4)throw new Error('workspace_email_recent_page_budget_invalid')
  let fixedWindow:InboxQueryWindow|undefined
  if(window!==undefined){
    const after=window?.afterEpochSeconds, before=window?.beforeEpochSeconds
    // Accept only bounded integer epoch seconds, not free-form Gmail query
    // fragments, millisecond values, or an unbounded historical scan.
    if(typeof after!=='number'||typeof before!=='number'||!Number.isSafeInteger(after)||!Number.isSafeInteger(before)||
      after<1||before>9_999_999_999||before<=after||before-after>7*86400)throw new Error('workspace_email_recent_window_invalid')
    fixedWindow={afterEpochSeconds:after,beforeEpochSeconds:before}
  }
  const baseParams=new URLSearchParams({
    maxResults:String(Math.max(1,Math.min(20,Math.floor(maxResults||12)))),
    q:fixedWindow?`in:inbox after:${fixedWindow.afterEpochSeconds} before:${fixedWindow.beforeEpochSeconds}`:'in:inbox newer_than:2d',
  })
  const pages:InboxPageCoverage[]=[]
  let accountDiscoveryStatus:ExtraAccountDiscoveryStatus='unavailable'
  const messages=await acrossAccounts(actor,async account=>{
    const accountId=account?.id??null
    const verifyMailbox=fixedWindow?fixedWindowMailboxVerifier():undefined
    // Tokens and message IDs are scoped to this account, never shared with
    // another mailbox. A new invocation always starts at the first page.
    const seenIds=new Set<string>()
    const seenCursors=new Set<string>()
    let pageToken:string|undefined
    let listed=0, metadataRead=0, metadataFailed=0, notAttempted=0, pagesRead=0
    let hasMore:boolean|null=null
    const readable:Awaited<ReturnType<typeof gmailMetadata>>[]=[]
    try {
      for(let page=0;page<maxPages;page++){
        const params=new URLSearchParams(baseParams)
        if(pageToken!==undefined)params.set('pageToken',pageToken)
        const response=await workspaceFetch(actor,`https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`,{},account,undefined,!!fixedWindow,verifyMailbox)
        if(!response.ok)throw new Error(`workspace_email_recent_failed:${response.status}`)
        const data:any=await response.json()
        // Gmail omits messages for an empty page; an explicitly malformed list
        // is not evidence of an empty inbox.
        if(!data||typeof data!=='object'||Array.isArray(data)||(data.messages!==undefined&&!Array.isArray(data.messages))) {
          throw new Error('workspace_email_recent_invalid_page')
        }
        const entries=Array.isArray(data.messages)?data.messages:[]
        const ids=[...new Set<string>(entries.slice(0,20).map((x:any)=>x?.id).filter((id:unknown):id is string=>
          typeof id==='string'&&id.length>0&&!/\s/.test(id)&&id!=='.'&&id!=='..'))].filter(id=>!seenIds.has(id))
        ids.forEach(id=>seenIds.add(id))
        const cursor=data.nextPageToken
        hasMore=entries.length>20?true:cursor===undefined?false:
          typeof cursor==='string'&&cursor.length>0&&!/\s/.test(cursor)?true:null
        if(typeof cursor==='string'&&seenCursors.has(cursor))hasMore=null
        const settled=await Promise.allSettled(ids.map(id=>gmailMetadata(actor,id,false,account,false,true,!!fixedWindow,verifyMailbox)))
        const available=settled.flatMap(x=>x.status==='fulfilled'?[x.value]:[])
        readable.push(...available)
        listed+=entries.length
        metadataRead+=available.length
        metadataFailed+=ids.length-available.length
        notAttempted+=entries.length-ids.length
        pagesRead++
        // Do not proceed beyond an incomplete page, oversized response or
        // repeated cursor. Previously verified evidence remains available.
        if(hasMore!==true||entries.length!==ids.length||available.length!==ids.length||typeof cursor!=='string'||!cursor||/\s/.test(cursor))break
        seenCursors.add(cursor)
        pageToken=cursor
      }
    } catch(error) {
      if(!pagesRead){
        pages.push({accountId,status:'failed',listed:null,metadataRead:null,metadataFailed:null,notAttempted:null,hasMore:null})
        // Preserve existing semantics: a first primary failure propagates;
        // an unavailable extra account leaves other evidence intact.
        throw error
      }
      // A failed continuation is not a complete scan. Keep the pages that
      // were already verified; a subsequent invocation can retry them.
      hasMore=null
    }
    pages.push({accountId,status:'read',listed,metadataRead,metadataFailed,notAttempted,hasMore})
    return readable
  },status=>{accountDiscoveryStatus=status})
  messages.sort((a:any,b:any)=>(Date.parse(b.date||'')||0)-(Date.parse(a.date||'')||0))
  pages.sort((a,b)=>a.accountId===null?(b.accountId===null?0:-1):b.accountId===null?1:a.accountId.localeCompare(b.accountId))
  return {messages,coverage:{accountDiscovery:'best_effort' as const,accountDiscoveryStatus:accountDiscoveryStatus as ExtraAccountDiscoveryStatus,pages,...(fixedWindow?{window:fixedWindow}:{})}}
}

export function workspaceEmailAuditScope(input:string) {
  const text=String(input||'')
  const categoryAudit=/\baudit\b/i.test(text)||(/\bsubscription receipts\b/i.test(text)&&/\brenewal notices\b/i.test(text))
  if(!/\b(gmail|emails?|inbox|mail)\b/i.test(text)||!categoryAudit||!/\b(subscription|subscriptions|renewal|renewals)\b/i.test(text))return null
  const days=Number(text.match(/\b(?:last|past)\s+(\d+)\s+days?\b/i)?.[1]||14)
  const limit=Number(text.match(/\b(?:at most|up to|return|maximum|max)\s+(\d+)\s+messages?\b/i)?.[1]||15)
  if(days<1||days>366||limit<1||limit>20)throw new Error('workspace_email_audit_scope_out_of_range')
  // An audit asks for category alternatives; AND-ing the prose removes real receipts.
  return {days,limit,query:`{subject:receipt subject:invoice subject:renewal subject:renews subject:renewed subject:expiration subject:subscription subject:payment subject:billed subject:charged} newer_than:${days}d -in:spam -in:trash`}
}

// Search is candidate discovery, not proof that every keyword match is a bill.
// Keep explicit receipts, dues and dated renewal notices; do not infer a bill
// from developer threads, newsletters or generic subscription/payment marketing.
export function emailBillingAmounts(evidence:string) {
  // Preserve explicit currency codes instead of inferring USD from "$" or a
  // currency from the account locale. Uppercase ISO codes avoid prose like "all 15".
  const codes=Intl.supportedValuesOf('currency').join('|')
  const pattern=new RegExp(`(?:\\b(?:${codes}|[Rr][Ss]\\.?)\\s*|[₹$£€¥]\\s*)\\d[\\d,]*(?:\\.\\d{1,2})?`,'g')
  return [...new Set(evidence.match(pattern)||[])]
}

export function hasEmailBillingEvidence(message:{subject?:string;evidence?:string;snippet?:string}) {
  const subject=String(message.subject||'')
  const evidence=String(message.evidence||message.snippet||'')
  if(/\(PR #\d+\)|\bpull request\b|\bissue #\d+\b/i.test(subject))return false
  if(/\b(?:read|return|delivery|message) receipts?\b/i.test(subject))return false
  const billingSubject=/\b(receipt|invoice|payment|billed|charged|renewal|renews?|renewed|expiration|expires?)\b/i.test(subject)
  const receiptAmount=/\b(receipt|invoice)\b/i.test(subject)&&emailBillingAmounts(evidence).length>0
  const transaction=/\b(amount (?:paid|due)|paid (?:on|\d|[A-Za-z]+ \d)|payment (?:was|is|of|to|due)|confirm (?:your|the) monthly payment|confirm (?:your|the|monthly) (?:[A-Z]{2,3})?\s*[$₹£€\d]|invoice balance|outstanding (?:balance|dues)|(?:has been|was|is) (?:debited|charged)|bill payment (?:was|is) due)\b/i.test(evidence)
  const renewal=/\b(?:renewal(?: date)?|renews?|expiration(?: date)?|expires?)\s*(?:on|at|:|is)?\s*(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i.test(evidence)
  return receiptAmount||(billingSubject&&transaction)||(/\b(subscription|membership|renewal|renews?|expiration|expires?)\b/i.test(subject)&&renewal)
}

export function formatWorkspaceEmailAudit(result:{messages:any[];audit?:{days:number;limit:number;hasMore:boolean;inspected?:number;excluded?:number}|null}) {
  if(!result.audit)return ''
  const {days,limit,hasMore}=result.audit
  const lines=result.messages.map((m:any,index:number)=>{
    const evidence=String(m.evidence||m.snippet||'')
    // Preserve all amounts as quoted evidence; never decide which amount is a recurring bill.
    const amounts=emailBillingAmounts(evidence)
    const date='(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[/-]\\d{1,2}[/-]\\d{2,4}|\\d{1,2}\\s+[A-Za-z]{3,9}\\s+\\d{4}|[A-Za-z]{3,9}\\s+\\d{1,2},?\\s+\\d{4})'
    const renewal=evidence.match(new RegExp('\\b(?:renewal(?: date)?|renews?|expiration(?: date)?|expires?)\\s*(?:on|at|:|is)?\\s*('+date+')','i'))?.[1]
    return `${index+1}. ${m.subject}\nSender/service evidence: ${m.from}${m.date?`\nEmail date: ${m.date}`:''}\nAmounts/currencies shown: ${amounts.join('; ')||'Not shown in the readable text'}\nRenewal/expiration date: ${renewal||'Not explicitly shown in the readable text'}\nEmail evidence: ${formatEmailSnippet(evidence,700)}`
  })
  const scope=result.audit.inspected!==undefined?`\n${result.audit.inspected} candidate messages checked; ${result.audit.excluded||0} excluded because their readable text did not establish a billing or renewal notice.`:''
  return `Gmail subscription audit · last ${days} days · up to ${limit} messages\nBilling/renewal email evidence (subject search; not a verified active-subscription inventory).${scope}\n\n${lines.length?lines.join('\n\n'):'No billing or renewal evidence found among the checked candidates.'}\n\n${hasMore?'More matching messages exist; this is a bounded audit, not a complete inbox inventory.':'Only matching messages returned by this bounded search were checked.'} Sender names and email text are evidence; subscription status, usage and future charges are not inferred. No email, cancellation, reminder or calendar change was made.`
}

/** Gmail search operators for plain-language filters, and the words they replace. */
export function gmailFiltersFor(input:string, attentionOnly=false):{operators:string[];consumed:Set<string>}{
  const t=String(input||'').toLowerCase()
  const operators:string[]=[],consumed=new Set<string>()
  const use=(re:RegExp,op:string,words:string[])=>{if(re.test(t)){operators.push(op);words.forEach(w=>consumed.add(w))}}
  use(/\bunread\b/,'is:unread',['unread'])
  use(/\b(?:important|priority)\b/,'is:important',['important','priority'])
  if(attentionOnly&&!operators.includes('is:important'))operators.push('is:important')
  use(/\bstarred\b/,'is:starred',['starred'])
  if(/\btoday\b|\bthis morning\b/.test(t)){operators.push('newer_than:1d');['today','morning'].forEach(w=>consumed.add(w))}
  else if(/\byesterday\b/.test(t)){operators.push('newer_than:2d');consumed.add('yesterday')}
  else if(/\b(?:last|past) (?:2|two) days\b/.test(t)){operators.push('newer_than:2d');['last','past','two','2','days','messages','message','search'].forEach(w=>consumed.add(w))}
  else if(/\bthis week\b|\blast 7 days\b|\bpast week\b/.test(t)){operators.push('newer_than:7d');['week','last','past','days'].forEach(w=>consumed.add(w))}
  if(operators.length){
    ;['summarise','summarize','summary','emails','email','mails','mail','inbox','gmail','my','from','all','new','recent','latest','show','read','check','list','what','are','any'].forEach(w=>consumed.add(w))
    if(!operators.some(o=>o.startsWith('in:')))operators.push('in:inbox')
    // A summary of what came in skips promotions and social mail unless asked (23 Oct live: the "unread today"
    // summary led with a Chrome-extension promo and a cricket ad).
    if((attentionOnly||/\b(?:summar|digest|what came in|need(?:s)? (?:my )?(?:attention|reply)|catch me up)/.test(t))&&!/\b(?:promo|promotion|offer|deal|sale|newsletter|social)/.test(t))operators.push('-category:promotions','-category:social')
  }
  return {operators,consumed}
}

export async function searchWorkspaceEmails(actor:AgentActor, input:string, options:{missionText?:string;topic?:'meeting';includeMailbox?:boolean;attentionOnly?:boolean;exactSubject?:string}={}) {
  const stepAudit=workspaceEmailAuditScope(input)
  const audit=stepAudit?(workspaceEmailAuditScope(options.missionText||'')||stepAudit):null
  const exactSubject=options.exactSubject||String(input||'').match(/subject\s+["“]([^"”]{2,240})["”]/i)?.[1]?.trim()
  // An explicit room identifier is the user's matching constraint, not a word
  // to discard after six generic terms such as "connected", "contain" or "link".
  const rooms=[...new Set([...String(input||'').matchAll(/(?:^|[\s(<])(?:https:\/\/)?meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?=$|[\s.,;!?)}\]])/gi)].map(match=>match[1].toLowerCase()))]
  if(rooms.length>1)throw new Error('workspace_email_meeting_link_ambiguous')
  const meetingLink=rooms.length?`meet.google.com/${rooms[0]}`:null
  const senderPart=extractEmailSender(input)
  const terms=meetingLink?[meetingLink]:workspaceSearchTerms(senderPart.rest)
  if(options.topic==='meeting'&&!terms.includes('meeting'))terms.unshift('meeting')
  const subjectQuery=exactSubject?`subject:"${exactSubject.replace(/"/g,'')}"`:''
  // "Summarise my unread emails from today" (23 Oct live): the words "unread"/"today" were searched as text and
  // nothing matched. They are Gmail filters, not keywords.
  const filters=gmailFiltersFor(input,options.attentionOnly)
  if(filters.operators.length){
    for(let i=terms.length-1;i>=0;i--)if(filters.consumed.has(terms[i].toLowerCase()))terms.splice(i,1)
  }
  const q=audit?audit.query:filters.operators.length&&!meetingLink&&!exactSubject
    ? [senderPart.sender?`from:(${senderPart.sender})`:'',...terms,...filters.operators,'-in:spam','-in:trash'].filter(Boolean).join(' ').trim()
    :meetingLink
    ? [subjectQuery,`"${meetingLink}"`,'-in:spam','-in:trash'].filter(Boolean).join(' ')
    : exactSubject?`${subjectQuery} -in:spam -in:trash`:[senderPart.sender?`from:(${senderPart.sender})`:'',...terms,'newer_than:2y'].filter(Boolean).join(' ').trim()
  const maxEmails=audit?.limit||MAX_EMAILS
  const params=new URLSearchParams({maxResults:String(maxEmails)})
  if(q)params.set('q',q)
  const response=await workspaceFetch(actor,`https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`)
  if(!response.ok)throw new Error(`workspace_email_search_failed:${response.status}`)
  const data:any=await response.json()
  const ids=(Array.isArray(data?.messages)?data.messages:[]).slice(0,maxEmails).map((x:any)=>String(x?.id||'')).filter(Boolean)
  const settled=await Promise.allSettled(ids.map((id:string)=>gmailMetadata(actor,id,Boolean(audit),undefined,options.includeMailbox)))
  const failed=settled.find(x=>x.status==='rejected')
  if(failed?.status==='rejected')throw failed.reason
  const candidates=settled.filter((x):x is PromiseFulfilledResult<any>=>x.status==='fulfilled').map(x=>x.value).filter(Boolean)
  const messages=audit?candidates.filter(hasEmailBillingEvidence):candidates
  return {queryTerms:terms,messages,hasMore:Boolean(data?.nextPageToken),audit:audit?{days:audit.days,limit:audit.limit,hasMore:Boolean(data?.nextPageToken),inspected:candidates.length,excluded:candidates.length-messages.length}:null}
}

function contactName(person:any) {
  const primary=(person?.names||[]).find((x:any)=>x?.metadata?.primary)||(person?.names||[])[0]
  return clean(primary?.displayName||'',180)
}

export async function searchWorkspaceContacts(actor:AgentActor, input:string) {
  const terms=workspaceSearchTerms(input,3)
  const query=terms.join(' ').trim()
  if(!query)return {query:'',status:'missing_query' as const,contacts:[]}
  const params=new URLSearchParams({query,readMask:'names,emailAddresses',pageSize:String(MAX_CONTACTS)})
  const response=await workspaceFetch(actor,`https://people.googleapis.com/v1/people:searchContacts?${params}`)
  if(!response.ok)throw new Error(`workspace_contact_search_failed:${response.status}`)
  const data:any=await response.json()
  const contacts=(Array.isArray(data?.results)?data.results:[]).map((row:any)=>row?.person).filter(Boolean).slice(0,MAX_CONTACTS).map((person:any)=>({
    resourceName:clean(person?.resourceName||'',160),
    name:contactName(person),
    emails:(person?.emailAddresses||[]).map((x:any)=>clean(x?.value||'',220)).filter(Boolean).slice(0,3),
  })).filter((x:any)=>x.name||x.emails.length)
  const exact=contacts.filter((x:any)=>x.name.toLowerCase()===query.toLowerCase())
  const usable=(exact.length?exact:contacts).filter((x:any)=>x.emails.length)
  const uniqueEmails=new Set(usable.flatMap((x:any)=>x.emails.map((e:string)=>e.toLowerCase())))
  const status=usable.length===1&&uniqueEmails.size===1?'resolved':usable.length===0?'not_found':'ambiguous'
  return {query,status,contacts:usable}
}

function driveQ(terms:string[]) {
  const safe=terms.slice(0,3).map((term)=>term.replace(/\\/g,'\\\\').replace(/'/g,"\\'"))
  if(!safe.length)return 'trashed = false'
  return `trashed = false and (${safe.map((term)=>`name contains '${term}' or fullText contains '${term}'`).join(' or ')})`
}

/** Exact-title lookup for a content read: `name = '<title>'`, not the broad name/fullText OR search, so an active
 *  Drive does not return "more matches" for a unique title (release review, 22 Oct). */
export function driveExactNameQ(title:string){
  return `trashed = false and name = '${String(title).replace(/\\/g,'\\\\').replace(/'/g,"\\'")}'`
}

export async function searchWorkspaceDrive(actor:AgentActor, input:string, opts:{exactName?:string}={}) {
  const terms=workspaceSearchTerms(input)
  const params=new URLSearchParams({
    q:opts.exactName?driveExactNameQ(opts.exactName):driveQ(terms),
    pageSize:String(MAX_FILES),
    orderBy:'modifiedTime desc',
    fields:'nextPageToken,incompleteSearch,files(id,name,mimeType,modifiedTime,webViewLink,size)',
    spaces:'drive',
  })
  const response=await workspaceFetch(actor,`https://www.googleapis.com/drive/v3/files?${params}`)
  if(!response.ok)throw new Error(`workspace_drive_search_failed:${response.status}`)
  const data:any=await response.json()
  // Drive may omit `files` for an empty result under a fields mask; that is zero files, not an invalid response.
  if (!data || (data.files !== undefined && !Array.isArray(data.files)) || (data.files?.length || 0) > MAX_FILES) throw new Error('workspace_drive_response_invalid')
  const files=(Array.isArray(data?.files)?data.files:[]).slice(0,MAX_FILES).map((file:any)=>({
    id:String(file?.id||''),name:clean(file?.name||'Untitled',240),mimeType:String(file?.mimeType||''),
    modifiedTime:String(file?.modifiedTime||''),webViewLink:String(file?.webViewLink||''),size:Number(file?.size||0)||null,
  })).filter((x:any)=>x.id)
  return {queryTerms:terms,files,hasMore:Boolean(data.nextPageToken || data.incompleteSearch)}
}

async function workspaceText(actor:AgentActor,url:string) {
  const response=await workspaceFetch(actor,url)
  if(!response.ok)throw new Error(`workspace_file_read_failed:${response.status}`)
  const declared=Number(response.headers.get('content-length')||0)
  if(declared>MAX_FILE_TEXT*4)throw new Error('workspace_file_too_large')
  const raw=await response.text()
  return {text:clean(raw.slice(0,MAX_FILE_TEXT),MAX_FILE_TEXT),truncated:raw.length>MAX_FILE_TEXT}
}

export async function readWorkspaceDriveText(actor:AgentActor,file:{id:string;mimeType:string;name?:string}) {
  const id=encodeURIComponent(String(file.id||''))
  const mime=String(file.mimeType||'')
  if(!id)throw new Error('workspace_file_id_missing')
  let content:{text:string;truncated:boolean}
  // 2 Nov live: "summarise the latest document in my Google Drive" picked a Google Slides file and said it could not
  // be read. Drive exports Slides as plain text (each slide's text in order), the same way it exports Docs.
  if(mime==='application/vnd.google-apps.document'||mime==='application/vnd.google-apps.presentation') {
    content=await workspaceText(actor,`https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=${encodeURIComponent('text/plain')}`)
  } else if(mime==='application/vnd.google-apps.spreadsheet') {
    content=await workspaceText(actor,`https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=${encodeURIComponent('text/csv')}`)
  } else if(/^text\//.test(mime)||['application/json','application/xml'].includes(mime)) {
    content=await workspaceText(actor,`https://www.googleapis.com/drive/v3/files/${id}?alt=media`)
  } else {
    return {supported:false,name:clean(file.name||'file',240),mimeType:mime,text:'',truncated:false}
  }
  return {supported:true,name:clean(file.name||'file',240),mimeType:mime,...content}
}

type GmailAttachmentCandidate = {
  messageId:string
  subject:string
  filename:string
  mimeType:string
  attachmentId?:string
  inlineData?:string
  declaredSize:number
  score:number
}

function decodeBase64Url(value:string) {
  return Buffer.from(String(value||'').replace(/-/g,'+').replace(/_/g,'/'),'base64')
}

function flattenMimeParts(part:any, out:any[] = []) {
  if(!part)return out
  out.push(part)
  for(const child of Array.isArray(part?.parts)?part.parts:[])flattenMimeParts(child,out)
  return out
}

function attachmentSupported(filename:string,mimeType:string) {
  const name=filename.toLowerCase()
  const mime=mimeType.toLowerCase()
  return /^text\//.test(mime) || ['application/json','application/xml','application/pdf'].includes(mime) ||
    /\.(txt|md|csv|json|xml|html?|pdf|docx|pptx|xlsx)$/i.test(name) ||
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.openxmlformats-officedocument.presentationml.presentation','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'].includes(mime)
}

function attachmentScore(filename:string,subject:string,input:string,messageRank:number) {
  const terms=workspaceSearchTerms(input,6).map(x=>x.toLowerCase())
  const hay=`${filename} ${subject}`.toLowerCase()
  let score=Math.max(0,6-messageRank)
  if(/brief|agenda|proposal|meeting|notes|deck|presentation|report/i.test(filename))score+=4
  for(const term of terms)if(hay.includes(term))score+=2
  return score
}

async function gmailFullMessage(actor:AgentActor,messageId:string) {
  const response=await workspaceFetch(actor,`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}?format=full`)
  if(!response.ok)throw new Error(`workspace_email_full_failed:${response.status}`)
  return response.json() as Promise<any>
}

async function collectAttachmentCandidates(actor:AgentActor,messages:any[],input:string) {
  const candidates:GmailAttachmentCandidate[]=[]
  for(let rank=0;rank<Math.min(MAX_ATTACHMENT_MESSAGES,messages.length);rank++) {
    const meta=messages[rank]
    if(!meta?.id)continue
    const full=await gmailFullMessage(actor,String(meta.id))
    const subject=clean(meta.subject||header(full?.payload?.headers||[],'Subject')||'(No subject)',240)
    for(const part of flattenMimeParts(full?.payload)) {
      const filename=clean(part?.filename||'',240)
      const mimeType=String(part?.mimeType||'application/octet-stream')
      const attachmentId=String(part?.body?.attachmentId||'')
      const inlineData=String(part?.body?.data||'')
      const declaredSize=Number(part?.body?.size||0)||0
      if(!filename||(!attachmentId&&!inlineData)||!attachmentSupported(filename,mimeType))continue
      candidates.push({
        messageId:String(meta.id),subject,filename,mimeType,
        attachmentId:attachmentId||undefined,inlineData:inlineData||undefined,declaredSize,
        score:attachmentScore(filename,subject,input,rank),
      })
    }
  }
  return candidates
}

async function fetchAttachmentBytes(actor:AgentActor,candidate:GmailAttachmentCandidate) {
  if(candidate.declaredSize>MAX_ATTACHMENT_BYTES)throw new Error('workspace_attachment_too_large')
  if(candidate.inlineData) {
    const bytes=decodeBase64Url(candidate.inlineData)
    if(bytes.length>MAX_ATTACHMENT_BYTES)throw new Error('workspace_attachment_too_large')
    return bytes
  }
  if(!candidate.attachmentId)throw new Error('workspace_attachment_missing')
  const response=await workspaceFetch(actor,`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(candidate.messageId)}/attachments/${encodeURIComponent(candidate.attachmentId)}`)
  if(!response.ok)throw new Error(`workspace_attachment_fetch_failed:${response.status}`)
  const data:any=await response.json()
  const bytes=decodeBase64Url(String(data?.data||''))
  if(bytes.length>MAX_ATTACHMENT_BYTES)throw new Error('workspace_attachment_too_large')
  return bytes
}

function xmlText(xml:string) {
  return xml
    .replace(/<w:tab\/?\s*>/g,'\t').replace(/<w:br\/?\s*>/g,'\n')
    .replace(/<a:br\/?\s*>/g,'\n').replace(/<[^>]+>/g,' ')
    .replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'")
    .replace(/\s+/g,' ').trim()
}

async function extractOfficeText(bytes:Buffer,kind:'docx'|'pptx') {
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(bytes)
  const names=Object.keys(zip.files).filter(name=>kind==='docx'?name==='word/document.xml':/^ppt\/slides\/slide\d+\.xml$/.test(name)).slice(0,80)
  const chunks:string[]=[]
  for(const name of names) {
    const xml=await zip.file(name)?.async('string')
    if(xml)chunks.push(xmlText(xml))
    if(chunks.join('\n').length>=MAX_FILE_TEXT)break
  }
  return chunks.join('\n').slice(0,MAX_FILE_TEXT)
}

async function extractAttachmentText(bytes:Buffer,filename:string,mimeType:string) {
  const name=filename.toLowerCase(),mime=mimeType.toLowerCase()
  if(/^text\//.test(mime)||['application/json','application/xml'].includes(mime)||/\.(txt|md|csv|json|xml|html?)$/i.test(name)) {
    return bytes.toString('utf8').slice(0,MAX_FILE_TEXT)
  }
  if(mime==='application/pdf'||name.endsWith('.pdf')) {
    // Install serverless PDF.js globals before module evaluation and keep the
    // same 60k-character extraction cap and unreadable outcome on failure.
    return extractServerlessPdfText(bytes,MAX_FILE_TEXT)
  }
  if(mime==='application/vnd.openxmlformats-officedocument.wordprocessingml.document'||name.endsWith('.docx'))return extractOfficeText(bytes,'docx')
  if(mime==='application/vnd.openxmlformats-officedocument.presentationml.presentation'||name.endsWith('.pptx'))return extractOfficeText(bytes,'pptx')
  if(mime==='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'||name.endsWith('.xlsx')) {
    const XLSX:any=await import('xlsx')
    const book=XLSX.read(bytes,{type:'buffer'})
    const chunks=book.SheetNames.slice(0,20).map((sheet:string)=>`[${sheet}]\n${XLSX.utils.sheet_to_csv(book.Sheets[sheet])}`)
    return chunks.join('\n\n').slice(0,MAX_FILE_TEXT)
  }
  throw new Error('workspace_attachment_unsupported')
}

export type WorkspaceEmailBriefResult =
  | {status:'found';filename:string;mimeType:string;subject:string;text:string}
  | {status:'none'}
  | {status:'ambiguous';attachments:Array<{filename:string;subject:string}>}
  | {status:'too_large';filename:string}
  | {status:'unreadable';filename:string}

export async function readWorkspaceEmailBrief(actor:AgentActor,messages:any[],input:string):Promise<WorkspaceEmailBriefResult> {
  const candidates=await collectAttachmentCandidates(actor,messages,input)
  if(!candidates.length)return {status:'none'}
  candidates.sort((a,b)=>b.score-a.score||a.filename.localeCompare(b.filename))
  const top=candidates[0]
  const tied=candidates.filter(x=>x.score===top.score)
  if(tied.length>1) {
    return {status:'ambiguous',attachments:tied.slice(0,6).map(x=>({filename:x.filename,subject:x.subject}))}
  }
  try {
    const bytes=await fetchAttachmentBytes(actor,top)
    const extracted=await extractAttachmentText(bytes,top.filename,top.mimeType)
    const text=clean(extracted,MAX_FILE_TEXT)
    if(!text)return {status:'unreadable',filename:top.filename}
    return {status:'found',filename:top.filename,mimeType:top.mimeType,subject:top.subject,text}
  } catch(err:any) {
    if(String(err?.message||'')==='workspace_attachment_too_large')return {status:'too_large',filename:top.filename}
    console.error('WORKSPACE_ATTACHMENT_READ_FAILED:',String(err?.message||'unknown').slice(0,120))
    return {status:'unreadable',filename:top.filename}
  }
}
