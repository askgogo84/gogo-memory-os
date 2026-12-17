// Swiggy Food order from chat: live cart → PLACE ORDER → one place_food_order (UPI) → payment link → PAID → confirmed.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const {parseFoodOrderReply, tryFoodOrder, FOOD_ORDER_CONFIRM_NOTE, FOOD_ORDER_PAID_NOTE} = await import('../lib/commerce/food-order')
const {tryInstamartOrder} = await import('../lib/commerce/instamart-order')

assert.deepEqual(parseFoodOrderReply('Place my food order'), {kind: 'start', named: true})
assert.deepEqual(parseFoodOrderReply('place my Swiggy order'), {kind: 'start', named: true})
assert.deepEqual(parseFoodOrderReply('order it'), {kind: 'start', named: false})
assert.deepEqual(parseFoodOrderReply('PLACE ORDER'), {kind: 'confirm'}); assert.deepEqual(parseFoodOrderReply('paid'), {kind: 'paid'})
for (const no of ['order masala dosa', 'place my Instamart order', 'yes', 'I paid Divya back']) assert.equal(parseFoodOrderReply(no), null, no)

const T0 = Date.parse('2026-12-05T08:00:00Z')
function world(over: {cart?: any; pay?: any; place?: any; status?: any; confirm?: any} = {}) {
  const cart = () => over.cart ?? {restaurant: {id: 'r1', name: 'Priyadarshini Grand'}, items: [{menu_item_id: 'm1', name: 'Idly (2 Pcs) Vada (1 Pc)', quantity: 1}, {menu_item_id: 'm2', name: 'Vada (1 Pc)', quantity: 2}], pricing: {to_pay: 260, item_total: 210}}
  const state = {said: '', run: null as any, version: 0, clock: T0, calls: [] as string[], cartNow: cart}
  const client = {
    readTool: async (tool: string, args: any) => { state.calls.push(tool)
      if (tool === 'get_addresses') return {addresses: [{id: 'a-home', addressLine: '12 Example Road, Rajajinagar', addressTag: 'Home', addressCategory: 'home'}], pagination: {hasMore: false}}
      if (tool === 'get_food_cart') { assert.equal(args.addressId, 'a-home'); return state.cartNow() }
      throw new Error('unexpected ' + tool) },
    readFoodPaymentOptions: async (addressId: string) => { assert.equal(addressId, 'a-home'); return over.pay ?? {placeOrderToolName: 'place_food_order', agenticPaymentEligible: true, allMethods: [{id: 'gpay://upi/', kind: 'intent', enabled: true}]} },
    placeFoodOrder: async (args: any) => { state.calls.push('place:' + JSON.stringify(args)); if (over.place instanceof Error) throw over.place
      return over.place ?? {refused: false, data: {orderId: 'FD-9001', paasId: 'paas-4', transactionId: 't-1', cartId: 'fc-1', lat: 12.99, lng: 77.55, addressId: 'a-home', bridgeUrl: 'https://www.swiggy.com/pay/bridge/xyz', status: 'PENDING_PAYMENT'}} },
    checkPaymentStatus: async (args: any) => { state.calls.push('status:' + JSON.stringify(args)); return over.status ?? {refused: false, data: {paasId: 'paas-4', status: 'SUCCESS', terminal: true, isTerminalSuccess: true, isTerminalFailure: false}} },
    confirmPaidOrder: async (args: any) => { state.calls.push('confirm:' + JSON.stringify(args)); return over.confirm ?? {refused: false, data: {orderId: 'FD-9001', result: 'success', orderStatus: 'CONFIRMED'}} },
  }
  const deps = {
    now: () => state.clock, limit: async () => ({ok: true as const}), enabled: () => true, token: async () => ({accessToken: 'fixture'}), client: () => client as any, lastAssistant: async () => state.said,
    latest: async () => state.run && state.run.status === 'paused' ? {id: 'run-1', updatedAt: 'v' + state.version, offer: state.run.offer} : null,
    create: async (_o: string, offer: any) => { state.run = {status: 'paused', offer}; return 'run-1' },
    move: async (_o: string, held: any, offer: any, status: string) => { if (held.updatedAt !== 'v' + state.version) return false; state.version++; held.updatedAt = 'v' + state.version; state.run = {status, offer}; return true },
  }
  const say = async (text: string) => { const r = await tryFoodOrder({telegramId: 7, text}, deps as any); if (r) state.said = r.text; return r }
  return {state, deps, say}
}
// The whole journey.
{
  const {state, say} = world()
  const summary = await say('Place my food order')
  assert.match(summary!.text, /Ready to order — nothing is ordered yet\nPowered by Swiggy\nSwiggy Food, delivering to your Home address\nPriyadarshini Grand\n• 1 × Idly \(2 Pcs\) Vada \(1 Pc\)\n• 2 × Vada \(1 Pc\)\nTo pay, as Swiggy shows it now: ₹260/)
  assert.ok(summary!.text.includes(FOOD_ORDER_CONFIRM_NOTE)); assert.ok(!state.calls.some(c => c.startsWith('place:')))
  // The Instamart flow does not take a food summary's PLACE ORDER.
  assert.equal(await tryInstamartOrder({telegramId: 7, text: 'PLACE ORDER'}, {now: () => T0, enabled: () => true, lastAssistant: async () => summary!.text, latest: async () => ({id: 'g', updatedAt: 'v', offer: {stage: 'confirm', offeredAt: new Date(T0).toISOString()} as any})} as any), null)
  const pay = await say('PLACE ORDER')
  assert.equal(pay!.mutated, true); assert.match(pay!.text, /Order created — waiting for your payment of ₹260[\s\S]*Swiggy order ID: FD-9001/); assert.ok(pay!.text.includes(FOOD_ORDER_PAID_NOTE))
  assert.ok(pay!.text.trimEnd().endsWith('https://www.swiggy.com/pay/bridge/xyz'), 'the payment link is the last line')
  assert.ok(!/Order placed/.test(pay!.text), 'a pending payment is never called an order')
  assert.deepEqual(state.calls.filter(c => c.startsWith('place:')), ['place:{"addressId":"a-home","intentApp":"gpay://upi/"}'])
  assert.equal(await say('PLACE ORDER'), null); assert.equal(state.calls.filter(c => c.startsWith('place:')).length, 1)
  const done = await say('paid')
  assert.match(done!.text, /Order placed ✅\nPowered by Swiggy\nPriyadarshini Grand[\s\S]*Paid: ₹260\nSwiggy order ID: FD-9001\nStatus, as Swiggy reports it: CONFIRMED/)
  assert.ok(state.calls.includes('status:{"paasId":"paas-4","orderId":"FD-9001","cartId":"fc-1","addressId":"a-home","lat":12.99,"lng":77.55}'), 'Food echoes its cart, address and coordinates')
  assert.ok(state.calls.some(c => c.startsWith('confirm:') && c.includes('"cartId":"fc-1"')))
}
// Cart changed, empty cart, bare "order it" only after a food cart message.
{
  const a = world(); await a.say('place my Swiggy order'); const before = a.state.cartNow(); a.state.cartNow = () => ({...before, pricing: {to_pay: 300}})
  assert.match((await a.say('PLACE ORDER'))!.text, /Your cart changed[\s\S]*nothing was ordered/); assert.ok(!a.state.calls.some(c => c.startsWith('place:')))
  const b = world({cart: {addressId: 'a-home'}}); assert.match((await b.say('place my food order'))!.text, /food cart is empty[\s\S]*Nothing was ordered/)
  const c = world(); assert.equal(await c.say('order it'), null)
  c.state.said = 'Your Swiggy cart — Priyadarshini Grand\n• 1 × Vada'; assert.match((await c.say('order it'))!.text, /Ready to order/)
  const d = world(); d.state.said = 'Food cart — X\n• 1 × Vada\n\nInstamart cart — delivering to Home\n• 1 × Milk'; assert.equal(await d.say('place the order'), null, 'both carts shown: not guessed')
}
// Unclear answers, failed payment, no UPI.
{
  for (const place of [{refused: true, data: null}, {refused: false, data: {orderId: 'FD-1', paasId: 'p', status: 'PENDING_PAYMENT', bridgeUrl: 'https://evil.example/x'}}, new Error('timeout')]) {
    const w = world({place}); await w.say('place my food order'); const r = await w.say('PLACE ORDER')
    assert.equal(r!.status, 'outcome_unknown'); assert.match(r!.text, /I have not retried/); assert.ok(!/evil\.example|Pay with UPI here/.test(r!.text)); assert.equal(w.state.calls.filter(c => c.startsWith('place:')).length, 1)
  }
  const f = world({status: {refused: false, data: {paasId: 'paas-4', status: 'FAILED', terminal: true, isTerminalSuccess: false, isTerminalFailure: true}}})
  await f.say('place my food order'); await f.say('PLACE ORDER'); const fr = await f.say('paid')
  assert.match(fr!.text, /payment did not go through, so the order was not placed/); assert.ok(!f.state.calls.some(c => c.startsWith('confirm:')))
  const n = world({pay: {placeOrderToolName: 'place_food_order', allMethods: []}}); await n.say('place my food order')
  assert.match((await n.say('PLACE ORDER'))!.text, /not offering UPI[\s\S]*nothing was ordered/); assert.ok(!n.state.calls.some(c => c.startsWith('place:')))
}
// Source guards.
const mcp = readFileSync('lib/commerce/mcp.ts', 'utf8')
const call = mcp.slice(mcp.indexOf('async placeFoodOrder'), mcp.indexOf('private echo'))
assert.ok(call.includes("paymentMethod: 'UPI'") && !/SwiggyPay|'Cash'|noteToRestaurant/.test(call), 'UPI only')
assert.ok(!/place_food_order|confirm_order|update_food_cart/.test(mcp.split('\n').find(l => /^\s*food: \[/.test(l)) || ''), 'order tools are not on the generic list')
for (const file of ['lib/commerce/swiggy-food-chat.ts', 'lib/commerce/swiggy-food-cart.ts', 'lib/commerce/swiggy-cart-view.ts', 'app/api/dashboard/chat/route.ts', 'app/api/webhooks/whatsapp/route.ts']) assert.ok(!/placeFoodOrder\(/.test(readFileSync(file, 'utf8')), file + ' cannot place an order')
console.log('Food order checks passed')
