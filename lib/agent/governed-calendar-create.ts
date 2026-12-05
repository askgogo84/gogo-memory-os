export const exactCalendarAccount = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i

export function parseCalendarCreation(text:string) {
  const match=/^create calendar event ([^|\r\n]{1,200})\s*\|\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z)\s*\|\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z)(?:\s*\|\s*([^|\r\n]{1,254}))?$/i.exec(text)
  if(!match||!match[1].trim()||/[\x00-\x1f\x7f]/.test(match[1]))return null
  const [startIso,endIso]=match.slice(2,4).map(input=>{
    const date=new Date(input.toUpperCase())
    return Number.isFinite(date.valueOf())&&date.toISOString().slice(0,16)+'Z'===input.toUpperCase()?date.toISOString():''
  })
  if(!startIso||!endIso||endIso<=startIso)return null
  const secondaryCalendar=match[4]?.trim().toLowerCase()
  if(match[4]&&!exactCalendarAccount.test(secondaryCalendar||''))return null
  return {title:match[1].trim(),startIso,endIso,...(secondaryCalendar?{secondaryCalendar}:{})}
}

export function calendarCreateWireBody(runId:string,draft:{eventId:string;title:string;startIso:string;endIso:string;timezone:string}){
  return {id:draft.eventId,summary:draft.title,start:{dateTime:draft.startIso,timeZone:draft.timezone},
    end:{dateTime:draft.endIso,timeZone:draft.timezone},extendedProperties:{private:{askgogo_run_id:runId,askgogo_source:'calendar_update'}}}
}

export function calendarCreateReadbackMatches(value:any,expected:ReturnType<typeof calendarCreateWireBody>){
  const props=value?.extendedProperties?.private
  return value?.id===expected.id&&value.status==='confirmed'&&value.summary===expected.summary&&value.organizer?.self===true&&
    !value.attendeesOmitted&&(value.attendees===undefined||Array.isArray(value.attendees)&&value.attendees.length===0)&&
    !value.recurringEventId&&(!value.recurrence||Array.isArray(value.recurrence)&&value.recurrence.length===0)&&
    Date.parse(value.start?.dateTime)===Date.parse(expected.start.dateTime)&&Date.parse(value.end?.dateTime)===Date.parse(expected.end.dateTime)&&
    Object.entries(expected.extendedProperties.private).every(([key,field])=>props?.[key]===field)
}
