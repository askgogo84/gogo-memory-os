const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const crypto = require('node:crypto')
const ts = require('typescript')
const { PGlite } = require('@electric-sql/pglite')
const { NextResponse } = require('next/server')

function load(file, mocks, env = {}) {
  const module = { exports: {} }
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, { module, exports: module.exports, require(id) {
    if (id === 'next/server') return { NextResponse }
    if (id === 'node:crypto') return crypto
    if (Object.hasOwn(mocks, id)) return mocks[id]
    throw Error('Unmocked import: ' + id)
  }, process: { env }, console, URL, Date: mocks.Clock || Date, Intl, Request, Response, Buffer, AbortSignal,
    fetch: mocks.fetch || (()=>{throw Error('Unexpected network call in fixture')}) })
  return module.exports
}

async function main() {
  // Live meeting reminder failed with Twilio ContentVariables error: newline in label.
  const payloads=[],accepted=[]
  const whatsapp=load('lib/whatsapp.ts',{
    './qa-trace':{qaTraceReply(){}},
    '@/lib/security/outbound-identifiers':load('lib/security/outbound-identifiers.ts',{}),
    twilio:{default:()=>({messages:{create:async payload=>{
      const label=JSON.parse(payload.contentVariables)['1']
      assert.doesNotMatch(label,/[\r\n\t]| {5,}/,'template values must satisfy WhatsApp whitespace constraints')
      assert.ok(label.length>0&&label.length<=400)
      payloads.push(payload);return {sid:'SMfixture'+payloads.length,status:'queued'}
    }}})},
    '@/lib/services/delivery-callback':{deliveryCallbackUrl:()=> 'https://fixture.invalid/callback',persistAcceptedChunk:async(...args)=>accepted.push(args)},
    // Twilio is the provider under test here; the Meta path has its own test.
    '@/lib/channels/whatsapp-provider/provider':{waProviderFor:()=>'twilio',isMetaMessageId:()=>false},'@/lib/channels/whatsapp-provider/meta':{},
    '@/lib/metering/record':{recordMeterEvent:async()=>{}},
  },{TWILIO_WHATSAPP_NUMBER:'+15555550100',TWILIO_REMINDER_CONTENT_SID:'HXfixture',TWILIO_REMINDER_BUTTONS_CONTENT_SID:'HXbuttons'})
  const multiline='Meeting — 4:35 pm\r\nhttps://meet.google.com/ghm-npbd-uar\t     Join'
  for(const send of [whatsapp.sendWhatsAppReminderTemplate,whatsapp.sendWhatsAppReminderButtons]){
    await send('+15555550101',multiline,'fixture-token')
    assert.equal(JSON.parse(payloads.at(-1).contentVariables)['1'],'Meeting — 4:35 pm https://meet.google.com/ghm-npbd-uar Join')
    assert.equal(payloads.at(-1).statusCallback,'https://fixture.invalid/callback')
    await send('+15555550101','\r\n\t   ','fixture-token')
    assert.equal(JSON.parse(payloads.at(-1).contentVariables)['1'],'your task')
  }
  assert.equal(accepted.length,4,'all successful sends retain delivery receipt tracking')

  const db = new PGlite()
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create table reminders(id uuid primary key default gen_random_uuid(),telegram_id bigint,chat_id bigint,
    whatsapp_to text,message text,remind_at timestamptz,sent boolean default false,created_at timestamptz default now(),
    is_recurring boolean,recurring_pattern text,timezone text,nudge_count integer,followup_started_at timestamptz,
    fail_attempts integer default 0,last_failed_at timestamptz,sent_at timestamptz,twilio_sid text,delivery_status text);
    create table followups(id uuid primary key default gen_random_uuid(),whatsapp_id text,contact_name text,context text,
      check_at timestamptz,status text default 'pending',created_at timestamptz default now());
    create table agent_runs(id uuid primary key default gen_random_uuid(),telegram_id text,type text,source text,
      status text,updated_at timestamptz default now(),metadata_json jsonb default '{}'::jsonb);
    create table agent_activity(id uuid primary key,telegram_id text,event_type text,metadata_json jsonb);
    create table conversations(id uuid primary key default gen_random_uuid(),telegram_id bigint,role text,content text,created_at timestamptz default now());`)
  await db.exec(fs.readFileSync('supabase/reminder-insert-idempotency-20260915.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20260925110046_reminder_delivery_leases.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20260925111441_delivery_callback_inbox.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20260925112633_notification_delivery_jobs.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20260925114402_followup_delivery_owner.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20260925115445_delivery_monitoring.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20260925172132_delivery_retry_boundaries.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20260925180012_delivery_health_details.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20261007044858_comparison_result_delivery.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20261007052139_comparison_delivery_due_queue.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20261007091720_web_comparison_chat_delivery.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/migrations/20261201160000_begin_proactive_followup_delivery.sql','utf8'))
  const query = async (sql, params = []) => (await db.query(sql, params)).rows
  const rpc = async (name,args) => {
    const rows = await query(`select * from ${name}(${Object.keys(args).map((k,i)=>k+' => $'+(i+1)).join(',')})`,Object.values(args))
    return ['claim_reminder_delivery','due_followup_deliveries'].includes(name) ? rows : rows[0]?.[name]
  }
  for (const [index, sourceOwner] of [null, '2', '1'].entries()) {
    const id = '00000000-0000-8000-a000-00000000000' + index
    const key = 'followup:' + id
    const token = crypto.randomUUID()
    if (sourceOwner) await query("insert into agent_activity values($1,$2,'followup_sent',jsonb_build_object('delivery_key',$3::text))", [id, sourceOwner, key])
    assert.equal(await rpc('claim_notification_delivery', {
      p_key:key,p_source:'followup',p_owner:1,p_channel:'whatsapp',p_due:new Date(0).toISOString(),p_token:token,
    }),true)
    assert.equal(await rpc('begin_proactive_followup_delivery', {p_key:key,p_token:crypto.randomUUID()}),false)
    const allowed = sourceOwner === '1'
    assert.equal(await rpc('begin_proactive_followup_delivery', {p_key:key,p_token:token}),allowed)
    assert.equal((await query('select state from notification_deliveries where delivery_key=$1',[key]))[0].state, allowed ? 'outcome_unknown' : 'cancelled')
    assert.equal(await rpc('begin_proactive_followup_delivery', {p_key:key,p_token:token}),false)
  }
  await query("delete from notification_deliveries where delivery_key like 'followup:%'")
  await db.exec(fs.readFileSync('supabase/governed-browser-notice-delivery.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/governed-research-notice-delivery.sql','utf8'))
  await db.exec(fs.readFileSync('supabase/governed-proactive-notice-source.sql','utf8'))
  const browserVersion = '2026-11-30T12:00:00.123Z'
  for (const [owner, state, allowed, type = 'secure_browser'] of [['1','paused',true],['2','paused',false],['1','running',false],['1','paused',true,'train_research'],['1','paused',true,'restaurant_reservation_research'],['1','paused',false,'unrelated_run']]) {
    const id = crypto.randomUUID()
    const key = 'browser_notice/' + id + '/' + Date.parse(browserVersion)
    const token = crypto.randomUUID()
    await query("insert into agent_runs(id,telegram_id,type,status,updated_at) values($1,$2,$3,$4,$5)",[id,owner,type,state,browserVersion])
    assert.equal(await rpc('claim_notification_delivery',{
      p_key:key,p_source:'browser_notice',p_owner:1,p_channel:'whatsapp',p_due:new Date(0).toISOString(),p_token:token,
    }),true)
    const args = {p_key:key,p_token:token,p_run:id,p_status:'paused',p_updated_at:browserVersion}
    assert.equal(await rpc('begin_browser_notice_delivery',{...args,p_token:crypto.randomUUID()}),false)
    assert.equal(await rpc('begin_browser_notice_delivery',args),allowed)
    assert.equal(await rpc('begin_browser_notice_delivery',args),false)
    const pending = await query('select * from due_browser_notice_deliveries(5)')
    assert.equal(pending.length,0,'an attempted or stale notice cannot be requeued')
    if (allowed) {
      await rpc('retry_notification_delivery',{p_key:key,p_token:token,p_definite:true})
      await query("update notification_deliveries set retry_at=now()-interval '1 second' where delivery_key=$1",[key])
      assert.equal((await query('select * from due_browser_notice_deliveries(5)'))[0].delivery_key,key)
      await query("update agent_runs set updated_at=now() where id=$1",[id])
      assert.equal((await query('select * from due_browser_notice_deliveries(5)')).length,0)
    }
    await query('delete from notification_deliveries where delivery_key=$1',[key])
    await query('delete from agent_runs where id=$1',[id])
  }
  const monitoring=load('lib/services/delivery-monitoring.ts',{'./reminder-delivery':{deliveryRpc:rpc}})
  const add = async (recurring = false) => (await query(`insert into reminders(telegram_id,whatsapp_to,message,remind_at,is_recurring,recurring_pattern)
    values(1,'+15555550100',$1,now()-interval '2 days',$2,$3) returning *`,[crypto.randomUUID(),recurring,recurring?'every_2_hours':null]))[0]
  const row = async id => (await query('select * from reminders where id=$1',[id]))[0]
  const claim = (r,t) => rpc('claim_reminder_delivery',{p_id:r.id,p_token:t})
  const begin = (r,t,next=null) => rpc('begin_reminder_delivery',{p_id:r.id,p_token:t,p_due:r.remind_at,p_next:next,p_timezone:'Asia/Kolkata',p_target:r.whatsapp_to})
  let r=await add(), t=crypto.randomUUID()
  const race=await Promise.all([claim(r,t),claim(r,crypto.randomUUID())])
  assert.equal(race.flat().length,1,'overlapping claims have a single winner')
  await query("update reminders set lease_until=now()-interval '1 second' where id=$1",[r.id])
  const replacement=crypto.randomUUID();assert.equal((await claim(r,replacement)).length,1)
  assert.equal(await begin(r,t),false,'expired worker fenced')
  assert.equal(await begin(r,replacement),true)
  await query("update reminders set lease_until=now()-interval '1 second' where id=$1",[r.id])
  assert.equal((await claim(r,crypto.randomUUID())).length,0,'crash after intent cannot retry')
  assert.equal((await row(r.id)).delivery_state,'outcome_unknown')
  r=await add();t=crypto.randomUUID();await claim(r,t)
  await query('update reminders set sent=true where id=$1',[r.id])
  assert.equal(await begin(r,t),false,'cancel before send blocks provider boundary')
  assert.equal((await row(r.id)).delivery_state,'cancelled')
  r=await add();t=crypto.randomUUID();await claim(r,t)
  await query("update reminders set message='changed' where id=$1",[r.id])
  assert.equal(await begin(r,t),false,'content changes fence stale worker')
  r=await add(true);t=crypto.randomUUID();await claim(r,t)
  await db.exec(`create function fixture_fail_insert() returns trigger language plpgsql as $$begin
    if new.recurrence_parent_id is not null then raise exception 'fixture insert outage'; end if;return new;end$$;
    create trigger fixture_fail before insert on reminders for each row execute function fixture_fail_insert();`)
  const next=new Date(Date.now()+3600000).toISOString()
  await assert.rejects(begin(r,t,next),/fixture insert outage/)
  assert.equal((await row(r.id)).send_started_at,null,'failed recurrence rolls back intent')
  await db.exec('drop trigger fixture_fail on reminders')
  assert.equal(await begin(r,t,next),true)
  assert.equal(await begin(r,t,next),false)
  assert.equal((await query('select * from reminders where recurrence_parent_id=$1',[r.id])).length,1)
  assert.equal(await rpc('retry_reminder_delivery',{p_id:r.id,p_token:t}),false,'unknown is not retryable')
  assert.equal(await rpc('retry_reminder_delivery',{p_id:r.id,p_token:t,p_definite_rejection:true}),true)
  assert.equal((await claim(r,crypto.randomUUID())).length,0,'known rejection has backoff')
  const series=load('lib/services/reminder-series.ts',{'@/lib/supabase-admin':{supabaseAdmin:{}}})
  const delivery=load('lib/services/reminder-delivery.ts',{'@/lib/supabase-admin':{supabaseAdmin:{}},'./reminder-series':series})
  const future=delivery.nextFutureOccurrence('every_2_hours',new Date('2020-01-01T00:00:00Z'),new Date('2026-09-25T11:01:00Z'))
  assert.equal(future.toISOString(),'2026-09-25T12:00:00.000Z')
  assert.throws(()=>delivery.nextFutureOccurrence('every_0_hours',new Date(),new Date()),/invalid/)
  const states=load('lib/services/delivery-state.ts',{})
  for(const state of ['accepted','provider_accepted','sent','queued','outcome_unknown','failed'])assert.equal(states.isVerifiedDelivery(state),false)
  for(const state of ['delivered','read'])assert.equal(states.isVerifiedDelivery(state),true)
  assert.equal(states.isDefiniteProviderRejection({status:400,partialSend:true}),false)

  // Execute the real handler against real SQL RPCs, with provider calls blocked.
  let sends=0, outcome='ok', consent=false, cancelDuringConsent=false, failFinish=false
  const adapter={from(table){
    // Echo the exact fictional owner returned by this mocked private users read.
    // Production now fail-closes if an identity-less row is accidentally reused.
    let exactUserOwner=null,reminderId=null
    const q={select:()=>q,eq:(column,value)=>{if(table==='users'&&column==='telegram_id')exactUserOwner=value;if(table==='reminders'&&column==='id')reminderId=value;return q},in:()=>q,lte:()=>q,or:()=>q,order:()=>q,limit:()=>q,maybeSingle:()=>q,
      then(resolve,reject){return (table==='users'?Promise.resolve({data:{telegram_id:exactUserOwner,whatsapp_id:'+15555550100',timezone:'Asia/Kolkata'}}):
        reminderId?row(reminderId).then(data=>({data})):
          query("select * from reminders where not sent and delivery_state in ('pending','claimed') and remind_at<=now()").then(data=>({data}))).then(resolve,reject)}}
    return q
  }}
  const send=async()=>{sends++;if(outcome==='unknown')throw Error('socket closed after accepted');if(outcome==='missing_receipt')return {};return {sid:'SMfixture',status:'queued'}}
  class GovernedWhatsAppBlocked extends Error {}
  let governedDispatches=0
  const reminderMocks={
    '@/lib/services/delivery-monitoring':monitoring,
    '@/lib/supabase-admin':{supabaseAdmin:adapter},
    '@/lib/services/reminder-delivery':{...delivery,deliveryRpc:async(name,args)=>{if(failFinish&&name==='finish_reminder_delivery')throw Error('fixture write outage');return rpc(name,args)}},
    '@/lib/services/delivery-state':states,
    '@/lib/channels/whatsapp-provider/provider':load('lib/channels/whatsapp-provider/provider.ts',{}, {TWILIO_REMINDER_CONTENT_SID:'fixture'}),
    '@/lib/services/reminder-series':series,
    '@/lib/agent/governed-model-call':{selectedModelOwner:owner=>({kind:'governed',owner})},
    '@/lib/agent/governed-whatsapp-delivery':{
      GovernedWhatsAppBlocked,
      governedOutcomeMessage:()=>({operation:'whatsapp.twilio.reminder.template'}),
      sendGovernedOutcomeMessage:async params=>{
        assert.deepEqual(JSON.parse(JSON.stringify(params.purpose)),{reminderTemplate:'plain'})
        assert.equal(await params.authorize(),true)
        if(outcome==='blocked')throw new GovernedWhatsAppBlocked('fixture tariff denied')
        governedDispatches++
        if(outcome==='unknown')throw Error('fixture acceptance unknown')
        return 'SMgoverned'
      },
    },
    '@/lib/whatsapp':{sendWhatsApp:send,sendWhatsAppReminderTemplate:send,sendWhatsAppReminderButtons:send},
    '@/lib/bot/handlers/reminder-optout':{isSuppressed:async()=>{if(cancelDuringConsent)await query('update reminders set sent=true where not sent');return consent}},
    '@/lib/security/cron-auth':{internalServiceAuthHeaders:()=>({Authorization:'Bearer fixture'}),
      // The real shared check, against this fixture's CRON_SECRET (15 Nov: the route no longer carries its own copy).
      isCronAuthorized:request=>(request.headers.get('authorization')||'').replace(/^Bearer\s+/i,'').trim()==='fixture'||new URL(request.url).searchParams.get('secret')==='fixture'}
  }
  const reminderEnv={CRON_SECRET:'fixture',TWILIO_REMINDER_CONTENT_SID:'fixture'}
  const handler=load('app/api/cron/reminders/route.ts',reminderMocks,reminderEnv)
  const req=()=>new Request('https://fixture.invalid/api/cron/reminders',{headers:{authorization:'Bearer fixture'}})
  await query('delete from reminders');r=await add()
  const replies=await Promise.all([handler.GET(req()),handler.GET(req())]);assert.equal(sends,1)
  assert.equal((await row(r.id)).delivery_state,'provider_accepted')
  assert.equal(states.isVerifiedDelivery((await row(r.id)).delivery_state),false)
  for(const reply of replies)assert.equal(reply.status,200)
  await query('delete from reminders');r=await add();sends=0;outcome='unknown'
  assert.equal((await handler.GET(req())).status,503);await handler.GET(req());assert.equal(sends,1)
  assert.equal((await row(r.id)).delivery_state,'outcome_unknown')
  await query('delete from reminders');r=await add();sends=0;outcome='missing_receipt'
  assert.equal((await handler.GET(req())).status,503);await handler.GET(req());assert.equal(sends,1)
  assert.equal((await row(r.id)).delivery_state,'outcome_unknown','acceptance without a message ID stays unknown')
  await query('delete from reminders');r=await add();sends=0;outcome='ok';failFinish=true
  assert.equal((await handler.GET(req())).status,503);await handler.GET(req());assert.equal(sends,1,'DB failure after send never retries')
  assert.equal((await row(r.id)).delivery_state,'outcome_unknown')
  await query('delete from reminders');r=await add();sends=0;failFinish=false;cancelDuringConsent=true
  await handler.GET(req());assert.equal(sends,0)
  await query('delete from reminders');r=await add();cancelDuringConsent=false;consent=true
  await handler.GET(req());assert.equal(sends,0);assert.equal((await row(r.id)).delivery_state,'suppressed')
  assert.equal((await handler.GET(new Request('https://fixture.invalid'))).status,401)
  const governedHandler=load('app/api/cron/reminders/route.ts',reminderMocks,{...reminderEnv,GOGO_HACHI_ENFORCEMENT:'1'})
  await query('delete from reminders');r=await add();outcome='ok';consent=false
  assert.equal((await governedHandler.GET(req())).status,200)
  assert.equal((await row(r.id)).delivery_state,'provider_accepted')
  assert.equal(sends,0);assert.equal(governedDispatches,1)
  await query('delete from reminders');r=await add();outcome='blocked'
  assert.equal((await governedHandler.GET(req())).status,503)
  assert.equal((await row(r.id)).delivery_state,'pending')
  assert.equal(sends,0);assert.equal(governedDispatches,1)
  await query('delete from reminders');r=await add();outcome='unknown'
  assert.equal((await governedHandler.GET(req())).status,503)
  await governedHandler.GET(req())
  assert.equal((await row(r.id)).delivery_state,'outcome_unknown')
  assert.equal(sends,0);assert.equal(governedDispatches,2)
  // Signed callback boundary: durable before ACK, matching before SID persistence,
  // chunk completeness and monotonic evidence under delayed/out-of-order events.
  const twilio=require('twilio')
  const callbackHelpers=load('lib/services/delivery-callback.ts',{'./reminder-delivery':{deliveryRpc:rpc}})
  let inboxFail=false,reconcileFail=false
  const callback=load('app/api/webhooks/twilio-status/route.ts',{
    twilio:{default:twilio},'@/lib/services/delivery-callback':callbackHelpers,
    '@/lib/services/reminder-delivery':{deliveryRpc:(name,args)=>{
      if(inboxFail&&name==='ingest_delivery_callback')throw Error('fixture inbox outage')
      if(reconcileFail&&name==='reconcile_delivery_receipt')throw Error('fixture processing outage')
      return rpc(name,args)
    }}
  },{TWILIO_AUTH_TOKEN:'fixture-token',TWILIO_STATUS_CALLBACK_URL:'https://fixture.invalid/callback'})
  const post=async(sid,status,token,chunk=1,chunks=1,bad=false)=>{
    const url=callbackHelpers.deliveryCallbackUrl('https://fixture.invalid/callback',token,chunk,chunks)
    const params={MessageSid:sid,MessageStatus:status}
    const signature=bad?'bad':twilio.getExpectedTwilioSignature('fixture-token',url,params)
    return callback.POST(new Request(url,{method:'POST',headers:{'x-twilio-signature':signature},body:new URLSearchParams(params)}))
  }
  await query('delete from reminders');r=await add();t=crypto.randomUUID();await claim(r,t);await begin(r,t)
  assert.equal((await post('SMfirst','delivered',t,1,2,true)).status,403)
  assert.equal((await query('select * from delivery_callback_inbox')).length,0)
  inboxFail=true;assert.equal((await post('SMfirst','delivered',t,1,2)).status,503);inboxFail=false
  reconcileFail=true;assert.equal((await post('SMfirst','delivered',t,1,2)).status,200);reconcileFail=false
  assert.equal((await query('select * from delivery_callback_inbox')).length,1)
  await rpc('reconcile_delivery_callbacks',{})
  assert.equal((await row(r.id)).delivery_state,'outcome_unknown','one delivered chunk does not verify two')
  assert.equal((await post('SMsecond','read',t,2,2)).status,200)
  assert.equal((await row(r.id)).delivery_state,'delivered')
  await post('SMfirst','read',t,1,2);assert.equal((await row(r.id)).delivery_state,'read')
  await post('SMfirst','queued',t,1,2);await post('SMsecond','failed',t,2,2)
  assert.equal((await row(r.id)).delivery_state,'read','late failures/acceptance cannot regress read')
  await rpc('finish_reminder_delivery',{p_id:r.id,p_token:t,p_state:'provider_accepted',p_sid:'SMsecond'})
  assert.equal((await row(r.id)).delivery_state,'read','late acceptance write cannot regress callback')
  const count=(await query('select * from delivery_callback_inbox')).length
  await post('SMfirst','read',t,1,2)
  assert.equal((await query('select * from delivery_callback_inbox')).length,count,'callback replay deduplicated')
  await post('SMearly','delivered')
  await rpc('reconcile_delivery_callbacks',{})
  r=await add();await query("update reminders set twilio_sid='SMearly',sent=true,delivery_state='provider_accepted' where id=$1",[r.id])
  await query("update delivery_callback_inbox set retry_at=now() where provider_sid='SMearly'")
  await rpc('reconcile_delivery_callbacks',{})
  assert.equal((await row(r.id)).delivery_state,'delivered','unmatched early legacy callback survives until SID write')
  await assert.rejects(rpc('record_delivery_receipt',{p_sid:'fake',p_status:'delivered',p_verified:false}),/acceptance_cannot/)
  r=await add();t=crypto.randomUUID();await claim(r,t);await begin(r,t)
  await rpc('finish_reminder_delivery',{p_id:r.id,p_token:t,p_state:'provider_accepted',p_sid:'SMold-snooze'})
  await query("update reminders set sent=false,remind_at=now()+interval '10 minutes' where id=$1",[r.id])
  assert.equal((await row(r.id)).delivery_state,'pending','legacy snooze re-arms a consumed reminder')
  assert.equal((await row(r.id)).twilio_sid,null)
  await post('SMold-snooze','delivered',t)
  assert.equal((await row(r.id)).delivery_state,'pending','old callback cannot complete rescheduled occurrence')
  // Shared notification protocol is exercised with actual PostgreSQL RPCs.
  const notifications=load('lib/services/notification-delivery.ts',{
    './reminder-delivery':{deliveryRpc:rpc},'./delivery-state':states,'@/lib/supabase-admin':{supabaseAdmin:adapter}
  })
  let notifySends=0
  const notify=(key,overrides={})=>notifications.deliverNotification({key,source:'briefing',owner:1,channel:'whatsapp',due:new Date().toISOString(),
    prepare:async()=>{},ready:async()=>true,send:async()=>{notifySends++;return 'SM-'+key},deadline:Date.now()+10000,...overrides})
  const notificationsRace=await Promise.all([notify('race'),notify('race')])
  assert.equal(notifySends,1);assert.ok(notificationsRace.includes('provider_accepted'))
  await notify('cancel',{ready:async()=>false});assert.equal(notifySends,1)
  await notify('timeout',{send:async()=>{notifySends++;throw Error('ambiguous')}})
  await notify('timeout');assert.equal(notifySends,2,'notification ambiguous outcome cannot retry')
  assert.equal(await notify('governed-no-dispatch',{send:async()=>{throw new states.GovernedWhatsAppBlocked('budget blocked')}}),'failed')
  const retryable = (await query("select state,send_started_at,claim_token,attempts from notification_deliveries where delivery_key='governed-no-dispatch'"))[0]
  assert.deepEqual(retryable,{state:'pending',send_started_at:null,claim_token:null,attempts:1})
  const failedLegacy=await notify('legacy-log-failure',{accepted:async()=>{throw Error('legacy persistence failed')}})
  assert.notEqual(failedLegacy,'provider_accepted');await notify('legacy-log-failure');assert.equal(notifySends,3)
  const job=(await query("select * from notification_deliveries where delivery_key='race'"))[0]
  await post('SM-race','delivered',job.claim_token)
  assert.equal((await query("select state from notification_deliveries where delivery_key='race'"))[0].state,'delivered')
  // Actual comparison migration + outbox: newer backoff/final rows cannot
  // crowd an older unsent result out of the worker's bounded due selection.
  const oldest=crypto.randomUUID(), rejected=crypto.randomUUID(), unknown=crypto.randomUUID()
  await query("insert into agent_runs(id,telegram_id,type,source,status,updated_at) values($1,'1','price_comparison','whatsapp','completed',now()-interval '2 days')",[oldest])
  for(let i=0;i<25;i++){
    const run=crypto.randomUUID(),key='price_comparison/'+run
    await query("insert into agent_runs(id,telegram_id,type,source,status) values($1,'1','price_comparison','whatsapp','completed')",[run])
    await query("insert into notification_deliveries(delivery_key,source,owner_id,channel,due_at,state,retry_at) values($1,'price_comparison',1,'whatsapp',now(),$2,now()+interval '1 hour')",[key,i%2?'pending':'failed'])
  }
  assert.deepEqual((await query('select * from due_price_comparison_deliveries(20)')).map(x=>x.id),[oldest])
  for(const run of [rejected,unknown])await query("insert into agent_runs(id,telegram_id,type,source,status) values($1,'1','price_comparison','whatsapp','paused')",[run])
  let comparisonSends=0
  const comparisonNotify=(id,send)=>notify('price_comparison/'+id,{source:'price_comparison',due:'2020-01-01',send})
  const rejection=async()=>{comparisonSends++;throw {status:401,code:20003}}
  assert.equal(await comparisonNotify(rejected,rejection),'failed')
  assert.equal((await query('select * from due_price_comparison_deliveries(20)')).some(x=>x.id===rejected),false,'backoff respected')
  for(let i=0;i<3;i++){
    await query("update notification_deliveries set retry_at=now()-interval '1 second' where delivery_key=$1",['price_comparison/'+rejected])
    assert.equal((await query('select * from due_price_comparison_deliveries(20)')).some(x=>x.id===rejected),true)
    assert.equal(await comparisonNotify(rejected,rejection),'failed')
  }
  assert.equal((await query('select state from notification_deliveries where delivery_key=$1',['price_comparison/'+rejected]))[0].state,'pending','comparison recovers beyond the old three-attempt limit')
  await query("update notification_deliveries set retry_at=now()-interval '1 second' where delivery_key=$1",['price_comparison/'+rejected])
  assert.equal(await comparisonNotify(rejected,async()=>{comparisonSends++;return 'SMcomparison-recovered'}),'provider_accepted')
  await comparisonNotify(rejected,rejection)
  assert.equal(comparisonSends,5,'an accepted comparison cannot be resent')
  assert.equal(await comparisonNotify(unknown,async()=>{throw Error('socket closed after send')}),'outcome_unknown')
  assert.equal((await query('select * from due_price_comparison_deliveries(20)')).some(x=>x.id===unknown),false,'unknown delivery is never blindly resent')
  // The extended window still has a hard bound; unrelated sources keep three attempts.
  for(const [key,source,attempts] of [['comparison-bound','price_comparison',71],['briefing-bound','briefing',2]]){
    const token=crypto.randomUUID()
    await rpc('claim_notification_delivery',{p_key:key,p_source:source,p_owner:1,p_channel:'whatsapp',p_due:'2020-01-01',p_token:token})
    await query('update notification_deliveries set attempts=$2 where delivery_key=$1',[key,attempts])
    assert.equal(await rpc('retry_notification_delivery',{p_key:key,p_token:token}),true)
    assert.equal((await query('select state from notification_deliveries where delivery_key=$1',[key]))[0].state,'failed')
  }
  const queueGrants=(await query("select has_function_privilege('anon','public.due_price_comparison_deliveries(integer)','execute') as anon,has_function_privilege('authenticated','public.due_price_comparison_deliveries(integer)','execute') as authenticated,has_function_privilege('service_role','public.due_price_comparison_deliveries(integer)','execute') as service"))[0]
  assert.deepEqual(queueGrants,{anon:false,authenticated:false,service:true})
  const webRun=crypto.randomUUID(),webDue='2026-10-07T09:12:01.158Z'
  await query("insert into agent_runs(id,telegram_id,type,source,status,updated_at) values($1,'-42','price_comparison','web','completed',$2)",[webRun,webDue])
  const webArgs={p_owner:'-42',p_run_id:webRun,p_content:'iPhone 17 Pro 256GB · Flipkart ₹1,34,900. Product page: https://www.flipkart.com/fixture/p/fixture'}
  assert.equal(await rpc('publish_web_comparison_result',{...webArgs,p_owner:'43'}),false,'wrong owner cannot publish')
  const parallelWeb=await Promise.all([rpc('publish_web_comparison_result',webArgs),rpc('publish_web_comparison_result',webArgs)])
  assert.equal(parallelWeb.filter(Boolean).length,1,'overlapping workers publish exactly once')
  const webHistory=await query('select telegram_id,role,content,created_at from conversations where telegram_id=-42')
  assert.equal(webHistory.length,1);assert.equal(webHistory[0].content,webArgs.p_content)
  assert.equal(webHistory[0].created_at.toISOString(),webDue,'backfilled results retain completion time')
  assert.equal((await query('select metadata_json from agent_runs where id=$1',[webRun]))[0].metadata_json.notified,true)
  for(const [source,status] of [['whatsapp','completed'],['web','queued'],['web','running']]){
    const unsafe=crypto.randomUUID()
    await query("insert into agent_runs(id,telegram_id,type,source,status) values($1,'-42','price_comparison',$2,$3)",[unsafe,source,status])
    assert.equal(await rpc('publish_web_comparison_result',{...webArgs,p_run_id:unsafe}),false)
  }
  const webGrant=(await query("select has_function_privilege('anon','public.publish_web_comparison_result(text,uuid,text)','execute') as anon,has_function_privilege('authenticated','public.publish_web_comparison_result(text,uuid,text)','execute') as authenticated,has_function_privilege('service_role','public.publish_web_comparison_result(text,uuid,text)','execute') as service"))[0]
  assert.deepEqual(webGrant,{anon:false,authenticated:false,service:true})
  // Actual briefing route paginates beyond the old 150-user cap, including negative
  // legacy IDs, catches up later today, and propagates final preferences into ready.
  let scanCursor=null,seen=[],disabled=false
  const users=Array.from({length:161},(_,i)=>({telegram_id:i<80?i-80:i-79,name:'Fixture',whatsapp_id:'+15555550100',briefing_enabled:true,briefing_time:'00:00'}))
  const briefingDb={from(table){let after=-Infinity,id=null,payload,write=false;const q={
    select:()=>q,or:()=>q,order:()=>q,limit:()=>q,gt:(k,v)=>{after=v;return q},eq:(k,v)=>{if(k==='telegram_id')id=v;return q},maybeSingle:()=>q,
    upsert:p=>{write=true;payload=p;return q},then(resolve,reject){
      if(table==='delivery_scan_cursors'){if(write)scanCursor=payload.cursor_value;return Promise.resolve({data:scanCursor===null?null:{cursor_value:scanCursor}}).then(resolve,reject)}
      if(table==='memories')return Promise.resolve({data:[]}).then(resolve,reject)
      const data=id!==null?{...users.find(u=>u.telegram_id===id),briefing_enabled:!disabled}:users.filter(u=>u.telegram_id>after).slice(0,50)
      return Promise.resolve({data}).then(resolve,reject)
    }};return q}}
  const briefing=load('app/api/cron/daily-briefings/route.ts',{
    '@/lib/services/delivery-monitoring':monitoring,
    '@/lib/security/cron-auth':{isCronAuthorized:()=>true},'@/lib/whatsapp':{},
    // 4 Nov: the scheduled briefing is quiet by default; this test exercises delivery with it switched on (GOGO_PROACTIVE=all).
    '@/lib/channels/proactive-policy':{mayVolunteer:()=>true},
    '@/lib/services/notification-delivery':{reconcileBriefingEmailReceipts:async()=>0,deliverNotification:async p=>{seen.push(p.owner);assert.equal(await p.ready(),!disabled);return 'skipped'}},
    '@/lib/bot/handlers/reminder-optout':{isSuppressed:async()=>false},'@/lib/supabase-admin':{supabaseAdmin:briefingDb},
    '@/lib/bot/handlers/morning-briefing':{},'@/lib/bot/handlers/throwback':{},'@/lib/email/resend':{},'@/lib/email/daily-brief':{},'@/lib/email/daily-brief-unsubscribe':{},'@/lib/email/retention':{pruneForwardedEmailInDb:async()=>({examined:0,deleted:0})}
  })
  assert.equal((await briefing.GET(req())).status,200);assert.equal(seen.length,161);assert.ok(seen.includes(-80))
  seen=[];disabled=true;await briefing.GET(req());assert.equal(seen.length,161)
  const mailKey='email-receipt',mailToken=crypto.randomUUID()
  await rpc('claim_notification_delivery',{p_key:mailKey,p_source:'briefing',p_owner:1,p_channel:'email',p_due:new Date().toISOString(),p_token:mailToken})
  await rpc('begin_notification_delivery',{p_key:mailKey,p_token:mailToken})
  await rpc('finish_notification_delivery',{p_key:mailKey,p_token:mailToken,p_state:'provider_accepted',p_provider_id:'resend:fixture-email'})
  let mailEvent='sent',mailId='fixture-email'
  const mailDb={from(){let update=false;const q={select:()=>q,eq:()=>q,order:()=>q,limit:()=>q,
    update:()=>{update=true;return q},then(resolve,reject){return Promise.resolve({data:update?null:[{delivery_key:mailKey,provider_id:'resend:fixture-email',claim_token:mailToken}]}).then(resolve,reject)}};return q}}
  const mailWorker=load('lib/services/notification-delivery.ts',{
    './reminder-delivery':{deliveryRpc:rpc},'./delivery-state':states,'@/lib/supabase-admin':{supabaseAdmin:mailDb},
    fetch:async()=>new Response(JSON.stringify({id:mailId,last_event:mailEvent}))
  })
  await mailWorker.reconcileBriefingEmailReceipts(Date.now()+10000)
  assert.equal((await query('select state from notification_deliveries where delivery_key=$1',[mailKey]))[0].state,'provider_accepted')
  mailEvent='delivered';mailId='wrong-id';assert.equal(await mailWorker.reconcileBriefingEmailReceipts(Date.now()+10000),1)
  assert.equal((await query('select state from notification_deliveries where delivery_key=$1',[mailKey]))[0].state,'provider_accepted')
  mailId='fixture-email';await mailWorker.reconcileBriefingEmailReceipts(Date.now()+10000)
  assert.equal((await query('select state from notification_deliveries where delivery_key=$1',[mailKey]))[0].state,'delivered')
  // Real follow-up route + actual SQL job protocol: independent failures and no
  // fired success on a failed source-table update; protected owner binding.
  let firedWriteFail=false,followupSends=0,followupReject=false,ownerChanged=false
  const fdb={from(table){let filters=[],patch=null,single=false;const q={select:()=>q,
    eq:(k,v)=>{filters.push([k,v]);return q},maybeSingle:()=>{single=true;return q},update:p=>{patch=p;return q},
    then(resolve,reject){return (async()=>{
      if(table==='users')return {data:{whatsapp_id:ownerChanged?'+15555559999':'+15555550100'}}
      if(firedWriteFail&&patch?.status==='fired')return {error:{message:'fixture DB failure'}}
      const vals=filters.map(f=>f[1]),where=filters.map((f,i)=>f[0]+'=$'+(i+1)).join(' and ')
      let rows
      if(patch){const keys=Object.keys(patch);rows=await query('update followups set '+keys.map((k,i)=>k+'=$'+(vals.length+i+1)).join(',')+' where '+where+' returning *',[...vals,...Object.values(patch)])}
      else rows=await query('select * from followups where '+where,vals)
      rows=JSON.parse(JSON.stringify(rows));return {data:single?rows[0]||null:rows}
    })().then(resolve,reject)}};return q}}
  const followups=load('app/api/followups/route.ts',{
    '@/lib/services/delivery-monitoring':monitoring,
    '@supabase/supabase-js':{createClient:()=>fdb},'@/lib/services/notification-delivery':notifications,
    '@/lib/services/reminder-delivery':{deliveryRpc:async(name,args)=>JSON.parse(JSON.stringify(await rpc(name,args)))},
    '@/lib/whatsapp':{sendWhatsAppReminderTemplate:async()=>{followupSends++;if(followupReject&&followupSends===1)throw {status:400};return {sid:'SMfollowup'+followupSends}}},
    '@/lib/bot/handlers/reminder-optout':{isSuppressed:async()=>false},'@/lib/security/cron-auth':{isCronAuthorized:()=>true},'@/lib/agent/session':{}
  },{TWILIO_REMINDER_CONTENT_SID:'fixture'})
  const addFollowup=async(owner=1)=>(await query("insert into followups(owner_id,whatsapp_id,contact_name,check_at) values($1,'+15555550100','Fixture',now()-interval '1 day') returning *",[owner]))[0]
  let f=await addFollowup();firedWriteFail=true
  let fr=await (await followups.GET(req())).json();assert.equal(fr.fired,0);assert.equal(fr.ok,false);assert.equal(followupSends,1)
  await followups.GET(req());assert.equal(followupSends,1,'failed fired update cannot resend accepted job')
  firedWriteFail=false;followupReject=true;followupSends=0;await addFollowup();await addFollowup()
  fr=await (await followups.GET(req())).json();assert.equal(fr.fired,1);assert.equal(followupSends,2,'later item still runs after known rejection')
  ownerChanged=true;followupReject=false;await addFollowup();await followups.GET(req());assert.equal(followupSends,2,'changed owner destination fails closed')
  await addFollowup(null);assert.equal((await rpc('due_followup_deliveries',{})).length,0,'ownerless legacy rows cannot send')
  let health=await rpc('delivery_health_report',{})
  assert.equal(health.scheduler.length,3)
  assert.ok(health.scheduler.every(b=>b.last_started),'all actual worker wrappers persist runs')
  assert.ok(health.scheduler.some(b=>b.failed_runs_24h>0),'DB/provider failures cannot report successful heartbeat')
  assert.ok(health.historical_unconfirmed>=0);assert.ok(health.new_outcome_unknown>=0)
  assert.equal(JSON.stringify(health).includes('+155555'),false,'metrics have no recipient PII')
  const oldKey='stale-briefing',oldToken=crypto.randomUUID()
  await rpc('claim_notification_delivery',{p_key:oldKey,p_source:'briefing',p_owner:1,p_channel:'email',p_due:'2020-01-01',p_token:oldToken})
  const beat=await rpc('start_delivery_worker',{p_source:'briefing'})
  assert.equal((await query('select state from notification_deliveries where delivery_key=$1',[oldKey]))[0].state,'cancelled')
  assert.equal(await rpc('finish_delivery_worker',{p_id:beat,p_ok:true,p_status:200}),true)
  assert.equal(await rpc('finish_delivery_worker',{p_id:beat,p_ok:false,p_status:503}),false,'completed beats immutable')
  let called=0
  const startFail=load('lib/services/delivery-monitoring.ts',{'./reminder-delivery':{deliveryRpc:async()=>{throw Error('DB down')}}})
  assert.equal((await startFail.withDeliveryHeartbeat('reminders',async()=>{called++;return new Response()})).status,503)
  assert.equal(called,0,'no provider work when heartbeat start fails')
  const finishFail=load('lib/services/delivery-monitoring.ts',{'./reminder-delivery':{deliveryRpc:async n=>{if(n.startsWith('finish'))throw Error('DB down');return 'fixture'}}})
  assert.equal((await finishFail.withDeliveryHeartbeat('reminders',async()=>new Response())).status,503)
  let adminAllowed=false,reportReads=0
  const adminRoute=load('app/api/admin/delivery/route.ts',{'@/lib/admin/auth':{requireAdminSession:async()=>adminAllowed?{ok:true}:{ok:false,status:403,reason:'not_admin'}},
    '@/lib/services/reminder-delivery':{deliveryRpc:async()=>{reportReads++;return health}}})
  assert.equal((await adminRoute.GET()).status,403);assert.equal(reportReads,0)
  adminAllowed=true;assert.equal((await adminRoute.GET()).headers.get('cache-control'),'no-store')
  let evidenceState='provider_accepted',evidenceOwner='1',evidenceError=false,learningRow
  const learningDb={from(table){if(table==='agent_activity')return {insert:async r=>{learningRow=r;return {}}}
    let owner;const q={select:()=>q,eq:(k,v)=>{if(k==='telegram_id'||k==='owner_id')owner=v;return q},maybeSingle:async()=>({data:owner===evidenceOwner?{state:evidenceState,delivery_state:evidenceState}:null,error:evidenceError})};return q}}
  const deliveryLearning=load('lib/agent/delivery-learning.ts',{'@/lib/supabase-admin':{supabaseAdmin:learningDb}})
  const learning=load('lib/agent/decision-learning.ts',{'./delivery-learning':deliveryLearning,'./execution-evidence':load('lib/agent/execution-evidence.ts',{}),'@/lib/supabase-admin':{supabaseAdmin:learningDb},
    './decision-evidence':{finiteConfidence:()=>1},'@/lib/bot/memory-redaction':{isSecretShapedMemory:()=>false,redactSecretShapedText:s=>s},'./brain-introspection':{}})
  const learn={actor:{legacyTelegramId:'1'},text:'fixture',domain:'reminders',handler:'reminder-delivery',outcome:'verified_success',verified:true}
  await learning.recordDecisionLearning(learn);assert.equal(learningRow.metadata_json.outcome,'unknown','boolean/SID/HTTP200 are not proof')
  for(const state of ['pending','claimed','provider_accepted','failed','outcome_unknown','delivered','read']){
    evidenceState=state;await learning.recordDecisionLearning({...learn,deliveryRef:{kind:'reminder',id:'fixture'}})
    assert.equal(learningRow.metadata_json.verified,['delivered','read'].includes(state))
  }
  evidenceOwner='2';await learning.recordDecisionLearning({...learn,deliveryRef:{kind:'notification',id:'fixture'}});assert.equal(learningRow.metadata_json.verified,false)
  evidenceOwner='1';evidenceError=true;await learning.recordDecisionLearning({...learn,deliveryRef:{kind:'notification',id:'fixture'}});assert.equal(learningRow.metadata_json.verified,false)
  await learning.recordDecisionLearning({...learn,handler:'reminder-update'});assert.equal(learningRow.metadata_json.verified,false,'canonical CRUD requires exact state, not a bare boolean')
   await learning.recordDecisionLearning({...learn,handler:'reminder-update',objectKind:'reminder',objectRef:'fixture',readEvidence:{verified:true,source:'canonical_reminders',kind:'canonical_state',objectKind:'reminder',objectRef:'fixture'}})
   assert.equal(learningRow.metadata_json.verified,true,'verified exact canonical DB state remains valid learning evidence')
  const before=(await query('select count(*) from delivery_worker_runs'))[0].count
  assert.equal((await handler.GET(new Request('https://fixture.invalid/'))).status,401)
  assert.equal((await query('select count(*) from delivery_worker_runs'))[0].count,before,'unauthorized calls create no heartbeat')
  // A final eligibility lookup can consume the remaining invocation budget.
  let clock=Date.now(),lateSends=0
  class Clock extends Date { static now(){return clock} }
  const timedNotifications=load('lib/services/notification-delivery.ts',{
    Clock,'./reminder-delivery':{deliveryRpc:rpc},'./delivery-state':states,'@/lib/supabase-admin':{supabaseAdmin:adapter}})
  const late=await timedNotifications.deliverNotification({key:'late-ready',source:'briefing',owner:1,channel:'whatsapp',due:new Date().toISOString(),
    deadline:clock+10,prepare:async()=>{},ready:async()=>{clock+=100;return true},send:async()=>{lateSends++;return 'SM-late'}})
  assert.equal(lateSends,0,'deadline crossed during final eligibility must not start a provider call')
  assert.equal(late,'deferred')
  // Preflight failures must eventually leave the hot queue without an external attempt.
  r=await add()
  for(let i=0;i<3;i++){
    t=crypto.randomUUID();await claim(r,t)
    await rpc('retry_reminder_delivery',{p_id:r.id,p_token:t,p_definite_rejection:false})
    await query("update reminders set retry_at=now()-interval '1 second' where id=$1",[r.id])
  }
  assert.equal((await row(r.id)).delivery_state,'failed','preflight retry exhaustion becomes a dead letter')
  const exhaustedKey='preflight-exhausted'
  for(let i=0;i<3;i++){
    assert.equal(await notify(exhaustedKey,{prepare:async()=>{throw Error('fixture content unavailable')}}),'failed')
    await query("update notification_deliveries set retry_at=now()-interval '1 second' where delivery_key=$1",[exhaustedKey])
  }
  assert.equal((await query('select state from notification_deliveries where delivery_key=$1',[exhaustedKey]))[0].state,'failed')
  assert.equal(await notify(exhaustedKey),'skipped','dead letter never re-enters send queue')
  const cancelled=await addFollowup(),ct=crypto.randomUUID(),ck='followup/'+cancelled.id
  await rpc('claim_notification_delivery',{p_key:ck,p_source:'followup',p_owner:1,p_channel:'whatsapp',p_due:cancelled.check_at,p_token:ct})
  await query("update followups set status='cancelled' where id=$1",[cancelled.id])
  assert.equal(await rpc('begin_notification_delivery',{p_key:ck,p_token:ct}),false,'cancellation during claim fences send intent')

  // Read-only aggregate metrics: active/expired claims, dead letters, all-chunk latency.
  await query("update reminders set sent_at=now()-interval '8 days' where sent_at is not null")
  await query("update notification_deliveries set accepted_at=now()-interval '8 days' where accepted_at is not null")
  const metricsBefore=await rpc('delivery_health_details',{})
  const activeMetric=await add(),expiredMetric=await add()
  await claim(activeMetric,crypto.randomUUID());await claim(expiredMetric,crypto.randomUUID())
  await query("update reminders set lease_until=now()-interval '1 minute' where id=$1",[expiredMetric.id])
  await query("insert into notification_deliveries(delivery_key,source,owner_id,channel,due_at,state,attempts) values('metric-dead','followup',1,'whatsapp',now(),'failed',3)")
  const latencyRow=await add(),latencyToken=crypto.randomUUID()
  await query("update reminders set sent=true,delivery_state='read',claim_token=$2,sent_at=now()-interval '60 seconds',send_started_at=now()-interval '70 seconds' where id=$1",[latencyRow.id,latencyToken])
  for(const [sid,chunk,seconds] of [['SM-metric-one',1,50],['SM-metric-two',2,30]]){
    await rpc('record_delivery_receipt',{p_sid:sid,p_status:'delivered',p_verified:true,p_token:latencyToken,p_chunk:chunk,p_chunks:2})
    await query("insert into delivery_callback_inbox(event_key,provider_sid,status,attempt_token,chunk,chunks,received_at) values($1,$1,'delivered',$2,$3,2,now()-make_interval(secs=>$4))",[sid,latencyToken,chunk,seconds])
    if(chunk===1)assert.equal((await rpc('delivery_health_details',{})).acceptance_to_delivery_observed.samples,0,'partial chunks cannot produce measured delivered latency')
  }
  await query("insert into delivery_callback_inbox(event_key,provider_sid,status,received_at) values('metric-late-read','SM-metric-one','read',now())")
  const earlyMetric=await add(),earlyMetricToken=crypto.randomUUID()
  await query("update reminders set sent=true,delivery_state='delivered',claim_token=$2,sent_at=now(),send_started_at=now()-interval '40 seconds' where id=$1",[earlyMetric.id,earlyMetricToken])
  await rpc('record_delivery_receipt',{p_sid:'SM-metric-early',p_status:'delivered',p_verified:true,p_token:earlyMetricToken,p_chunk:1,p_chunks:1})
  await query("insert into delivery_callback_inbox(event_key,provider_sid,status,received_at) values('metric-early','SM-metric-early','delivered',now()-interval '30 seconds')")
  const metrics=await rpc('delivery_health_report',{})
  const beforeClaims=metricsBefore.claims.find(x=>x.source==='reminders'),afterClaims=metrics.claims.find(x=>x.source==='reminders')
  assert.equal(afterClaims.active,beforeClaims.active+1);assert.equal(afterClaims.expired,beforeClaims.expired+1)
  assert.equal(metrics.claims.find(x=>x.source==='followup').dead_letters,metricsBefore.claims.find(x=>x.source==='followup').dead_letters+1)
  assert.equal(metrics.acceptance_to_delivery_observed.samples,metricsBefore.acceptance_to_delivery_observed.samples+1)
  assert.equal(metrics.acceptance_to_delivery_observed.excluded_early_receipts,1,'negative observed latency is excluded, not clamped into a fake zero')
  assert.ok(Math.abs(metrics.acceptance_to_delivery_observed.median_seconds-30)<1,'latency uses the last first-delivered chunk, not the later read callback')
  assert.equal(metrics.acceptance_to_delivery_observed.p95_seconds,metrics.acceptance_to_delivery_observed.median_seconds)
  assert.ok(metrics.state_counts.find(x=>x.source==='reminders').states.read>=1)
  assert.doesNotMatch(JSON.stringify(metrics),/SM-metric|metric-dead|155555|owner_id/)
  const grants=await query("select has_function_privilege('anon','public.delivery_health_details()','execute') as anon,has_function_privilege('authenticated','public.delivery_health_report()','execute') as authenticated,has_function_privilege('service_role','public.delivery_health_details()','execute') as service")
  assert.deepEqual(grants[0],{anon:false,authenticated:false,service:true})

  await db.close()
  console.log('Delivery reliability: SQL leases, recurrence rollback, stale fencing, concurrency, cancellation, consent, crash/DB failure, unknown no-retry passed')
}
main().catch(e=>{console.error(e);process.exitCode=1})


// Sunday briefing should not repeat today's reminders again under Week ahead.
const dailyBriefSource=fs.readFileSync('app/api/cron/daily-briefings/route.ts','utf8')
assert.match(dailyBriefSource,/function tomorrowIstStartIso/)
assert.match(dailyBriefSource,/week-ahead[\s\S]{0,200}starts tomorrow/i)
assert.match(dailyBriefSource,/\.gte\('remind_at', startIso\)/)
assert.match(dailyBriefSource,/\.lt\('remind_at', weekIso\)/)
console.log('Sunday week-ahead excludes items already shown in today briefing')
