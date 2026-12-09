import assert from 'node:assert/strict'
import {compareQuotes,type Adapter,type Consent,type Scope,type Provider} from '../lib/commerce/parallel-quote-core'
import {createQuoteConsentResolver,type PurposeGrant,type CredentialEvidence} from '../lib/commerce/parallel-quote-consent'
const now=1_800_000_000_000
const scope:Scope={owner:'fixture-owner',runId:'fixture-run',service:'mobility',equivalenceKey:'fixture-exact-route'}
const grant=(provider:Provider):Consent=>({owner:scope.owner,provider,service:'mobility',grantId:'grant-a',expiresAt:now+1000,purpose:'quote_read',active:true})
const adapter=(provider:Provider,price:number):Adapter=>({provider,mode:'fixture',authorizedContract:false,
  read:async()=>({...scope,provider,mode:'fixture',evidenceId:'fixture-evidence',currency:'INR',observedAt:now,expiresAt:now+2000,available:true,totalIncludesAllMandatoryFees:true,payablePaise:price,etaMinutes:5})})
const base={scope,providers:['uber','ola'] as const,mode:'fixture' as const,now:()=>now,timeoutMs:200}
let checks=0, revoked=false, release!:()=>void
const fastChecked=new Promise<void>(resolve=>{release=resolve})
const slow=adapter('ola',200)
let result=await compareQuotes({...base,adapters:[adapter('uber',100),{...slow,read:async(...args)=>{await fastChecked;revoked=true;return slow.read(...args)}}],
  consent:async(_owner,p)=>{
    if(p==='uber'){if(++checks===2)release();if(revoked&&checks>2)return null}
    return grant(p)
  }})
assert.equal(checks,3);assert.equal(result.results[0].status,'consent_required');assert.equal(result.coverage,'partial');assert.equal(result.lowestAmongQuoted,null)
checks=0
result=await compareQuotes({...base,adapters:[adapter('uber',100),adapter('ola',200)],consent:async(_o,p)=>p==='uber'&&++checks===3?{...grant(p),grantId:'rotated'}:grant(p)})
assert.equal(result.results[0].status,'consent_required')
checks=0
result=await compareQuotes({...base,timeoutMs:100,adapters:[adapter('uber',100),adapter('ola',200)],consent:async(_o,p)=>p==='uber'&&++checks===3?new Promise<Consent|null>(()=>{}):grant(p)})
assert.equal(result.results[0].status,'timeout');assert.equal(result.lowestAmongQuoted,null)
result=await compareQuotes({...base,adapters:[adapter('uber',100),adapter('ola',200)],consent:async(_o,p)=>grant(p)})
assert.equal(result.ranked[0].expiresAt,now+1000)
assert.equal('grantId' in result.ranked[0],false)
let t=now, olaChecks=0
result=await compareQuotes({...base,now:()=>t,adapters:[adapter('uber',100),adapter('ola',200)],consent:async(_o,p)=>{
  if(p==='ola'&&++olaChecks===3)t=now+1001
  return grant(p)
}})
assert.equal(result.ranked.length,0)
const owner='fixture-owner',provider='instamart' as const
const goodGrant:PurposeGrant={owner,provider,service:'grocery',purpose:'quote_read',id:'grant',revision:'r1',credentialVersion:'v1',active:true,expiresAt:now+120000}
const goodCredential:CredentialEvidence={owner,provider,version:'v1',active:true,scope:'mcp:tools',expiresAt:now+150000}
let g:PurposeGrant|null=goodGrant,c:CredentialEvidence|null=goodCredential,enabled=true,reads=0
const resolver=createQuoteConsentResolver({enabled:()=>enabled,now:()=>now,readGrant:async()=>g,readCredential:async()=>{reads++;return c}})
const resolve=()=>resolver(owner,provider,'grocery')
assert.equal(await resolver(owner,'uber','mobility'),null);assert.equal(await resolver(owner,provider,'mobility'),null);assert.equal(reads,0)
g=null;assert.equal(await resolve(),null);assert.equal(reads,0)
g={...goodGrant,owner:'other'};assert.equal(await resolve(),null);assert.equal(reads,0)
g=goodGrant;let initial=await resolve();assert.ok(initial);assert.equal(initial.expiresAt,now+90000)
assert.equal('version' in initial,false);assert.equal('scope' in initial,false)
g={...goodGrant,revision:'r2'};assert.notEqual((await resolve())?.grantId,initial.grantId)
g=goodGrant;c={...goodCredential,version:'v2'};assert.equal(await resolve(),null)
c={...goodCredential,scope:'not-mcp:tools'};assert.equal(await resolve(),null)
c={...goodCredential,owner:'other'};assert.equal(await resolve(),null)
c={...goodCredential,expiresAt:now+60000};assert.equal(await resolve(),null)
c=null;assert.equal(await resolve(),null)
c=goodCredential;enabled=false;assert.equal(await resolve(),null)
enabled=true;g={...goodGrant,provider:'zepto'};c={...goodCredential,provider:'zepto',scope:'tools:read'}
assert.equal(await resolver(owner,'zepto','grocery'),null)
c={...c,scope:'tools:read dev.ucp.shopping.catalog.lookup:read'};assert.ok(await resolver(owner,'zepto','grocery'))
console.log('Parallel commerce consent fixtures passed (synthetic grants/credentials; no vault or merchant traffic)')
