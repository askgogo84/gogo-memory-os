import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import ts from 'typescript'
import {buildApprovalBinding,assertApprovalBinding} from '../lib/agent/approval-binding'
import * as dining from '../lib/agent/reservation-dining-context'

const epoch=Date.parse('2026-10-19T14:31:00Z')
class FixtureDate extends Date{constructor(value?:string|number){super(value===undefined?epoch:value)}static now(){return epoch}}
function load(file:string,deps:Record<string,unknown>,append=''){const exports:any={};runInNewContext(ts.transpileModule(readFileSync(file,'utf8')+append,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,require:(name:string)=>deps[name]||{},Date:FixtureDate,Intl,console:{log(){},error(){},warn(){}},URL,Set,Map});return exports}
const actor={legacyTelegramId:123,userId:'synthetic-owner',name:'Synthetic Owner'}
const inventory={ownerId:'123',coveredFrom:'2026-10-18T10:00:00Z',coveredUntil:'2026-12-01T10:00:00Z',incomplete:false,facts:[]}
const calendar={...inventory,connected:true,windows:[]}
const preferences={ownerId:'123',incomplete:false,rules:[]}
const snapshot=dining.buildReservationDiningContext({actor,timezone:'Asia/Kolkata',requestedDate:'',releaseAt:'2026-10-19T14:30:00Z',now:new Date('2026-10-18T10:00:00Z'),pack:{reservationTravel:inventory,reservationCalendar:calendar,reservationPreferences:preferences}})
const payload={restaurant:'Synthetic Restaurant',reservationUrl:'https://provider.example/reserve',reservationLocation:'Home city',partySize:2,preferredStart:'19:00',preferredEnd:'21:00',timeConstraint:{version:1,kind:'window',start:'19:00',end:'21:00'},requestedDate:'',releaseAt:'2026-10-19T14:30:00Z',contextWindows:[],diningContext:snapshot,approvalId:'approval'}
let rows:Record<string,any>,faultTable='',faultMode:'error'|'zero'|'throw'='error',receiptFault=false,recoveryFault=false,slowActionCompletion=false,handoffReleases=0,providerCalls=0,providerObjective='',calendarCalls=0,notifications:string[]=[],activityTypes:string[]=[],writes:Array<{table:string;patch:any}>=[]
const db={from(table:string){let patch:any,insert:any,single=false;const filters:Array<(row:any)=>boolean>=[]
 const execute=()=>{
  if(insert){assert.equal(String(insert.telegram_id),'123');if(table==='agent_activity')activityTypes.push(insert.event_type);else throw Error('Unexpected insert '+table);return{data:null,error:null}}
  const row=rows[table],matches=row&&filters.every(fn=>fn(row))
  if(!matches)return{data:single?null:[],error:null}
  if(patch){
   writes.push({table,patch:structuredClone(patch)})
   const completion=patch.status==='completed'||patch.status==='executed'||patch.lifecycle_state==='watching'
   const receipt=table==='life_event_actions'&&patch.status==='blocked'&&patch.payload_json?.providerConfirmationVerified===true
   const recovery=patch.error==='restaurant_confirmation_recording_failed'||patch.payload_json?.blockedReason==='restaurant_confirmation_recording_failed'
   const legacyReview=patch.error==='restaurant_time_authority_review_required'
   if((table===faultTable&&(completion||legacyReview))||(receiptFault&&receipt)||(recoveryFault&&recovery)){
    if(faultMode==='throw')throw Error('Synthetic completion transport failure')
    return{data:null,error:faultMode==='error'?{message:'Synthetic completion write failure'}:null}
   }
   Object.assign(row,structuredClone(patch))
  }
  return{data:single?structuredClone(row):[structuredClone(row)],error:null}
 }
 const q:any={select:()=>q,eq:(key:string,value:unknown)=>{filters.push(row=>String(key.includes('->>')?row[key.split('->>')[0]]?.[key.split('->>')[1]]:row[key])===String(value));return q},is:(key:string,value:unknown)=>{filters.push(row=>(row[key]??null)===value);return q},in:(key:string,values:unknown[])=>{filters.push(row=>values.includes(row[key]));return q},not:()=>q,order:()=>q,limit:()=>q,lte:()=>q,or:()=>q,
 update:(value:unknown)=>{patch=value;return q},insert:(value:unknown)=>{insert=value;return q},maybeSingle:async()=>{single=true;if(slowActionCompletion&&table==='life_event_actions'&&patch?.status==='completed')await new Promise(resolve=>setTimeout(resolve,30));return execute()},then:(resolve:any,reject:any)=>Promise.resolve().then(execute).then(resolve,reject)}
 return q
}}
const prep=load('lib/agent/restaurant-reservation.ts',{'@/lib/supabase-admin':{supabaseAdmin:db},'./approval-binding':{assertApprovalBinding},'./reservation-dining-context':dining})
const bound=buildApprovalBinding(prep.restaurantReservationApprovalInput({runId:'run',lifeEventId:'event',actionId:'action',...payload,providerUrl:payload.reservationUrl}))
const result={status:'completed',url:'https://provider.example/confirmation',title:'Reservation confirmed',pageText:'Reservation confirmed for Synthetic Restaurant on 24 Oct 2026 at 8:30 pm',actions:[{kind:'submit',status:'done'}]}
let providerResult:any=structuredClone(result)
const worker=load('lib/agent/restaurant-reservation-worker.ts',{
 '@/lib/supabase-admin':{supabaseAdmin:db},'./restaurant-reservation':prep,'./approval-binding':{assertApprovalBinding},'./reservation-dining-context':dining,
 './context-brain':{buildContextPack:async(input:any)=>{assert.equal(input.actor.legacyTelegramId,123);return{reservationTravel:inventory,reservationCalendar:calendar,reservationPreferences:preferences}}},
 './policy':{evaluateAgentExecutionPolicy:()=>({allowed:true})},'./sentinel':{evaluateAgentSentinel:()=>({allowed:true})},
 './secondary-auth-handoff':{releaseRunAuthHandoff:async()=>{handoffReleases++}},
 './secure-computer':{runSecureBrowser:async(input:any)=>{providerCalls++;providerObjective=input.objective;return structuredClone(providerResult)}},
 './booking-calendar-execution':{prepareBookingCalendarApproval:async()=>{calendarCalls++;return{runId:'calendar-draft'}}},
 '@/lib/channels/whatsapp':{sendWhatsAppMessage:async(_recipient:string,text:string)=>{notifications.push(text)}},
})
function reset(){providerResult=structuredClone(result);faultTable='';faultMode='error';receiptFault=false;recoveryFault=false;slowActionCompletion=false;handoffReleases=0;providerCalls=0;providerObjective='';calendarCalls=0;notifications=[];activityTypes=[];writes=[];rows={
 agent_runs:{id:'run',telegram_id:'123',status:'queued',error:null,updated_at:'2026-10-18T10:00:00Z',metadata_json:{plan_type:'restaurant_reservation_release',life_event_id:'event',life_event_action_id:'action'}},
 life_event_actions:{id:'action',telegram_id:'123',life_event_id:'event',action_key:'restaurant-reservation-release',status:'ready',payload_json:structuredClone(payload),due_at:payload.releaseAt},
 life_events:{id:'event',telegram_id:'123',dedupe_key:'fixture-key',title:'Synthetic Restaurant',timezone:'Asia/Kolkata',location:'Home city',lifecycle_state:'planned',metadata_json:{}},
 agent_approvals:{id:'approval',telegram_id:'123',run_id:'run',status:'approved',action_type:'booking',...bound},
 users:{id:'synthetic-owner',telegram_id:123,whatsapp_id:'fixture-owner',name:'Synthetic Owner',timezone:'Asia/Kolkata'},agent_permissions:{telegram_id:'123',capability:'browser',level:'ask'},
}}
const failures:string[]=[]
async function check(label:string,fn:()=>Promise<void>){try{await fn();console.log('PASS '+label)}catch(error){failures.push(label+': '+(error instanceof Error?error.message:String(error)))}}
await check('verified confirmation with durable writes completes the same mission once',async()=>{
 reset();const response=await worker.processOne(structuredClone(rows.life_event_actions))
 assert.equal(response.status,'completed');assert.equal(providerCalls,1);assert.equal(rows.agent_runs.status,'completed');assert.equal(rows.agent_approvals.status,'executed')
 assert.equal(rows.life_event_actions.payload_json.providerConfirmationVerified,true);assert.equal(calendarCalls,1);assert.equal(notifications.filter(t=>t.startsWith('✅')).length,1)
})
await check('only a complete observed no-submit result records an unsubmitted sold-out attempt',async()=>{
 for(const actions of [[],[{kind:'submit',status:'failed'}]]){
  reset()
  providerResult={...result,pageText:'Sold out. No availability.',actions}
  const response=await worker.processOne(structuredClone(rows.life_event_actions))
  assert.equal(response.status,actions.length?'outcome_unknown':'failed')
  assert.equal(rows.life_event_actions.payload_json.unsubmittedRunId,actions.length?null:'run')
  assert.equal(providerCalls,1)
 }
})
for(const mode of ['error','zero','throw']as const)for(const table of ['agent_runs','life_event_actions','life_events','agent_approvals'])await check(table+' '+mode+' completion fault cannot report success or repeat provider submission',async()=>{
 reset();faultTable=table;faultMode=mode;const original=structuredClone(rows.life_event_actions)
 let response:any;try{response=await worker.processOne(original)}catch{}
 assert.notEqual(response?.status,'completed','completion fault must remain visible')
 assert.equal(providerCalls,1);assert.equal(calendarCalls,0);assert.ok(!notifications.some(t=>t.startsWith('✅')))
 assert.equal(activityTypes.includes('restaurant_reservation_verified'),false)
 assert.equal(rows.life_event_actions.payload_json.providerConfirmationVerified,true,'known provider result survives partial bookkeeping')
 assert.equal(rows.life_event_actions.status,'blocked','receipt quarantines the action')
 const before=providerCalls;try{await worker.processOne(original)}catch{}assert.equal(providerCalls,before,'stale original action cannot replay')
})
for(const mode of ['error','zero','throw']as const)await check('receipt '+mode+' fault never continues completion or retries provider',async()=>{
 reset();receiptFault=true;faultMode=mode;const original=structuredClone(rows.life_event_actions)
 let response:any;try{response=await worker.processOne(original)}catch{}
 assert.notEqual(response?.status,'completed');assert.equal(providerCalls,1);assert.equal(calendarCalls,0);assert.ok(!notifications.some(t=>t.startsWith('✅')))
 const before=providerCalls;try{await worker.processOne(original)}catch{}assert.equal(providerCalls,before)
})
await check('already confirmed receipt cannot be armed again with a surviving old approval',async()=>{
 reset();rows.life_event_actions.status='blocked';rows.life_event_actions.payload_json.providerConfirmationVerified=true
 await assert.rejects(()=>prep.armApprovedRestaurantReservation({actor,runId:'run'}),/already_confirmed/)
 assert.equal(rows.life_event_actions.status,'blocked');assert.equal(providerCalls,0);assert.equal(writes.length,0)
})
await check('a mismatched owner cannot claim or mutate another owners action',async()=>{
 reset();const original=structuredClone(rows.life_event_actions);const response=await worker.processOne({...original,telegram_id:'456'})
 assert.equal(response.status,'skipped');assert.equal(rows.life_event_actions.status,'ready');assert.equal(writes.length,0);assert.equal(providerCalls,0)
})
for(const mode of ['error','zero','throw']as const)await check('post-auth '+mode+' receipt failure retains reconciliation handoff',async()=>{
 reset();receiptFault=true;faultMode=mode
 let response:any;try{response=await worker.processOne(structuredClone(rows.life_event_actions),structuredClone(result))}catch{}
 assert.notEqual(response?.status,'completed');assert.equal(providerCalls,0);assert.equal(handoffReleases,0,'do not discard provider evidence before durable receipt')
})
await check('queued failure cleanup preserves the current confirmation receipt',async()=>{
 reset();faultTable='life_events';recoveryFault=true
 const response=await worker.processQueuedRestaurantReservations()
 assert.equal(response.completed,0);assert.equal(response.failed,1);assert.equal(providerCalls,1)
 assert.equal(rows.life_event_actions.status,'blocked');assert.equal(rows.life_event_actions.payload_json.providerConfirmationVerified,true)
 assert.equal(calendarCalls,0);assert.ok(!notifications.some(t=>t.startsWith('✅')))
})
await check('late successful completion write cannot overwrite failure quarantine',async()=>{
 reset();faultTable='agent_runs';slowActionCompletion=true
 const response=await worker.processOne(structuredClone(rows.life_event_actions))
 assert.equal(response.status,'paused');assert.equal(rows.life_event_actions.status,'blocked');assert.equal(rows.life_event_actions.payload_json.reconciliationRequired,true)
})
await check('existing mission lookup retains completed run confirmation after a failed event write',async()=>{
 reset();rows.agent_runs.status='completed';rows.agent_runs.metadata_json.providerConfirmationVerified=true
 const lookup=load('lib/agent/restaurant-reservation.ts',{'@/lib/supabase-admin':{supabaseAdmin:db}},'\nexport {existingMission}')
 const found=await lookup.existingMission(123,'fixture-key')
 assert.equal(found?.run?.id,'run','known provider result must not disappear from duplicate-mission lookup')
 assert.equal(found.run.metadata_json.providerConfirmationVerified,true)
})
for(const mode of ['error','zero','throw']as const)await check('failed '+mode+' receipt cannot rearm its old approval through the public arming entry',async()=>{
 reset();receiptFault=true;faultMode=mode
 await worker.processQueuedRestaurantReservations()
 assert.equal(providerCalls,1);assert.equal(rows.life_event_actions.status,'blocked');assert.equal(rows.agent_approvals.status,'approved')
 receiptFault=false
 await assert.rejects(()=>prep.armApprovedRestaurantReservation({actor,runId:'run'}),/reconciliation_required/)
 const before=providerCalls;try{await worker.processOne(structuredClone(rows.life_event_actions))}catch{}assert.equal(providerCalls,before)
})
await check('initial approval and idempotent armed read remain safe before execution',async()=>{
 reset();rows.agent_runs.status='waiting_approval';rows.life_event_actions.status='waiting_approval'
 assert.equal((await prep.armApprovedRestaurantReservation({actor,runId:'run'})).status,'queued');assert.equal(rows.life_event_actions.status,'ready')
 const count=writes.length
 assert.equal((await prep.armApprovedRestaurantReservation({actor,runId:'run'})).status,'queued');assert.equal(writes.length,count,'already armed approval must not overwrite a concurrent claim')
 assert.equal(providerCalls,0)
})
function rebindCurrent(){const p=rows.life_event_actions.payload_json;Object.assign(rows.agent_approvals,buildApprovalBinding(prep.restaurantReservationApprovalInput({runId:'run',lifeEventId:'event',actionId:'action',...p,providerUrl:p.reservationUrl})))}
// Sanitized synthetic provider URLs and receipt text. No live customer data.
const reserveXPublic='https://reservex.explorex.co.in/r/00000000-0000-0000-0000-000000000001'
const reserveXPrivate='https://reservex.explorex.co.in/manage/00000000-0000-0000-0000-000000000002'
const receiptPage='Reservation confirmed. Synthetic Bar & Kitchen Indiranagar. Guests: 3 Date: 2026-10-24 Time: 8:01 PM Session: Dinner Booking type: Personal.'
function reserveXFixture(){
 reset()
 const p=rows.life_event_actions.payload_json
 const context=dining.buildReservationDiningContext({actor,timezone:'Asia/Kolkata',requestedDate:'2026-10-24',releaseAt:p.releaseAt,now:new Date('2026-10-18T10:00:00Z'),pack:{reservationTravel:inventory,reservationCalendar:calendar,reservationPreferences:preferences}})
 assert.equal(context.incomplete,false)
 Object.assign(p,{restaurant:'Synthetic Bar and Kitchen Indiranagar',reservationUrl:reserveXPublic,partySize:3,requestedDate:'2026-10-24',preferredStart:'20:01',preferredEnd:'20:01',timeConstraint:{version:1,kind:'exact',start:'20:01',end:'20:01'},diningContext:context})
 providerResult={...result,url:reserveXPrivate,title:'Reservation confirmed',pageText:receiptPage}
 rebindCurrent()
}
await check('ReserveX existing receipt reconciles once and only public URL and structured fields are stored',async()=>{
 reserveXFixture()
 const original=structuredClone(rows.life_event_actions)
 const response=await worker.processOne(original,providerResult)
 assert.equal(response.status,'completed')
 assert.equal(providerCalls,0)
 const receipt=rows.life_event_actions.payload_json.providerReceipt
 assert.deepEqual(receipt,{provider:'ReserveX',date:'2026-10-24',time:'20:01',partySize:3,sourceUrl:reserveXPublic})
 assert.equal(rows.life_events.start_at,'2026-10-24T14:31:00.000Z')
 assert.equal(rows.life_events.metadata_json.confirmationUrl,null)
 assert.ok(!JSON.stringify({rows,writes,notifications}).includes(reserveXPrivate))
 assert.match(notifications[0],/2026-10-24.*20:01 IST.*Guests: 3.*ReserveX/)
 assert.equal(rows.agent_approvals.status,'executed')
 try{await worker.processOne(original)}catch{}
 assert.equal(providerCalls,0)
})
for(const [label,url,venue,status] of [
 ['verified Lavelle Road alias','https://reservex.explorex.co.in/r/0186b7ac-6775-4e1c-9193-eed9f1137077','Chins Bar & Kitchen, Plot Number 25','completed'],
 ['alias on a different public venue',reserveXPublic,'Chins Bar & Kitchen, Plot Number 25','paused'],
 ['alias without branch evidence','https://reservex.explorex.co.in/r/0186b7ac-6775-4e1c-9193-eed9f1137077','Chins Bar & Kitchen','paused'],
] as const)await check('ReserveX '+label,async()=>{
 reserveXFixture()
 Object.assign(rows.life_event_actions.payload_json,{restaurant:'Chins bar and coffee Lavelle road',reservationUrl:url})
 providerResult.pageText=receiptPage.replace('Synthetic Bar & Kitchen Indiranagar',venue)
 rebindCurrent()
 const result=await worker.processOne(structuredClone(rows.life_event_actions),providerResult)
 assert.equal(result.status,status)
 assert.equal(providerCalls,0)
})
for(const [label,change] of [
 ['wrong party',(r:any)=>{r.pageText=receiptPage.replace('Guests: 3','Guests: 2')}],
 ['wrong day',(r:any)=>{r.pageText=receiptPage.replace('2026-10-24','2026-10-25')}],
 ['wrong clock',(r:any)=>{r.pageText=receiptPage.replace('8:01 PM','8:00 PM')}],
 ['wrong venue',(r:any)=>{r.pageText=receiptPage.replace('Synthetic Bar & Kitchen Indiranagar','Unrelated Cafe')}],
 ['different branch under the same brand',(r:any)=>{r.pageText=receiptPage.replace('Indiranagar','Koramangala')}],
 ['missing approved branch',(r:any)=>{r.pageText=receiptPage.replace(' Indiranagar','')}],
 ['unconfirmed',(r:any)=>{r.pageText=receiptPage.replace('Reservation confirmed','Reservation not confirmed')}],
 ['missing fields',(r:any)=>{r.pageText='Reservation confirmed'}],
 ['conflicting fields',(r:any)=>{r.pageText=receiptPage+' Guests: 4'}],
 ['wrong origin',(r:any)=>{r.url='https://other.example/confirmation'}],
 ['wrong public venue',(r:any)=>{r.url=reserveXPublic.replace(/0001$/,'0003')}],
 ['multiple submissions',(r:any)=>{r.actions=[{kind:'submit',status:'done'},{kind:'submit',status:'done'}]}],
 ['request acknowledgement',(r:any)=>{r.pageText=receiptPage.replace('Reservation confirmed','Thank you for your reservation request')}],
 ['wrong original route',(r:any)=>{r.originalUrl=reserveXPublic.replace(/0001$/,'0003')}],
 ['uncertain submit',(r:any)=>{r.status='blocked';r.actions=[{kind:'submit',status:'failed'}]}],
 ['blocked after submit',(r:any)=>{r.status='blocked';r.actions=[{kind:'submit',status:'done'}]}],
] as Array<[string,(r:any)=>void]>)await check('ReserveX '+label+' never claims a booking or submits twice',async()=>{
 reserveXFixture();change(providerResult)
 const original=structuredClone(rows.life_event_actions)
 const response=await worker.processOne(original,providerResult)
 assert.equal(response.status,label==='uncertain submit'||label==='blocked after submit'?'outcome_unknown':'paused')
 assert.equal(rows.life_event_actions.status,'blocked')
 assert.notEqual(rows.life_event_actions.payload_json.providerConfirmationVerified,true)
 assert.equal(providerCalls,0)
 assert.equal(calendarCalls,0)
 assert.ok(!notifications.some(t=>t.startsWith('✅')))
 assert.ok(!JSON.stringify({rows,writes,notifications}).includes(reserveXPrivate))
 try{await worker.processOne(original)}catch{}
 assert.equal(providerCalls,0)
})
await check('legacy ReserveX approval checks the actual branch and never dispatches a new reservation',async()=>{
 for(const branch of ['Indiranagar','Koramangala']){
  reserveXFixture()
  providerResult={...providerResult,url:reserveXPublic,title:`Synthetic Bar & Kitchen ${branch} — Book a Table | ReserveX`,pageText:`Back Synthetic Bar & Kitchen Table Reservations 10 Main Road, ${branch}, Bengaluru Reserve`,actions:[]}
  const response=await worker.processOne(structuredClone(rows.life_event_actions))
  assert.equal(response.status,'paused')
  assert.equal(providerCalls,1)
  assert.match(providerObjective,/Do not interact with the form/)
  assert.equal(rows.agent_approvals.status,'expired')
  assert.equal(notifications[0].includes(reserveXPublic),branch==='Indiranagar')
  assert.equal(calendarCalls,0)
 }
})
await check('own-site redirect into ReserveX cannot fall through to generic completion or leak private URL',async()=>{
 reserveXFixture()
 rows.life_event_actions.payload_json.reservationUrl='https://synthetic.example/reservations'
 rebindCurrent()
 const original=structuredClone(rows.life_event_actions)
 const response=await worker.processOne(original)
 assert.equal(response.status,'outcome_unknown')
 assert.equal(providerCalls,1)
 assert.equal(rows.life_event_actions.status,'blocked')
 assert.notEqual(rows.life_event_actions.payload_json.providerConfirmationVerified,true)
 assert.equal(calendarCalls,0)
 assert.ok(!JSON.stringify({rows,writes,notifications}).includes(reserveXPrivate))
 try{await worker.processOne(original)}catch{}
 assert.equal(providerCalls,1)
})
await check('legacy private ReserveX route cannot reach a new provider dispatch',async()=>{
 reserveXFixture()
 rows.life_event_actions.payload_json.reservationUrl=reserveXPrivate
 rebindCurrent()
 const response=await worker.processOne(structuredClone(rows.life_event_actions))
 assert.equal(response.status,'paused')
 assert.equal(providerCalls,0)
 assert.equal(rows.life_event_actions.status,'blocked')
 assert.equal(calendarCalls,0)
 assert.ok(!notifications.some(t=>t.includes(reserveXPrivate)))
})
await check('ReserveX 8:01 receipt does not inherit an exact 8:00 approval',async()=>{
 reserveXFixture()
 Object.assign(rows.life_event_actions.payload_json,{preferredStart:'20:00',preferredEnd:'20:00',timeConstraint:{version:1,kind:'exact',start:'20:00',end:'20:00'}})
 rebindCurrent()
 const response=await worker.processOne(structuredClone(rows.life_event_actions),providerResult)
 assert.equal(response.status,'paused')
 assert.equal(calendarCalls,0)
 assert.ok(!notifications.some(t=>t.startsWith('✅')))
})
await check('legacy missing dining-time authority pauses before a new provider execution',async()=>{
 reset();delete rows.life_event_actions.payload_json.timeConstraint;rebindCurrent()
 const r=await worker.processOne(structuredClone(rows.life_event_actions));assert.equal(r.status,'paused');assert.equal(providerCalls,0);assert.equal(calendarCalls,0);assert.equal(rows.agent_approvals.status,'expired')
})
await check('inconsistent but correctly fingerprinted time authority cannot reach a provider',async()=>{
 reset();rows.life_event_actions.payload_json.timeConstraint={version:1,kind:'exact',start:'20:30',end:'20:30'};rebindCurrent()
 assert.equal((await worker.processOne(structuredClone(rows.life_event_actions))).status,'paused');assert.equal(providerCalls,0)
})
await check('public arming pauses an older time-unproven approval for same-mission review',async()=>{
 reset();rows.agent_runs.status='waiting_approval';rows.life_event_actions.status='waiting_approval';delete rows.life_event_actions.payload_json.timeConstraint;rebindCurrent()
 assert.equal((await prep.armApprovedRestaurantReservation({actor,runId:'run'})).status,'paused');assert.equal(rows.life_event_actions.status,'blocked');assert.equal(rows.agent_approvals.status,'expired');assert.equal(providerCalls,0)
})
await check('changed time authority cannot be omitted from an old approval fingerprint',async()=>{
 reset();rows.life_event_actions.payload_json.timeConstraint={version:1,kind:'unrestricted',start:'',end:''}
 await assert.rejects(()=>worker.processOne(structuredClone(rows.life_event_actions)),/approval_action_changed/);assert.equal(providerCalls,0)
})
await check('current exact time is retained as an exact browser start restriction',async()=>{
 reset();Object.assign(rows.life_event_actions.payload_json,{preferredStart:'20:30',preferredEnd:'20:30',timeConstraint:{version:1,kind:'exact',start:'20:30',end:'20:30'}});rebindCurrent()
 assert.equal((await worker.processOne(structuredClone(rows.life_event_actions))).status,'completed');assert.equal(providerCalls,1);assert.match(providerObjective,/starting exactly at 20:30/);assert.doesNotMatch(providerObjective,/between 20:30 and 20:30/)
})
await check('explicit current unrestricted authority retains earliest-available behavior',async()=>{
 reset();Object.assign(rows.life_event_actions.payload_json,{preferredStart:'',preferredEnd:'',timeConstraint:{version:1,kind:'unrestricted',start:'',end:''}});rebindCurrent()
 assert.equal((await worker.processOne(structuredClone(rows.life_event_actions))).status,'completed');assert.match(providerObjective,/earliest available/)
})
await check('reconciliation preserves a known old confirmation without certifying its missing time authority or replaying',async()=>{
 reset();delete rows.life_event_actions.payload_json.timeConstraint;rebindCurrent()
 const original=structuredClone(rows.life_event_actions),r=await worker.processOne(original,structuredClone(result))
 assert.equal(r.status,'paused');assert.equal(providerCalls,0);assert.equal(rows.life_event_actions.payload_json.providerConfirmationVerified,true);assert.equal(rows.life_event_actions.status,'blocked');assert.equal(calendarCalls,0);assert.ok(!notifications.some(t=>t.startsWith('✅')))
 try{await worker.processOne(original)}catch{}assert.equal(providerCalls,0)
})
for(const mode of ['error','zero','throw']as const)await check('old-authority reconciliation '+mode+' recording failure preserves the known receipt and refuses replay',async()=>{
 reset();delete rows.life_event_actions.payload_json.timeConstraint;rebindCurrent();faultTable='agent_runs';faultMode=mode
 const original=structuredClone(rows.life_event_actions);let r:any;try{r=await worker.processOne(original,structuredClone(result))}catch{}
 assert.notEqual(r?.status,'completed');assert.equal(providerCalls,0);assert.equal(rows.life_event_actions.payload_json.providerConfirmationVerified,true);assert.equal(calendarCalls,0);assert.ok(!notifications.some(t=>t.startsWith('✅')))
 try{await worker.processOne(original)}catch{}assert.equal(providerCalls,0)
})
if(failures.length){console.error(failures.join('\n'));process.exitCode=1}else console.log('Reservation completion receipts, explicit write/row/transport failures, same-mission no-replay and owner scope passed; inert fixtures only.')
