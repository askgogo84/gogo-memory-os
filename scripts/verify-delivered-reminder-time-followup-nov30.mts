import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import ts from 'typescript'
import * as timezone from '../lib/timezone'
import * as binding from '../lib/agent/approval-binding'

const now=Date.parse('2026-11-30T03:04:00Z')
class Clock extends Date {constructor(value?:string|number){super(value??now)}static now(){return now}}
const owner=-42, phone='+15550000142', sid='SM'+'a'.repeat(32), otherSid='SM'+'b'.repeat(32)
const actor={userId:'fixture',legacyTelegramId:owner,whatsappId:phone,name:'Fixture'}
const original={id:'r1',telegram_id:owner,chat_id:owner,whatsapp_to:phone,timezone:'Asia/Kolkata',message:'meet Dev Starbucks about next steps',remind_at:'2026-11-30T03:00:00.000Z',sent_at:'2026-11-30T03:00:06.000Z',sent:true,delivery_state:'delivered',twilio_sid:sid,claim_token:'old-claim',send_started_at:'2026-11-30T03:00:00.000Z',is_recurring:false,recurring_pattern:null,next_occurrence_id:null,recurrence_parent_id:null,status:null}
const event={summary:'Catch up with Dev',location:'Starbucks',start:{dateTime:'2026-11-30T04:00:00.000Z'},end:{dateTime:'2026-11-30T04:45:00.000Z'}}
let tables:Record<string,any[]>, events:any[], level='auto', calendarReads=0, changed=0, attempts=0, raceDone=false, suppressReset=false
function reset(){
  tables={reminders:[{...original},{...original,id:'foreign',telegram_id:-43,chat_id:-43}],conversations:[],agent_runs:[],agent_approvals:[],
    delivery_receipts:[{provider_sid:sid,receipt_verified:true,status:'delivered',chunk:1,chunks:1}],users:[{telegram_id:owner,google_calendar_connected:true,google_refresh_token:'inert'}]}
  events=[structuredClone(event)];level='auto';calendarReads=0;changed=0;attempts=0;raceDone=false;suppressReset=false
}
const db={from(table:string){
  assert.ok(Object.hasOwn(tables,table),'no unexpected provider or storage')
  const filters:Array<(row:any)=>boolean>=[]
  let limit=Infinity,single=false,patch:any,insert:any
  const q:any={
    select:()=>q,eq:(key:string,value:unknown)=>{filters.push(row=>row[key]===value);return q},is:(key:string,value:unknown)=>{filters.push(row=>row[key]===value);return q},
    in:(key:string,value:unknown[])=>{filters.push(row=>value.includes(row[key]));return q},gte:(key:string,value:string)=>{filters.push(row=>Date.parse(row[key])>=Date.parse(value));return q},
    gt:(key:string,value:string)=>{filters.push(row=>Date.parse(row[key])>Date.parse(value));return q},
    order:()=>q,limit:(value:number)=>{limit=value;return q},maybeSingle:()=>{single=true;return q},single:()=>{single=true;return q},
    update:(value:any)=>{patch=value;return q},insert:(value:any)=>{insert=value;return q},
    then(resolve:any,reject:any){
      if(insert){const row={...insert,id:table+'-1'};tables[table].push(row);return Promise.resolve({data:row,error:null}).then(resolve,reject)}
      if(patch&&table==='reminders'){attempts++;if(raceDone)tables.reminders[0].status='completed'}
      const rows=tables[table].filter(row=>filters.every(match=>match(row))).slice(0,limit)
      if(patch)for(const row of rows){
        if(table==='reminders'){
          changed++
          assert.equal(row.id,'r1')
          assert.equal(row.telegram_id,owner)
          // Existing compatibility trigger retires the old delivery identity.
          if(!suppressReset)Object.assign(row,{delivery_state:'pending',claim_token:null,send_started_at:null,sent_at:null,twilio_sid:null})
        }
        Object.assign(row,patch)
      }
      return Promise.resolve({data:single?rows[0]||null:rows,error:null}).then(resolve,reject)
    },
  };return q
}}
const deps:Record<string,any>={
  '@/lib/supabase-admin':{supabaseAdmin:db},'@/lib/timezone':timezone,'./approval-binding':binding,
  '@/lib/channels/whatsapp-provider/provider':{isMetaMessageId:()=>false},'@/lib/bot/reminder-dedup':{isInternalPlanStepReminder:()=>false},
  '@/lib/services/google-calendar-accounts':{
    getCalendarAccountAccess:async()=>[{primary:true,accessToken:'fixture',email:null}],
    fetchMergedCalendarEventsPage:async()=>{calendarReads++;return {events,accountsTotal:1,accountsRead:1,hasMore:false}},
  },
  './adaptive-autonomy':{capabilityPermissionLevel:async(_owner:number,capability:string)=>capability==='calendar'?'auto':level},
  './policy':{evaluateAgentExecutionPolicy:()=>({allowed:true})},'./sentinel':{evaluateAgentSentinel:()=>({allowed:true})},
  './typed-object-context':{rememberTypedObjects:async()=>{}},'./decision-learning':{recordDecisionLearning:async()=>{}},
}
function load(file:string){
  const exports:any={}
  const code=ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
  runInNewContext(code,{exports,Date:Clock,Intl,console,require:(name:string)=>{assert.ok(Object.hasOwn(deps,name),name);return deps[name]}})
  return exports
}
const update=load('lib/agent/reminder-update.ts')
deps['./reminder-update']=update
const {tryDeliveredReminderReschedule:run}=load('lib/agent/delivered-reminder-reschedule.ts')
const actualText='Moved to tomorrow 9.30 am'
const request=(options:Record<string,unknown>={})=>run({actor,phone,signed:true,replyToSid:'',text:actualText,...options})
const current=()=>tables.reminders[0]

reset()
const answer=await request()
assert.match(answer,/8:30 am/);assert.match(answer,/9:30 am/)
assert.equal(current().remind_at,'2026-12-01T03:00:00.000Z')
assert.equal(changed,1);assert.equal(calendarReads,1);assert.equal(tables.reminders.length,2)
assert.equal(current().sent,false);assert.equal(current().twilio_sid,null)
await request({replyToSid:sid});assert.equal(changed,1,'replay cannot rearm twice')

reset();events=[{...event,start:{dateTime:'2026-12-01T04:00:00Z'},end:{dateTime:'2026-12-01T04:45:00Z'},reminders:{useDefault:false,overrides:[{method:'popup',minutes:60}]}}]
assert.match(await request(),/8:30 am/);assert.equal(current().remind_at,'2026-12-01T03:00:00.000Z')

reset();current().message='Dev Starbucks — starts 30 Nov 2026, 9:30 am\nhttps://meet.google.com/abc-defg-hij'
assert.match(await request(),/8:30 am/)
assert.equal(current().message,'Dev Starbucks — starts 01 Dec 2026, 9:30 am\nhttps://meet.google.com/abc-defg-hij')
reset();current().message='Dev Starbucks — starts 30 Nov 2026, 9:30 am\nhttps://meet.google.com/abc-defg-hij'
events=[{...event,start:{dateTime:'2026-11-30T06:00:00Z'},end:{dateTime:'2026-11-30T06:45:00Z'}}]
assert.match(await request(),/How long before the meeting/);assert.equal(attempts,0)
reset();events=[{...event,updated:'2026-11-30T03:01:00Z'}]
assert.match(await request(),/How long before the meeting/);assert.equal(attempts,0)

for(const candidates of [[],[{...event,location:'Elsewhere'}],[event,{...event,summary:'Dev coffee'}]]){
  reset();events=candidates
  assert.match(await request(),/How long before the meeting/)
  assert.equal(attempts,0)
}
reset();assert.match(await request({text:'Move this reminder to tomorrow at 9.30 am IST'}),/9:30 am/)
assert.equal(current().remind_at,'2026-12-01T04:00:00.000Z');assert.equal(calendarReads,0)

reset();level='ask'
assert.match(await request(),/Reply APPROVE or REJECT/);assert.equal(attempts,0)
tables.agent_approvals[0].status='approved'
assert.equal((await update.executeApprovedReminderUpdate({actor,runId:'agent_runs-1'})).status,'completed')
assert.equal(current().remind_at,'2026-12-01T03:00:00.000Z');assert.equal(changed,1)

const successor={...original,id:'r2',remind_at:'2026-12-01T03:00:00.000Z',sent:false,delivery_state:'pending',twilio_sid:null,sent_at:null}
reset();tables.reminders.push(successor)
assert.match(await request({replyToSid:sid}),/already have a reminder/);assert.equal(attempts,0)
reset();tables.reminders.push({...successor,remind_at:'2026-12-01T03:10:00.000Z'})
assert.match(await request({replyToSid:sid}),/future reminder for the same subject/);assert.equal(attempts,0)
reset();level='ask';assert.match(await request(),/Reply APPROVE or REJECT/)
tables.reminders.push({...successor});tables.agent_approvals[0].status='approved'
assert.match((await update.executeApprovedReminderUpdate({actor,runId:'agent_runs-1'})).text,/already have a reminder/);assert.equal(attempts,0)

reset();level='off';assert.match(await request(),/permission/);assert.equal(attempts,0)
for(const invalidate of [
  ()=>{current().sent_at='2026-11-30T02:30:00Z'},
  ()=>{current().status='completed'},
  ()=>{current().is_recurring=true},
  ()=>{current().whatsapp_to='+15550000143'},
  ()=>{tables.delivery_receipts[0].receipt_verified=false},
  ()=>{tables.conversations.push({role:'assistant',telegram_id:owner,created_at:'2026-11-30T03:02:00Z'})},
  ()=>{tables.reminders.push({...original,id:'r2',twilio_sid:otherSid})},
]){
  reset();invalidate();assert.ok(await request());assert.equal(attempts,0)
}
reset();for(const invalid of [{signed:false},{replyToSid:otherSid},{actor:{...actor,legacyTelegramId:9007199254740992}},{text:'Moved to tomorrow 13.30 am'},{text:'Moved to tomorrow 9.30 am UTC'}]){
  assert.ok(await request(invalid));assert.equal(attempts,0)
}
reset();tables.reminders.push({...original,id:'r2',twilio_sid:otherSid});assert.match(await request({replyToSid:sid}),/8:30 am/);assert.equal(changed,1)
reset();raceDone=true;assert.match(await request(),/could not verify/i);assert.equal(attempts,1);assert.equal(changed,0)
reset();suppressReset=true;assert.match(await request(),/could not verify/i);assert.equal(attempts,1)

const webhook=readFileSync('app/api/webhooks/whatsapp/route.ts','utf8')
const start=webhook.indexOf('const {tryDeliveredReminderReschedule}')
const end=webhook.indexOf('scheduleFrontDoorShadow',start)
assert.ok(start>0&&end>start&&end<webhook.indexOf('m.runBrain('))
assert.match(webhook.slice(start,end),/OriginalRepliedMessageSid.*signatureAudit\.verdict\.outcome==='valid'/)
console.log('PASS delivered WhatsApp reminder binding, dotted clock, one-hour lead, approval, state fencing, and no-write ambiguity')
