import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import ts from 'typescript'
import {exactSessionOwnerId} from '../lib/dashboard/owner-identity'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const {makeGovernedRuntime,verifiedCeiling,meteredUsage,governedEnabled}=await import('../lib/agent/governed-runtime')
const {skillQuery,personalSkillCatalog,workspaceSkillCatalog}=await import('../lib/agent/governed-skill-catalog')
const now=Date.parse('2026-11-28T03:00:00Z')
const price={model:'model-verified',max_total_tokens:100,micros_per_token:7,valid_until:'2026-11-29T00:00:00Z',verified_source:'fixture:reviewed'}
const response={model:price.model,usage:{input_tokens:5,output_tokens:2,cache_read_input_tokens:3,cache_creation_input_tokens:1}}
assert.deepEqual(verifiedCeiling(price,price.model,now),{tokens:100,costMicrosInr:700})
assert.equal(verifiedCeiling(price,'different',now),null)
assert.equal(verifiedCeiling({...price,valid_until:'2026-11-27'},price.model,now),null)
assert.equal(verifiedCeiling({...price,max_total_tokens:Number.MAX_SAFE_INTEGER},price.model,now),null)
assert.deepEqual(meteredUsage(response,price),{tokens:11,costMicrosInr:77})
assert.equal(meteredUsage({...response,model:'other'},price),null)
const haikuAliasTariff={...price,model:'claude-haiku-4-5'}
assert.deepEqual(meteredUsage({...response,model:'claude-haiku-4-5-20251001'},haikuAliasTariff),{tokens:11,costMicrosInr:77})
assert.equal(meteredUsage({...response,model:'claude-haiku-4-5-20270101'},haikuAliasTariff),null)
assert.equal(meteredUsage({...response,model:'claude-sonnet-4-5-20250929'},haikuAliasTariff),null)
assert.equal(meteredUsage({...response,model:undefined},haikuAliasTariff),null)
assert.equal(meteredUsage({...response,usage:{input_tokens:5,output_tokens:-1}},price),null)
assert.equal(governedEnabled('personal','101',{}),false)
assert.equal(governedEnabled('personal','101',{GOGO_HACHI_ENFORCEMENT:'1',GOGO_HACHI_PERSONAL_OWNERS:'1010'}),false)
assert.equal(governedEnabled('personal','101',{GOGO_HACHI_ENFORCEMENT:'1',GOGO_HACHI_PERSONAL_OWNERS:'101'}),true)
const scope={kind:'personal' as const,id:'101',actorId:'101',runId:'test-run'}
let calls=0,attempt=0,authorized=true,current=true,tariff:any=price,reserve='reserved'
const receipts:{name:string;args:Record<string,unknown>}[]=[]
const deps={
  rpc:async(name:string,args:Record<string,unknown>)=>{receipts.push({name,args});return {data:name.includes('reserve')?reserve:'settled',error:null}},
  authorize:async()=>authorized,currentRun:async()=>current,tariff:async()=>tariff,now:()=>now,nextAttempt:()=>String(++attempt)
}
const rt=makeGovernedRuntime(scope,deps)
const execute=async()=>{calls++;return response}
assert.equal((await rt.model(price.model,execute,()=>true)).state,'completed')
assert.equal(calls,1)
assert.equal(receipts[0].args.p_cost_micros,700)
assert.equal(receipts[1].args.p_cost_micros,77)
reserve='cost'
assert.equal((await rt.model(price.model,execute,()=>true)).state,'blocked')
assert.equal(calls,1)
reserve='reserved';tariff=null
assert.equal((await rt.model(price.model,execute,()=>true)).state,'blocked')
assert.equal(calls,1)
tariff=price;authorized=false
assert.equal((await rt.model(price.model,execute,()=>true)).state,'blocked')
assert.equal(calls,1)
authorized=true;current=false
assert.equal((await rt.model(price.model,execute,()=>true)).state,'blocked')
current=true
assert.equal((await rt.local('web_search',execute,()=>true)).state,'blocked')
assert.equal(calls,1)
assert.equal((await rt.local('events_list',execute,()=>true)).state,'completed')
assert.equal(calls,2)
assert.equal((await rt.local('workspace_recorded_ask',execute,()=>true)).state,'blocked')
const ws=makeGovernedRuntime({kind:'workspace',id:'00000000-0000-4000-8000-000000000001',actorId:'101',runId:'ws-run'},deps)
assert.equal((await ws.local('workspace_recorded_ask',execute,()=>true)).state,'completed')
assert.equal((await ws.local('events_list',execute,()=>true)).state,'blocked')
assert.equal(calls,3)
assert.equal(skillQuery('show skills'),'')
assert.equal(skillQuery('find skill for calendar'),'calendar')
assert.equal(skillQuery('please execute skill'),null)
assert.match(await personalSkillCatalog('',async()=> 'read'),/people\.brief/)
assert.doesNotMatch(await personalSkillCatalog('',async()=> 'read'),/merchant\.order|workspace\.orders/)
assert.match(await personalSkillCatalog('',async()=> 'off'),/No matching/)
assert.doesNotMatch(workspaceSkillCatalog('',true),/people\.brief|thread\.reply/)
assert.match(workspaceSkillCatalog('stock',true),/workspace\.stock\.summary/)
assert.match(workspaceSkillCatalog('',false),/workspace\.shared\.reports/)
assert.match(workspaceSkillCatalog('stock',false),/No matching/)
const {selectGovernedOwner,governedModelCall,openAICompatibleReceipt}=await import('../lib/agent/governed-model-call')
const env={GOGO_HACHI_ENFORCEMENT:'1',GOGO_HACHI_PERSONAL_OWNERS:'101'}
assert.deepEqual(selectGovernedOwner('101','101',env),{kind:'governed',owner:'101'})
assert.deepEqual(selectGovernedOwner(undefined,'101',env),{kind:'governed',owner:'101'})
assert.deepEqual(selectGovernedOwner('102','101',env),{kind:'invalid'})
assert.deepEqual(selectGovernedOwner('101',Number.MAX_SAFE_INTEGER+1,env),{kind:'invalid'})
assert.deepEqual(selectGovernedOwner('102','102',env),{kind:'legacy'})
assert.deepEqual(selectGovernedOwner('101','101',{}),{kind:'legacy'})
assert.deepEqual(openAICompatibleReceipt({model:'gpt-exact',usage:{prompt_tokens:20,completion_tokens:5,prompt_tokens_details:{cached_tokens:10}}}),{model:'gpt-exact',usage:{input_tokens:20,output_tokens:5}})
let guardedCalls=0
const adapterDeps={selection:()=>({kind:'governed' as const,owner:'101'}),open:async()=>rt,now:()=>now}
const result=await governedModelCall(price.model,async guarded=>{assert.equal(guarded,true);guardedCalls++;return response},x=>x,'101',adapterDeps)
assert.deepEqual(result,response)
reserve='cost'
await assert.rejects(()=>governedModelCall(price.model,async()=>{guardedCalls++;return response},x=>x,'101',adapterDeps),/governed_model_cost/)
assert.equal(guardedCalls,1)
reserve='reserved'
await assert.rejects(()=>governedModelCall(price.model,async()=>{guardedCalls++;return response},x=>x,'101',{...adapterDeps,open:async()=>null}),/policy_unavailable/)
assert.equal(guardedCalls,1)
await assert.rejects(()=>governedModelCall(price.model,async()=>{guardedCalls++;return response},x=>x,'101',{...adapterDeps,selection:()=>({kind:'invalid'})}),/identity_mismatch/)
assert.equal(guardedCalls,1)
await assert.rejects(()=>governedModelCall(price.model,async()=>{guardedCalls++;throw Error('transport')},x=>x,'101',adapterDeps),/attempt_outcome_unverified/)
assert.equal(guardedCalls,2)
assert.equal(receipts.at(-1)?.args.p_cost_micros,null)
const {validBoundedSearch,governedSearchFetch}=await import('../lib/agent/governed-search-call')
const url='https://api.tavily.com/search'
const init={method:'POST',body:JSON.stringify({api_key:'fixture',query:'test',topic:'general',search_depth:'basic',max_results:5,include_answer:false})}
assert.equal(validBoundedSearch('tavily.basic.v1',url,init),true)
assert.equal(validBoundedSearch('tavily.basic.v1','https://other.example/search',init),false)
assert.equal(validBoundedSearch('tavily.basic.v1',url,{...init,body:JSON.stringify({...JSON.parse(init.body),search_depth:'advanced'})}),false)
assert.equal(validBoundedSearch('tavily.basic.v1',url,{...init,body:JSON.stringify({...JSON.parse(init.body),include_raw_content:true})}),false)
const searchPrice={operation:'tavily.basic.v1',max_cost_micros:9,valid_until:price.valid_until,verified_source:'fixture:reviewed'}
let searchTariff:any=searchPrice,searchCalls=0
const searchRt=makeGovernedRuntime(scope,{...deps,operationTariff:async()=>searchTariff})
const searchDeps={selection:adapterDeps.selection,open:async()=>searchRt,now:()=>now,fetcher:async(input:any,options?:RequestInit)=>{
  assert.equal(input,url);assert.equal(options?.redirect,'error');searchCalls++
  return new Response(JSON.stringify({results:[]}),{headers:{'Content-Type':'application/json'}})
}}
assert.equal((await governedSearchFetch('tavily.basic.v1',url,init,searchDeps)).status,200)
assert.equal(searchCalls,1)
assert.equal(receipts.at(-1)?.args.p_cost_micros,9)
reserve='cost'
await assert.rejects(()=>governedSearchFetch('tavily.basic.v1',url,init,searchDeps),/governed_model_cost/)
assert.equal(searchCalls,1)
reserve='reserved';searchTariff=null
await assert.rejects(()=>governedSearchFetch('tavily.basic.v1',url,init,searchDeps),/price_unavailable/)
assert.equal(searchCalls,1)
searchTariff=searchPrice
await assert.rejects(()=>governedSearchFetch('tavily.basic.v1','https://other.example/search',init,searchDeps),/unpriced_search_shape/)
assert.equal(searchCalls,1)
await assert.rejects(()=>governedSearchFetch('tavily.basic.v1',url,init,{...searchDeps,fetcher:async()=>{searchCalls++;return new Response('error',{status:503})}}),/attempt_outcome_unverified/)
assert.equal(searchCalls,2)
assert.equal(receipts.at(-1)?.args.p_cost_micros,null)
// The actual nested adapter uses the SAME run, not a new per-provider scope.
const {currentGovernedRun,withGovernedPersonalRun}=await import('../lib/agent/governed-run-context')
searchCalls=0
const beforeNested=receipts.length
const nestedDeps={...searchDeps,open:async()=>{throw Error('must reuse parent')}}
assert.equal((await searchRt.nestedSearch('web_search',async()=>{
  assert.equal(currentGovernedRun()?.owner,'101')
  return governedSearchFetch('tavily.basic.v1',url,init,nestedDeps)
},()=>true)).state,'completed')
assert.equal(searchCalls,1)
assert.equal(currentGovernedRun(),null)
const nestedReceipts=receipts.slice(beforeNested)
assert.equal(nestedReceipts.filter(x=>x.name.includes('reserve')).length,2)
assert.ok(nestedReceipts.every(x=>x.args.p_run_id===scope.runId&&x.args.p_actor_id==='101'))
assert.equal(nestedReceipts.filter(x=>x.name.includes('reserve')).map(x=>Number(x.args.p_cost_micros)).reduce((a,b)=>a+b,0),9)
await withGovernedPersonalRun('101',searchRt,()=>true,async()=>{
  await assert.rejects(()=>governedSearchFetch('tavily.basic.v1',url,init,{...nestedDeps,selection:()=>({kind:'governed',owner:'102'})}),/nested_scope_mismatch/)
  await assert.rejects(()=>governedSearchFetch('tavily.basic.v1',url,init,{...nestedDeps,selection:()=>({kind:'legacy'})}),/nested_scope_mismatch/)
})
assert.equal(searchCalls,1)
let late:(()=>Promise<Response>)|undefined
await withGovernedPersonalRun('101',searchRt,()=>true,async()=>{
  // Capture a real async continuation. Closing the parent invalidates it.
  const parent=currentGovernedRun()!
  late=async()=>{assert.equal(parent.inTime(),false);return new Response('closed')}
})
await late!()
assert.equal((await searchRt.nestedSearch('web_search',async()=>{searchCalls++;return 'not reached'},()=>false)).state,'blocked')
assert.equal(searchCalls,1)
const {authorizeGovernedFetch,withReservedOutbound,exactReservedModelBody}=await import('../lib/agent/governed-outbound-fence')
assert.equal(exactReservedModelBody({model:'claude-fixture',stream:true},'claude-fixture'),false)
assert.equal(exactReservedModelBody({model:'claude-fixture',tools:[{type:'web_search_20250305'}]},'claude-fixture'),false)
assert.equal(await authorizeGovernedFetch('https://example.com'), 'legacy')
const fixtureEnv={NEXT_PUBLIC_SUPABASE_URL:'https://fixture.supabase.co'}
await withGovernedPersonalRun('101',searchRt,()=>true,async()=>{
  assert.equal(await authorizeGovernedFetch('https://fixture.supabase.co/rest/v1/users',{},fixtureEnv),'database')
  await assert.rejects(()=>authorizeGovernedFetch('https://api.openai.com/v1/chat/completions',{method:'POST'},fixtureEnv),/unreserved/)
  await assert.rejects(()=>authorizeGovernedFetch('https://fixture.supabase.co.evil.example/rest/v1/users',{},fixtureEnv),/unreserved/)
  await withReservedOutbound('model','claude-fixture',async()=>{
    const request={method:'POST',body:JSON.stringify({model:'claude-fixture',messages:[]})}
    assert.equal(await authorizeGovernedFetch('https://api.anthropic.com/v1/messages',request,fixtureEnv),'provider')
    await assert.rejects(()=>authorizeGovernedFetch('https://api.anthropic.com/v1/messages',request,fixtureEnv),/unreserved/)
  })
  await withReservedOutbound('search','tavily.basic.v1',async()=>{
    await assert.rejects(()=>authorizeGovernedFetch('https://example.com',{method:'POST'},fixtureEnv),/shape/)
    assert.equal(await authorizeGovernedFetch(url,init,fixtureEnv),'provider')
  })
})
// Foreground budget is one lazy run across model and search calls, even
// concurrent initial attempts. No independent fallback after a failed open.
const {withGovernedForeground,bindGovernedForegroundOwner,currentGovernedForeground,foregroundRuntime}=await import('../lib/agent/governed-run-context')
let opens=0
const sharedDeps={...adapterDeps,open:async()=>{opens++;return searchRt}}
const sharedSearch={...searchDeps,open:sharedDeps.open}
await withGovernedForeground(async()=>{
  bindGovernedForegroundOwner('101')
  const result=await Promise.all([governedModelCall(price.model,async()=>response,x=>x,'101',sharedDeps),governedSearchFetch('tavily.basic.v1',url,init,sharedSearch)])
  assert.equal(result[0].model,price.model);assert.equal(result[1].status,200)
  assert.equal(opens,1,'one foreground budget even with concurrent first calls')
  reserve='steps'
  const callsBefore=searchCalls
  await assert.rejects(()=>governedSearchFetch('tavily.basic.v1',url,init,sharedSearch),/governed_model_steps/)
  assert.equal(searchCalls,callsBefore)
  assert.equal(opens,1)
  assert.throws(()=>bindGovernedForegroundOwner('102'),/foreground_identity/)
  reserve='reserved'
})
assert.equal(currentGovernedForeground(),null)
await withGovernedForeground(async()=>{
  bindGovernedForegroundOwner('101')
  const absent=await foregroundRuntime('101',async()=>{opens++;return null})
  assert.equal(absent,null)
  assert.equal(await foregroundRuntime('101',async()=>{opens++;return searchRt}),null)
  assert.equal(opens,2)
})
const {withTrustedMeterWrite}=await import('../lib/agent/governed-outbound-fence')
let deferred:Promise<unknown>|undefined,release!:()=>void
const trigger=new Promise<void>(r=>{release=r})
await withGovernedPersonalRun('101',searchRt,()=>true,async()=>{
  await withReservedOutbound('model','claude-fixture',async()=>{
    deferred=trigger.then(()=>withTrustedMeterWrite(async()=>{
      assert.equal(await authorizeGovernedFetch('https://fixture.supabase.co/rest/v1/admin_rate_card?select=key',{method:'GET'},fixtureEnv),'database')
      assert.equal(await authorizeGovernedFetch('https://fixture.supabase.co/rest/v1/admin_cost_events',{method:'POST'},fixtureEnv),'database')
      await assert.rejects(()=>authorizeGovernedFetch('https://fixture.supabase.co/rest/v1/users',{method:'GET'},fixtureEnv),/meter_egress_denied/)
      await assert.rejects(()=>authorizeGovernedFetch('https://api.anthropic.com/v1/messages',{method:'POST'},fixtureEnv),/meter_egress_denied/)
    }))
  })
})
release();await deferred
const {googleRequestShape}=await import('../lib/agent/governed-connector-shapes')
const {governedGoogleFetch,credentialAuthorized}=await import('../lib/agent/governed-google-read')
const {createHash}=await import('node:crypto')
const fingerprint=(s:string)=>createHash('sha256').update(s).digest('hex')
const calendarUrl='https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=40'
const calendarInit={headers:{Authorization:'Bearer access-fixture'}}
assert.ok(googleRequestShape('google.calendar.read',calendarUrl,calendarInit))
assert.equal(googleRequestShape('google.calendar.read',calendarUrl,{...calendarInit,method:'POST'}),null)
assert.equal(googleRequestShape('google.calendar.read',calendarUrl.replace('maxResults=40','maxResults=999'),calendarInit),null)
assert.equal(googleRequestShape('google.gmail.read','https://gmail.googleapis.com/gmail/v1/users/me/messages/send',{method:'POST',headers:calendarInit.headers}),null)
assert.equal(googleRequestShape('google.gmail.read','https://gmail.googleapis.com.evil.example/gmail/v1/users/me/messages',calendarInit),null)
const connectorPrice={operation:'google.calendar.read',max_cost_micros:0,valid_until:price.valid_until,verified_source:'fixture:reviewed'}
let googleCalls=0,credentialLive=true,permissionLive=true,priceLive=true
const googleRt=makeGovernedRuntime(scope,{...deps,connectorTariff:async op=>priceLive?{...connectorPrice,operation:op}:null})
const credentialSnapshot={refreshHashes:new Set([fingerprint('refresh-fixture')]),accessHashes:new Set<string>()}
const googleDeps={selection:adapterDeps.selection,open:async()=>googleRt,now:()=>now,permission:async()=>permissionLive,snapshot:async()=>credentialLive?credentialSnapshot:null,
  fetcher:async(input:any)=>{googleCalls++;return String(input).includes('oauth2.googleapis.com/token')?new Response(JSON.stringify({access_token:'access-fixture',expires_in:3600})):new Response(JSON.stringify({items:[]}))}}
const refreshInit={method:'POST',body:new URLSearchParams({refresh_token:'refresh-fixture',client_id:'fixture-client',client_secret:'fixture-secret',grant_type:'refresh_token'})}
const tokenUrl='https://oauth2.googleapis.com/token'
await assert.rejects(()=>governedGoogleFetch('google.calendar.read',calendarUrl,calendarInit,'101',googleDeps),/not_authorized/)
assert.equal(googleCalls,0)
assert.equal((await governedGoogleFetch('google.calendar.refresh',tokenUrl,refreshInit,'101',googleDeps)).status,200)
assert.equal((await governedGoogleFetch('google.calendar.read',calendarUrl,calendarInit,'101',googleDeps)).status,200)
assert.equal(googleCalls,2)
credentialLive=false
await assert.rejects(()=>governedGoogleFetch('google.calendar.read',calendarUrl,calendarInit,'101',googleDeps),/not_authorized/)
credentialLive=true;permissionLive=false
await assert.rejects(()=>governedGoogleFetch('google.calendar.read',calendarUrl,calendarInit,'101',googleDeps),/not_authorized/)
permissionLive=true;priceLive=false
await assert.rejects(()=>governedGoogleFetch('google.calendar.read',calendarUrl,calendarInit,'101',googleDeps),/price_unavailable/)
assert.equal(googleCalls,2)
priceLive=true
await assert.rejects(()=>governedGoogleFetch('google.calendar.read',calendarUrl,{headers:{Authorization:'Bearer another-owner-token'}},'101',googleDeps),/not_authorized/)
assert.equal(googleCalls,2)
await withReservedOutbound('connector',calendarUrl,async()=>{
  await assert.rejects(()=>authorizeGovernedFetch(calendarUrl,{method:'POST'},fixtureEnv),/shape/)
  assert.equal(await authorizeGovernedFetch(calendarUrl,calendarInit,fixtureEnv),'provider')
  await assert.rejects(()=>authorizeGovernedFetch(calendarUrl,calendarInit,fixtureEnv),/unreserved/)
},'GET')
console.log('Hachi scoped runtime boundary fixtures passed')


// Actual nested run/connector boundaries: authorization is not cached across
// acquisition, pages, nested children or the final physical dispatch fence.
let recoveryLive=true,guardedPages=0
const guard=async()=>recoveryLive
const connectorDeps={...googleDeps,fetcher:async()=>{guardedPages++;return new Response(JSON.stringify({items:[]}))},snapshot:async()=>({refreshHashes:new Set<string>(),accessHashes:new Set([fingerprint('access-fixture')])})}
await withGovernedPersonalRun('101',googleRt,()=>true,async()=>{
  assert.equal((await governedGoogleFetch('google.calendar.read',calendarUrl,calendarInit,'101',connectorDeps)).status,200)
  recoveryLive=false
  await assert.rejects(()=>governedGoogleFetch('google.calendar.read',calendarUrl,calendarInit,'101',connectorDeps),/not_authorized|revoked/)
  assert.equal(guardedPages,1)
  await assert.rejects(()=>withGovernedPersonalRun('101',googleRt,()=>true,async()=>{guardedPages++}),/authority_revoked/)
},guard)
recoveryLive=true
await withGovernedPersonalRun('101',googleRt,()=>true,async()=>{
  await withReservedOutbound('connector',calendarUrl,async()=>{
    recoveryLive=false
    await assert.rejects(()=>authorizeGovernedFetch(calendarUrl,calendarInit,fixtureEnv),/authority_revoked/)
  },'GET')
},guard)
assert.equal(guardedPages,1)
console.log('Inherited recovery authorization rechecked for actual nested connector and physical dispatch boundaries')

let connectorTariffReads=0,dispatchRunCurrent=true,runtimeDispatches=0
const dispatchRuntime=makeGovernedRuntime(scope,{
  ...deps,currentRun:async()=>dispatchRunCurrent,
  connectorTariff:async(operation)=>{
    if(++connectorTariffReads===3)dispatchRunCurrent=false
    return {operation,max_cost_micros:7,valid_until:price.valid_until,verified_source:'fixture:reviewed'}
  }
})
const dispatchRead=()=>dispatchRuntime.boundedConnector('google.calendar.read',calendarUrl,'GET',async()=>true,async()=>{
  await authorizeGovernedFetch(calendarUrl,calendarInit,fixtureEnv)
  runtimeDispatches++
  return Response.json({items:[]})
},()=>true)
assert.equal((await dispatchRead()).state,'unknown')
assert.equal(runtimeDispatches,0)
dispatchRunCurrent=true
assert.equal((await dispatchRead()).state,'completed')
assert.equal(runtimeDispatches,1)

const dispatchModelPrice={...price,model:'claude-fixture'}
for(const lane of ['model','search'] as const){
  let tariffReads=0,runCurrent=true,providerCalls=0
  const readTariff=()=>{if(++tariffReads===3)runCurrent=false}
  const dispatchRuntime=makeGovernedRuntime(scope,{
    ...deps,currentRun:async()=>runCurrent,
    tariff:async()=>{readTariff();return dispatchModelPrice},
    operationTariff:async()=>{readTariff();return searchPrice}
  })
  const dispatch=()=>lane==='model'
    ? dispatchRuntime.model(dispatchModelPrice.model,async()=>{
      const body=JSON.stringify({model:dispatchModelPrice.model,messages:[]})
      await authorizeGovernedFetch('https://api.anthropic.com/v1/messages',{method:'POST',body},fixtureEnv)
      providerCalls++
      return {...response,model:dispatchModelPrice.model}
    },()=>true)
    : dispatchRuntime.boundedSearch('tavily.basic.v1',async()=>{
      await authorizeGovernedFetch(url,init,fixtureEnv)
      providerCalls++
      return Response.json({results:[]})
    },()=>true)
  assert.equal((await dispatch()).state,'unknown')
  assert.equal(providerCalls,0)
  runCurrent=true
  assert.equal((await dispatch()).state,'completed')
  assert.equal(providerCalls,1)
}

let connectorSelected=true
const revokedConnectorDeps={
  ...connectorDeps,
  selection:()=>connectorSelected?{kind:'governed' as const,owner:'101'}:{kind:'legacy' as const},
  snapshot:async()=>{
    connectorSelected=false
    return connectorDeps.snapshot()
  }
}
await assert.rejects(()=>governedGoogleFetch('google.calendar.read',calendarUrl,calendarInit,'101',revokedConnectorDeps),/not_authorized|revoked/)
assert.equal(guardedPages,1)


// Read API cannot become a mutation. Exact approved body and fresh callback
// are required before the priced Gmail provider request; revoked grant never
// reaches the transport. These are inert fixture requests, not real mail.
const {governedApprovedGmailFetch}=await import('../lib/agent/governed-google-read')
const {gmailSendWireBody}=await import('../lib/services/google-gmail')
const gmailUrl='https://gmail.googleapis.com/gmail/v1/users/me/messages/send'
const sendBody=gmailSendWireBody({threadId:'fixture_thread',to:'fixture@example.invalid',subject:'Fixture',body:'Only fixture'})
const sendInit={method:'POST',headers:{Authorization:'Bearer access-fixture','Content-Type':'application/json'},body:sendBody}
assert.ok(googleRequestShape('google.gmail.send',gmailUrl,sendInit))
await assert.rejects(()=>governedGoogleFetch('google.gmail.send',gmailUrl,sendInit,'101',connectorDeps),/exact_send_approval_required/)
let sendLive=true,mailDispatches=0
const mailDeps={...connectorDeps,fetcher:async()=>{mailDispatches++;return new Response(JSON.stringify({id:'sent-fixture',threadId:'fixture_thread'}))}}
const authority={actorId:'fixture-user-uuid',senderAccount:'fixture@example.test',expectedBody:sendBody,authorize:async()=>sendLive}
await assert.rejects(()=>governedApprovedGmailFetch(gmailUrl,{...sendInit,body:JSON.stringify({raw:'tampered'})},'101',authority,mailDeps),/exact_send_approval_required/)
sendLive=false
await assert.rejects(()=>governedApprovedGmailFetch(gmailUrl,sendInit,'101',authority,mailDeps),/not_authorized/)
assert.equal(mailDispatches,0)
sendLive=true
assert.equal((await governedApprovedGmailFetch(gmailUrl,sendInit,'101',authority,mailDeps)).status,200)
assert.equal(mailDispatches,1)
await withReservedOutbound('connector',gmailUrl,async()=>{
  sendLive=false
  await assert.rejects(()=>authorizeGovernedFetch(gmailUrl,sendInit,fixtureEnv),/authority_revoked/)
},'POST',authority.authorize)
assert.equal(mailDispatches,1)
console.log('Approved Gmail connector wire payload, current authority, read/write separation and physical fence fixtures passed')


// Pin governance across a mid-request kill-switch or owner-selection change.
// The actual adapter must not invoke its legacy callback after revocation.
const savedEnforcement=process.env.GOGO_HACHI_ENFORCEMENT,savedOwners=process.env.GOGO_HACHI_PERSONAL_OWNERS
try{
  process.env.GOGO_HACHI_ENFORCEMENT='1'
  process.env.GOGO_HACHI_PERSONAL_OWNERS='101'
  await withGovernedForeground(async()=>{
    bindGovernedForegroundOwner('101')
    process.env.GOGO_HACHI_ENFORCEMENT='0'
    let calls=0
    await assert.rejects(()=>governedModelCall('claude-fixture',async()=>{calls++;return response},x=>x,'101'),/identity_mismatch|governance_revoked/)
    assert.equal(calls,0)
    assert.equal((await import('../lib/agent/governed-model-call')).selectedModelOwner('101').kind,'invalid')
  })
  await withGovernedForeground(async()=>{
    bindGovernedForegroundOwner('101',true)
    let calls=0
    await assert.rejects(()=>governedModelCall('claude-fixture',async()=>{calls++;return response},x=>x,'101'),/identity_mismatch|governance_revoked/)
    assert.equal(calls,0)
  })
}finally{
  if(savedEnforcement===undefined)delete process.env.GOGO_HACHI_ENFORCEMENT;else process.env.GOGO_HACHI_ENFORCEMENT=savedEnforcement
  if(savedOwners===undefined)delete process.env.GOGO_HACHI_PERSONAL_OWNERS;else process.env.GOGO_HACHI_PERSONAL_OWNERS=savedOwners
}
console.log('Originally governed foreground and resumed worker cannot downgrade to legacy after selection revocation')


// Selected Calendar move permits only an exact time-only PATCH with If-Match;
// the ordinary read adapter cannot dispatch it. No real Calendar is modified.
const {governedApprovedCalendarMoveFetch}=await import('../lib/agent/governed-google-read')
const moveUrl='https://www.googleapis.com/calendar/v3/calendars/primary/events/fixture-event'
const moveBody=JSON.stringify({start:{dateTime:'2026-12-01T10:00:00Z',timeZone:'Asia/Kolkata'},end:{dateTime:'2026-12-01T11:00:00Z',timeZone:'Asia/Kolkata'}})
const moveInit={method:'PATCH',headers:{Authorization:'Bearer access-fixture','If-Match':'"fixture-etag"','Content-Type':'application/json'},body:moveBody}
assert.ok(googleRequestShape('google.calendar.move',moveUrl,moveInit))
assert.equal(googleRequestShape('google.calendar.move',moveUrl,{...moveInit,headers:{...moveInit.headers,'If-Match':'*'}}),null)
assert.equal(googleRequestShape('google.calendar.move',moveUrl,{...moveInit,body:JSON.stringify({...JSON.parse(moveBody),attendees:[]})}),null)
assert.equal(googleRequestShape('google.calendar.move',moveUrl+'?sendUpdates=all',moveInit),null)
await assert.rejects(()=>governedGoogleFetch('google.calendar.move',moveUrl,moveInit,'101',connectorDeps),/exact_send_approval_required/)
let moveAllowed=true,moveDispatches=0
const moveDeps={...connectorDeps,fetcher:async()=>{moveDispatches++;return new Response(JSON.stringify({id:'fixture-event',status:'confirmed'}))}}
const moveAuthority={actorId:'fixture-user-uuid',credentialKey:fingerprint('refresh-fixture'),expectedUrl:moveUrl,expectedBody:moveBody,expectedEtag:'"fixture-etag"',authorize:async()=>moveAllowed}
await assert.rejects(()=>governedApprovedCalendarMoveFetch(moveUrl,moveInit,'101',{...moveAuthority,secondaryCalendar:'WORK@example.test'},moveDeps),/exact_calendar_approval_required/)
await assert.rejects(()=>governedApprovedCalendarMoveFetch(moveUrl,{...moveInit,headers:{...moveInit.headers,'If-Match':'"different"'}},'101',moveAuthority,moveDeps),/exact_calendar_approval_required/)
moveAllowed=false
await assert.rejects(()=>governedApprovedCalendarMoveFetch(moveUrl,moveInit,'101',moveAuthority,moveDeps),/not_authorized/)
assert.equal(moveDispatches,0)
moveAllowed=true
assert.equal((await governedApprovedCalendarMoveFetch(moveUrl,moveInit,'101',moveAuthority,moveDeps)).status,200)
assert.equal(moveDispatches,1)
console.log('Calendar exact event/version/time approval boundary passed in inert fixture')

const {PRIMARY_CALENDAR_EVENTS}=await import('../lib/agent/governed-connector-shapes')
const {bookingCalendarWireBody,bookingCalendarReadbackMatches}=await import('../lib/agent/governed-calendar-booking')
const {governedApprovedBookingCalendarFetch}=await import('../lib/agent/governed-google-read')
const bookingRun='00000000-0000-4000-8000-000000000001',lifeEventId='00000000-0000-4000-8000-000000000002'
const bookingExpected=bookingCalendarWireBody(bookingRun,'gogo'+'a'.repeat(32),{lifeEventId,title:'Fixture reservation',startAt:'2026-12-01T10:00:00Z',endAt:'2026-12-01T11:00:00Z',timezone:'Asia/Kolkata',sourceUrl:'https://example.invalid/private'})
const bookingWire=JSON.stringify(bookingExpected)
const bookingInit={method:'POST',headers:{Authorization:'Bearer access-fixture'},body:bookingWire}
assert.ok(!bookingWire.includes('example.invalid'))
assert.ok(googleRequestShape('google.calendar.booking.create',PRIMARY_CALENDAR_EVENTS,bookingInit))
assert.equal(googleRequestShape('google.calendar.booking.create',PRIMARY_CALENDAR_EVENTS+'?sendUpdates=all',bookingInit),null)
assert.equal(googleRequestShape('google.calendar.booking.create',PRIMARY_CALENDAR_EVENTS,{...bookingInit,body:JSON.stringify({...bookingExpected,attendees:[{email:'fixture@example.invalid'}]})}),null)
assert.equal(bookingCalendarReadbackMatches({...bookingExpected,status:'confirmed'},bookingExpected),true)
assert.equal(bookingCalendarReadbackMatches({...bookingExpected,status:'confirmed',start:{dateTime:'2026-12-01T09:00:00Z'}},bookingExpected),false)
assert.equal(bookingCalendarReadbackMatches({...bookingExpected,status:'confirmed',extendedProperties:{private:{askgogo_run_id:'foreign'}}},bookingExpected),false)
assert.equal(bookingCalendarReadbackMatches({...bookingExpected,status:'cancelled'},bookingExpected),false)
let bookingDispatches=0,bookingAuthorized=false
const bookingDeps={...connectorDeps,fetcher:async()=>{bookingDispatches++;return Response.json({id:bookingExpected.id},{status:201})}}
const bookingAuthority={actorId:'fixture-user',credentialKey:fingerprint('refresh-fixture'),expectedUrl:PRIMARY_CALENDAR_EVENTS,expectedBody:bookingWire,authorize:async()=>bookingAuthorized}
await assert.rejects(()=>governedGoogleFetch('google.calendar.booking.create',PRIMARY_CALENDAR_EVENTS,bookingInit,'101',bookingDeps),/exact_send_approval_required/)
await assert.rejects(()=>governedApprovedBookingCalendarFetch(PRIMARY_CALENDAR_EVENTS,bookingInit,'101',bookingAuthority,bookingDeps),/not_authorized/)
assert.equal(bookingDispatches,0)
bookingAuthorized=true
assert.equal((await governedApprovedBookingCalendarFetch(PRIMARY_CALENDAR_EVENTS,bookingInit,'101',bookingAuthority,bookingDeps)).status,201)
assert.equal(bookingDispatches,1)

// Run the database-facing source with a closed fake PostgREST client. Raw bigint
// JSON rounds adjacent IDs, while an explicit text projection preserves them.
function isolateSourceFunctions(path:string,names:string[],bindings:Record<string,unknown>){
  const source=ts.createSourceFile(path,readFileSync(path,'utf8'),ts.ScriptTarget.Latest,true)
  const code=names.map(name=>{
    const declaration=source.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text===name)
    assert.ok(declaration,`Missing ${name} in ${path}`)
    return declaration.getText(source)
  }).join('\n')
  const js=ts.transpileModule(`${code}\nObject.assign(exports,{${names.join(',')}})`,{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
  }).outputText
  const exports:Record<string,(...args:any[])=>Promise<any>>={}
  runInNewContext(js,{...bindings,exports})
  return exports
}
const exactOwner='9223372036854775807',adjacentOwner='9223372036854775806'
assert.equal(Number(exactOwner),Number(adjacentOwner))
const calendarActor={userId:'fixture-user-uuid',legacyTelegramId:101}
const activeCalendarRow={id:calendarActor.userId,telegram_id:'101',access_status:'active',google_calendar_connected:true,google_refresh_token:'refresh-fixture'}
let calendarRow:Record<string,unknown>|null=activeCalendarRow
let tokenRefreshes=0
const calendarQueries:{table:string;fields:string;filters:Record<string,unknown>}[]=[]
const calendarDb={from(table:string){return {select(fields:string){
  const filters:Record<string,unknown>={}
  const query={
    eq(key:string,value:unknown){filters[key]=value;return query},
    async maybeSingle(){
      assert.equal(table,'users')
      calendarQueries.push({table,fields,filters})
      if(!calendarRow)return {data:null,error:null}
      const data=Object.fromEntries(fields.split(',').map(field=>{
        const key=field.replace(/::text$/,'')
        return [key,field==='telegram_id'?Number(calendarRow?.[key]):calendarRow?.[key]]
      }))
      return {data,error:null}
    },
    async limit(limit:number){
      assert.equal(table,'google_calendar_accounts');assert.equal(limit,21)
      calendarQueries.push({table,fields,filters})
      return {data:[],error:null}
    }
  }
  return query
}}}}
const calendarBindings={supabaseAdmin:calendarDb,exactSessionOwnerId,createHash,decryptGoogleToken:(value:string)=>value}
const {calendarAccessForUpdate}=isolateSourceFunctions('lib/agent/calendar-update.ts',[
  'governedCalendarSelected','exactCalendarOwnerQuery','exactCalendarOwnerMatches','calendarAccessForUpdate'
],{
  ...calendarBindings,process:{env:{GOGO_HACHI_ENFORCEMENT:'1',GOGO_HACHI_PERSONAL_OWNERS:'101,9223372036854776000'}},
  currentGovernedForeground:()=>null,
  capabilityPermissionLevel:async()=> 'ask',
  refreshAccessToken:async(token:string)=>{assert.equal(token,'refresh-fixture');tokenRefreshes++;return 'access-fixture'}
})
for(const readOnly of [true,false]){
  calendarRow=activeCalendarRow
  assert.equal((await calendarAccessForUpdate(calendarActor,readOnly)).token,'access-fixture')
  assert.match(calendarQueries.at(-1)?.fields||'',/\btelegram_id::text\b/)
  assert.deepEqual(calendarQueries.at(-1)?.filters,{telegram_id:'101',id:calendarActor.userId})
  for(const badRow of [null,{...activeCalendarRow,telegram_id:101},{...activeCalendarRow,telegram_id:'0101'},
    {...activeCalendarRow,telegram_id:'102'},{...activeCalendarRow,id:'foreign'},{...activeCalendarRow,access_status:'disabled'}]){
    calendarRow=badRow
    await assert.rejects(()=>calendarAccessForUpdate(calendarActor,readOnly),/calendar_owner_unverified/)
  }
}
const beforeUnsafe=calendarQueries.length
await assert.rejects(()=>calendarAccessForUpdate({...calendarActor,legacyTelegramId:Number(exactOwner)}),/calendar_owner_unverified/)
assert.equal(calendarQueries.length,beforeUnsafe)
assert.equal(tokenRefreshes,2)

const {readCredentialSnapshot,calendarMutationSnapshot}=isolateSourceFunctions('lib/agent/governed-google-read.ts',[
  'nonemptyHash','addHash','readCredentialSnapshot','calendarMutationSnapshot'
],{...calendarBindings,hash:fingerprint})
for(const owner of [exactOwner,adjacentOwner,'-9223372036854775808']){
  calendarRow={...activeCalendarRow,telegram_id:owner}
  const snapshots=await Promise.all([
    readCredentialSnapshot(owner,'calendar'),calendarMutationSnapshot(owner,calendarActor.userId,moveAuthority.credentialKey)
  ])
  for(const snapshot of snapshots)assert.equal(snapshot?.refreshHashes.has(moveAuthority.credentialKey),true)
}
for(const telegram_id of [adjacentOwner,Number(exactOwner),'invalid','9223372036854775808']){
  calendarRow={...activeCalendarRow,telegram_id}
  assert.equal(await readCredentialSnapshot(exactOwner,'calendar'),null)
  assert.equal(await calendarMutationSnapshot(exactOwner,calendarActor.userId,moveAuthority.credentialKey),null)
}
calendarRow={...activeCalendarRow,telegram_id:exactOwner,id:'foreign'}
assert.equal(await calendarMutationSnapshot(exactOwner,calendarActor.userId,moveAuthority.credentialKey),null)
console.log('Calendar access and credential gates preserve exact owner IDs and reject invalid readbacks before dispatch')

const {updateCalendarEvent,fetchPrimaryCalendarEventResponse}=await import('../lib/services/google-calendar')
const {verifyGmailSentMessage}=await import('../lib/services/google-gmail')
const priorCalendarFetch=globalThis.fetch
let rawCalendarReads=0,acceptedCalendarPatches=0,rawGmailReads=0
const startTime='2026-12-01T10:00:00Z',endTime='2026-12-01T11:00:00Z'
try{
  globalThis.fetch=async input=>{
    if(String(input).startsWith('https://gmail.googleapis.com/')){
      rawGmailReads++
      return Response.json({id:'sent-fixture',threadId:'thread-fixture',labelIds:['SENT'],payload:{headers:[]}})
    }
    assert.equal(input,moveUrl)
    rawCalendarReads++
    return Response.json({id:'fixture-event',status:'confirmed',start:{dateTime:startTime},end:{dateTime:endTime}})
  }
  process.env.GOGO_HACHI_ENFORCEMENT='1'
  process.env.GOGO_HACHI_PERSONAL_OWNERS='101'
  await withGovernedForeground(async()=>{
    bindGovernedForegroundOwner('101')
    const patch=await updateCalendarEvent('access-fixture','fixture-event',{startTime,endTime,ifMatch:'"fixture-etag"'},async(input,init)=>{
      assert.equal(input,moveUrl);assert.equal(init?.method,'PATCH')
      acceptedCalendarPatches++
      process.env.GOGO_HACHI_ENFORCEMENT='0'
      return Response.json({id:'fixture-event',status:'confirmed'})
    })
    assert.equal(patch.verification,'unknown')
    await assert.rejects(()=>fetchPrimaryCalendarEventResponse('access-fixture','fixture-event'),/connector_identity_mismatch/)
    await assert.rejects(()=>verifyGmailSentMessage('access-fixture','sent-fixture','thread-fixture'),/connector_identity_mismatch/)
    assert.equal(rawCalendarReads,0)
    assert.equal(rawGmailReads,0)
  })
  assert.equal(acceptedCalendarPatches,1)
  assert.equal((await fetchPrimaryCalendarEventResponse('access-fixture','fixture-event')).ok,true)
  assert.equal(rawCalendarReads,1)
  assert.equal((await verifyGmailSentMessage('access-fixture','sent-fixture','thread-fixture')).verified,true)
  assert.equal(rawGmailReads,1)
}finally{
  globalThis.fetch=priorCalendarFetch
  if(savedEnforcement===undefined)delete process.env.GOGO_HACHI_ENFORCEMENT;else process.env.GOGO_HACHI_ENFORCEMENT=savedEnforcement
  if(savedOwners===undefined)delete process.env.GOGO_HACHI_PERSONAL_OWNERS;else process.env.GOGO_HACHI_PERSONAL_OWNERS=savedOwners
}
console.log('Calendar PATCH verification stays unknown after pinned governance is revoked, with zero legacy readbacks')

let unreservedDriveCalls=0
const driveBindings={
  currentGovernedRun:()=>null,currentGovernedForeground:()=>({governanceRequired:true}),
  credentials:async()=>({gmail_access_token:'access-fixture',gmail_refresh_token:null}),
  fetch:async()=>{unreservedDriveCalls++;throw Error('unreserved native Drive fetch')},
  composioDriveFor:async()=>{unreservedDriveCalls++;throw Error('unreserved Composio fallback')},
  require:(name:string)=>{
    if(name==='@/lib/agent/governed-google-read')return {governedGoogleFetch:async()=>{throw Error('governed connector revoked')}}
    if(name==='./governed-connector-shapes')return {googleReadOperation:()=> 'google.drive.read'}
    throw Error(`Unexpected fixture import ${name}`)
  }
}
const driveUrl='https://www.googleapis.com/drive/v3/files?fields=files(id)'
const workspaceSource=isolateSourceFunctions('lib/agent/google-workspace-read.ts',['governedRead','workspaceFetch'],driveBindings)
await assert.rejects(()=>workspaceSource.workspaceFetch(calendarActor,driveUrl),/governed connector revoked/)
const driveBinarySource=isolateSourceFunctions('lib/agent/google-workspace-drive-binary.ts',['governedRead'],driveBindings)
await assert.rejects(()=>driveBinarySource.governedRead('google.drive.read',driveUrl),/governed connector revoked/)
assert.equal(unreservedDriveCalls,0)
console.log('Pinned Workspace reads deny both native and Composio legacy fallback after governance revocation')

const providerFixtureKeys={GOGO_HACHI_ENFORCEMENT:'1',GOGO_HACHI_PERSONAL_OWNERS:'101',
  TAVILY_API_KEY:'fixture',SERPER_API_KEY:'fixture',INCEPTION_API_KEY:'fixture',ANTHROPIC_API_KEY:'fixture',SEARCH_PROVIDER_ORDER:'tavily,serper'}
const previousProviderEnv=Object.fromEntries(Object.keys(providerFixtureKeys).map(key=>[key,process.env[key]]))
const priorProviderFetch=globalThis.fetch
let modelDispatches=0,searchDispatches=0
try{
  Object.assign(process.env,providerFixtureKeys)
  globalThis.fetch=async input=>{
    assert.equal(String(input),'https://api.tavily.com/search','provider fixture must never open an unexpected transport')
    searchDispatches++
    return Response.json({results:[{title:'Fixture source',content:'Fixture result',url:'https://example.invalid/fixture'}]})
  }
  const {decide}=await import('../lib/agent/brain')
  const {runBrainLoop}=await import('../lib/agent/brain-loop')
  const {searchWebResults,searchWithAnthropic}=await import('../lib/web-search')
  const legacySearch=await import('../lib/services/web-search')
  const {askMercury}=await import('../lib/services/mercury')
  const {askClaude}=await import('../lib/services/claude')
  const {sarvamChat,sarvamPrism}=await import('../lib/services/sarvam')
  const {runDeepResearch}=await import('../lib/agent/deep-research')
  const ctx={turns:[],trackedFlights:[],sections:{},name:'Fixture',timezone:'Asia/Kolkata'}
  const modelClient={messages:{create:async()=>{
    modelDispatches++
    return {content:[{type:'tool_use',name:'reply',input:{text:'Fixture answer'},id:'fixture'}]}
  }}} as unknown as NonNullable<Parameters<typeof decide>[0]['client']>
  const decideOnce=()=>decide({text:'Fixture request',ctx,client:modelClient,telegramId:101,model:'claude-fixture',meter:()=>{}})
  const searchOnce=()=>searchWebResults('fixture search',{pageTextOnly:true})
  const denied=async()=>{
    assert.doesNotMatch(JSON.stringify(await decideOnce()),/Fixture answer/)
    assert.equal((await runBrainLoop({actor:{...calendarActor,name:'Fixture',whatsappId:'fixture'},text:'Fixture request',ctx,
      tools:[],client:modelClient,mode:'live'})).stop,'error')
    await assert.rejects(searchOnce,/governed_model_/)
    await assert.rejects(()=>searchWebResults('Convert 100 USD to INR'),/governed_model_/)
    await assert.rejects(()=>legacySearch.searchWeb('fixture search'),/governed_model_/)
    await assert.rejects(()=>searchWithAnthropic('fixture search'),/unpriced_server_search/)
    await assert.rejects(()=>askMercury('fixture request'),/governed_model_/)
    await assert.rejects(()=>askClaude('fixture request',[],[],'Fixture'),/governed_model_/)
    await assert.rejects(()=>sarvamChat({messages:[{role:'user',content:'fixture'}],apiKey:'fixture'}),/governed_model_/)
    await assert.rejects(()=>sarvamPrism({state:'fixture',questions:{check:{type:'noul',instructions:'fixture'}},apiKey:'fixture'}),/unpriced_prism/)
    await runDeepResearch('Research a public fixture',{search:async()=>[]})
    assert.equal(modelDispatches,0)
    assert.equal(searchDispatches,0)
  }
  let releaseClosed!:()=>void
  const whenClosed=new Promise<void>(resolve=>{releaseClosed=resolve})
  let closedCheck!:Promise<void>
  await withGovernedForeground(async()=>{
    bindGovernedForegroundOwner('101')
    process.env.GOGO_HACHI_ENFORCEMENT='0'
    await denied()
    closedCheck=whenClosed.then(denied)
  })
  releaseClosed()
  await closedCheck
  await withGovernedPersonalRun('101',searchRt,()=>true,denied)
  await withGovernedForeground(async()=>{
    bindGovernedForegroundOwner('101')
    assert.equal((await decideOnce()).kind,'reply')
    assert.equal((await searchOnce())[0]?.title,'Fixture source')
  })
  assert.equal(modelDispatches,1)
  assert.equal(searchDispatches,1)
  globalThis.fetch=async input=>{
    assert.equal(String(input),'https://api.tavily.com/search')
    searchDispatches++
    // The first attempt began as legacy, then the foreground owner became selected.
    bindGovernedForegroundOwner('101',true)
    return Response.json({results:[]})
  }
  await withGovernedForeground(async()=>{
    bindGovernedForegroundOwner('101')
    await assert.rejects(searchOnce,/governed_model_/)
  })
  assert.equal(searchDispatches,2)
}finally{
  globalThis.fetch=priorProviderFetch
  for(const [key,value] of Object.entries(previousProviderEnv)){
    if(value===undefined)delete process.env[key];else process.env[key]=value
  }
}
console.log('Real model/search entry points deny revoked, nested and closed scopes and preserve never-selected requests')

const deliveryAdapter=await import('../lib/agent/governed-whatsapp-delivery')
let gmailAllowed=true,gmailReads=0
const {withGovernedGmailReadBatch}=isolateSourceFunctions('lib/agent/governed-google-read.ts',['withGovernedGmailReadBatch'],{
  exactSessionOwnerId:(id:unknown)=>id===101||id==='101'?'101':null,
  selectedModelOwner:()=>({kind:'governed',owner:'101'}),
  GovernedModelError:Error,
  withGovernedForeground,bindGovernedForegroundOwner,currentGovernedRun,withGovernedPersonalRun,
  foregroundInTime:()=>true,
  foregroundRuntime:async()=>googleRt,
  openPersonalGovernedRuntimeForOwner:async()=>googleRt,
  permission:async(owner:string,operation:string)=>{
    assert.equal(owner,'101')
    assert.equal(operation,'google.gmail.read')
    return gmailAllowed
  }
})
await withGovernedGmailReadBatch(101,async()=>{
  const scope=currentGovernedRun()
  assert.equal(scope?.owner,'101')
  assert.equal(scope?.runtime,googleRt)
  assert.equal(await scope?.authorize(),true)
  gmailReads++
  gmailAllowed=false
  assert.equal(await scope?.authorize(),false)
})
assert.equal(currentGovernedRun(),null)
await assert.rejects(()=>withGovernedGmailReadBatch(101,async()=>{gmailReads++}),/authority_revoked/)
assert.equal(gmailReads,1)

let outcomeState='completed'
const deliveryWrites:unknown[][]=[]
const fixtureOutcome={operation:'whatsapp.meta.outcome.template',url:'https://example.invalid/fixture',headers:{},body:'{}'}
const {sendGovernedOutcomeMessage}=isolateSourceFunctions('lib/agent/governed-whatsapp-delivery.ts',['sendGovernedOutcomeMessage'],{
  withGovernedForeground,bindGovernedForegroundOwner,currentGovernedRun,
  foregroundInTime:()=>true,
  selectedModelOwner:()=>({kind:'governed',owner:'101'}),
  governedTaskOutcomeAllowed:async()=>true,
  governedOutcomeMessage:()=>fixtureOutcome,
  openPersonalGovernedRuntimeForOwner:async()=>null,
  foregroundRuntime:async()=>({boundedConnector:async()=>({state:outcomeState,value:'wamid.fixture1'})}),
  recordMeterEvent:async(...args:unknown[])=>{deliveryWrites.push(args)},
  persistAcceptedChunk:async(...args:unknown[])=>{deliveryWrites.push(args)},
  process:{env:{}}
})
const fixtureOutcomeInput={owner:'101',to:'fixture',text:'fixture',token:'fixture-token',request:fixtureOutcome,authorize:async()=>true}
assert.equal(await sendGovernedOutcomeMessage(fixtureOutcomeInput),'wamid.fixture1')
assert.deepEqual(JSON.parse(JSON.stringify(deliveryWrites)),[
  [{vendor:'meta',category:'whatsapp.outbound',metadata:{template:true}},'101'],
  ['wamid.fixture1','fixture-token',1,1],
])
outcomeState='unknown'
await assert.rejects(()=>sendGovernedOutcomeMessage(fixtureOutcomeInput),/governed_whatsapp_unknown/)
assert.equal(deliveryWrites.length,2)
const deliveryToken='00000000-0000-4000-8000-000000000012'
const twilioEnv={TWILIO_ACCOUNT_SID:'AC'+'a'.repeat(32),TWILIO_AUTH_TOKEN:'fixture-auth',TWILIO_WHATSAPP_NUMBER:'whatsapp:+15555550133',TWILIO_STATUS_CALLBACK_URL:'https://example.test/status'}
const twilioRequest=deliveryAdapter.governedOutcomeMessage('15555550123','Task complete',deliveryToken,twilioEnv)
assert.equal(twilioRequest?.operation,'whatsapp.twilio.outcome.send')
assert.equal(new URLSearchParams(twilioRequest?.body).get('To'),'whatsapp:+15555550123')
assert.equal(new URL(new URLSearchParams(twilioRequest?.body).get('StatusCallback')!).searchParams.get('delivery_token'),deliveryToken)
assert.equal(deliveryAdapter.governedOutcomeMessage('15555550123,15555550133','Task complete',deliveryToken,twilioEnv),null)
assert.equal(deliveryAdapter.governedOutcomeMessage('15555550123','x'.repeat(1551),deliveryToken,twilioEnv),null)
assert.equal(deliveryAdapter.governedOutcomeMessage('15555550123','Task complete',deliveryToken,{...twilioEnv,TWILIO_STATUS_CALLBACK_URL:'http://example.test/status'}),null)
assert.equal(deliveryAdapter.governedOutcomeMessageId('whatsapp.twilio.outcome.send',{sid:'SM'+'a'.repeat(32)}),'SM'+'a'.repeat(32))
assert.equal(deliveryAdapter.governedOutcomeMessageId('whatsapp.twilio.outcome.send',{id:'SM'+'a'.repeat(32)}),null)
const metaRequest=deliveryAdapter.governedOutcomeMessage('+15555550123','Task complete https://example.test',deliveryToken,
  {GOGO_WA_PROVIDER:'meta',GOGO_META_WA_TOKEN:'fixture-auth',GOGO_META_WA_PHONE_ID:'123456'})
const reminderTwilio=deliveryAdapter.governedOutcomeMessage('15555550123','Take a\n break',deliveryToken,{
  ...twilioEnv,TWILIO_REMINDER_BUTTONS_CONTENT_SID:'HX'+'b'.repeat(32),
},{reminderTemplate:'buttons'})
assert.equal(reminderTwilio?.operation,'whatsapp.twilio.reminder.template')
const reminderForm=new URLSearchParams(reminderTwilio?.body)
assert.equal(reminderForm.get('ContentSid'),'HX'+'b'.repeat(32))
assert.deepEqual(JSON.parse(reminderForm.get('ContentVariables') || '{}'),{'1':'Take a break'})
assert.equal(reminderForm.has('Body'),false)
assert.equal(deliveryAdapter.governedOutcomeMessage('15555550123','Take a break',deliveryToken,twilioEnv,{reminderTemplate:'plain'}),null)
const reminderMeta=deliveryAdapter.governedOutcomeMessage('+15555550123','Take a break',deliveryToken,{
  GOGO_WA_PROVIDER:'meta',GOGO_META_WA_TOKEN:'fixture-auth',GOGO_META_WA_PHONE_ID:'123456',
  GOGO_META_TPL_REMINDER_BUTTONS:'reminder_buttons_fixture',GOGO_META_TPL_LANG:'en_US',
},{reminderTemplate:'buttons'})
assert.equal(reminderMeta?.operation,'whatsapp.meta.reminder.template')
const reminderPayload=JSON.parse(reminderMeta?.body || '{}')
assert.equal(reminderPayload.template.name,'reminder_buttons_fixture')
assert.deepEqual(reminderPayload.template.components.filter((component:any)=>component.type==='button')
  .map((component:any)=>component.parameters[0].payload),['done','snooze_10','move_8pm'])
assert.equal(deliveryAdapter.governedOutcomeMessage('15555550123','Take a break',deliveryToken,twilioEnv,'reminder')?.operation,'whatsapp.twilio.reminder.send')
const followupTemplate=deliveryAdapter.governedOutcomeMessage('15555550123','A follow-up',deliveryToken,{
  ...twilioEnv,TWILIO_REMINDER_CONTENT_SID:'HX'+'c'.repeat(32),
},'followup-template')
assert.equal(followupTemplate?.operation,'whatsapp.twilio.followup.template')
assert.equal(new URLSearchParams(followupTemplate?.body).get('ContentSid'),'HX'+'c'.repeat(32))
const briefSid='HX'+'d'.repeat(32)
const brief=deliveryAdapter.governedOutcomeMessage('15555550123','Morning\n Brief',deliveryToken,{
  ...twilioEnv,GOGO_TWILIO_TPL_DAILY_BRIEF:briefSid,
},'briefing-template')
assert.equal(brief?.operation,'whatsapp.twilio.briefing.template')
const briefForm=new URLSearchParams(brief?.body)
assert.equal(briefForm.get('ContentSid'),briefSid)
assert.deepEqual(JSON.parse(briefForm.get('ContentVariables') || '{}'),{'1':'Morning Brief'})
assert.equal(briefForm.has('Body'),false)
const metaEnv={GOGO_WA_PROVIDER:'meta',GOGO_META_WA_TOKEN:'fixture-auth',GOGO_META_WA_PHONE_ID:'123456'}
const briefMeta=deliveryAdapter.governedOutcomeMessage('15555550123','Morning Brief',deliveryToken,{
  ...metaEnv,GOGO_META_TPL_DAILY_BRIEF:'fixture_brief',GOGO_META_TPL_DAILY_BRIEF_LANGUAGE:'en_US',
},'briefing-template')
assert.equal(briefMeta?.operation,'whatsapp.meta.briefing.template')
assert.equal(JSON.parse(briefMeta!.body).template.components[0].parameters[0].text,'Morning Brief')
for(const [env,operation] of [[twilioEnv,'whatsapp.twilio.outcome.template'],[metaEnv,'whatsapp.meta.outcome.template']] as const){
  assert.equal(deliveryAdapter.governedOutcomeMessage('15555550123','Private result',deliveryToken,env,'briefing-template'),null)
  assert.equal(deliveryAdapter.governedOutcomeMessage('15555550123','Private result',deliveryToken,env,'background-outcome'),null)
  const request=deliveryAdapter.governedOutcomeMessage('15555550123','Private result',deliveryToken,{
    ...env,GOGO_TWILIO_TPL_TASK_OUTCOME:briefSid,GOGO_META_TPL_TASK_OUTCOME:'fixture_outcome',
  },'background-outcome')
  assert.equal(request?.operation,operation)
  assert.doesNotMatch(request?.body || '',/Private result|Private\+result/)
}
const pulseTemplate=deliveryAdapter.governedOutcomeMessage('15555550123','An item needs your attention',deliveryToken,{
  ...twilioEnv,GOGO_TWILIO_TPL_PULSE:briefSid,
},'pulse-template')
assert.equal(pulseTemplate?.operation,'whatsapp.twilio.pulse.template')
assert.deepEqual(JSON.parse(new URLSearchParams(pulseTemplate?.body).get('ContentVariables')||'{}'),{'1':'An item needs your attention'})
assert.equal(deliveryAdapter.governedOutcomeMessage('15555550123','Check in',deliveryToken,{...twilioEnv,TWILIO_REMINDER_CONTENT_SID:briefSid},'reengage-template'),null)
const reengageNotice=deliveryAdapter.governedOutcomeMessage('15555550123','Check in',deliveryToken,{
  ...metaEnv,GOGO_META_TPL_REENGAGE:'fixture_check_in',
},'reengage-template')
assert.equal(reengageNotice?.operation,'whatsapp.meta.reengage.template')
assert.equal(JSON.parse(reengageNotice!.body).template.components,undefined)
assert.equal(metaRequest?.operation,'whatsapp.meta.outcome.send')
assert.equal(JSON.parse(metaRequest!.body).to,'15555550123')
assert.equal(JSON.parse(metaRequest!.body).text.preview_url,false)
assert.equal(deliveryAdapter.governedOutcomeMessageId('whatsapp.meta.outcome.send',{messages:[{id:'wamid.fixture1'}]}),'wamid.fixture1')
assert.equal(deliveryAdapter.governedOutcomeMessageId('whatsapp.meta.outcome.send',{messages:[{id:'wamid.fixture1'},{id:'wamid.fixture2'}]}),null)
console.log('Governed task outcome WhatsApp exact recipient, single body, provider-specific acceptance ID, and callback fixtures passed')

const bookingApprovals=await import('../lib/agent/approval-binding')
const bookingDraft={lifeEventId,title:'Fixture reservation',startAt:'2026-12-01T10:00:00Z',endAt:'2026-12-01T11:00:00Z',
  timezone:'Asia/Kolkata',calendarAccount:'calendar@example.test',calendarCredentialKey:'a'.repeat(64)}
let bookingGrant: Record<string,unknown>
let readReplacementCalendar=0
const bookingExecutor=isolateSourceFunctions('lib/agent/booking-calendar-execution.ts',[
  'bookingCalendarApprovalInput','executeApprovedBookingCalendarForAccount'
],{
  PLAN_TYPE:'booking_event_calendar',bookingCalendarEventId:()=>bookingExpected.id,bookingCalendarWireBody,validIso:(s:string)=>!!s,
  assertApprovalBinding:bookingApprovals.assertApprovalBinding,
  supabaseAdmin:{from(table:string){
    const q={select:()=>q,eq:()=>q,order:()=>q,limit:()=>q,maybeSingle:async()=>({error:null,data:table==='agent_runs'?
      {status:'queued',metadata_json:{plan_type:'booking_event_calendar',proposedEvent:bookingDraft}}:bookingGrant})}
    return q
  }},
  isApprovalExpired:()=>false,calendarAccessForUpdate:async()=>({credentialKey:'b'.repeat(64),token:'replacement-access'}),
  fetchPrimaryCalendarAccount:async()=>{readReplacementCalendar++;return bookingDraft.calendarAccount},
  governedApprovedBookingCalendarFetch:async()=>{throw Error('unexpected fixture write')},
})
const bookingBinding=await bookingExecutor.bookingCalendarApprovalInput(bookingRun,bookingDraft)
const replacementBinding=await bookingExecutor.bookingCalendarApprovalInput(bookingRun,{...bookingDraft,calendarCredentialKey:'b'.repeat(64)})
assert.notEqual(bookingApprovals.buildApprovalBinding(bookingBinding).action_hash,bookingApprovals.buildApprovalBinding(replacementBinding).action_hash)
bookingGrant={...bookingApprovals.buildApprovalBinding(bookingBinding),status:'approved',execution_payload:{action:'create_booking_calendar_event'}}
await assert.rejects(()=>bookingExecutor.executeApprovedBookingCalendarForAccount({actor:calendarActor,runId:bookingRun},true),/booking_calendar_approved_account_changed/)
assert.equal(readReplacementCalendar,0)
console.log('Booking approval rejects a replacement credential even when the Calendar label matches')


const moveDraft={eventId:'fixture-event',title:'Fixture meeting',oldStart:'2026-12-01T10:00:00Z',oldEnd:'2026-12-01T11:00:00Z',
  startIso:'2026-12-01T12:00:00Z',endIso:'2026-12-01T13:00:00Z',etag:'"fixture-version"',timezone:'Asia/Kolkata',
  calendarAccount:'calendar@example.test',calendarCredentialKey:'a'.repeat(64),governanceVersion:'calendar-move-v2'}
const moveBinding=(runId:string,draft:typeof moveDraft)=>({missionId:runId,stepId:'update',capability:'calendar',actionType:'calendar_change',
  target:'google_calendar:primary:'+draft.eventId,payload:draft})
let currentMove=moveDraft
let moveGoverned=true
let checkedMoveAccount=0
const moveExecutor=isolateSourceFunctions('lib/agent/calendar-update.ts',['executeApprovedCalendarUpdate'],{
  governedCalendarSelected:()=>moveGoverned,currentGovernedForeground:()=>moveGoverned?{}:null,currentGovernedRun:()=>null,
  bindGovernedForegroundOwner:()=>{},binding:moveBinding,assertApprovalBinding:bookingApprovals.assertApprovalBinding,
  supabaseAdmin:{from(table:string){
    const q={select:()=>q,eq:()=>q,order:()=>q,limit:()=>q,maybeSingle:async()=>({error:null,data:table==='agent_runs'?
      {status:'queued',metadata_json:{plan_type:'calendar_update',draft:currentMove}}:
      {...bookingApprovals.buildApprovalBinding(moveBinding(bookingRun,currentMove)),status:'approved'}})}
    return q
  }},
  calendarAccessForUpdate:async()=>({credentialKey:'b'.repeat(64),token:'replacement-access'}),
  fetchPrimaryCalendarAccount:async()=>{checkedMoveAccount++;return moveDraft.calendarAccount},
})
const executeMove=()=>moveExecutor.executeApprovedCalendarUpdate({actor:calendarActor,runId:bookingRun})
await assert.rejects(executeMove,/calendar_approved_account_changed/)
assert.equal(checkedMoveAccount,0)
currentMove={...moveDraft,governanceVersion:'calendar-move-v1'}
await assert.rejects(executeMove,/calendar_fresh_exact_approval_required/)
moveGoverned=false
await assert.rejects(executeMove,/calendar_fresh_exact_approval_required/)
console.log('Calendar move rejects swapped credentials and forces fresh approval for older governed cards')

{
const primaryCreateDraft={eventId:'g0g0'+'b'.repeat(32),title:'Fixture timed event',operation:'create',
  startIso:'2026-12-01T10:00:00.000Z',endIso:'2026-12-01T11:00:00.000Z',timezone:'UTC',
  calendarAccount:'calendar@example.test',calendarCredentialKey:fingerprint('refresh-fixture'),governanceVersion:'calendar-create-v1'}
const primaryCreateGrant={...bookingApprovals.buildApprovalBinding(moveBinding(bookingRun,primaryCreateDraft as any)),id:'approval',status:'approved'}
let createRunStatus='queued',createExpired=false,createCalls=0,createWire:any,createStatus=200,createToken='refresh-fixture'
const primaryCreateRun=()=>({id:bookingRun,status:createRunStatus,metadata_json:{plan_type:'calendar_update',draft:primaryCreateDraft}})
const createExecutor=isolateSourceFunctions('lib/agent/calendar-update.ts',[
  'exactCalendarOwnerQuery','exactCalendarOwnerMatches','executeApprovedCalendarUpdate',
],{
  governedCalendarSelected:()=>false,currentGovernedForeground:()=>null,currentGovernedRun:()=>null,
  binding:moveBinding,assertApprovalBinding:bookingApprovals.assertApprovalBinding,
  reply:(text:string,status:string)=>({text,status}),decryptGoogleToken:(value:string)=>value,createHash,exactSessionOwnerId,AbortSignal,
  calendarAccessForUpdate:async()=>({credentialKey:primaryCreateDraft.calendarCredentialKey,token:'access-fixture',level:'ask'}),
  readCalendarIdentity:async()=>primaryCreateDraft.calendarAccount,
  evaluateAgentExecutionPolicy:()=>({allowed:true}),evaluateAgentSentinel:()=>({allowed:true}),capabilityPermissionLevel:async()=> 'ask',
  recordDecisionLearning:async()=>{},rememberTypedObjects:async()=>{},googleRequestShape,PRIMARY_CALENDAR_EVENTS,
  calendarCreateWireBody:(id:string,draft:any)=>({
    id:draft.eventId,summary:draft.title,start:{dateTime:draft.startIso,timeZone:draft.timezone},end:{dateTime:draft.endIso,timeZone:draft.timezone},
    extendedProperties:{private:{askgogo_run_id:id,askgogo_source:'calendar_update'}},
  }),
  calendarCreateReadbackMatches:(actual:unknown,expected:unknown)=>JSON.stringify(actual)===JSON.stringify(expected),
  fetchPrimaryCalendarEventResponse:async()=>createStatus===503?new Response(null,{status:404}):Response.json(createWire),
  fetch:async(url:string,init:RequestInit)=>{
    assert.equal(url,PRIMARY_CALENDAR_EVENTS)
    assert.equal(init.redirect,'error')
    createCalls++;createWire=JSON.parse(String(init.body));return new Response(null,{status:createStatus})
  },
  require:(path:string)=>{
    if(path==='./governed-google-read')return {governedApprovedCalendarCreateFetch:async()=>{throw Error('unexpected metered write')}}
    if(path==='./approval-ttl')return {isApprovalExpired:()=>createExpired}
    throw Error('unexpected import '+path)
  },
  supabaseAdmin:{from(table:string){
    let nextStatus:string|undefined
    const q={select:()=>q,eq:()=>q,in:()=>q,order:()=>q,limit:()=>q,
      update:(input:{status:string})=>{nextStatus=input.status;if(table==='agent_runs')createRunStatus=nextStatus;return q},
      maybeSingle:async()=>{
        if(table==='users')return {data:{...activeCalendarRow,google_refresh_token:createToken}}
        if(table==='agent_approvals')return {data:primaryCreateGrant}
        if(nextStatus)createRunStatus=nextStatus
        return {data:primaryCreateRun()}
      },
    }
    return q
  }},
})
const executePrimaryCreate=()=>createExecutor.executeApprovedCalendarUpdate({actor:calendarActor,runId:bookingRun})
assert.equal((await executePrimaryCreate()).status,'completed')
assert.equal(createCalls,1)
assert.equal(createWire.summary,primaryCreateDraft.title)
await assert.rejects(executePrimaryCreate,/agent_run_already_claimed/)
createRunStatus='queued';createExpired=true
assert.equal((await executePrimaryCreate()).status,'failed')
assert.equal(createCalls,1)
createRunStatus='queued';createExpired=false;createToken='replacement'
assert.equal((await executePrimaryCreate()).status,'failed')
assert.equal(createCalls,1)
createRunStatus='queued';createToken='refresh-fixture';createStatus=503
assert.equal((await executePrimaryCreate()).status,'outcome_unknown')
assert.equal(createCalls,2)
console.log('Exact primary Calendar creation works without metering and rejects expired approval and changed credentials before dispatch')
}


const {governedApprovedCalendarDeleteFetch}=await import('../lib/agent/governed-google-read')
const deleteUrl=PRIMARY_CALENDAR_EVENTS+'/fixture-event?sendUpdates=none'
const deleteRequest={method:'DELETE',headers:{Authorization:'Bearer access-fixture','If-Match':'"v1"'}}
let deleteAllowed=false,deleteCalls=0
const deleteAuthority={actorId:'fixture-user',credentialKey:fingerprint('refresh-fixture'),expectedUrl:deleteUrl,expectedEtag:'"v1"',authorize:async()=>deleteAllowed}
const deleteDeps={...connectorDeps,fetcher:async(url:RequestInfo|URL,init?:RequestInit)=>{
  assert.equal(url,deleteUrl)
  assert.equal(init?.method,'DELETE')
  assert.equal(new Headers(init?.headers).get('if-match'),'"v1"')
  deleteCalls++
  return new Response(null,{status:204})
}}
await assert.rejects(()=>governedGoogleFetch('google.calendar.delete',deleteUrl,deleteRequest,'101',deleteDeps),/exact_send_approval_required/)
await assert.rejects(()=>governedApprovedCalendarDeleteFetch(deleteUrl,deleteRequest,'101',deleteAuthority,deleteDeps),/not_authorized|revoked/)
assert.equal(deleteCalls,0)
deleteAllowed=true
assert.equal((await governedApprovedCalendarDeleteFetch(deleteUrl,deleteRequest,'101',deleteAuthority,deleteDeps)).status,204)
assert.equal(deleteCalls,1)
assert.equal(googleRequestShape('google.calendar.delete',deleteUrl,{...deleteRequest,body:'{}'}),null)
assert.equal(googleRequestShape('google.calendar.delete',deleteUrl,{...deleteRequest,headers:{...deleteRequest.headers,'If-Match':'*'}}),null)
assert.equal(googleRequestShape('google.calendar.delete',deleteUrl.replace('none','all'),deleteRequest),null)
assert.equal(googleRequestShape('google.calendar.delete',deleteUrl.replace('/primary/','/secondary/'),deleteRequest),null)
await assert.rejects(()=>governedApprovedCalendarDeleteFetch(deleteUrl,deleteRequest,'101',deleteAuthority,{
  ...deleteDeps,fetcher:async()=>Response.json({status:'ok'}),
}),/unknown|unverified|transport/)
const {isDeletablePrimaryEvent}=isolateSourceFunctions('lib/agent/calendar-update.ts',['isDeletablePrimaryEvent'],{})
const personalEvent={organizer:{self:true},attendees:[],eventType:'default'}
assert.equal(await isDeletablePrimaryEvent(personalEvent),true)
assert.equal(await isDeletablePrimaryEvent({...personalEvent,recurringEventId:'parent'}),false)
assert.equal(await isDeletablePrimaryEvent({...personalEvent,attendees:[{email:'guest@example.test'}]}),false)
assert.equal(await isDeletablePrimaryEvent({...personalEvent,organizer:{self:false}}),false)
console.log('Calendar deletion uses a version-bound conditional request with no guest notifications')


const twilioContentSid='HX'+'0'.repeat(32)
const twilioTemplate=deliveryAdapter.governedOutcomeMessage('15555550123','Private task details',deliveryToken,{
  ...twilioEnv,GOGO_TWILIO_TPL_TASK_OUTCOME:twilioContentSid,
})
assert.equal(twilioTemplate?.operation,'whatsapp.twilio.outcome.template')
const twilioTemplateData=new URLSearchParams(twilioTemplate!.body)
assert.equal(twilioTemplateData.get('ContentSid'),twilioContentSid)
assert.equal(twilioTemplateData.has('Body'),false)
assert.equal(twilioTemplateData.has('ContentVariables'),false)
assert.equal(deliveryAdapter.governedOutcomeMessage('15555550123','Task complete',deliveryToken,{...twilioEnv,GOGO_TWILIO_TPL_TASK_OUTCOME:''}),null)
const metaTemplate=deliveryAdapter.governedOutcomeMessage('15555550123','Private task details',deliveryToken,{
  GOGO_WA_PROVIDER:'meta',GOGO_META_WA_TOKEN:'fixture-auth',GOGO_META_WA_PHONE_ID:'123456',
  GOGO_META_TPL_TASK_OUTCOME:'task_outcome_update',GOGO_META_TPL_TASK_OUTCOME_LANGUAGE:'en_US',
})
assert.equal(metaTemplate?.operation,'whatsapp.meta.outcome.template')
const metaTemplateData=JSON.parse(metaTemplate!.body)
assert.equal(metaTemplateData.type,'template')
assert.equal(metaTemplateData.text,undefined)
assert.deepEqual(metaTemplateData.template,{name:'task_outcome_update',language:{code:'en_US'}})
assert.equal(deliveryAdapter.governedOutcomeMessageId('whatsapp.meta.outcome.template',{messages:[{id:'wamid.fixture1'}]}),'wamid.fixture1')
console.log('Configured WhatsApp templates use distinct tariffs, omit task contents and preserve provider receipt shape')

const {parseCalendarCreation,calendarCreateWireBody,calendarCreateReadbackMatches}=await import('../lib/agent/governed-calendar-create')
const {governedApprovedCalendarCreateFetch}=await import('../lib/agent/governed-google-read')
const createDraft=parseCalendarCreation('create calendar event Private test event | 2027-01-02T10:00Z | 2027-01-02T11:00Z')
assert.ok(createDraft)
assert.equal(parseCalendarCreation('create calendar event Invalid | 2027-02-30T10:00Z | 2027-03-02T11:00Z'),null)
assert.equal(parseCalendarCreation('create calendar event Invalid | 2027-01-02T11:00Z | 2027-01-02T11:00Z'),null)
const createBody=calendarCreateWireBody(bookingRun,{...createDraft,eventId:'g0g0'+'a'.repeat(32),timezone:'UTC'})
const createInit={method:'POST',headers:{Authorization:'Bearer access-fixture','Content-Type':'application/json'},body:JSON.stringify(createBody)}
assert.ok(googleRequestShape('google.calendar.create',PRIMARY_CALENDAR_EVENTS,createInit))
assert.equal(googleRequestShape('google.calendar.create',PRIMARY_CALENDAR_EVENTS, {...createInit,body:JSON.stringify({...createBody,attendees:[{email:'blocked@example.test'}]})}),null)
assert.equal(googleRequestShape('google.calendar.create',PRIMARY_CALENDAR_EVENTS.replace('/primary/','/secondary/'),createInit),null)
let createAllowed=false,createCalls=0
const createAuthority={actorId:'fixture-user',credentialKey:fingerprint('refresh-fixture'),expectedUrl:PRIMARY_CALENDAR_EVENTS,expectedBody:createInit.body,authorize:async()=>createAllowed}
const createReceipt={...createBody,status:'confirmed',organizer:{self:true}}
const createDeps={...connectorDeps,fetcher:async(url:RequestInfo|URL,init?:RequestInit)=>{
  assert.equal(url,PRIMARY_CALENDAR_EVENTS)
  assert.equal(init?.body,createInit.body)
  createCalls++
  return Response.json(createReceipt)
}}
await assert.rejects(()=>governedGoogleFetch('google.calendar.create',PRIMARY_CALENDAR_EVENTS,createInit,'101',createDeps),/exact_send_approval_required/)
await assert.rejects(()=>governedApprovedCalendarCreateFetch(PRIMARY_CALENDAR_EVENTS,createInit,'101',createAuthority,createDeps),/not_authorized|revoked/)
assert.equal(createCalls,0)
createAllowed=true
assert.equal((await governedApprovedCalendarCreateFetch(PRIMARY_CALENDAR_EVENTS,createInit,'101',createAuthority,createDeps)).status,200)
assert.equal(createCalls,1)
assert.ok(calendarCreateReadbackMatches(createReceipt,createBody))
assert.equal(calendarCreateReadbackMatches({...createReceipt,summary:'Wrong event'},createBody),false)
assert.equal(calendarCreateReadbackMatches({...createReceipt,organizer:{self:false}},createBody),false)
console.log('Primary Calendar create binds the exact approved body and validates a separate provider readback')

const secondaryCreation=parseCalendarCreation('create calendar event Work event | 2027-01-02T10:00Z | 2027-01-02T11:00Z | WORK@example.test')
assert.equal(secondaryCreation?.secondaryCalendar,'work@example.test')
assert.equal(parseCalendarCreation('create calendar event Work event | 2027-01-02T10:00Z | 2027-01-02T11:00Z | https://example.test'),null)
const {PRIMARY_CALENDAR_IDENTITY}=await import('../lib/agent/governed-connector-shapes')
assert.ok(googleRequestShape('google.calendar.read',PRIMARY_CALENDAR_IDENTITY,{headers:{Authorization:'Bearer access-fixture'}}))
assert.equal(googleRequestShape('google.calendar.read',PRIMARY_CALENDAR_IDENTITY.replace('/primary?', '/other?'),{headers:{Authorization:'Bearer access-fixture'}}),null)
let secondaryToken='secondary-owned'
const accountFilters: string[]=[]
const {calendarMutationSnapshot: secondaryCalendarSnapshot}=isolateSourceFunctions('lib/agent/governed-google-read.ts',['calendarMutationSnapshot'],{
  exactSessionOwnerId:(v:string)=>v,nonemptyHash:(v:string)=>v,
  supabaseAdmin:{from(table:string){
    const q={select:()=>q,eq:(k:string,v:string)=>{accountFilters.push([table,k,v].join('/'));return q},maybeSingle:async()=>({error:null,data:
      table==='users'?{id:'fixture-user',telegram_id:'101',access_status:'active',google_calendar_connected:true,google_refresh_token:'primary-owned'}:
        {email:'work@example.test',refresh_token:secondaryToken}})}
    return q
  }},
})
assert.ok((await secondaryCalendarSnapshot('101','fixture-user','secondary-owned','work@example.test'))?.refreshHashes.has('secondary-owned'))
assert.ok(accountFilters.includes('google_calendar_accounts/telegram_id/101'))
assert.ok(accountFilters.includes('google_calendar_accounts/email/work@example.test'))
assert.equal(await secondaryCalendarSnapshot('101','fixture-user','primary-owned','work@example.test'),null)
secondaryToken='changed'
assert.equal(await secondaryCalendarSnapshot('101','fixture-user','secondary-owned','work@example.test'),null)
console.log('Secondary Calendar creation requires the exact owner, extra account, provider ID and unchanged credential')

let scopedPage={events:[{id:'shared-id',summary:'The Work Review',etag:'"work-v1"',start:{dateTime:'2026-12-01T10:00:00Z'},end:{dateTime:'2026-12-01T11:00:00Z'}}],hasMore:false,timezone:'UTC'}
let scopedIdentity='work@example.test'
const stagedScopedDrafts:any[]=[]
const {stageSecondaryCalendarChange}=isolateSourceFunctions('lib/agent/typed-time-routing.ts',['stageSecondaryCalendarChange'],{
  require:(path:string)=>{
    if(path==='./governed-calendar-create')return {exactCalendarAccount:/^[^\s@]+@[^\s@]+\.[^\s@]+$/}
    if(path==='./calendar-update')return {readCalendarIdentity:async()=>scopedIdentity}
    if(path==='@/lib/google-calendar')return {fetchPrimaryCalendarEventsPage:async(token:string)=>{assert.equal(token,'work-access');return scopedPage}}
    throw Error('unexpected import '+path)
  },
  response:(text:string,status:string)=>({text,status}),
  governedCalendarSelected:()=>true,
  evaluateAgentSentinel:()=>({allowed:true}),
  normalizeTimezone:(zone:string)=>zone,
  movedTime:()=>({startIso:'2026-12-01T16:00:00Z',endIso:'2026-12-01T17:00:00Z'}),
  calendarAccessForUpdate:async(actor:unknown,readOnly:boolean,account:string)=>{
    assert.equal(actor,calendarActor);assert.equal(readOnly,true);assert.equal(account,'work@example.test')
    return {token:'work-access',credentialKey:'work-credential',timezone:'Asia/Kolkata'}
  },
  stageCalendarUpdate:async(_actor:unknown,draft:unknown,_text:string,_surface:string,sourceCredential:string)=>{
    assert.equal(sourceCredential,'work-credential')
    stagedScopedDrafts.push(draft)
    return {status:'waiting_approval'}
  },
})
const scopedRequest=(text:string)=>stageSecondaryCalendarChange({actor:calendarActor,text,surface:'web'},text)
assert.equal((await scopedRequest('Move The Work Review to 4 pm | WORK@example.test')).status,'waiting_approval')
assert.equal(stagedScopedDrafts[0].secondaryCalendar,'work@example.test')
assert.equal(stagedScopedDrafts[0].etag,'"work-v1"')
assert.equal(stagedScopedDrafts[0].timezone,'UTC')
assert.equal((await scopedRequest('Delete calendar event The Work Review | work@example.test')).status,'waiting_approval')
assert.equal(stagedScopedDrafts[1].operation,'delete')
scopedPage.hasMore=true
assert.equal((await scopedRequest('Delete calendar event The Work Review | work@example.test')).status,'paused')
scopedPage.hasMore=false
scopedPage.events.push({...scopedPage.events[0],id:'duplicate-id'})
assert.equal((await scopedRequest('Move The Work Review to 4 pm | work@example.test')).status,'paused')
scopedIdentity='other@example.test'
assert.equal((await scopedRequest('Move The Work Review to 4 pm | work@example.test')).status,'paused')
assert.equal(stagedScopedDrafts.length,2)
console.log('Secondary Calendar move and delete route only an exact event from the named account into approval')
