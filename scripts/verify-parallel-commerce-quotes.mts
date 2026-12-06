import assert from 'node:assert/strict'
import {compareQuotes, type Adapter,type Consent,type Provider,type Scope,type Mode} from '../lib/commerce/parallel-quote-core'
const now=1_800_000_000_000
const scope:Scope={owner:'fixture-owner',runId:'fixture-run',service:'mobility',equivalenceKey:'fixture-exact-route-class'}
const grant=(p:Provider,s:Scope=scope):Consent=>({owner:s.owner,provider:p,service:s.service,grantId:'fixture-grant',expiresAt:now+1000,purpose:'quote_read',active:true})
const quote=(p:Provider,price:number,s:Scope=scope,mode:Mode='fixture')=>({...s,provider:p,mode,evidenceId:'fixture-evidence',currency:'INR',observedAt:now,expiresAt:now+1000,available:true,totalIncludesAllMandatoryFees:true,payablePaise:price,etaMinutes:5})
const adapter=(p:Provider,raw:unknown):Adapter=>({provider:p,mode:'fixture',authorizedContract:false,read:async()=>raw})
const base={scope,providers:['uber','ola','rapido'] as const,mode:'fixture' as const,consent:async(_owner:string,p:Provider)=>grant(p),now:()=>now,timeoutMs:50}
let r=await compareQuotes({...base,adapters:[adapter('uber',quote('uber',90000)),adapter('ola',quote('ola',80000))]})
assert.equal(r.mode,'fixture');assert.equal(r.coverage,'partial');assert.equal(r.lowestAmongQuoted?.provider,'ola');assert.equal(r.results[2].status,'unconfigured')
r=await compareQuotes({...base,adapters:[adapter('uber',{...quote('uber',1),owner:'other-owner'}),adapter('ola',{...quote('ola',2),equivalenceKey:'different-class'}),adapter('rapido',{...quote('rapido',3),totalIncludesAllMandatoryFees:false})]})
assert.deepEqual(r.results.map(x=>x.status),['invalid_quote','invalid_quote','invalid_quote']);assert.equal(r.lowestAmongQuoted,null)
r=await compareQuotes({...base,adapters:[adapter('uber',{...quote('uber',1),expiresAt:now-1,observedAt:now-100}),adapter('ola',{...quote('ola',2),available:false}),adapter('rapido',{...quote('rapido',3),payablePaise:3.1})]})
assert.deepEqual(r.results.map(x=>x.status),['stale','unavailable','invalid_quote'])
let called=0
const a:Adapter={provider:'uber',mode:'fixture',authorizedContract:false,read:async()=>{called++;return quote('uber',1)}}
r=await compareQuotes({...base,adapters:[a],consent:async()=>null})
assert.equal(called,0);assert.equal(r.results[0].status,'consent_required')
r=await compareQuotes({...base,adapters:[a],consent:async()=>({...grant('uber'),owner:'other'})})
assert.equal(called,0);assert.equal(r.results[0].status,'consent_required')
let checks=0
r=await compareQuotes({...base,adapters:[a],consent:async()=>++checks===1?grant('uber'):null})
assert.equal(called,1);assert.equal(r.results[0].status,'consent_required')
r=await compareQuotes({...base,mode:'live',adapters:[{...a,mode:'live'},adapter('ola',quote('ola',1))]})
assert.deepEqual(r.results.map(x=>x.status),['contract_unverified','unconfigured','unconfigured']);assert.equal(called,1)
let entered=0;let release!:()=>void
const both=new Promise<void>(resolve=>{release=resolve})
const concurrent=(p:Provider,price:number):Adapter=>({provider:p,mode:'fixture',authorizedContract:false,read:async()=>{if(++entered===2)release();await both;return quote(p,price)}})
let aborted=false
r=await compareQuotes({...base,timeoutMs:100,adapters:[concurrent('uber',100),concurrent('ola',100),{provider:'rapido',mode:'fixture',authorizedContract:false,read:async(_s,_g,signal)=>new Promise(resolve=>signal.addEventListener('abort',()=>{aborted=true;resolve(quote('rapido',1))},{once:true}))}]})
assert.equal(entered,2);assert.equal(aborted,true);assert.equal(r.results[2].status,'timeout');assert.equal(r.tiedLowest,true)
const grocery:Scope={...scope,service:'grocery',equivalenceKey:'exact-canonical-basket-address'}
r=await compareQuotes({...base,scope:grocery,providers:['blinkit','zepto','instamart'],consent:async(_o,p)=>grant(p,grocery),adapters:[adapter('blinkit',{...quote('blinkit',200,grocery),secret:'must-not-leak'}),adapter('zepto',quote('zepto',210,grocery)),adapter('instamart',{...quote('instamart',1,grocery),equivalenceKey:'substituted-item'})]})
assert.equal(r.lowestAmongQuoted?.provider,'blinkit');assert.equal(r.results[2].status,'invalid_quote');assert.equal('secret' in r.ranked[0],false)
await assert.rejects(compareQuotes({...base,providers:['uber','uber'],adapters:[]}),/invalid_comparison_scope/)
await assert.rejects(compareQuotes({...base,providers:['blinkit'],adapters:[]}),/invalid_comparison_scope/)
await assert.rejects(compareQuotes({...base,adapters:[a,a]}),/duplicate_quote_adapter/)
let clock=now
r=await compareQuotes({...base,now:()=>clock,adapters:[adapter('uber',{...quote('uber',1),expiresAt:now+10}),{...adapter('ola',quote('ola',2)),read:async()=>{await new Promise(resolve=>setTimeout(resolve,5));clock=now+20;return quote('ola',2)}}]})
assert.equal(r.results[0].status,'stale');assert.equal(r.lowestAmongQuoted,null)
console.log('Parallel commerce quote fixtures passed (no live merchant traffic)')
