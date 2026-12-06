import {createHash} from 'node:crypto'
import {PROVIDER_SERVICES,type Consent,type Provider,type Service} from './parallel-quote-core'

export type ConnectedProvider='instamart'|'zepto'
export type CredentialEvidence=Readonly<{
  owner:string; provider:ConnectedProvider; version:string; expiresAt:number;
  scope:string; active:boolean
}>
export type PurposeGrant=Readonly<{
  owner:string; provider:ConnectedProvider; service:'grocery'; purpose:'quote_read';
  id:string; revision:string; credentialVersion:string; expiresAt:number; active:boolean
}>
const bounded=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=256&&v.trim()===v
const validExpiry=(v:unknown,now:number):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>now
const requiredScopes:Record<ConnectedProvider,readonly string[]>={
  instamart:['mcp:tools'],
  zepto:['tools:read','dev.ucp.shopping.catalog.lookup:read'],
}
export const connectedProvider=(p:Provider):p is ConnectedProvider=>p==='instamart'||p==='zepto'
export function hasQuoteCredentialScopes(provider:ConnectedProvider,scope:unknown):boolean {
  if(typeof scope!=='string'||scope.length>4096)return false
  const scopes=new Set(scope.split(/\s+/))
  return requiredScopes[provider].every(s=>scopes.has(s))
}
// Only trusted server-side stores may supply these functions. Never use chat/client state,
// a fixture allowlist, or OAuth connection alone as purpose-specific consent.
export function createQuoteConsentResolver(deps:{
  enabled(provider:ConnectedProvider):boolean;
  readGrant(owner:string,provider:ConnectedProvider):Promise<PurposeGrant|null>;
  readCredential(owner:string,provider:ConnectedProvider):Promise<CredentialEvidence|null>;
  now?:()=>number;
}):(owner:string,provider:Provider,service:Service)=>Promise<Consent|null>{
  const now=deps.now??Date.now
  return async(owner,provider,service)=>{
    if(!bounded(owner)||!connectedProvider(provider)||service!=='grocery'||
       PROVIDER_SERVICES[provider]!==service||!deps.enabled(provider))return null
    const g=await deps.readGrant(owner,provider)
    if(!g||g.owner!==owner||g.provider!==provider||g.service!==service||g.purpose!=='quote_read'||
       g.active!==true||!bounded(g.id)||!bounded(g.revision)||!bounded(g.credentialVersion)||
       !validExpiry(g.expiresAt,now()))return null
    const c=await deps.readCredential(owner,provider)
    const at=now()
    if(!deps.enabled(provider)||!c||c.owner!==owner||c.provider!==provider||c.active!==true||
       !bounded(c.version)||c.version!==g.credentialVersion||!validExpiry(g.expiresAt,at)||
       !validExpiry(c.expiresAt,at+60_000)||!hasQuoteCredentialScopes(provider,c.scope))return null
    // A changed consent revision or credential generation invalidates an in-flight read.
    // The derived opaque ID is never returned by compareQuotes.
    const grantId=createHash('sha256').update(JSON.stringify([owner,provider,service,g.id,g.revision,c.version])).digest('hex')
    return Object.freeze({owner,provider,service,grantId,expiresAt:Math.min(g.expiresAt,c.expiresAt-60_000),purpose:'quote_read',active:true})
  }
}
