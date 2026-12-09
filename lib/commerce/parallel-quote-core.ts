// Read-only comparison boundary. Adapters are trusted server code, never supplied by a model/client.
// No provider credentials, cart writes, booking or network implementation in this module.
import {withheldComparisonProviders} from './swiggy-policy'
export const PROVIDER_SERVICES = {
  uber:'mobility', ola:'mobility', rapido:'mobility',
  blinkit:'grocery', zepto:'grocery', instamart:'grocery',
} as const
export type Provider = keyof typeof PROVIDER_SERVICES
export type Service = typeof PROVIDER_SERVICES[Provider]
export type Mode = 'live' | 'fixture'
export type Scope = Readonly<{
  owner:string; runId:string; service:Service;
  // Server-verified exact route+vehicle class OR exact canonical basket+delivery location.
  equivalenceKey:string;
}>
export type Quote = Readonly<{
  provider:Provider; owner:string; runId:string; service:Service; equivalenceKey:string;
  mode:Mode; evidenceId:string; currency:'INR'; observedAt:number; expiresAt:number;
  available:boolean; totalIncludesAllMandatoryFees:boolean;
  payablePaise:number; etaMinutes:number|null;
}>
export type Consent = Readonly<{
  owner:string; provider:Provider; service:Service; grantId:string; expiresAt:number;
  purpose:'quote_read'; active:boolean;
}>
export type Adapter = Readonly<{
  provider:Provider; mode:Mode;
  // Only register an authorized, reviewed read-only adapter for live use.
  authorizedContract:boolean;
  read(scope:Scope, grant:Consent, signal:AbortSignal):Promise<unknown>;
}>
export type Result = {provider:Provider; status:'quoted'; quote:Quote} | {
  provider:Provider; status:'unconfigured'|'contract_unverified'|'consent_required'|'timeout'|'provider_error'|'invalid_quote'|'unavailable'|'stale'
}
const token = (x:unknown):x is string => typeof x==='string' && x.length>0 && x.length<=256 && x.trim()===x
const int = (x:unknown):x is number => typeof x==='number' && Number.isSafeInteger(x) && x>=0
const maxAge = 5*60_000
function validConsent(c:Consent|null, s:Scope, p:Provider, now:number):c is Consent {
  return !!c && c.active===true && c.owner===s.owner && c.provider===p && c.service===s.service &&
    c.purpose==='quote_read' && token(c.grantId) && int(c.expiresAt) && c.expiresAt>now
}
function normalize(raw:unknown, s:Scope, p:Provider, mode:Mode, now:number):Result {
  if(!raw || typeof raw!=='object') return {provider:p,status:'invalid_quote'}
  const q=raw as Partial<Quote>
  if(q.provider!==p || q.owner!==s.owner || q.runId!==s.runId || q.service!==s.service ||
     q.equivalenceKey!==s.equivalenceKey || q.mode!==mode || !token(q.evidenceId) || q.currency!=='INR' ||
     !int(q.observedAt) || !int(q.expiresAt) || q.expiresAt<=q.observedAt || q.observedAt>now)
    return {provider:p,status:'invalid_quote'}
  if(q.expiresAt<=now || now-q.observedAt>maxAge) return {provider:p,status:'stale'}
  if(q.available===false) return {provider:p,status:'unavailable'}
  // 7 Dec review: a zero total would rank as "lowest"; no ride or basket is payable at ₹0, so it is not a quote.
  if(q.available!==true || q.totalIncludesAllMandatoryFees!==true || !int(q.payablePaise) || q.payablePaise<1 ||
     !(q.etaMinutes===null || int(q.etaMinutes))) return {provider:p,status:'invalid_quote'}
  // Explicit field projection: do not leak provider payloads or credentials.
  return {provider:p,status:'quoted',quote:Object.freeze({
    provider:p,owner:s.owner,runId:s.runId,service:s.service,equivalenceKey:s.equivalenceKey,
    mode,evidenceId:q.evidenceId,currency:'INR',observedAt:q.observedAt,
    expiresAt:Math.min(q.expiresAt,q.observedAt+maxAge),available:true,totalIncludesAllMandatoryFees:true,
    payablePaise:q.payablePaise,etaMinutes:q.etaMinutes,
  })}
}
export async function compareQuotes(input:{
  scope:Scope; providers:readonly Provider[]; adapters:readonly Adapter[]; mode:Mode;
  consent(owner:string,provider:Provider,service:Service):Promise<Consent|null>;
  timeoutMs?:number; now?:()=>number;
}) {
  const scope=Object.freeze({...input.scope})
  if(!token(scope.owner)||!token(scope.runId)||!token(scope.equivalenceKey)||
     !['mobility','grocery'].includes(scope.service)||!['live','fixture'].includes(input.mode)||
     !input.providers.length||input.providers.length>6||new Set(input.providers).size!==input.providers.length||
     input.providers.some(p=>!Object.hasOwn(PROVIDER_SERVICES,p)||PROVIDER_SERVICES[p]!==scope.service))
    throw new Error('invalid_comparison_scope')
  const now=input.now??Date.now
  const timeoutMs=input.timeoutMs??3000
  if(!int(timeoutMs)||timeoutMs<1||timeoutMs>15000) throw new Error('invalid_quote_deadline')
  const adapters=new Map<Provider,Adapter>()
  for(const adapter of input.adapters){
    if(adapters.has(adapter.provider)) throw new Error('duplicate_quote_adapter')
    adapters.set(adapter.provider,adapter)
  }
  // Keep private grant snapshots separate from the returned quotes.
  const checkedGrants=new Map<Provider,Consent>()
  const results=await Promise.all(input.providers.map(async(p):Promise<Result>=>{
    const a=adapters.get(p)
    if(!a||a.mode!==input.mode) return {provider:p,status:'unconfigured'}
    if(!a.authorizedContract && input.mode==='live') return {provider:p,status:'contract_unverified'}
    // 7 Dec review: the Swiggy agreement keeps Instamart out of price comparisons until Swiggy confirms in writing
    // (lib/commerce/swiggy-policy.ts). The existing engine honours it; a live read here must too. Not read, not ranked.
    if(input.mode==='live' && withheldComparisonProviders([p]).length) return {provider:p,status:'contract_unverified'}
    const controller=new AbortController()
    let timer:ReturnType<typeof setTimeout>|undefined
    try {
      const work=async():Promise<Result>=>{
        const grant=await input.consent(scope.owner,p,scope.service)
        if(controller.signal.aborted) return {provider:p,status:'timeout'}
        if(!validConsent(grant,scope,p,now())) return {provider:p,status:'consent_required'}
        const snapshot=Object.freeze({...grant})
        const raw=await a.read(scope,snapshot,controller.signal)
        if(controller.signal.aborted) return {provider:p,status:'timeout'}
        const current=await input.consent(scope.owner,p,scope.service)
        if(controller.signal.aborted) return {provider:p,status:'timeout'}
        if(!validConsent(current,scope,p,now())||current.grantId!==snapshot.grantId)
          return {provider:p,status:'consent_required'}
        const result=normalize(raw,scope,p,input.mode,now())
        if(result.status==='quoted') checkedGrants.set(p,Object.freeze({...current,expiresAt:Math.min(snapshot.expiresAt,current.expiresAt)}))
        return result
      }
      const deadline=new Promise<Result>(resolve=>{
        timer=setTimeout(()=>{controller.abort();resolve({provider:p,status:'timeout'})},timeoutMs)
      })
      return await Promise.race([work(),deadline])
    }catch{return {provider:p,status:'provider_error'}}
    finally{if(timer!==undefined)clearTimeout(timer)}
  }))
  // A fast provider can be revoked while another provider is still responding.
  // Recheck all successful reads concurrently, with a separate bounded publication window.
  // This is not an atomic revocation fence; a future live publisher must enforce that at dispatch.
  const publishGrants=new Map<Provider,Consent>()
  const rechecked=await Promise.all(results.map(async(r):Promise<Result>=>{
    if(r.status!=='quoted') return r
    const before=checkedGrants.get(r.provider)
    if(!before||before.expiresAt<=now()) return {provider:r.provider,status:'consent_required'}
    let timer:ReturnType<typeof setTimeout>|undefined
    try {
      const check=async():Promise<Result>=>{
        const current=await input.consent(scope.owner,r.provider,scope.service)
        if(!validConsent(current,scope,r.provider,now())||current.grantId!==before.grantId)
          return {provider:r.provider,status:'consent_required'}
        publishGrants.set(r.provider,Object.freeze({...current,expiresAt:Math.min(before.expiresAt,current.expiresAt)}))
        return r
      }
      return await Promise.race([check(),new Promise<Result>(resolve=>{
        timer=setTimeout(()=>resolve({provider:r.provider,status:'timeout'}),timeoutMs)
      })])
    }catch{return {provider:r.provider,status:'provider_error'}}
    finally{if(timer!==undefined)clearTimeout(timer)}
  }))
  const finalTime=now()
  const fresh:Result[]=rechecked.map(r=>{
    if(r.status!=='quoted') return r
    const grant=publishGrants.get(r.provider)
    if(!grant||grant.expiresAt<=finalTime) return {provider:r.provider,status:'consent_required'}
    if(r.quote.expiresAt<=finalTime) return {provider:r.provider,status:'stale'}
    return {provider:r.provider,status:'quoted',quote:Object.freeze({...r.quote,expiresAt:Math.min(r.quote.expiresAt,grant.expiresAt)})}
  })
  const ranked=fresh.flatMap(r=>r.status==='quoted'?[r.quote]:[]).sort((a,b)=>
    a.payablePaise-b.payablePaise||a.provider.localeCompare(b.provider))
  return {
    mode:input.mode, results:fresh, ranked,
    coverage:ranked.length===input.providers.length?'complete' as const:ranked.length?'partial' as const:'none' as const,
    // No best-market claim; lowest among at least two comparable returned quotes only.
    lowestAmongQuoted:ranked.length>=2?ranked[0]:null,
    tiedLowest:ranked.length>=2&&ranked[0].payablePaise===ranked[1].payablePaise,
  }
}
