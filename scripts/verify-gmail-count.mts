// "How many unread emails do I have" is answered with Gmail's own counter, not a list.
import assert from 'node:assert/strict'
import { formatInboxCount } from '../lib/bot/handlers/gmail-read'

const unread = formatInboxCount({ messagesUnread: 1243, messagesTotal: 20511, threadsUnread: 1100 }, 'divya@example.com', true)!
assert.match(unread, /^📧 \*1,243 unread emails\* in the inbox of divya@example\.com \(1,100 conversations\)\./)
assert.doesNotMatch(unread, /in all/)
assert.match(unread, /Counted by Gmail just now/)
const all = formatInboxCount({ messagesUnread: 1, messagesTotal: 8, threadsUnread: 1 }, null, false)!
assert.match(all, /^📧 \*1 unread email\* in your inbox\.\n8 emails in the inbox in all\./)
const none = formatInboxCount({ messagesUnread: 0, messagesTotal: 3 }, null, true)!
assert.match(none, /\*0 unread emails\*/)
assert.doesNotMatch(none, /show my unread/)
// No counter from Gmail means no number at all.
assert.equal(formatInboxCount({}, null, true), null)
assert.equal(formatInboxCount({ messagesUnread: -1 }, null, true), null)

const ask = /\b(?:how many|number of|count (?:of )?(?:my |the )?)\b[^?.!]*\b(?:e-?mails?|mails?|inbox)\b/i
for (const text of ['How many unread emails do I have?', 'how many mails are unread', 'number of unread emails', 'count my unread emails', 'how many emails in my inbox']) assert.ok(ask.test(text), text)
for (const text of ['show my unread emails', 'summarise my inbox', 'any email from Nithin?', 'how many reminders do I have']) assert.ok(!ask.test(text), text)
console.log('Gmail count fixtures passed')
