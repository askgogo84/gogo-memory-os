// A stated end time or length sets the new event's duration; anything unclear keeps the 30-minute default.
import assert from 'node:assert/strict'
import { findConflictingEvents, quotedEventTitle, statedEventMinutes } from '../lib/bot/handlers/calendar-actions'

const at = (hour: number, minute = 0) => ({hour, minute})
// 3 Dec live test: this request created a 30-minute event.
assert.equal(statedEventMinutes('Create a calendar event titled "Cobalt Kite QA 3DEC" tomorrow from 6:00 am to 6:15 am on my calendar', at(6)), 15)
assert.equal(statedEventMinutes('add meeting tomorrow 4 to 5 pm', at(16)), 60)
assert.equal(statedEventMinutes('add meeting tomorrow 11:30 am - 1 pm', at(11, 30)), 90)
assert.equal(statedEventMinutes('add lunch tomorrow at 1 pm for 45 minutes', at(13)), 45)
assert.equal(statedEventMinutes('add workshop on Monday at 10 am for 2 hours', at(10)), 120)
assert.equal(statedEventMinutes('add call tomorrow at 4 pm for an hour', at(16)), 60)
assert.equal(statedEventMinutes('add meeting tomorrow at 4 pm', at(16)), 30)
assert.equal(statedEventMinutes('add trip 18 to 20 December at 9 am', at(9)), 30, 'a date range is not a time range')
assert.equal(statedEventMinutes('add meeting tomorrow 5 pm to 4 pm', at(17)), 30, 'an end before the start is ignored')
assert.equal(statedEventMinutes('add meeting tomorrow 3 to 4 pm at 9 am', at(9)), 30, 'a range that does not start at the event time is ignored')
assert.equal(statedEventMinutes('add meeting tomorrow at 4 pm for 2 minutes', at(16)), 30)
// 3 Dec live test: without quotes the whole sentence became the event title.
assert.equal(quotedEventTitle('Create a calendar event titled Cobalt Kite QA 4DEC tomorrow from 6:00 am to 6:15 am on my goverdhan.md@gmail.com calendar. No guests.'), 'Cobalt Kite QA 4DEC')
assert.equal(quotedEventTitle('add an event called Family dinner on 20 December at 7 pm'), 'Family dinner')
assert.equal(quotedEventTitle('Create a calendar event titled "Quoted name" tomorrow at 6 am'), 'Quoted name')
assert.equal(quotedEventTitle('add meeting tomorrow at 4 pm'), undefined)
// Conflicts: only events that really occupy the person's time in the window.
const slot = (start: string, end: string, extra: object = {}) => ({summary: 'Daily Connect-Standup Call', start: {dateTime: start}, end: {dateTime: end}, ...extra})
const clash = (events: object[]) => findConflictingEvents(events, '2026-12-05T06:00:00+05:30', '2026-12-05T06:15:00+05:30').length
assert.equal(clash([slot('2026-12-05T06:00:00+05:30', '2026-12-05T06:30:00+05:30')]), 1)
assert.equal(clash([slot('2026-12-05T06:15:00+05:30', '2026-12-05T06:45:00+05:30')]), 0, 'back-to-back is not a clash')
assert.equal(clash([slot('2026-12-05T06:00:00+05:30', '2026-12-05T06:30:00+05:30', {status: 'cancelled'})]), 0)
assert.equal(clash([slot('2026-12-05T06:00:00+05:30', '2026-12-05T06:30:00+05:30', {transparency: 'transparent'})]), 0)
assert.equal(clash([slot('2026-12-05T06:00:00+05:30', '2026-12-05T06:30:00+05:30', {attendees: [{self: true, responseStatus: 'declined'}]})]), 0)
assert.equal(clash([slot('2026-12-05T06:00:00+05:30', '2026-12-05T06:30:00+05:30', {attendees: [{email: 'nithin@example.com', responseStatus: 'declined'}, {self: true, responseStatus: 'accepted'}]})]), 1)
assert.equal(clash([{summary: 'Holiday', start: {date: '2026-12-05'}, end: {date: '2026-12-06'}}]), 0)
console.log('Calendar stated-duration fixtures passed')
