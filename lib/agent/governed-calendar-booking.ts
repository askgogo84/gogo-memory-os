import type {BookingCalendarInput} from './booking-calendar-execution'

export function bookingCalendarWireBody(runId:string,eventId:string,input:BookingCalendarInput){
  const timeZone=input.timezone||'Asia/Kolkata'
  return {
    id:eventId,
    summary:input.title,
    ...(input.location?{location:input.location}:{}),
    start:{dateTime:input.startAt,timeZone},
    end:{dateTime:input.endAt,timeZone},
    extendedProperties:{private:{askgogo_run_id:runId,askgogo_life_event_id:input.lifeEventId,askgogo_source:'booking_event_calendar'}},
  }
}

export function bookingCalendarReadbackMatches(value:any,expected:ReturnType<typeof bookingCalendarWireBody>){
  const props=value?.extendedProperties?.private
  return value?.id===expected.id&&typeof value.status==='string'&&value.status==='confirmed'&&
    value.summary===expected.summary&&(value.location||'')===(expected.location||'')&&
    Date.parse(value.start?.dateTime)===Date.parse(expected.start.dateTime)&&
    Date.parse(value.end?.dateTime)===Date.parse(expected.end.dateTime)&&
    Object.entries(expected.extendedProperties.private).every(([key,field])=>props?.[key]===field)
}
