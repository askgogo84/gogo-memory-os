// "What is in my Swiggy cart?" is read from Swiggy, read-only, and reported as returned.
import assert from 'node:assert/strict'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const {parseCartView, trySwiggyCartView} = await import('../lib/commerce/swiggy-cart-view')
const {nightlyCapInr} = await import('../lib/integrations/liteapi-hotels')

assert.equal(parseCartView('What is in my Swiggy food cart'), 'food')
assert.equal(parseCartView("what's in my Instamart cart?"), 'grocery')
assert.equal(parseCartView('show my grocery cart'), 'grocery')
assert.equal(parseCartView('Show me my cart'), 'both')
assert.equal(parseCartView('check my swiggy cart please'), 'both')
assert.equal(parseCartView('what is in my cart on instamart'), 'grocery')
for (const no of ['add milk to my cart', 'clear my cart', 'what is in my calendar', 'order what is in my cart', 'show my cart abandonment report for November', 'what is a shopping cart']) assert.equal(parseCartView(no), null, no)

const calls: string[] = []
const client = (server: 'food' | 'grocery') => ({readTool: async (tool: string, args: any) => {
  calls.push(server + ':' + tool)
  if (tool === 'get_addresses') return {addresses: [{id: 'a-home', addressLine: '12 Example Road, Rajajinagar', addressTag: 'Home', addressCategory: 'home'}, {id: 'a-work', addressLine: '9 Sample Street', addressTag: 'Work', addressCategory: 'work'}], pagination: {hasMore: false}}
  if (tool === 'get_food_cart') { assert.equal(args.addressId, 'a-home'); return {restaurant: {id: 'r1', name: 'Example Kitchen'}, items: [{menu_item_id: 'm1', name: 'Idly (2 Pcs)', quantity: 1}, {menu_item_id: 'm2', name: 'Vada (1 Pc)', quantity: 2}], pricing: {to_pay: 214, item_total: 180}} }
  if (tool === 'get_cart') return {cartId: 'c1', items: [{spinId: 's1', skuId: 'k1', quantity: 1, itemName: 'Toned Milk 500 ml', isInStockAndAvailable: true}, {spinId: 's2', skuId: 'k2', quantity: 2, name: 'Brown Bread', isInStockAndAvailable: false}], billBreakdown: {toPay: {value: '₹579'}}, selectedAddressDetails: {annotation: 'Home'}}
  throw new Error('unexpected tool ' + tool)
}})
const deps = {enabled: () => true, token: async () => ({accessToken: 'fixture'}), client: client as any}
const both = await trySwiggyCartView({telegramId: 7, text: 'show my cart'}, deps)
assert.equal(both!.handledBy, 'swiggy-cart-view'); assert.equal(both!.mutated, false)
assert.match(both!.text, /Food cart — Example Kitchen\n• 1 × Idly \(2 Pcs\)\n• 2 × Vada \(1 Pc\)/)
assert.match(both!.text, /To pay, as Swiggy shows it now: ₹214/)
assert.match(both!.text, /Instamart cart — delivering to Home\n• 1 × Toned Milk 500 ml\n• 2 × Brown Bread \(not available right now\)/)
assert.match(both!.text, /Nothing is ordered/)
assert.ok(both!.text.trimEnd().endsWith('https://www.swiggy.com/instamart'), 'the link is the last line')
assert.ok(calls.every(call => /:(?:get_addresses|get_food_cart|get_cart)$/.test(call)), 'only read tools are called')

const food = await trySwiggyCartView({telegramId: 7, text: 'What is in my Swiggy food cart'}, deps)
assert.ok(!/Instamart cart/.test(food!.text)); assert.match(food!.text, /Food tab → View Cart\.$/)
// Empty carts are said plainly; nothing is invented.
const empty = await trySwiggyCartView({telegramId: 7, text: 'show my cart'}, {...deps, client: ((server: string) => ({readTool: async (tool: string) => tool === 'get_addresses' ? {addresses: [{id: 'a1', addressLine: '12 Example Road', addressTag: 'Home'}], pagination: {hasMore: false}} : tool === 'get_food_cart' ? {addressId: 'a1'} : {cartAbsent: true, items: []}})) as any})
assert.match(empty!.text, /Food cart: empty\.[\s\S]*Instamart cart: empty\./); assert.ok(!/Review and pay/.test(empty!.text))
// One side failing does not hide the other, and is said honestly.
const half = await trySwiggyCartView({telegramId: 7, text: 'show my cart'}, {...deps, client: ((server: string) => server === 'food' ? {readTool: async () => { throw new Error('down') }} : client('grocery')) as any})
assert.match(half!.text, /Food cart: I could not read it from Swiggy just now\.[\s\S]*Toned Milk/)
// Not connected, disabled, or not a cart question.
assert.match((await trySwiggyCartView({telegramId: 7, text: 'show my cart'}, {...deps, token: async () => null}))!.text, /Connect your Swiggy account/)
assert.equal(await trySwiggyCartView({telegramId: 7, text: 'show my cart'}, {...deps, enabled: () => false}), null)
assert.equal(await trySwiggyCartView({telegramId: 7, text: 'add milk to my cart'}, deps), null)

// 5 Dec production: a cap without a rupee sign.
assert.equal(nightlyCapInr('Find hotels in Goa from 20 December to 22 December under 6000 per night'), 6000)
assert.equal(nightlyCapInr('hotels in Goa under ₹6,000 a night'), 6000)
assert.equal(nightlyCapInr('up to 7500 rupees per night'), 7500)
assert.equal(nightlyCapInr('hotels in Goa for 2 nights'), null)
assert.equal(nightlyCapInr('under 20 per night'), null)
console.log('Swiggy cart view and hotel cap checks passed')
