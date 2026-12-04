// Swiggy Food cart from chat: a pick is bound only to the list just offered, the cart is never cleared or rewritten
// without the person's say-so, and nothing here can place an order.
import assert from 'node:assert/strict'
import { ITEM_PICK_NOTE, REPLACE_NOTE, RESTAURANT_PICK_NOTE, describeFoodCart, itemOfferText, parseFoodPick, readFoodCartView, tryFoodCartPick, type FoodOffer } from '../lib/commerce/swiggy-food-cart'

for (const [text, want] of [['1', 1], ['2.', 2], ['the first one', 1], ['option 3', 3], ['add 2', 2], ['5th', 5], ['REPLACE', 'replace'], ['replace it', 'replace']] as const) assert.equal(parseFoodPick(text), want, text)
for (const text of ['6', '12', '560086', '1 biryani', 'yes', 'replace milk with curd', '2 pm', '']) assert.equal(parseFoodPick(text), null, text)

// Cart reply shapes: bare fields, the documented envelope, and an empty cart.
assert.deepEqual(readFoodCartView({restaurant: {id: 'r1', name: 'Meghana Foods'}, items: [{menu_item_id: 'm1', name: 'Chicken Biryani', quantity: 1}], pricing: {item_total: 349, to_pay: 402.5}}),
  {restaurant: {id: 'r1', name: 'Meghana Foods'}, items: [{id: 'm1', name: 'Chicken Biryani', quantity: 1, customised: false}], toPay: 402.5, itemTotal: 349})
assert.equal(readFoodCartView({data: {data: {items: [{menu_item_id: 7, name: 'Dosa', quantity: 2, addons: [{id: 'a'}]}]}, addressId: 'a1'}})!.items[0].customised, true)
assert.deepEqual(readFoodCartView({result: 'Cart is empty', item_count: 0})!.items, [])
assert.equal(readFoodCartView({message: 'hello'}), null)
// 4 Dec production: an empty cart is just the echoed address, or wording that says so.
assert.deepEqual(readFoodCartView({addressId: 'addr1'})!.items, [])
assert.deepEqual(readFoodCartView({data: {addressId: 'addr1'}})!.items, [])
assert.deepEqual(readFoodCartView({message: 'Your cart is empty'})!.items, [])
assert.equal(readFoodCartView({items: [{name: 'no id', quantity: 1}]}), null)
assert.match(describeFoodCart({restaurant: {id: 'r1', name: null}, items: [{id: 'm1', name: 'Chicken Biryani', quantity: 2, customised: false}], toPay: 402.5, itemTotal: 349}, 'Meghana Foods'), /Meghana Foods\n• 2 × Chicken Biryani\nTo pay, as Swiggy shows it now: ₹402\.5/)

const NOW = Date.parse('2026-12-04T06:00:00Z')
const address = {id: 'addr1', label: 'Home'}
const restaurant = {id: 'r1', name: 'Meghana Foods'}
const itemsOffer: FoodOffer = {stage: 'items', offeredAt: new Date(NOW - 60_000).toISOString(), address, dish: 'biryani', vegetarian: false, restaurant,
  items: [{id: 'm1', name: 'Chicken Biryani', needsCustomization: false}, {id: 'm2', name: 'Mutton Biryani', needsCustomization: true}]}
function harness(offer: FoodOffer, cartBefore: any, opts: {lastAssistant?: string; afterWrite?: (written: any) => any} = {}) {
  const calls: string[] = [], writes: any[] = [], saved: Array<FoodOffer | null> = []
  let cart = cartBefore
  const deps = {
    enabled: () => true, token: async () => ({accessToken: 't'}), now: () => NOW,
    latest: async () => ({id: 'run1', offer, lastAssistant: opts.lastAssistant ?? itemOfferText('Meghana Foods', 'delivering to your Home address', offer.items || [])}),
    save: async (_owner: string, _id: string | null, next: FoodOffer | null) => { saved.push(next); return 'run1' },
    client: () => ({
      readTool: async (name: string, args: any) => {
        calls.push(name)
        if (name === 'get_food_cart') return cart
        if (name === 'search_menu') return {items: [{menu_item_id: 'm1', name: 'Chicken Biryani', restaurant_id: args.restaurantIdOfAddedItem, inStock: 1, hasVariants: false, hasAddons: false}]}
        throw new Error('unexpected ' + name)
      },
      updateFoodCart: async (addressId: string, place: any, cartItems: any) => {
        calls.push('update_food_cart'); writes.push({addressId, place, cartItems})
        cart = opts.afterWrite ? opts.afterWrite(cartItems) : {restaurant: place, items: cartItems.map((row: any) => ({menu_item_id: row.menu_item_id, name: row.menu_item_id === 'm1' ? 'Chicken Biryani' : 'Raita', quantity: row.quantity})), pricing: {item_total: 349, to_pay: 402}}
      },
    }),
  }
  return {deps, calls, writes, saved, pick: (text: string) => tryFoodCartPick({telegramId: '-42', text}, deps as any)}
}

{ // Empty cart: the item is added, the cart is read back, and the reply carries the link and the no-order statement.
  const h = harness(itemsOffer, {result: 'empty', item_count: 0})
  const reply = await h.pick('1')
  assert.equal(reply!.status, 'completed'); assert.equal(reply!.mutated, true)
  assert.match(reply!.text, /Added Chicken Biryani to your Swiggy cart[\s\S]*1 × Chicken Biryani[\s\S]*₹402[\s\S]*place the order in Swiggy — in the Swiggy app, Food tab → View Cart\.[\s\S]*No order has been placed/)
  assert.doesNotMatch(reply!.text, /https?:\/\//, 'no link is sent until Swiggy confirms one that opens the app cart')
  assert.deepEqual(h.calls, ['get_food_cart', 'update_food_cart', 'get_food_cart'])
  assert.deepEqual(h.writes[0], {addressId: 'addr1', place: restaurant, cartItems: [{menu_item_id: 'm1', quantity: 1}]})
  assert.deepEqual(h.saved, [null], 'the offer is closed so the same "1" cannot add twice')
}
{ // Same restaurant already in the cart: existing items are kept and the quantity goes up by one.
  const h = harness(itemsOffer, {restaurant, items: [{menu_item_id: 'm1', name: 'Chicken Biryani', quantity: 1}, {menu_item_id: 'x9', name: 'Raita', quantity: 2}]})
  assert.equal((await h.pick('1'))!.status, 'completed')
  assert.deepEqual(h.writes[0].cartItems, [{menu_item_id: 'x9', quantity: 2}, {menu_item_id: 'm1', quantity: 2}])
}
{ // Another restaurant's cart is never cleared without REPLACE.
  const other = {restaurant: {id: 'r9', name: 'Truffles'}, items: [{menu_item_id: 'b1', name: 'Burger', quantity: 1}]}
  const h = harness(itemsOffer, other)
  const ask = await h.pick('1')
  assert.equal(ask!.status, 'paused'); assert.equal(ask!.mutated, false)
  assert.match(ask!.text, /already has 1 item from Truffles[\s\S]*Reply REPLACE to clear that cart and add Chicken Biryani/)
  assert.deepEqual(h.writes, [])
  assert.equal(h.saved[0]?.stage, 'replace'); assert.equal(h.saved[0]?.pending?.id, 'm1')
  const h2 = harness({...itemsOffer, stage: 'replace', pending: itemsOffer.items![0]}, other, {lastAssistant: ask!.text})
  assert.equal(await h2.pick('1').then(r => r!.status), 'paused', 'a number is not a REPLACE')
  assert.deepEqual(h2.writes, [])
  const done = await h2.pick('REPLACE')
  assert.equal(done!.status, 'completed')
  assert.deepEqual(h2.writes[0].cartItems, [{menu_item_id: 'm1', quantity: 1}])
}
{ // A cart with customised items is not rewritten; an item with choices is not added.
  const h = harness(itemsOffer, {restaurant, items: [{menu_item_id: 'x9', name: 'Thali', quantity: 1, addons: [{id: 'a1'}]}]})
  const reply = await h.pick('1')
  assert.equal(reply!.status, 'blocked'); assert.deepEqual(h.writes, [])
  const h2 = harness(itemsOffer, {item_count: 0})
  const choice = await h2.pick('2')
  assert.match(choice!.text, /Mutton Biryani has choices/); assert.deepEqual(h2.calls, [])
}
{ // The write went out but the cart cannot be confirmed: said plainly, and not retried.
  const h = harness(itemsOffer, {item_count: 0}, {afterWrite: () => ({item_count: 0, items: []})})
  const reply = await h.pick('1')
  assert.equal(reply!.status, 'outcome_unknown'); assert.match(reply!.text, /could not confirm your cart/)
  assert.equal(h.calls.filter(name => name === 'update_food_cart').length, 1)
}
{ // Binding: only the list Gogo offered last, only while fresh, only a pick.
  assert.equal(await harness(itemsOffer, {}, {lastAssistant: 'Reminder set.'}).pick('1'), null)
  assert.equal(await harness({...itemsOffer, offeredAt: new Date(NOW - 16 * 60_000).toISOString()}, {}).pick('1'), null)
  assert.equal(await harness(itemsOffer, {}).pick('order it'), null)
  assert.equal(await harness(itemsOffer, {}).pick('REPLACE'), null, 'REPLACE means nothing until it was asked for')
  assert.equal((await harness(itemsOffer, {}).pick('4'))!.status, 'paused')
}
{ // Restaurant stage: a pick shows that restaurant's items and keeps the new list.
  const offer: FoodOffer = {stage: 'restaurants', offeredAt: new Date(NOW - 1000).toISOString(), address, dish: 'biryani', vegetarian: false, restaurants: [restaurant, {id: 'r2', name: 'Nagarjuna'}]}
  const h = harness(offer, {}, {lastAssistant: 'x\n\nReply 1 or 2 ' + RESTAURANT_PICK_NOTE})
  const reply = await h.pick('1')
  assert.match(reply!.text, /Meghana Foods on Swiggy[\s\S]*1\. Chicken Biryani/); assert.ok(reply!.text.includes(ITEM_PICK_NOTE))
  assert.equal(h.saved[0]?.stage, 'items'); assert.deepEqual(h.writes, [])
}
assert.ok(REPLACE_NOTE.length > 10)
console.log('Swiggy food cart fixtures passed')
