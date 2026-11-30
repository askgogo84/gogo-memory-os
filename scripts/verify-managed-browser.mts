import assert from 'node:assert/strict'
import './verify-flight-handoff-domains-oct26.mts'
import {runInNewContext} from 'node:vm'
import {browserPageAllowlist} from '../lib/agent/browser-page-network'
import {resolveManagedSession,managedScope,MANAGED_BROWSER_BROKER,type ManagedState} from '../lib/agent/managed-browser'

const project='11111111-1111-4111-8111-111111111111'
const context='22222222-2222-4222-8222-222222222222'
const sessionId='33333333-3333-4333-8333-333333333333'
// Actual Singapore endpoint returned in the 2 Oct cloud smoke test.
const endpoint='wss://connect.apse1.browserbase.com/?secret=fixture'
const env={BROWSERBASE_API_KEY:'fixture-only',BROWSERBASE_PROJECT_ID:project}
let state:ManagedState|null=null, session:any, requests:Array<{path:string;body:any}>=[]
const store={load:async()=>state&&structuredClone(state),save:async(value:ManagedState)=>{state=structuredClone(value)}}
const fetcher:typeof fetch=async(url,init)=>{
  const path=String(url).split('/v1/')[1],body=init?.body?JSON.parse(String(init.body)):null
  requests.push({path,body})
  let data:any
  if(path==='contexts')data={id:context,projectId:project}
  else if(path===`contexts/${context}`)data={id:context,projectId:project}
  else if(path==='sessions')data=session={id:sessionId,projectId:project,contextId:body.browserSettings.context.id,userMetadata:body.userMetadata,status:'RUNNING',expiresAt:new Date(Date.now()+1200000).toISOString(),connectUrl:endpoint}
  else if(path===`sessions/${sessionId}`){if(body)session.status='COMPLETED';data=session}
  else throw Error('unexpected fixture request')
  return new Response(JSON.stringify(data),{status:200})
}
const first=await resolveManagedSession('owner-a','https://www.swiggy.com/instamart',store,env,fetcher)
assert.equal(first.endpoint,endpoint)
assert.equal(first.newSession,true)
const creation=requests.find(r=>r.path==='sessions')!.body
assert.equal(creation.timeout,300,'normal (non-keepAlive) runs end promptly at the 5-minute project default')
assert.equal(creation.keepAlive,true,'all managed sessions keep-alive; cost bounded by the timeout tier (300s normal)')
assert.equal(creation.proxies[0].geolocation.country,'IN')
assert.equal(creation.browserSettings.context.persist,true)
assert.equal(creation.browserSettings.solveCaptchas,false)
assert.equal(creation.browserSettings.recordSession,false)
assert.equal(creation.browserSettings.logSession,false)
assert.deepEqual(creation.browserSettings.allowedDomains,['swiggy.com'])
assert.ok(!JSON.stringify(state).includes('fixture'),'persist only identifiers, never API key or CDP connection URL')
const again=await resolveManagedSession('owner-a','https://www.swiggy.com/instamart',store,env,fetcher)
assert.equal(again.id,first.id)
assert.equal(again.newSession,false)
assert.equal(requests.filter(r=>r.path==='sessions').length,1,'action waves reuse live session')
await assert.rejects(()=>resolveManagedSession('owner-b','https://www.swiggy.com',store,env,fetcher),/owner_mismatch/)
const correctSession=structuredClone(session)
for(const changed of [
  {...correctSession,id:'44444444-4444-4444-8444-444444444444'},
  {...correctSession,contextId:'55555555-5555-4555-8555-555555555555'},
  {...correctSession,userMetadata:{...correctSession.userMetadata,scope:'different.example'}},
]){
  session=changed
  const before=requests.length
  await assert.rejects(()=>resolveManagedSession('owner-a','https://www.swiggy.com/instamart',store,env,fetcher),/owner_mismatch/)
  assert.deepEqual(requests.slice(before).map(request=>request.body),[null],'a mismatched receipt cannot be attached, replaced, or released')
}
session=correctSession
await first.release()
assert.equal(session.status,'COMPLETED')
await resolveManagedSession('owner-a','https://www.swiggy.com/instamart',store,env,fetcher)
assert.equal(requests.filter(r=>r.path==='contexts').length,1,'restart keeps saved login Context')
assert.equal(requests.filter(r=>r.path==='sessions').length,2)
for(const value of ['http://127.0.0.1','http://localhost','http://169.254.169.254','http://[::1]','https://a:b@example.com','file:///tmp/foo'])assert.throws(()=>managedScope(value))

state=null;requests=[]
await resolveManagedSession('import-owner','https://www.swiggy.com',store,{...env,GOGO_BROWSER_CONTEXT_IMPORTS:JSON.stringify({'import-owner':{'swiggy.com':context}})},fetcher)
assert.equal(requests.filter(r=>r.path==='contexts').length,0,'explicit owner/site import restores authorized trial login')
assert.equal(requests[0].path,`contexts/${context}`,'import verifies project ownership')
state=null;requests=[]
await resolveManagedSession('different-owner','https://www.swiggy.com',store,{...env,GOGO_BROWSER_CONTEXT_IMPORTS:JSON.stringify({'import-owner':{'swiggy.com':context}})},fetcher)
assert.equal(requests.filter(r=>r.path==='contexts').length,1,'another owner never receives imported profile')

state=null;let calls=0
const unavailable:typeof fetch=async()=>{calls++;throw Error('request outcome unknown')}
await assert.rejects(()=>resolveManagedSession('owner','https://example.com',store,env,unavailable),/provider_unavailable/)
await assert.rejects(()=>resolveManagedSession('owner','https://example.com',store,env,unavailable),/outcome_unknown/)
assert.equal(calls,1,'ambiguous creation must not be blindly retried')

// Execute the real broker: cloud Chromium must retain the provider resource
// boundary even though its requests do not originate in the Vercel sandbox.
let route:any,socketRoute:any,protectedPages=0,ready=false
const contextMock={route:async(_pattern:string,fn:any)=>{route=fn},routeWebSocket:async(_pattern:string,fn:any)=>{socketRoute=fn},pages:()=>[{}],on:()=>{},newCDPSession:async()=>({send:async(method:string,args:any)=>{assert.equal(method,'Network.setBypassServiceWorker');assert.equal(args.bypass,true);protectedPages++}})}
await runInNewContext(MANAGED_BROWSER_BROKER,{
  URL,JSON,console,process:{env:{GOGO_BROWSER_CDP_URL:endpoint,GOGO_BROWSER_ALLOWED_HOSTS:JSON.stringify(['www.swiggy.com','*.www.swiggy.com','media-assets.swiggy.com']),GOGO_BROWSER_SESSION_ID:sessionId},pid:123,exit:()=>{throw Error('unexpected broker exit')}},setInterval:()=>0,
  require:(name:string)=>name==='playwright'?{chromium:{connectOverCDP:async(value:string)=>{assert.equal(value,endpoint);return {contexts:()=>[contextMock],on:()=>{}}}}}:{writeFileSync:()=>{ready=true}},
})
assert.equal(ready,true);assert.equal(protectedPages,1)
for(const [url,expected] of [['https://www.swiggy.com/x',true],['https://media-assets.swiggy.com/x',true],['https://evil.example/steal',false],['http://169.254.169.254/',false],['https://www.swiggy.com.evil.example/',false],['https://user:password@www.swiggy.com/',false]] as const){
  let result:boolean|undefined
  await route({request:()=>({url:()=>url}),continue:()=>{result=true},abort:()=>{result=false}})
  assert.equal(result,expected,url)
  result=undefined
  await socketRoute({url:()=>url.replace('https:','wss:'),connectToServer:()=>{result=true},close:()=>{result=false}})
  assert.equal(result,expected,'websocket '+url)
}
console.log('PASS: managed browser owner/site isolation, profile restore, bounded India session, no blind retry, resource restrictions')

// Captured from the public DOM on 3 Oct while diagnosing production electronics
// searches. Test the real broker against the exact stylesheet/bootstrap hosts,
// not a mock claiming that a provider journey succeeded.
for(const [site,resources] of [
 ['https://www.google.com/travel/flights',[
  'https://www.gstatic.com/_/travel/flights/application.js',
  'https://fonts.googleapis.com/css',
  'https://fonts.gstatic.com/font.woff2',
 ]],
 ['https://www.amazon.in/',[
  'https://m.media-amazon.com/images/I/11mVszy8FIL.js?AUIClients/AmazonRushAssetLoader',
  'https://images-na.ssl-images-amazon.com/images/I/215h87l68bL.js',
 ]],
 ['https://www.goindigo.in/',[
  'https://app-prod-skyplus6e.goindigo.in/booking/remoteEntry.js',
  'https://api-prod-skyplus.goindigo.in/bookingwidgetsearchengine/search?prefix=Bengaluru&limit=10',
 ]],
 // Captured GET ERR in the live Zomato cloud Network panel on3Oct.
 ['https://www.zomato.com/',[
  'https://b.zmtcdn.com/web/logo/low/6d289d7188aeb23d3c0c76b74915b9931587822718.png',
  'https://b.zmtcdn.com/data/o2_assets/e468d0e2ffd9aeeb9a232df7461a27fb1743099002.woff2',
 ]],
 ['https://www.flipkart.com/',[
  'https://static-assets-web.flixcart.com/batman-returns/batman-returns/p/de025efa02a5f190c3b98c1fb29aed1b/DesktopComponents.css',
  'https://rukminim2.flixcart.com/fk-p-flap/52/44/image/d2ecfddf891a3922.png?q=80',
 ]],
] as const){
 await runInNewContext(MANAGED_BROWSER_BROKER,{
  URL,JSON,console,process:{env:{GOGO_BROWSER_CDP_URL:endpoint,GOGO_BROWSER_ALLOWED_HOSTS:JSON.stringify(Object.keys(browserPageAllowlist(site))),GOGO_BROWSER_SESSION_ID:sessionId},pid:123,exit:()=>{throw Error('unexpected broker exit')}},setInterval:()=>0,
  require:(name:string)=>name==='playwright'?{chromium:{connectOverCDP:async()=>({contexts:()=>[contextMock],on:()=>{}})}}:{writeFileSync:()=>{}},
 })
 for(const url of resources){
  let permitted=false
  await route({request:()=>({url:()=>url}),continue:()=>{permitted=true},abort:()=>{permitted=false}})
  assert.equal(permitted,true,site+' must load observed resource '+new URL(url).hostname)
  assert.ok(!(new URL(url).hostname in browserPageAllowlist('https://example.com')),'resource grant is not global')
  assert.ok(!(new URL(url).hostname in browserPageAllowlist(site.replace('.com/','.com.evil.example/').replace('.in/','.in.evil.example/'))),'lookalikes cannot inherit resources')
 }
 let unrelatedAllowed=true
 await route({request:()=>({url:()=> 'https://unrelated.example/collect'}),continue:()=>{unrelatedAllowed=true},abort:()=>{unrelatedAllowed=false}})
 assert.equal(unrelatedAllowed,false,'provider resources do not authorize arbitrary egress')
}
for(const url of ['https://www.google.com/search','https://www.google.com/travel/flightsfake','https://www.google.com.evil.example/travel/flights'])
  assert.ok(!('www.gstatic.com' in browserPageAllowlist(url)),'flight resources are scoped to the real flight page')
console.log('PASS: observed Amazon/Flipkart/IndiGo resources load through the actual scoped broker')

async function governedFixture(keepAlive=false){
  const {makeGovernedRuntime}=await import('../lib/agent/governed-runtime')
  const {managedBrowserBudget}=await import('../lib/agent/governed-managed-browser')
  const {randomUUID}=await import('node:crypto')
  let allowed=true,unknown=false,invalidExpiry=false,deniedPrice='',presentPending=false,wrongContextProject=false
  let contextName=''
  let persisted:ManagedState|null=null,providerSession:any
  const providerCalls:Array<{path:string;body:any}>=[]
  const settled:Array<number|null>=[]
  const priced:string[]=[]
  const amounts:Record<string,number>={'browserbase.control.read':1,'browserbase.context.create':2,'browserbase.session.standard':300,'browserbase.session.extended':1200}
  const runtime=makeGovernedRuntime({kind:'personal',id:'101',actorId:'101',runId:randomUUID()},{
    rpc:async(name,args)=>{
      if(name==='gogo_reserve_governed_attempt')return {data:'reserved',error:null}
      if(name==='gogo_settle_governed_attempt'){settled.push(args.p_cost_micros as number|null);return {data:'settled',error:null}}
      throw Error('unexpected ledger operation '+name)
    },
    authorize:async()=>allowed,currentRun:async()=>true,tariff:async()=>null,
    connectorTariff:async operation=>{
      priced.push(operation)
      return deniedPrice===operation?null:{operation,max_cost_micros:amounts[operation],valid_until:new Date(2_000_000_000_000).toISOString(),verified_source:'isolated fixture'}
    },
    now:Date.now,nextAttempt:randomUUID,
  })
  const budget=managedBrowserBudget(runtime,async()=>allowed,()=>true)
  const guardedEnv={...env,VERCEL_ENV:'preview',GOGO_BROWSER_ADVANCED_STEALTH:'1',GOGO_BROWSER_RECORD_SESSIONS:'1'}
  const guardedStore={load:async()=>persisted&&structuredClone(persisted),save:async(v:ManagedState)=>{persisted=structuredClone(v)}}
  const guardedFetch:typeof fetch=async(input,init)=>{
    assert.equal(init?.redirect,'error')
    const url=new URL(String(input)),path=url.pathname.slice(4),body=init?.body?JSON.parse(String(init.body)):null
    assert.equal(url.origin,'https://api.browserbase.com')
    providerCalls.push({path:path+url.search,body})
    if(path==='contexts'){
      contextName=body.name
      return Response.json({id:context,publicKey:'fixture-key',cipherAlgorithm:'fixture',initializationVectorSize:12})
    }
    if(path==='contexts/'+context)return Response.json({id:context,projectId:wrongContextProject?'wrong-project':project,name:contextName})
    if(path==='sessions'&&init?.method==='GET'){
      return Response.json(url.searchParams.get('status')==='PENDING'&&presentPending?[{userMetadata:providerSession?.userMetadata}]:[])
    }
    if(path==='sessions'){
      const start=Date.now()
      providerSession={id:sessionId,projectId:project,contextId:context,userMetadata:body.userMetadata,status:'RUNNING',
        createdAt:new Date(start).toISOString(),expiresAt:new Date(start+(body.timeout+Number(invalidExpiry))*1000).toISOString(),connectUrl:endpoint}
      if(unknown)throw Error('fixture lost provider response')
      return Response.json(providerSession)
    }
    if(path==='sessions/'+sessionId){
      if(body){assert.deepEqual(body,{status:'REQUEST_RELEASE'});providerSession.status='COMPLETED';return new Response(null,{status:204})}
      return Response.json(providerSession)
    }
    throw Error('unexpected provider operation '+path)
  }
  return {run:(resumeSessionId?:string)=>resolveManagedSession('owner-a','https://www.swiggy.com/instamart',guardedStore,guardedEnv,guardedFetch,{keepAlive,budget,resumeSessionId}),
    budget,providerCalls,settled,priced,state:()=>persisted, setAllowed:(v:boolean)=>{allowed=v}, setDeniedPrice:(v:string)=>{deniedPrice=v},
    setUnknown:()=>{unknown=true},setInvalidExpiry:()=>{invalidExpiry=true},setPending:()=>{presentPending=true;if(persisted)persisted.pendingUntil=1},
    setWrongContextProject:(value:boolean)=>{wrongContextProject=value},
  }
}
{
  const f=await governedFixture()
  await assert.rejects(()=>f.budget.request('browserbase.control.read','https://other.example/v1/sessions','GET',async()=>{throw Error('must not execute')}),/budget_blocked/)
  await assert.rejects(()=>f.budget.request('browserbase.control.read','https://api.browserbase.com/v1/sessions','POST',async()=>{throw Error('must not execute')}),/budget_blocked/)
  assert.deepEqual(f.priced,[])
  const opened=await f.run()
  assert.deepEqual(f.settled,[2,1,300])
  const config=f.providerCalls.at(-1)!.body
  assert.equal(config.timeout,300)
  assert.equal(config.proxies,false)
  assert.equal(config.browserSettings.advancedStealth,undefined)
  assert.equal(config.browserSettings.recordSession,false)
  assert.equal(config.browserSettings.solveCaptchas,false)
  assert.ok(f.state()?.session?.paidUntil)
  const reused=await f.run()
  assert.equal(reused.id,opened.id)
  assert.equal(reused.newSession,false)
  assert.deepEqual(f.settled,[2,1,300,1])
  f.setAllowed(false)
  await assert.rejects(f.run,/budget_blocked/)
  assert.equal(f.providerCalls.length,4)
  await opened.release()
  assert.deepEqual(f.providerCalls.at(-1)?.body,{status:'REQUEST_RELEASE'})
  assert.deepEqual(f.settled,[2,1,300,1],'release is independent of price and budget')
}
{
  const f=await governedFixture(true)
  f.setDeniedPrice('browserbase.session.extended')
  await assert.rejects(f.run,/budget_blocked/)
  assert.deepEqual(f.providerCalls.map(p=>p.path),['contexts','contexts/'+context])
  assert.equal(f.state()?.pending,undefined)
  f.setDeniedPrice('')
  await f.run()
  assert.deepEqual(f.settled,[2,1,1200])
  assert.equal(f.providerCalls.at(-1)?.body.timeout,1200)
}
{
  const f=await governedFixture(true)
  const opened=await f.run()
  const before=f.providerCalls.length
  await assert.rejects(()=>f.run(project),/browser_live_session_expired/)
  assert.equal(f.providerCalls.length,before,'a mismatched handoff performs no provider operation')
  const resumed=await f.run(opened.id)
  assert.equal(resumed.id,opened.id)
  assert.equal(resumed.newSession,false)
  assert.deepEqual(f.providerCalls.slice(before),[{path:'sessions/'+opened.id,body:null}])
  await resumed.release()
  const after=f.providerCalls.length
  await assert.rejects(()=>f.run(opened.id),/browser_live_session_expired/)
  assert.deepEqual(f.providerCalls.slice(after),[{path:'sessions/'+opened.id,body:null}],'an expired handoff never opens a replacement session')
}
{
  const f=await governedFixture()
  f.setWrongContextProject(true)
  await assert.rejects(f.run,/outcome_unknown/)
  assert.equal(f.state()?.pendingContext?.id,context)
  assert.deepEqual(f.state()?.contexts,{})
  f.setWrongContextProject(false)
  await f.run()
  assert.deepEqual(f.providerCalls.map(p=>p.path),['contexts','contexts/'+context,'contexts/'+context,'sessions'])
}
for(const corruptReceipt of [false,true]){
  const f=await governedFixture()
  if(corruptReceipt)f.setInvalidExpiry()
  else f.setUnknown()
  await assert.rejects(f.run,/outcome_unknown/)
  assert.equal(f.settled.at(-1),null,'unknown creation retains its reservation')
  assert.equal(f.providerCalls.filter(p=>p.body?.status==='REQUEST_RELEASE').length,Number(corruptReceipt),
    'only an identified over-limit session may be released')
  await assert.rejects(f.run,/outcome_unknown/)
  assert.equal(f.providerCalls.filter(p=>p.path==='sessions').length,1)
  f.setPending()
  await assert.rejects(f.run,/outcome_unknown/)
  assert.ok(f.providerCalls.some(p=>p.path.includes('status=PENDING')))
  assert.equal(f.providerCalls.filter(p=>p.path==='sessions').length,1)
}
console.log('PASS: managed Browserbase caps, pricing denial, paid reuse, revoked access, cleanup and no duplicate session on unknown creation')

const {managedBrowserOwner}=await import('../lib/agent/governed-managed-browser')
assert.deepEqual(managedBrowserOwner('101:commerce:amazon'),{telegramId:'101',userId:null,suffix:':commerce:amazon'})
assert.deepEqual(managedBrowserOwner(project+':booking:'+context),{telegramId:null,userId:project,suffix:':booking:'+context})
assert.equal(managedBrowserOwner(project+':commerce:untrusted'),null)
assert.equal(managedBrowserOwner(project+':account:foreign-owner'),null)
assert.equal(managedBrowserOwner('000101:commerce'),null)
