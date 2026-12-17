import assert from 'node:assert/strict'
import { createHash,generateKeyPairSync,verify } from 'node:crypto'
import { relayPilot } from '../lib/security/askdivine-pilot.ts'
const {privateKey,publicKey}=generateKeyPairSync('ed25519')
const pilot='+12025550115',sender='+12025550116',other='+12025550117'
const sid='SM'+'3'.repeat(32),account='AC'+'a'.repeat(32)
process.env.TWILIO_ACCOUNT_SID=account
process.env.TWILIO_WHATSAPP_NUMBER=sender
process.env.ASKDIVINE_PILOT_RELAY=JSON.stringify({pilot,key:privateKey.export({format:'der',type:'pkcs8'}).toString('base64')})
delete process.env.ASKDIVINE_SHARED_STOP
const p={From:'whatsapp:'+other,To:'whatsapp:'+sender,AccountSid:account,MessageSid:sid,Body:'STOP ASKDIVINE'}
const events:string[]=[]
globalThis.fetch=async(_,opts)=>{
  const body=String(opts?.body)
  const signature=new Headers(opts?.headers).get('X-Pilot-Signature')
  assert(signature && verify(null,Buffer.from(body),publicKey,Buffer.from(signature,'base64')))
  assert(!body.includes(other) && !body.includes(sender) && !body.includes('ASKDIVINE'))
  events.push(body)
  return new Response(null,{status:200})
}
assert.equal(await relayPilot(p,'stop',true),'ignore')
assert.equal(await relayPilot({...p,From:'whatsapp:'+pilot},'stop',true),'ok')
assert.equal(JSON.parse(events[0]).purpose,'askdivine-pilot-v1')
process.env.ASKDIVINE_SHARED_STOP='true'
assert.equal(await relayPilot(p,'stop',false),'ignore')
assert.equal(await relayPilot({...p,AccountSid:'wrong'},'stop',true),'ignore')
assert.equal(await relayPilot({...p,Body:'hello'},'stop',true),'ignore')
assert.equal(await relayPilot({...p,From:p.To,To:p.From,MessageStatus:'read'},'status',true),'ignore')
for(const Body of ['STOP ASKDIVINE','stop','ನಿಲ್ಲಿಸಿ','நிறுத்து','बंद']){
  assert.equal(await relayPilot({...p,Body},'stop',true),'ok')
  const event=JSON.parse(events.at(-1)!)
  assert.equal(event.purpose,'askdivine-stop-v2')
  assert.equal(event.digest,createHash('sha256').update(sid+':'+other).digest('hex'))
}
assert.equal(events.length,6)
console.log('PASS signed STOP relay, opt-in gate, privacy and isolation, no network')
