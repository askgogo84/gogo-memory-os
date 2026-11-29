import { googleOAuthOrigin, googleOAuthStateKey } from '@/lib/services/google-oauth-origin'
import { currentGovernedForeground, currentGovernedRun } from '@/lib/agent/governed-run-context'

async function governedRead(operation:import('@/lib/agent/governed-connector-shapes').GoogleOperation,url:string,init:RequestInit={},owner?:string|number){
  if((globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT!=='1'&&!currentGovernedRun()&&!currentGovernedForeground()?.governanceRequired)return fetch(url,init)
  return (await import('@/lib/agent/governed-google-read')).governedGoogleFetch(operation,url,init,owner)
}
import { createHmac, randomBytes, timingSafeEqual } from 'crypto'

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms`)), ms)
    promise
      .then((value) => {
        clearTimeout(timer)
        resolve(value)
      })
      .catch((err) => {
        clearTimeout(timer)
        reject(err)
      })
  })
}

const CONNECT_TTL_MS = 15 * 60 * 1000
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000

// One deliberately read-only Google Workspace consent. Sending email, modifying
// Drive files and changing Calendar remain separate approval-gated capabilities.
export const GOOGLE_WORKSPACE_READ_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/contacts.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
] as const

export const GOOGLE_GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send' as const

type SignedGoogleState = {
  tg: number
  purpose: 'connect' | 'oauth' | 'send_connect' | 'send_oauth'
  exp: number
  nonce: string
}

function stateSecret() {
  return googleOAuthStateKey(process.env.GMAIL_OAUTH_STATE_SECRET || process.env.CRON_SECRET || '')
}

function sign(encoded: string) {
  const secret = stateSecret()
  if (!secret) return null
  return createHmac('sha256', secret).update(encoded).digest('base64url')
}

function encodeState(payload: SignedGoogleState) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = sign(encoded)
  return signature ? `${encoded}.${signature}` : null
}

// Gmail OAuth owner IDs flow through JavaScript numbers and eventually authorize a
// service-role credential write. Never sign or accept an imprecise BIGINT identity.
function exactGmailStateOwner(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value !== 0
}

function decodeState(token: string, purpose: SignedGoogleState['purpose']): SignedGoogleState | null {
  const [encoded, supplied] = String(token || '').split('.')
  if (!encoded || !supplied) return null
  const expected = sign(encoded)
  if (!expected) return null
  const a = Buffer.from(supplied)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedGoogleState
    if (payload?.purpose !== purpose || !exactGmailStateOwner(payload?.tg)) return null
    if (!Number.isFinite(payload?.exp) || payload.exp <= Date.now()) return null
    if (!payload?.nonce || String(payload.nonce).length < 12) return null
    return payload
  } catch {
    return null
  }
}

export function buildGmailConnectUrl(telegramId: number): string | null {
  // WhatsApp users carry a NEGATIVE telegram_id by design (resolve-user.ts generateNegativeTelegramId),
  // so only 0 is invalid. A positive-only check here refused every WhatsApp user a connect link.
  if (!exactGmailStateOwner(telegramId)) return null
  const token = encodeState({
    tg: telegramId,
    purpose: 'connect',
    exp: Date.now() + CONNECT_TTL_MS,
    nonce: randomBytes(16).toString('base64url'),
  })
  return token ? `${googleOAuthOrigin()}/api/gmail/connect?token=${encodeURIComponent(token)}` : null
}

export function verifyGmailConnectToken(token: string): number | null {
  return decodeState(token, 'connect')?.tg || null
}

export function buildGmailSendConnectUrl(telegramId:number):string|null {
  if(!exactGmailStateOwner(telegramId))return null
  const token=encodeState({
    tg:telegramId,
    purpose:'send_connect',
    exp:Date.now()+CONNECT_TTL_MS,
    nonce:randomBytes(16).toString('base64url'),
  })
  return token?`${googleOAuthOrigin()}/api/gmail/send/connect?token=${encodeURIComponent(token)}`:null
}

export function verifyGmailSendConnectToken(token:string):number|null {
  return decodeState(token,'send_connect')?.tg||null
}

function issueGmailOauthState(telegramId: number): string | null {
  if (!exactGmailStateOwner(telegramId)) return null
  return encodeState({
    tg: telegramId,
    purpose: 'oauth',
    exp: Date.now() + OAUTH_STATE_TTL_MS,
    nonce: randomBytes(16).toString('base64url'),
  })
}

function issueGmailSendOauthState(telegramId:number):string|null {
  if(!exactGmailStateOwner(telegramId))return null
  return encodeState({
    tg:telegramId,
    purpose:'send_oauth',
    exp:Date.now()+OAUTH_STATE_TTL_MS,
    nonce:randomBytes(16).toString('base64url'),
  })
}

export function consumeGmailOauthState(state: string): number | null {
  return decodeState(state, 'oauth')?.tg || null
}

export function consumeGmailSendOauthState(state:string):number|null {
  return decodeState(state,'send_oauth')?.tg||null
}

export function getGmailAuthUrl(telegramId: number): string | null {
  const state = issueGmailOauthState(telegramId)
  const origin = googleOAuthOrigin()
  if (!state || !origin) return null
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    redirect_uri: origin + '/api/gmail/callback',
    response_type: 'code',
    scope: GOOGLE_WORKSPACE_READ_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  })

  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`
}

export function getGmailSendAuthUrl(telegramId:number):string|null {
  const state=issueGmailSendOauthState(telegramId)
  const origin=googleOAuthOrigin()
  if(!state||!origin)return null
  const params=new URLSearchParams({
    client_id:process.env.GOOGLE_CLIENT_ID||'',
    redirect_uri:origin + '/api/gmail/callback',
    response_type:'code',
    scope:[...GOOGLE_WORKSPACE_READ_SCOPES,GOOGLE_GMAIL_SEND_SCOPE].join(' '),
    access_type:'offline',
    prompt:'consent',
    include_granted_scopes:'true',
    state,
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`
}

export async function exchangeGmailCode(
  code: string
): Promise<{ access_token: string; refresh_token?: string; expires_in?: number; scope?: string; token_type?: string } | null> {
  try {
    const origin = googleOAuthOrigin()
    if (!origin) return null
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID || '',
        client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
        redirect_uri: origin + '/api/gmail/callback',
        grant_type: 'authorization_code',
      }),
      cache: 'no-store',
    })

    const data = await response.json()
    if (response.ok && data.access_token) return data

    console.error('Gmail token exchange failed:', data?.error || response.status)
    return null
  } catch (err) {
    console.error('Gmail token exchange error:', err)
    return null
  }
}

export async function getGoogleEmail(accessToken: string): Promise<string | null> {
  try {
    const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      cache: 'no-store',
    })

    const data = await response.json()
    return response.ok && data.email ? String(data.email).toLowerCase() : null
  } catch (err) {
    console.error('Get Google email failed:', err)
    return null
  }
}

export async function revokeGoogleToken(token:string):Promise<boolean> {
  const value=String(token||'').trim()
  if(!value)return true
  try {
    const response=await fetch('https://oauth2.googleapis.com/revoke',{
      method:'POST',
      headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({token:value}),
      cache:'no-store',
    })
    // 400 generally means the token is already invalid/revoked.
    return response.ok || response.status===400
  } catch(err) {
    console.error('Google token revoke failed:',err)
    return false
  }
}

export async function refreshGmailAccessToken(refreshToken: string): Promise<string | null> {
  try {
    const response = await governedRead('google.workspace.refresh','https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: refreshToken,
        client_id: process.env.GOOGLE_CLIENT_ID || '',
        client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
        grant_type: 'refresh_token',
      }),
      cache: 'no-store',
    })

    const data = await response.json()
    return response.ok && data.access_token ? String(data.access_token) : null
  } catch (err) {
    console.error('Refresh Gmail token failed:', err)
    return null
  }
}

function getHeader(headers: any[], name: string) {
  const h = (headers || []).find((x) => x.name?.toLowerCase() === name.toLowerCase())
  return h?.value || ''
}

async function gmailFetchJson(accessToken: string, url: string) {
  const res = await withTimeout(
    governedRead('google.gmail.read',url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }),
    12000
  )

  const data = await res.json()
  return { ok: res.ok, status: res.status, data }
}

async function listMessages(accessToken: string, maxResults: number, mode: 'latest' | 'unread') {
  let url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${maxResults}&labelIds=INBOX`

  if (mode === 'unread') {
    url += '&q=is:unread'
  }

  const res = await gmailFetchJson(accessToken, url)

  if (!res.ok) {
    console.error('Gmail list messages failed:', res.status)
    throw new Error(res.status === 403 ? 'gmail_scope_required' : 'Failed to list Gmail messages')
  }

  return res.data.messages || []
}

async function fetchMessageMeta(accessToken: string, messageId: string) {
  const detail = await gmailFetchJson(
    accessToken,
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=List-Id&metadataHeaders=List-Unsubscribe&metadataHeaders=Precedence&metadataHeaders=Auto-Submitted`
  )

  if (!detail.ok) {
    console.error('Gmail message fetch failed:', detail.status)
    return null
  }

  const headers = detail.data.payload?.headers || []
  const labelIds = detail.data.labelIds || []

  return {
    id: detail.data.id,
    threadId: detail.data.threadId || null,
    subject: getHeader(headers, 'Subject') || '(No subject)',
    from: getHeader(headers, 'From') || 'Unknown sender',
    to: getHeader(headers, 'To') || '',
    messageId: getHeader(headers, 'Message-ID') || '',
    date: getHeader(headers, 'Date') || '',
    snippet: detail.data.snippet || '',
    isUnread: labelIds.includes('UNREAD'),
    labelIds,
    listId:getHeader(headers,'List-Id')||'',
    listUnsubscribe:getHeader(headers,'List-Unsubscribe')||'',
    precedence:getHeader(headers,'Precedence')||'',
    autoSubmitted:getHeader(headers,'Auto-Submitted')||'',
  }
}

export async function fetchEmails(accessToken: string, mode: 'latest' | 'unread' = 'latest', maxResults = 3, options:{inboxOnly?:boolean}={}) {
  let messages = []

  try {
    messages = await listMessages(accessToken, maxResults, mode)
    if (!messages.length && mode === 'latest'&&!options.inboxOnly) {
      const fallback = await gmailFetchJson(
        accessToken,
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${maxResults}`
      )
      if (!fallback.ok)throw new Error('gmail_messages_unavailable')
      messages = fallback.data.messages || []
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'gmail_scope_required') throw err
    console.error('Gmail list fallback failed:', err)
    throw new Error('gmail_messages_unavailable')
  }

  if (!messages.length) return []

  const settled = await Promise.allSettled(
    messages.slice(0, maxResults).map((msg: any) => fetchMessageMeta(accessToken, msg.id))
  )
  if(settled.some(result=>result.status!=='fulfilled'||!result.value))throw new Error('gmail_message_read_incomplete')

  return settled
    .filter((x): x is PromiseFulfilledResult<any> => x.status === 'fulfilled')
    .map((x) => x.value)
    .filter(Boolean)
}

export async function fetchLatestEmails(accessToken: string, maxResults = 3,options:{inboxOnly?:boolean}={}) {
  return fetchEmails(accessToken, 'latest', maxResults,options)
}

export async function fetchUnreadEmails(accessToken: string, maxResults = 3) {
  return fetchEmails(accessToken, 'unread', maxResults)
}


export type GmailAttentionMessage = {
  id:string
  threadId:string
  messageId:string
  subject:string
  from:string
  to:string
  date:string
  internalDate:number
  snippet:string
  labelIds:string[]
  isUnread:boolean
  listId:string
  listUnsubscribe:string
  precedence:string
  autoSubmitted:string
}

export type GmailAttentionThread = {
  id:string
  subject:string
  messages:GmailAttentionMessage[]
}

async function listAttentionMessageRefs(accessToken:string,maxResults=40){
  const q=encodeURIComponent('newer_than:14d -in:spam -in:trash')
  const res=await gmailFetchJson(
    accessToken,
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${Math.max(1,Math.min(80,maxResults))}&q=${q}`
  )
  if(!res.ok){
    console.error('Gmail attention list failed:',res.status)
    throw new Error(res.status===403?'gmail_scope_required':`gmail_attention_list_failed_${res.status}`)
  }
  return res.data.messages||[]
}

async function fetchAttentionThread(accessToken:string,threadId:string):Promise<GmailAttentionThread|null>{
  const res=await gmailFetchJson(
    accessToken,
    `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=List-Id&metadataHeaders=List-Unsubscribe&metadataHeaders=Precedence&metadataHeaders=Auto-Submitted`
  )
  if(!res.ok){
    console.error('Gmail attention thread fetch failed:',res.status)
    return null
  }
  const messages=(res.data.messages||[]).map((message:any)=>{
    const headers=message.payload?.headers||[]
    const labelIds=Array.isArray(message.labelIds)?message.labelIds:[]
    return {
      id:String(message.id||''),
      threadId:String(message.threadId||threadId),
      messageId:getHeader(headers,'Message-ID')||'',
      subject:getHeader(headers,'Subject')||'(No subject)',
      from:getHeader(headers,'From')||'Unknown sender',
      to:getHeader(headers,'To')||'',
      date:getHeader(headers,'Date')||'',
      internalDate:Number(message.internalDate||0),
      snippet:String(message.snippet||''),
      labelIds,
      isUnread:labelIds.includes('UNREAD'),
      listId:getHeader(headers,'List-Id')||'',
      listUnsubscribe:getHeader(headers,'List-Unsubscribe')||'',
      precedence:getHeader(headers,'Precedence')||'',
      autoSubmitted:getHeader(headers,'Auto-Submitted')||'',
    } satisfies GmailAttentionMessage
  }).filter((message:GmailAttentionMessage)=>message.id)
    .sort((a:GmailAttentionMessage,b:GmailAttentionMessage)=>a.internalDate-b.internalDate)

  if(!messages.length)return null
  return {id:String(res.data.id||threadId),subject:messages[messages.length-1].subject,messages}
}

/**
 * Read-only Gmail attention surface. Returns recent thread metadata/snippets only;
 * callers decide whether a thread represents a follow-up or action item.
 */
export async function fetchGmailAttentionThreads(accessToken:string,maxThreads=12):Promise<GmailAttentionThread[]>{
  const refs=await listAttentionMessageRefs(accessToken,Math.max(20,maxThreads*3))
  const threadIds=[...new Set<string>((refs||[]).map((row:any)=>String(row.threadId||'')).filter(Boolean))].slice(0,Math.max(1,Math.min(20,maxThreads)))
  // A cron/pulse previously launched all 12+ thread GETs in one burst. Gmail
  // returned 429 in production on 22 Nov. Bound read-only fanout to 3 and stop
  // scheduling new requests as soon as any detail is unavailable. Incomplete
  // reads still throw: a partial inbox must never be claimed as up to date.
  const found:Array<GmailAttentionThread|null>=Array.from({length:threadIds.length},()=>null)
  let next=0,failed=false
  const worker=async()=>{
    while(!failed){
      const i=next++
      if(i>=threadIds.length)return
      try{
        const row=await fetchAttentionThread(accessToken,threadIds[i])
        if(!row){failed=true;return}
        found[i]=row // preserve provider list order despite differing response latencies
      }catch{failed=true;return}
    }
  }
  await Promise.all(Array.from({length:Math.min(3,threadIds.length)},()=>worker()))
  if(failed||found.some(row=>row===null))throw new Error('gmail_attention_thread_read_incomplete')
  return found as GmailAttentionThread[]
}


export async function searchGmailThreads(accessToken:string,searchText:string,maxThreads=20,options:{raw?:boolean}={}):Promise<GmailAttentionThread[]>{
  const q=String(searchText||'').trim().slice(0,options.raw?400:180)
  if(!q)return []
  // A caller-built Gmail query (options.raw) keeps its operators: subject:(…), quotes, -from:.
  const terms=options.raw?q:q.replace(/["{}()]/g,' ').replace(/\s+/g,' ').trim()
  const gmailQuery=encodeURIComponent(`${terms} newer_than:90d -in:spam -in:trash`)
  const res=await gmailFetchJson(
    accessToken,
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${Math.max(10,Math.min(80,maxThreads*3))}&q=${gmailQuery}`
  )
  if(!res.ok){
    if(res.status===403)throw new Error('gmail_scope_required')
    throw new Error(`gmail_search_failed_${res.status}`)
  }
  const threadIds=[...new Set<string>((res.data.messages||[]).map((row:any)=>String(row.threadId||'')).filter(Boolean))]
    .slice(0,Math.max(1,Math.min(40,maxThreads)))
  const settled=await Promise.allSettled(threadIds.map(id=>fetchAttentionThread(accessToken,id)))
  return settled
    .filter((x):x is PromiseFulfilledResult<GmailAttentionThread|null>=>x.status==='fulfilled')
    .map(x=>x.value)
    .filter((x):x is GmailAttentionThread=>Boolean(x))
}


function base64Url(value:string){
  return Buffer.from(value,'utf8').toString('base64url')
}

function sanitizeHeader(value:string){
  return String(value||'').replace(/[\r\n]+/g,' ').trim()
}

export type GmailReplyDraft = {
  threadId:string
  to:string
  subject:string
  body:string
  inReplyTo?:string|null
  /** A new email (no thread yet): no "Re:" and no threadId, so Gmail starts a new thread. */
  newMessage?:boolean
}

export function gmailSendWireBody(draft:GmailReplyDraft){
  const subject=draft.newMessage||/^re:/i.test(draft.subject)?draft.subject:`Re: ${draft.subject}`
  const headers=[
    `To: ${sanitizeHeader(draft.to)}`,
    `Subject: ${sanitizeHeader(subject)}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'MIME-Version: 1.0',
  ]
  if(draft.inReplyTo){
    const mid=sanitizeHeader(draft.inReplyTo)
    headers.push(`In-Reply-To: ${mid}`)
    headers.push(`References: ${mid}`)
  }
  const raw=base64Url(`${headers.join('\r\n')}\r\n\r\n${draft.body}`)
  return JSON.stringify(draft.newMessage?{raw}:{raw,threadId:draft.threadId})
}

export async function sendGmailReply(accessToken:string,draft:GmailReplyDraft,approvedFetch?:typeof fetch){
  const url='https://gmail.googleapis.com/gmail/v1/users/me/messages/send'
  const init:RequestInit={method:'POST',headers:{Authorization:'Bearer '+accessToken,'Content-Type':'application/json'},body:gmailSendWireBody(draft),cache:'no-store'}
  // A governed adapter has its own pre-dispatch deadline and transport timeout;
  // do not race it with a caller timer that could expire before authorization.
  const res=approvedFetch?await approvedFetch(url,init):await withTimeout(fetch(url,init),12000)
  const data=await res.json().catch(()=>({}))
  if(!res.ok||!data?.id){
    const err=res.status===403?'gmail_send_scope_required':`gmail_send_failed_${res.status}`
    throw new Error(err)
  }
  return {id:String(data.id),threadId:String(data.threadId||draft.threadId)}
}

export async function verifyGmailSentMessage(accessToken:string,messageId:string,expectedThreadId:string){
  const detail=await gmailFetchJson(
    accessToken,
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}?format=metadata&metadataHeaders=Subject&metadataHeaders=To`
  )
  if(!detail.ok)return {verified:false,reason:`gmail_verify_${detail.status}`}
  const labels=Array.isArray(detail.data?.labelIds)?detail.data.labelIds:[]
  const threadMatches=String(detail.data?.threadId||'')===String(expectedThreadId||'')
  const sent=labels.includes('SENT')
  return {verified:Boolean(sent&&threadMatches),reason:sent&&threadMatches?null:'gmail_provider_evidence_missing'}
}

