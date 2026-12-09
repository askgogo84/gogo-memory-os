import {createHmac,timingSafeEqual} from 'node:crypto'
import {type ConnectedProvider,type CredentialEvidence,hasQuoteCredentialScopes} from './parallel-quote-consent'
import {type GrantState,validGrantOwner,validGrantProvider,validGrantRevision,validCredentialVersion} from './parallel-quote-grant-contract'

export const QUOTE_REVIEW_TTL_MS=120_000
export const QUOTE_STAGING_GRANT_MS=900_000
export const QUOTE_REVIEW_TEXT='Allow AskGogo to read grocery quotes from this connected provider until the displayed expiry. No cart changes, orders or payments.'
type Env=Record<string,string|undefined>
// Explicit project identifiers are an operator attestation, not proof of isolation.
// Never activate until a separate staging database and test account are verified.
// 7 Dec review: the attestation alone let any two different 20-character values pass, including the real production
// project named as "staging". The projects that hold real user data are listed here, so no setting can point this
// boundary at them: the staging ref must not be one of them, and the declared production ref must be AskGogo's own.
export const ASKGOGO_PRODUCTION_PROJECT_REF='qenhjcooyecmatwducpu'
export const REAL_DATA_PROJECT_REFS:readonly string[]=[ASKGOGO_PRODUCTION_PROJECT_REF,'yazpphublutdodahfwvr']
export function quoteGrantPreviewConfigured(env:Env):boolean {
  const stage=env.COMMERCE_QUOTE_GRANT_STAGING_PROJECT_REF??''
  const prod=env.COMMERCE_QUOTE_GRANT_PRODUCTION_PROJECT_REF??''
  return env.VERCEL_ENV==='preview'&&env.COMMERCE_QUOTE_GRANT_PREVIEW==='on'&&
    /^[a-z0-9]{20}$/.test(stage)&&prod===ASKGOGO_PRODUCTION_PROJECT_REF&&!REAL_DATA_PROJECT_REFS.includes(stage)&&
    env.NEXT_PUBLIC_SUPABASE_URL==='https://'+stage+'.supabase.co'&&
    /^[0-9a-f]{64}$/.test(env.COMMERCE_QUOTE_GRANT_REVIEW_KEY??'')
}
export function quoteGrantPreviewEnabled(env:Env,owner?:string):boolean {
  return quoteGrantPreviewConfigured(env)&&!!owner&&/^\d{1,24}$/.test(owner)&&
    (env.COMMERCE_QUOTE_GRANT_PREVIEW_OWNERS??'').split(',').map(x=>x.trim()).includes(owner)
}
type ReviewInput={owner:string;session:string;provider:ConnectedProvider}
type IssueInput={owner:string;provider:ConnectedProvider;expectedRevision:string|null;reviewedCredentialVersion:string;expiresAt:number}
type Deps={
  key:string;now?:()=>number
  readState(owner:string,provider:ConnectedProvider):Promise<GrantState|null>
  readCredential(owner:string,provider:ConnectedProvider):Promise<CredentialEvidence|null>
  issue(input:IssueInput):Promise<string|null>
  revoke(owner:string,provider:ConnectedProvider):Promise<void>
}
export class QuoteReviewError extends Error {
  constructor(public readonly code:'invalid_review'|'connection_required'|'review_changed'){super(code)}
}
export function createQuoteGrantReview(deps:Deps){
  if(!/^[0-9a-f]{64}$/.test(deps.key))throw new Error('quote_review_key_invalid')
  const now=deps.now??Date.now
  function validate(i:ReviewInput){
    if(!validGrantOwner(i.owner)||!validGrantProvider(i.provider)||!i.session||i.session.length>256)
      throw new QuoteReviewError('invalid_review')
  }
  async function snapshot(i:ReviewInput){
    validate(i)
    const state=await deps.readState(i.owner,i.provider)
    const credential=await deps.readCredential(i.owner,i.provider)
    if(!credential||credential.owner!==i.owner||credential.provider!==i.provider||credential.active!==true||
      !validCredentialVersion(credential.version)||!Number.isSafeInteger(credential.expiresAt)||
      credential.expiresAt<=now()+60_000||!hasQuoteCredentialScopes(i.provider,credential.scope))
      throw new QuoteReviewError('connection_required')
    if(state!==null&&!validGrantRevision(state.revision))throw new QuoteReviewError('invalid_review')
    return {revision:state?.revision??null,credential}
  }
  function digest(i:ReviewInput,revision:string|null,version:string,issuedAt:number,expiresAt:number){
    return createHmac('sha256',Buffer.from(deps.key,'hex')).update(JSON.stringify([
      'commerce-quote-review-v1',i.owner,i.session,i.provider,'grocery','quote_read',revision,version,issuedAt,expiresAt,QUOTE_REVIEW_TEXT
    ])).digest('hex')
  }
  return {
    async prepare(i:ReviewInput){
      const {revision,credential}=await snapshot(i)
      const issuedAt=now()
      const expiresAt=Math.min(issuedAt+QUOTE_STAGING_GRANT_MS,credential.expiresAt-60_000)
      if(expiresAt<=issuedAt)throw new QuoteReviewError('connection_required')
      return {provider:i.provider,purpose:'quote_read' as const,text:QUOTE_REVIEW_TEXT,expiresAt,
        confirmBy:Math.min(issuedAt+QUOTE_REVIEW_TTL_MS,expiresAt),
        reviewToken:[issuedAt,expiresAt,digest(i,revision,credential.version,issuedAt,expiresAt)].join('.')}
    },
    async confirm(i:ReviewInput,token:unknown,acknowledge:unknown){
      validate(i)
      if(acknowledge!==true||typeof token!=='string'||!/^\d{13}\.\d{13}\.[a-f0-9]{64}$/.test(token))
        throw new QuoteReviewError('invalid_review')
      const [issued,expiry,signature]=token.split('.')
      const issuedAt=Number(issued),expiresAt=Number(expiry)
      const fresh=()=>issuedAt<=now()&&now()<Math.min(issuedAt+QUOTE_REVIEW_TTL_MS,expiresAt)&&
        expiresAt>issuedAt&&expiresAt<=issuedAt+QUOTE_STAGING_GRANT_MS
      if(!fresh())throw new QuoteReviewError('invalid_review')
      const {revision,credential}=await snapshot(i)
      const expected=digest(i,revision,credential.version,issuedAt,expiresAt)
      if(!timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(expected,'hex'))||
         !fresh()||expiresAt>credential.expiresAt-60_000)throw new QuoteReviewError('review_changed')
      const next=await deps.issue({owner:i.owner,provider:i.provider,expectedRevision:revision,
        reviewedCredentialVersion:credential.version,expiresAt})
      if(!next)throw new QuoteReviewError('review_changed')
      return {provider:i.provider,status:'granted' as const,expiresAt}
    },
    async revoke(i:ReviewInput){
      validate(i)
      await deps.revoke(i.owner,i.provider)
      return {provider:i.provider,status:'revoked' as const}
    }
  }
}
