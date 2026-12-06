// A food or grocery order with no provider named is recognised narrowly, and everything else is left alone.
import assert from 'node:assert/strict'
import { chooseProvider, classifyCommerceAsk, eventsSentence, groceryOrderSentence, tableSentence } from '../lib/commerce/provider-choice'

for (const text of ['order chicken biryani', 'Order a masala dosa from MTR', 'get me a pizza', 'I want to order butter chicken', "I'm craving momos", 'order something from Meghana Foods', 'please order veg biryani from Nagarjuna.'])
  assert.equal(classifyCommerceAsk(text), 'food', text)
for (const text of ['order milk and eggs', 'buy 2 litres of milk', 'add bread to my cart', 'get me some onions and tomatoes', 'I need atta', 'order maggi packets', 'add paneer to my cart'])
  assert.equal(classifyCommerceAsk(text), 'grocery', text)
// Left for the features that own them.
// 5 Dec production: mail, file and search asks with "from <name>" are never food orders.
for (const text of ['Find the latest email from Vercel and summarise it', 'get me the invoice from Amazon', 'find messages from Nithin', 'I want the document from Divya', 'get the file from Drive', 'find jobs from LinkedIn', 'get me something from the shop', 'find the address from my notes'])
  assert.equal(classifyCommerceAsk(text), null, text)
for (const text of ['remind me to order pizza at 8', 'book a table for dinner', 'how much is a pizza', 'compare biryani prices', 'order biryani on Swiggy', 'find Italian restaurants in Indiranagar on Swiggy Dineout',
  'get me a cab', 'add milk to my shopping list', 'what should I eat for dinner?', 'track my order', 'order status', 'cancel my order', 'find flights to Goa', 'buy a laptop', 'order', 'I need help', 'get milk prices on Zepto',
  'recipe for butter chicken', 'add a meeting tomorrow', 'order medicines', 'I want to book a hotel'])
  assert.equal(classifyCommerceAsk(text), null, text)
assert.equal(chooseProvider('food'), 'swiggy')
assert.equal(chooseProvider('grocery'), 'swiggy')
assert.equal(groceryOrderSentence('order milk and eggs'), 'order milk and eggs on Instamart')
assert.equal(groceryOrderSentence('add bread to my cart.'), 'order bread on Instamart')
assert.equal(groceryOrderSentence('get me some onions'), 'order onions on Instamart')
// Tables and events with no provider named.
assert.equal(tableSentence('book a table for 2 at Bologna Indiranagar tomorrow at 8 pm'), 'book a table for 2 at Bologna Indiranagar tomorrow at 8 pm on Dineout')
assert.equal(tableSentence('Is there a table at Toit in Indiranagar tonight?'), 'Is there a table at Toit in Indiranagar tonight on Dineout')
for (const text of ['book a table for dinner', 'remind me to book a table at Toit', 'book a table at Toit on Zomato', 'add table tennis to my calendar', 'table of contents', 'book a hotel in Goa'])
  assert.equal(tableSentence(text), null, text)
assert.equal(eventsSentence('any concerts in Bengaluru this weekend?'), 'find concerts in Bengaluru on Swiggy Scenes')
assert.equal(eventsSentence('Find live music near Indiranagar tonight'), 'find live music in Indiranagar on Swiggy Scenes')
assert.equal(eventsSentence('what are the stand-up comedy shows in Koramangala'), 'find stand-up comedy shows in Koramangala on Swiggy Scenes')
assert.equal(eventsSentence('show me parties in Bengaluru'), 'find parties in Bengaluru on Swiggy Scenes')
for (const text of ['what are my events tomorrow', 'add an event in Bengaluru on Friday', 'any meetings in the calendar today', 'buy tickets for concerts in Bengaluru', 'find events in my area', 'any concerts on Swiggy Scenes in Bengaluru', 'find hotels in Goa', 'what is the weather in Bengaluru'])
  assert.equal(eventsSentence(text), null, text)
// 5 Dec production: a dated hotel search was answered by Swiggy Food.
for (const text of ['Find hotels in Goa from 20 December to 22 December under 6000 per night', 'find flights from Bengaluru to Goa', 'get me trains from Mysuru', 'find me rooms from 5 Jan', 'order a cab from the airport'])
  assert.equal(classifyCommerceAsk(text), null, text)
console.log('Provider choice fixtures passed')

// 5 Dec production: "live music events" fell to a web answer.
{ const {eventsSentence} = await import('../lib/commerce/provider-choice'); assert.equal(eventsSentence('Find live music events in Bengaluru this weekend'), 'find live music events in Bengaluru on Swiggy Scenes') }

// 6 Dec production sweep: two phrasings that fell through to other routes.
assert.equal(classifyCommerceAsk('Show me biryani options near me'), 'food')
assert.equal(classifyCommerceAsk('show pizza places'), 'food')
for (const text of ['Show me my reminders', 'show me the latest news', 'Show me my unread emails', 'show me flights to Delhi', 'Show my grocery list', 'show me hotels in Goa'])
  assert.equal(classifyCommerceAsk(text), null, text)
assert.equal(tableSentence('Table for 2 at Toit Indiranagar tonight at 8pm'), 'Table for 2 at Toit Indiranagar tonight at 8pm on Dineout')
assert.equal(tableSentence('I need a table for four at Bologna Indiranagar on Friday'), null, 'the slot reader cannot parse this shape yet')
for (const text of ['Table for 2 please', 'table for the meeting room at the office', 'Table of contents for 2 chapters at the end'])
  assert.equal(tableSentence(text), null, text)
console.log('6 Dec routing additions passed')
// 6 Dec WhatsApp: "Show me biryani options near me" never reached classifyCommerceAsk; the route's entry gate
// listed order|buy|get|add|find only, so it went to web search. Both routes' gates now let "show" through.
{
  const {readFileSync} = await import('node:fs')
  for (const route of ['app/api/webhooks/whatsapp/route.ts', 'app/api/dashboard/chat/route.ts'])
    assert.match(readFileSync(route, 'utf8'), /\(\?:order\|buy\|get\|add\|find\|show\\s\+\(\?!\(\?:me\\s\+\)\?\(\?:my\|all\|the\|our\|your\)\\b\)\|i\\s\|i'\)\/i\.test\(/, route)
  // "Show my calendar", "Show my watches" and the like stay with their own features.
  const gate = /^(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+|pls\s+)?(?:(?:can|could|will)\s+you\s+)?(?:please\s+)?(?:order|buy|get|add|find|show\s+(?!(?:me\s+)?(?:my|all|the|our|your)\b)|i\s|i')/i
  assert.ok(gate.test('Show me biryani options near me'))
  assert.ok(gate.test('show pizza places'))
  for (const t of ['Show my Calendar today', 'Show my watches', 'Show all reminders', 'show the latest news', 'Show me all my Google Calendar events for 25 October 2026', 'show me my reminders']) assert.ok(!gate.test(t), t)
  console.log('Entry gates admit "show me <dish>"')
}
