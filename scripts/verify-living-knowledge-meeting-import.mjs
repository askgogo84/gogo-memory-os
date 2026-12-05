import assert from 'node:assert/strict'
import {parseReviewedMeeting} from '../lib/living-knowledge/meeting-import.mjs'
const input={schema:'8mynd.reviewed-meeting.v1',localMeetingId:'00000000-0000-4000-8000-000000000001',title:'Approved sync',notes:'Decision: use fixture',reviewedByUser:true}
const run=(data=input)=>parseReviewedMeeting(JSON.stringify(data))
assert.deepEqual(run(),{id:input.localMeetingId,title:input.title,body:input.notes,kind:'meeting'})
assert.throws(()=>run({...input,reviewedByUser:false}))
assert.throws(()=>run({...input,transcript:'Private'}))
assert.throws(()=>run({...input,localMeetingId:'bad'}))
assert.throws(()=>run({...input,notes:'x'.repeat(16001)}))
assert.throws(()=>run({...input,title:''}))
assert.throws(()=>parseReviewedMeeting('invalid JSON'))
console.log('reviewed meeting package: 7 assertions passed')
