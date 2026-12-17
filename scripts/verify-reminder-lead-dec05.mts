// 5 Dec production: "add the event and remind me 2 days before" must resolve to one reminder instant.
import assert from 'node:assert/strict'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const {leadBeforeEvent, leadReminderMessage} = await import('../lib/agent/mission-tools')
const ask = "Add Divya's dinner on 20 December at 7 pm to my calendar and remind me 2 days before"
assert.deepEqual(leadBeforeEvent('Set reminder for 2 days before dinner', ask, '2026-12-05'), {date: '2026-12-18', time: '19:00', days: 2, event: '2026-12-20'})
// The planner may restate the reminder's own day; that is still one instant.
assert.deepEqual(leadBeforeEvent('Set a reminder on 18 December at 7 pm, 2 days before the dinner on 20 December', ask, '2026-12-05'), {date: '2026-12-18', time: '19:00', days: 2, event: '2026-12-20'})
assert.deepEqual(leadBeforeEvent('Remind me a week before', "Add Nithin's wedding on 12 January to my calendar and remind me a week before", '2026-12-05'), {date: '2027-01-05', time: '09:00', days: 7, event: '2027-01-12'})
assert.deepEqual(leadBeforeEvent('Remind me the day before', 'Add the review on 9 December at 10 am and remind me the day before', '2026-12-05'), {date: '2026-12-08', time: '10:00', days: 1, event: '2026-12-09'})
// Not a lead-time reminder, or not one clear event: left to the existing rules.
assert.equal(leadBeforeEvent('Set reminder at 6 pm', 'Remind me at 6 pm on 20 December', '2026-12-05'), null)
assert.equal(leadBeforeEvent('remind 2 days before', 'Trip from 20 December to 24 December, remind me 2 days before', '2026-12-05'), null, 'two event dates are ambiguous')
assert.equal(leadBeforeEvent('remind me 2 days before', 'Add dinner at 7 pm or 8 pm on 20 December and remind me 2 days before', '2026-12-05'), null, 'two times are ambiguous')
assert.equal(leadBeforeEvent('remind me 2 days before', 'Add the dinner and remind me 2 days before', '2026-12-05'), null, 'no event date')
assert.equal(leadReminderMessage(ask, {event: '2026-12-20'}), "prepare for Divya's dinner (Sun, 20 Dec)")
assert.equal(leadReminderMessage('remind me 2 days before the trip on 20 December', {event: '2026-12-20'}), null)
console.log('Reminder lead-time checks passed')
