import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
const db=new PGlite()
try{
 await db.exec('create role anon; create role authenticated; create role service_role bypassrls; grant usage on schema public to anon,authenticated,service_role;')
 for(const f of ['20261208123000_askdivine_consultation_reservations_v1.sql','20261208143000_askdivine_otp_delivery_reservations_v1.sql'])await db.exec(readFileSync('supabase/migrations/'+f,'utf8'))
 const q=async(sql:string,args:any[]=[])=> (await db.query(sql,args)).rows[0] as Record<string,any>
 for(const name of ['askdivine_reserve_consultation_v1(text,uuid)','askdivine_reserve_otp_delivery_v1(text,text)']){
  const row=await q("select has_function_privilege('anon',$1,'execute') as anon, has_function_privilege('authenticated',$1,'execute') as authenticated, has_function_privilege('service_role',$1,'execute') as service",[name])
  assert.deepEqual(row,{anon:false,authenticated:false,service:true})
 }
 const nonce=(i:number)=>'10000000-0000-4000-8000-'+String(i).padStart(12,'0')
 const digest=(i:number)=>i.toString(16).padStart(64,'0')
 const consult=async(i:number,s:number)=>(await q('select public.askdivine_reserve_consultation_v1($1,$2) as ok',[digest(s),nonce(i)])).ok
 const deliver=async(id:string,s:number)=>(await q('select public.askdivine_reserve_otp_delivery_v1($1,$2) as ok',[id,digest(s)])).ok
 await db.exec('set role service_role')
 assert.equal(await consult(1,1),true);assert.equal(await consult(1,1),false)
 for(let i=2;i<=5;i++)assert.equal(await consult(i,1),true)
 assert.equal(await consult(6,1),false)
 for(let i=6;i<=40;i++)assert.equal(await consult(i,i),true)
 assert.equal(await consult(41,41),false)
 assert.equal(await deliver('fixture_1',1),true)
 assert.equal(await deliver('fixture_1',2),false)
 assert.equal(await deliver('fixture_2',1),false)
 await db.exec('reset role')
 // Move only synthetic local fixture timestamps to exercise the per-hour cap
 // independently of the resend cooldown.
 for(let i=2;i<=5;i++){
  await db.exec("update public.askdivine_otp_delivery_reservations_v1 set created_at=now()-interval '31 seconds'")
  await db.exec('set role service_role')
  assert.equal(await deliver('fixture_'+i,1),true)
  await db.exec('reset role')
 }
 await db.exec("update public.askdivine_otp_delivery_reservations_v1 set created_at=now()-interval '31 seconds'; set role service_role")
 assert.equal(await deliver('fixture_6',1),false)
 for(let i=6;i<=50;i++)assert.equal(await deliver('fixture_'+i,i),true)
 assert.equal(await deliver('fixture_51',51),false)
 await db.exec('reset role')
 assert.equal((await q('select count(*)::int as n from public.askdivine_otp_delivery_reservations_v1')).n,50)
 assert.equal((await q('select count(*)::int as n from public.askdivine_consultation_reservations_v1')).n,40)
 console.log('PASS: exact migration SQL, service-only RPC, replay denial, cooldown, per-number and global reservations')
}finally{await db.close()}
