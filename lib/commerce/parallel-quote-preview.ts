import {compareQuotes, type Adapter, type Consent, type Provider, type Scope} from './parallel-quote-core'

// The preview is a deterministic offline demonstration, never an actual provider grant.
// Do not share this gate with a live route or infer live permission from the allowlist.
export function commercePreviewEnabled(env:Record<string,string|undefined>, owner?:string):boolean {
  if(env.VERCEL_ENV!=='preview'||env.COMMERCE_COMPARE_FIXTURE_PREVIEW!=='on'||!owner||!/^\d{1,24}$/.test(owner)) return false
  return (env.COMMERCE_COMPARE_FIXTURE_OWNERS??'').split(',').map(x=>x.trim()).some(x=>x===owner)
}
export const scenarios=['mobility','grocery','consent-denied','mismatched-basket'] as const
export type Scenario=typeof scenarios[number]
export function parsePreviewScenario(raw:unknown):Scenario|null {
  return typeof raw==='string'&&(scenarios as readonly string[]).includes(raw)?raw as Scenario:null
}
const prices:Record<Provider,number>={uber:84900,ola:97500,rapido:91000,blinkit:35900,zepto:33900,instamart:37900}
const etas:Record<Provider,number>={uber:5,ola:4,rapido:7,blinkit:15,zepto:12,instamart:20}
export async function runCommercePreview(env:Record<string,string|undefined>,owner:string,scenario:Scenario) {
  if(!commercePreviewEnabled(env,owner)||!parsePreviewScenario(scenario)) throw new Error('preview_not_available')
  // Real owner ID only gates access; no real address, account, or provider token enters the runner.
  const now=Date.now(), mobility=scenario==='mobility'||scenario==='consent-denied'
  const scope:Scope={owner:'synthetic-preview-owner',runId:'synthetic-preview-run',service:mobility?'mobility':'grocery',equivalenceKey:mobility?'synthetic-route-compact-cab':'synthetic-three-item-basket'}
  const providers:Provider[]=mobility?['uber','ola','rapido']:['blinkit','zepto','instamart']
  const adapters:Adapter[]=providers.filter(p=>!(scenario==='grocery'&&p==='instamart')).map(provider=>({
    provider,mode:'fixture',authorizedContract:false,
    read:async()=>({...scope,provider,mode:'fixture',currency:'INR',evidenceId:'synthetic-'+provider,
      observedAt:now,expiresAt:now+60_000,available:true,totalIncludesAllMandatoryFees:true,
      payablePaise:prices[provider],etaMinutes:etas[provider],
      ...(scenario==='mismatched-basket'&&provider==='zepto'?{equivalenceKey:'substituted-basket'}:{})}),
  }))
  const result=await compareQuotes({scope,providers,adapters,mode:'fixture',now:()=>now,
    consent:async(_owner,provider):Promise<Consent|null>=>scenario==='consent-denied'&&provider!=='uber'?null:{
      owner:scope.owner,provider,service:scope.service,grantId:'synthetic-grant',purpose:'quote_read',active:true,expiresAt:now+60_000,
    }})
  // Deliberately project only display fields; no owner, grant, evidence ID, link or purchase action.
  return {mode:'fixture' as const,coverage:result.coverage,lowest:result.lowestAmongQuoted?.provider??null,tiedLowest:result.tiedLowest,
    rows:result.results.map(r=>r.status==='quoted'?{provider:r.provider,status:r.status,payablePaise:r.quote.payablePaise,etaMinutes:r.quote.etaMinutes}:
      {provider:r.provider,status:r.status,payablePaise:null,etaMinutes:null})}
}
