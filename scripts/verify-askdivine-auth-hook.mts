import assert from 'node:assert/strict'
import {createHmac} from 'node:crypto'
import {normalizeHookSecret,verifyHook,parseDelivery,phoneDigest,boundedHookBody,MAX_HOOK_BYTES} from '../lib/askdivine/auth-hook'
const key=Buffer.from('synthetic-only-hook-fixture-32-byte','utf8'),secret=normalizeHookSecret('v1,whsec_'+key.toString('base64'))!
const id='msg_fixture_1',ts='1796730000',now=Number(ts)*1000
const raw=JSON.stringify({user:{phone:'+15550100123',is_anonymous:false},sms:{otp:'123456'}})
const sign=(body:string,event=id,time=ts)=>'v1,'+createHmac('sha256',secret).update(event+'.'+time+'.'+body).digest('base64')
assert.deepEqual(secret,key);assert.equal(normalizeHookSecret('weak'),null)
assert(verifyHook(raw,id,ts,sign(raw),secret,now))
assert(!verifyHook(raw+' ',id,ts,sign(raw),secret,now))
assert(!verifyHook(raw,id+'x',ts,sign(raw),secret,now))
assert(!verifyHook(raw,id,ts,sign(raw),secret,now+121000))
assert(!verifyHook(raw,id,ts,'v1,AAAA',secret,now))
assert.deepEqual(parseDelivery(raw),{phone:'+15550100123',otp:'123456'})
for(const p of [{user:{phone:'x'},sms:{otp:'123456'}},{user:{phone:'+15550100123'},sms:{otp:'111'}},{user:{phone:'+15550100123',is_anonymous:true},sms:{otp:'123456'}}])assert.equal(parseDelivery(JSON.stringify(p)),null)
assert.match(phoneDigest(secret,'+15550100123'),/^[a-f0-9]{64}$/)
assert.equal(await boundedHookBody(new Request('https://example.invalid',{method:'POST',body:raw})),raw)
assert.equal(await boundedHookBody(new Request('https://example.invalid',{method:'POST',body:'x'.repeat(MAX_HOOK_BYTES+1)})),null)
console.log('PASS: signed Auth hook, timestamp and tamper rejection, strict OTP/phone parsing, bounded request')
