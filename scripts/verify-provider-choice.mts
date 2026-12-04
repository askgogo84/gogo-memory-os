// A food or grocery order with no provider named is recognised narrowly, and everything else is left alone.
import assert from 'node:assert/strict'
import { chooseProvider, classifyCommerceAsk, groceryOrderSentence } from '../lib/commerce/provider-choice'

for (const text of ['order chicken biryani', 'Order a masala dosa from MTR', 'get me a pizza', 'I want to order butter chicken', "I'm craving momos", 'order something from Meghana Foods', 'please order veg biryani from Nagarjuna.'])
  assert.equal(classifyCommerceAsk(text), 'food', text)
for (const text of ['order milk and eggs', 'buy 2 litres of milk', 'add bread to my cart', 'get me some onions and tomatoes', 'I need atta', 'order maggi packets', 'add paneer to my cart'])
  assert.equal(classifyCommerceAsk(text), 'grocery', text)
// Left for the features that own them.
for (const text of ['remind me to order pizza at 8', 'book a table for dinner', 'how much is a pizza', 'compare biryani prices', 'order biryani on Swiggy', 'find Italian restaurants in Indiranagar on Swiggy Dineout',
  'get me a cab', 'add milk to my shopping list', 'what should I eat for dinner?', 'track my order', 'order status', 'cancel my order', 'find flights to Goa', 'buy a laptop', 'order', 'I need help', 'get milk prices on Zepto',
  'recipe for butter chicken', 'add a meeting tomorrow', 'order medicines', 'I want to book a hotel'])
  assert.equal(classifyCommerceAsk(text), null, text)
assert.equal(chooseProvider('food'), 'swiggy')
assert.equal(chooseProvider('grocery'), 'swiggy')
assert.equal(groceryOrderSentence('order milk and eggs'), 'order milk and eggs on Instamart')
assert.equal(groceryOrderSentence('add bread to my cart.'), 'order bread on Instamart')
assert.equal(groceryOrderSentence('get me some onions'), 'order onions on Instamart')
console.log('Provider choice fixtures passed')
