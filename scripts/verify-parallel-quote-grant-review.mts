import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createQuoteGrantReview,quoteGrantPreviewEnabled,QUOTE_REVIEW_TEXT,QUOTE_REVIEW_TTL_MS,QUOTE_STAGING_GRANT_MS} from '../lib/commerce/parallel-quote-grant-review'
import type {GrantState} from '../lib/commerce/parallel-quote-grant-contract'
import type {CredentialEvidence} from '../lib/commerce/parallel-quote-consent'
const key='1'.repeat(64),owner='123',provider='zepto' as const
const env={VERCEL_ENV:'preview',COMMERCE_QUOTE_GRANT_PREVIEW:'on',COMMERCE_QUOTE_GRANT_STAGING_PROJECT_REF:'a'.repeat(20),
  COMMERCE_QUOTE_GRANT_PRODUCTION_PROJECT_REF:'qenhjcooyecmatwducpu',NEXT_PUBLIC_SUPABASE_URL:'https://'+ 'a'.repeat(20)+'.supabase.co',
  COMMERCE_QUOTE_GRANT_REVIEW_KEY:key,COMMERCE_QUOTE_GRANT_PREVIEW_OWNERS:owner}
assert.equal(quoteGrantPreviewEnabled(env,owner),true)
for(const patch of [{VERCEL_ENV:'production'},{COMMERCE_QUOTE_GRANT_PREVIEW:'off'},{COMMERCE_QUOTE_GRANT_REVIEW_KEY:''},
  {COMMERCE_QUOTE_GRANT_PRODUCTION_PROJECT_REF:'a'.repeat(20)},{NEXT_PUBLIC_SUPABASE_URL:'https://'+ 'b'.repeat(20)+'.supabase.co'},
  {COMMERCE_QUOTE_GRANT_PREVIEW_OWNERS:'1234'},{COMMERCE_QUOTE_GRANT_STAGING_PROJECT_REF:''}]){
  assert.equal(quoteGrantPreviewEnabled({...env,...patch},owner),false)
}
assert.equal(quoteGrantPreviewEnabled(env,'124'),false)
// 7 Dec review: real-data projects can never be the staging target, whatever the settings say.
for(const real of ['qenhjcooyecmatwducpu','yazpphublutdodahfwvr']){
  assert.equal(quoteGrantPreviewEnabled({...env,COMMERCE_QUOTE_GRANT_STAGING_PROJECT_REF:real,NEXT_PUBLIC_SUPABASE_URL:'https://'+real+'.supabase.co'},owner),false,real)
  assert.equal(quoteGrantPreviewEnabled({...env,COMMERCE_QUOTE_GRANT_STAGING_PROJECT_REF:real,NEXT_PUBLIC_SUPABASE_URL:'https://'+real+'.supabase.co',COMMERCE_QUOTE_GRANT_PRODUCTION_PROJECT_REF:'b'.repeat(20)},owner),false,real+' with a made-up production ref')
}
assert.equal(quoteGrantPreviewEnabled({...env,COMMERCE_QUOTE_GRANT_PRODUCTION_PROJECT_REF:'b'.repeat(20)},owner),false,'the declared production ref must be the real one')
const input={owner,provider,session:'fixture-session'}
let at=1800000000000
let state:GrantState|null=null
let credential:CredentialEvidence|null={owner,provider,active:true,version:'a'.repeat(64),expiresAt:at+3600000,scope:'tools:read dev.ucp.shopping.catalog.lookup:read'}
let writes=0,revocations=0,casReject=false
const revision='11111111-1111-4111-8111-111111111111'
const service=createQuoteGrantReview({key,now:()=>at,readState:async()=>state,readCredential:async()=>credential,
  issue:async i=>{
    assert.equal(i.owner,owner);assert.equal(i.provider,provider)
    assert.equal(i.expectedRevision,state?.revision??null);assert.equal(i.reviewedCredentialVersion,credential?.version)
    if(casReject)return null
    writes++;state={revision,grant:null};return revision
  },
  revoke:async(o,p)=>{assert.equal(o,owner);assert.equal(p,provider);revocations++;state={revision,grant:null}}
})
const review=await service.prepare(input)
assert.equal(review.text,QUOTE_REVIEW_TEXT)
assert.equal(review.expiresAt,at+QUOTE_STAGING_GRANT_MS)
assert.equal(review.confirmBy,at+QUOTE_REVIEW_TTL_MS)
assert.ok(!JSON.stringify(review).includes('a'.repeat(64)))
assert.equal(writes,0)
await assert.rejects(service.confirm(input,review.reviewToken,false),/invalid_review/)
await assert.rejects(service.confirm({...input,session:'other-session'},review.reviewToken,true),/review_changed/)
await assert.rejects(service.confirm(input,review.reviewToken.replace(/[a-f0-9]$/,'f')===review.reviewToken?review.reviewToken.slice(0,-1)+'e':review.reviewToken.slice(0,-1)+'f',true),/review_changed/)
await assert.rejects(service.confirm({...input,owner:'other'},review.reviewToken,true),/connection_required/)
await assert.rejects(service.confirm({...input,provider:'instamart'},review.reviewToken,true),/connection_required/)
assert.equal(writes,0)
assert.equal((await service.confirm(input,review.reviewToken,true)).status,'granted')
assert.equal(writes,1)
await assert.rejects(service.confirm(input,review.reviewToken,true),/review_changed/)
state=null
const revokedReview=await service.prepare(input)
await service.revoke(input)
assert.equal(revocations,1)
await assert.rejects(service.confirm(input,revokedReview.reviewToken,true),/review_changed/)
const rotatedReview=await service.prepare(input)
credential={...credential!,version:'b'.repeat(64)}
await assert.rejects(service.confirm(input,rotatedReview.reviewToken,true),/review_changed/)
const expiredReview=await service.prepare(input)
at+=QUOTE_REVIEW_TTL_MS
await assert.rejects(service.confirm(input,expiredReview.reviewToken,true),/invalid_review/)
const raced=await service.prepare(input)
casReject=true
await assert.rejects(service.confirm(input,raced.reviewToken,true),/review_changed/)
assert.equal(writes,1)
credential=null
await assert.rejects(service.prepare(input),/connection_required/)
await service.revoke(input)
assert.equal(revocations,2)
// Static route boundary checks; not authenticated HTTP or database acceptance.
const route=readFileSync('app/api/commerce/quote-grant-preview/route.ts','utf8')
for(const fragment of ['verifySameOrigin(request)','await getSession()','quoteGrantPreviewEnabled(process.env,actor.telegramId)','size>1024',
  "request.headers.has('authorization')","owner:actor.telegramId","'Cache-Control':'no-store'","export async function POST"])assert.ok(route.includes(fragment),fragment)
assert.ok(!route.includes('export async function GET'))
console.log('Quote grant review fixtures and route source checks passed; no HTTP, database, vault or merchant traffic')
