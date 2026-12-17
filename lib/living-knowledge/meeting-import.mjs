export function parseReviewedMeeting(raw){
 if(typeof raw!=='string'||raw.length>64000)throw new Error('Meeting file too large')
 const obj=JSON.parse(raw)
 if(!obj||typeof obj!=='object'||Array.isArray(obj)||Object.keys(obj).sort().join(',')!=='localMeetingId,notes,reviewedByUser,schema,title')throw new Error('Invalid reviewed meeting package')
 if(obj.schema!=='8mynd.reviewed-meeting.v1'||obj.reviewedByUser!==true||typeof obj.localMeetingId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(obj.localMeetingId)||typeof obj.title!=='string'||!obj.title.trim()||obj.title.length>180||typeof obj.notes!=='string'||!obj.notes.trim()||obj.notes.length>16000)throw new Error('Invalid reviewed meeting package')
 return {id:obj.localMeetingId,title:obj.title,body:obj.notes,kind:'meeting'}
}
