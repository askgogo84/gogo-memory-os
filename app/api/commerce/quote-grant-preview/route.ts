import {NextResponse} from 'next/server'
import {cookies} from 'next/headers'
import {getSession,SESSION_COOKIE} from '@/lib/dashboard/session'
import {verifySameOrigin} from '@/lib/dashboard/guard'
import {createQuoteGrantReview,quoteGrantPreviewConfigured,quoteGrantPreviewEnabled,QuoteReviewError} from '@/lib/commerce/parallel-quote-grant-review'
import {validGrantProvider} from '@/lib/commerce/parallel-quote-grant-contract'
import {readQuoteGrantState,issueReviewedQuoteGrant,revokeQuoteGrant} from '@/lib/commerce/parallel-quote-grant-store'
import {readQuoteCredentialEvidence} from '@/lib/commerce/parallel-quote-vault'
import {quoteGrantLimiter} from '@/lib/commerce/parallel-quote-rate-limit'

export const dynamic='force-dynamic'
export const runtime='nodejs'
const reply=(body:object,status=200)=>NextResponse.json(body,{status,headers:{'Cache-Control':'no-store'}})
// Strict, small POST body; no query-string consent tokens, owner IDs, or client-supplied revisions.
async function readBody(request:Request):Promise<Record<string,unknown>>{
  if(request.headers.get('content-type')?.split(';')[0].trim()!=='application/json'||!request.body)
    throw new QuoteReviewError('invalid_review')
  const reader=request.body.getReader()
  const chunks:Uint8Array[]=[]
  let size=0
  try{
    while(true){
      const {done,value}=await reader.read()
      if(done)break
      size+=value.byteLength
      if(size>1024){await reader.cancel();throw new QuoteReviewError('invalid_review')}
      chunks.push(value)
    }
  }finally{reader.releaseLock()}
  let raw:unknown
  try{raw=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new QuoteReviewError('invalid_review')}
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new QuoteReviewError('invalid_review')
  return raw as Record<string,unknown>
}
export async function POST(request:Request){
  if(!quoteGrantPreviewConfigured(process.env))return reply({error:'not_found'},404)
  const blocked=verifySameOrigin(request)
  if(blocked)return reply({error:'forbidden'},403)
  // Cookie-only web session; this endpoint is not a model tool or a mobile bearer endpoint.
  if(request.headers.has('authorization'))return reply({error:'forbidden'},403)
  try{
    const actor=await getSession()
    const session=(await cookies()).get(SESSION_COOKIE)?.value
    if(!actor||!session||!quoteGrantPreviewEnabled(process.env,actor.telegramId))return reply({error:'not_found'},404)
    // Counted before the body is read; prepare, confirm and revoke share one window per owner.
    if(!quoteGrantLimiter.allow(actor.telegramId))return NextResponse.json({error:'slow_down'},{status:429,headers:{'Cache-Control':'no-store','Retry-After':'60'}})
    const body=await readBody(request)
    if(!validGrantProvider(body.provider))throw new QuoteReviewError('invalid_review')
    const input={owner:actor.telegramId,session,provider:body.provider}
    const service=createQuoteGrantReview({key:process.env.COMMERCE_QUOTE_GRANT_REVIEW_KEY!,
      readState:readQuoteGrantState,readCredential:readQuoteCredentialEvidence,issue:issueReviewedQuoteGrant,revoke:revokeQuoteGrant})
    if(body.action==='prepare'&&Object.keys(body).length===2)return reply(await service.prepare(input))
    if(body.action==='confirm'&&Object.keys(body).length===4)return reply(await service.confirm(input,body.reviewToken,body.acknowledge))
    if(body.action==='revoke'&&Object.keys(body).length===2)return reply(await service.revoke(input))
    throw new QuoteReviewError('invalid_review')
  }catch(error){
    if(error instanceof QuoteReviewError)return reply({error:error.code},error.code==='invalid_review'?400:409)
    return reply({error:'quote_grant_unavailable'},503)
  }
}
