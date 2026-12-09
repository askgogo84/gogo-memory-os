import assert from 'node:assert/strict'
import { parseConsultation, verifyEnvelope, signEnvelope, readBoundedBody, CONSENT_VERSION, subjectDigest, MAX_BODY_BYTES } from '../lib/askdivine/consultation-boundary'
const secret='fixture-secret-not-production-32-plus-characters',subject='11111111-1111-4111-8111-111111111111',nonce='22222222-2222-4222-8222-222222222222',ts='1796730000',now=Number(ts)*1000
const input={subject,consent:true,consentVersion:CONSENT_VERSION,language:'en',question:'How is my career in 2027?',history:[],chartFacts:['Lagna: Tula']}
const raw=JSON.stringify(input),sig=signEnvelope(secret,raw,ts,nonce)
assert(parseConsultation(raw));assert(verifyEnvelope(secret,raw,ts,nonce,sig,now))
assert(!verifyEnvelope(secret,raw+' ',ts,nonce,sig,now));assert(!verifyEnvelope(secret,raw,ts,subject,sig,now))
assert(!verifyEnvelope(secret,raw,ts,nonce,sig,now+121000));assert(!verifyEnvelope('weak',raw,ts,nonce,sig,now))
assert(!verifyEnvelope(secret,raw,ts,nonce,'x'.repeat(64),now))
for(const patch of [{consent:false},{consentVersion:'old'},{subject:'wrong'},{question:'x'.repeat(601)},{language:'ru'},{history:[{role:'system',text:'x'}]},{chartFacts:['x'.repeat(181)]},{privateToken:'never'}])assert.equal(parseConsultation(JSON.stringify({...input,...patch})),null)
assert.equal(await readBoundedBody(new Request('https://example.invalid',{method:'POST',body:'x'.repeat(MAX_BODY_BYTES+1)})),null)
assert.equal(await readBoundedBody(new Request('https://example.invalid',{method:'POST',body:raw})),raw)
assert.notEqual(subjectDigest(secret,subject),subject)
console.log('PASS: signed envelope tamper/expiry, consent, body limits, strict input, pseudonymous subject')
