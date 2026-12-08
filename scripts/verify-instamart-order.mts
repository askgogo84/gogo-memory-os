// Instamart order from chat: live cart → PLACE ORDER → one checkout (UPI) → payment link → PAID → confirmed with Swiggy.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const {parseOrderReply, tryInstamartOrder, upiChoice, ORDER_CONFIRM_NOTE, ORDER_PAID_NOTE, ORDER_CONFIRM_TTL_MS} = await import('../lib/commerce/instamart-order')

assert.deepEqual(parseOrderReply('Place my Instamart order'), {kind: 'start', named: true})
assert.deepEqual(parseOrderReply('checkout my grocery cart.'), {kind: 'start', named: true})
assert.deepEqual(parseOrderReply('place the order'), {kind: 'start', named: false})
assert.deepEqual(parseOrderReply('PLACE ORDER'), {kind: 'confirm'})
assert.deepEqual(parseOrderReply('paid'), {kind: 'paid'}); assert.deepEqual(parseOrderReply("I've paid"), {kind: 'paid'}); assert.deepEqual(parseOrderReply('payment done'), {kind: 'paid'})
for (const no of ['yes', 'ok', 'order milk', 'order masala dosa from Meghana', 'I paid Nithin 500 yesterday', 'place an order for 2 pizzas', 'do not place the order', 'paid the electricity bill']) assert.equal(parseOrderReply(no), null, no)

const T0 = Date.parse('2026-12-05T07:00:00Z')
function world(over: {cart?: any; pay?: any; checkout?: any; status?: any; confirm?: any} = {}) {
  const cart = () => over.cart ?? {cartId: 'cart-1', items: [{spinId: 's1', skuId: 'k1', quantity: 1, itemName: 'Nandini Toned Milk 500 ml', isInStockAndAvailable: true}, {spinId: 's2', skuId: 'k2', quantity: 2, itemName: 'Nandini Curd 400 g', isInStockAndAvailable: true}],
    billBreakdown: {toPay: {value: '₹261'}}, selectedAddressDetails: {id: 'a-home', annotation: 'Home'}}
  const state = {said: '', run: null as any, version: 0, clock: T0, calls: [] as string[], cartNow: cart}
  const client = {
    readTool: async (tool: string) => { state.calls.push(tool)
      if (tool === 'get_addresses') return {addresses: [{id: 'a-home', addressLine: '12 Example Road, Rajajinagar', addressTag: 'Home', addressCategory: 'home'}], pagination: {hasMore: false}}
      if (tool === 'get_cart') return state.cartNow()
      if (tool === 'get_payment_options') return over.pay ?? {placeOrderToolName: 'checkout', paymentAmount: '₹261', allMethods: [{id: 'upi-qr', kind: 'qr', enabled: true}, {id: 'gpay://upi/', kind: 'intent', enabled: true}]}
      throw new Error('unexpected ' + tool) },
    placeInstamartOrder: async (args: any) => { state.calls.push('checkout:' + JSON.stringify(args)); if (over.checkout instanceof Error) throw over.checkout
      return over.checkout ?? {refused: false, data: {orderId: 'IM-5521', paasId: 'paas-9', transactionId: 'txn-3', bridgeUrl: 'https://www.swiggy.com/pay/bridge/abc', status: 'PENDING_PAYMENT', paymentMethod: 'UPI'}} },
    checkPaymentStatus: async (args: any) => { state.calls.push('status:' + JSON.stringify(args)); return over.status ?? {refused: false, data: {paasId: 'paas-9', status: 'SUCCESS', terminal: true, isTerminalSuccess: true, isTerminalFailure: false}} },
    confirmPaidOrder: async (args: any) => { state.calls.push('confirm:' + JSON.stringify(args)); return over.confirm ?? {refused: false, data: {orderId: 'IM-5521', result: 'success', orderStatus: 'CONFIRMED'}} },
  }
  const deps = {
    now: () => state.clock, limit: async () => ({ok: true as const}), enabled: () => true, token: async () => ({accessToken: 'fixture'}), client: () => client as any,
    lastAssistant: async () => state.said,
    latest: async () => state.run && state.run.status === 'paused' ? {id: 'run-1', updatedAt: 'v' + state.version, offer: state.run.offer} : null,
    create: async (_o: string, offer: any) => { state.run = {status: 'paused', offer}; return 'run-1' },
    move: async (_o: string, held: any, offer: any, status: string) => { if (held.updatedAt !== 'v' + state.version) return false; state.version++; held.updatedAt = 'v' + state.version; state.run = {status, offer}; return true },
  }
  const say = async (text: string) => { const r = await tryInstamartOrder({telegramId: 7, text}, deps as any); if (r) state.said = r.text; return r }
  return {state, deps, say}
}

// The whole journey.
{
  const {state, say} = world()
  const summary = await say('Place my Instamart order')
  assert.equal(summary!.status, 'paused'); assert.equal(summary!.mutated, false)
  assert.match(summary!.text, /Ready to order — nothing is ordered yet\nPowered by Instamart\nInstamart, delivering to your Home address\n• 1 × Nandini Toned Milk 500 ml\n• 2 × Nandini Curd 400 g\nTo pay, as Swiggy shows it now: ₹261/)
  assert.match(summary!.text, /I never see your UPI ID or PIN/); assert.ok(summary!.text.includes(ORDER_CONFIRM_NOTE))
  assert.ok(!state.calls.some(c => c.startsWith('checkout')), 'a summary sends nothing')

  const pay = await say('PLACE ORDER')
  assert.equal(pay!.status, 'paused'); assert.equal(pay!.mutated, true)
  assert.match(pay!.text, /Order created — waiting for your payment of ₹261\nPowered by Instamart\nSwiggy order ID: IM-5521/); assert.ok(pay!.text.includes(ORDER_PAID_NOTE))
  assert.ok(pay!.text.trimEnd().endsWith('https://www.swiggy.com/pay/bridge/abc'), 'the payment link is the last line')
  assert.deepEqual(state.calls.filter(c => c.startsWith('checkout')), ['checkout:{"addressId":"a-home","qr":true}'], 'one checkout, Home address, UPI page')
  assert.equal(state.run.offer.stage, 'pending_payment')
  assert.equal(await say('PLACE ORDER'), null, 'a second PLACE ORDER has nothing to answer'); assert.equal(state.calls.filter(c => c.startsWith('checkout')).length, 1)

  const done = await say('paid')
  assert.equal(done!.status, 'completed'); assert.match(done!.text, /Order placed ✅[\s\S]*Paid: ₹261\nSwiggy order ID: IM-5521\nStatus, as Swiggy reports it: CONFIRMED/)
  assert.ok(state.calls.includes('status:{"paasId":"paas-9","orderId":"IM-5521"}')); assert.ok(state.calls.includes('confirm:{"orderId":"IM-5521","paasId":"paas-9","transactionId":"txn-3"}'))
  assert.equal(await say('paid'), null, 'nothing left to confirm')
}
// The cart changed between the summary and PLACE ORDER: nothing is sent.
for (const change of [(c: any) => ({...c, billBreakdown: {toPay: {value: '₹299'}}}), (c: any) => ({...c, items: [...c.items, {spinId: 's3', skuId: 'k3', quantity: 1, itemName: 'Eggs', isInStockAndAvailable: true}]}), (c: any) => ({...c, cartId: 'cart-2'})]) {
  const {state, say} = world()
  await say('place my grocery order')
  const before = state.cartNow(); state.cartNow = () => change(before)
  const r = await say('PLACE ORDER')
  assert.match(r!.text, /Your cart changed since I showed it[\s\S]*nothing was ordered/); assert.ok(!state.calls.some(c => c.startsWith('checkout')))
}
// Stale summary, another topic in between, or no summary at all.
{
  const a = world(); await a.say('Place my Instamart order'); a.state.clock = T0 + ORDER_CONFIRM_TTL_MS + 1
  assert.equal(await a.say('PLACE ORDER'), null)
  const b = world(); await b.say('Place my Instamart order'); b.state.said = 'Reminder set for 6 pm.'
  assert.equal(await b.say('PLACE ORDER'), null)
  const c = world(); assert.equal(await c.say('PLACE ORDER'), null); assert.equal(await c.say('paid'), null)
  // "place the order" without naming Instamart only follows an Instamart cart message.
  assert.equal(await c.say('place the order'), null)
  c.state.said = 'Added to your Instamart cart: 1 × Milk'
  assert.match((await c.say('place the order'))!.text, /Ready to order/)
}
// Carts that must not be ordered from chat.
for (const [cart, expect] of [
  [{cartAbsent: true, items: []}, /cart is empty/],
  [{cartId: 'c', items: [{spinId: 's', skuId: 'k', quantity: 1, itemName: 'Milk', isInStockAndAvailable: false}], billBreakdown: {toPay: {value: '₹50'}}, selectedAddressDetails: {id: 'a-home'}}, /not available right now/],
  [{cartId: 'c', items: [{spinId: 's', skuId: 'k', quantity: 1, itemName: 'Milk', isInStockAndAvailable: true}], billBreakdown: {toPay: {value: '₹50'}}, selectedAddressDetails: {id: 'a-other', annotation: 'Work'}}, /different address/],
  [{cartId: 'c', cartWarning: 'x', items: [{spinId: 's', skuId: 'k', quantity: 1, itemName: 'Milk', isInStockAndAvailable: true}], billBreakdown: {toPay: {value: '₹50'}}, selectedAddressDetails: {id: 'a-home'}}, /warning on this cart/],
] as const) {
  const {state, say} = world({cart})
  const r = await say('Place my Instamart order')
  assert.equal(r!.status, 'blocked'); assert.match(r!.text, expect); assert.match(r!.text, /Nothing was ordered/); assert.equal(state.run, null)
}
// Unclear or refused checkout: never retried, never asked to pay, never called placed.
for (const [checkout, expect] of [
  [{refused: true, data: null}, /did not accept the order[\s\S]*I have not retried/],
  [{refused: false, data: {orderId: 'IM-1', status: 'PENDING_PAYMENT'}}, /did not get a clear answer[\s\S]*Swiggy reference: IM-1/],
  [{refused: false, data: {orderId: 'IM-1', paasId: 'p', status: 'PENDING_PAYMENT', bridgeUrl: 'https://evil.example/pay'}}, /did not get a clear answer/],
  [new Error('socket hang up'), /did not get a clear answer[\s\S]*I have not retried/],
] as const) {
  const {state, say} = world({checkout})
  await say('Place my Instamart order')
  const r = await say('PLACE ORDER')
  assert.equal(r!.status, 'outcome_unknown'); assert.match(r!.text, expect); assert.ok(!/evil\.example|Pay with UPI here/.test(r!.text)); assert.equal(state.calls.filter(c => c.startsWith('checkout')).length, 1)
  assert.equal(await say('PLACE ORDER'), null)
}
// No UPI offered, or a different amount on the payment options: nothing is sent.
for (const pay of [{placeOrderToolName: 'checkout', allMethods: [{id: 'cod', kind: 'cod', enabled: true}]}, {placeOrderToolName: 'checkout', paymentAmount: '₹999', allMethods: [{id: 'q', kind: 'qr', enabled: true}]}]) {
  const {state, say} = world({pay})
  await say('Place my Instamart order')
  assert.match((await say('PLACE ORDER'))!.text, /not offering UPI[\s\S]*nothing was ordered/); assert.ok(!state.calls.some(c => c.startsWith('checkout')))
}
// PAID is checked with Swiggy, never assumed.
{
  const waiting = world({status: {refused: false, data: {paasId: 'paas-9', status: 'PENDING', terminal: false, isTerminalSuccess: false, isTerminalFailure: false}}})
  await waiting.say('Place my Instamart order'); await waiting.say('PLACE ORDER')
  const w = await waiting.say('paid'); assert.match(w!.text, /has not seen the payment yet/); assert.ok(!waiting.state.calls.some(c => c.startsWith('confirm'))); assert.equal(waiting.state.run.offer.stage, 'pending_payment')
  const failed = world({status: {refused: false, data: {paasId: 'paas-9', status: 'FAILED', terminal: true, isTerminalSuccess: false, isTerminalFailure: true}}})
  await failed.say('Place my Instamart order'); await failed.say('PLACE ORDER')
  const f = await failed.say('paid'); assert.match(f!.text, /payment did not go through, so the order was not placed/); assert.ok(!failed.state.calls.some(c => c.startsWith('confirm'))); assert.ok(!/Order placed/.test(f!.text))
  const auto = world({status: {refused: false, data: {paasId: 'paas-9', status: 'SUCCESS', terminal: true, isTerminalSuccess: true, isTerminalFailure: false, confirmed: true, orderStatus: 'PLACED'}}})
  await auto.say('Place my Instamart order'); await auto.say('PLACE ORDER')
  const a = await auto.say('paid'); assert.match(a!.text, /Order placed ✅[\s\S]*PLACED/); assert.ok(!auto.state.calls.some(c => c.startsWith('confirm')), 'already confirmed by Swiggy: not confirmed again')
  const slow = world({confirm: {refused: false, data: {orderId: 'IM-5521', result: 'pending'}}})
  await slow.say('Place my Instamart order'); await slow.say('PLACE ORDER')
  const s = await slow.say('paid'); assert.match(s!.text, /payment went through, and Swiggy is still confirming/); assert.ok(!/Order placed/.test(s!.text)); assert.equal(slow.state.run.offer.stage, 'pending_payment')
}
// Source guards.
const mcp = readFileSync('lib/commerce/mcp.ts', 'utf8')
const call = mcp.slice(mcp.indexOf('async placeInstamartOrder'), mcp.indexOf('async checkPaymentStatus'))
assert.ok(call.includes("paymentMethod: 'UPI'") && !/confirmDuplicate|SwiggyPay|'Cash'|'COD'/.test(call), 'UPI only, and never the duplicate override')
assert.ok(!/checkout|confirm_order/.test(mcp.split('\n').find(l => /^\s*grocery: \[/.test(l)) || ''), 'order tools are not on the generic list')
for (const file of ['lib/commerce/instamart-chat.ts', 'lib/commerce/instamart-cart.ts', 'lib/commerce/swiggy-cart-view.ts', 'app/api/dashboard/chat/route.ts', 'app/api/webhooks/whatsapp/route.ts']) assert.ok(!/placeInstamartOrder\(|confirmPaidOrder\(/.test(readFileSync(file, 'utf8')), file + ' cannot place an order')
assert.ok(!/upi\s*id\b[^\n]*\?|enter your (?:upi|pin|card)/i.test(readFileSync('lib/commerce/instamart-order.ts', 'utf8')), 'never asks for payment details')
// 5 Dec, first real order: options nested under `data`, methods without `kind`, grouped by platform.
assert.deepEqual(upiChoice({success: true, data: {placeOrderToolName: 'checkout', paymentAmount: '₹294', allMethods: [{id: 'bhim://upi/'}], platforms: {mobile: {groupName: 'UPI apps', methods: [{id: 'bhim://upi/'}]}}}}, 'checkout', 29400), {intentApp: 'bhim://upi/'})
assert.deepEqual(upiChoice({data: {allMethods: [], platforms: {desktop: {methods: [{id: 'upi-qr'}]}, mobile: {methods: [{id: 'gpay://upi/'}]}}}}, 'checkout', 100), {qr: true})
assert.deepEqual(upiChoice({placeOrderToolName: 'checkout', allMethods: [{id: 'q', kind: 'qr', enabled: false}, {id: 'gpay://upi/', kind: 'intent'}]}, 'checkout', 100), {intentApp: 'gpay://upi/'})
assert.equal(upiChoice({data: {placeOrderToolName: 'checkout', paymentAmount: '₹999', allMethods: [{id: 'q', kind: 'qr'}]}}, 'checkout', 29400), null, 'a different amount is never paid')
assert.equal(upiChoice({data: {placeOrderToolName: 'place_food_order', allMethods: [{id: 'q', kind: 'qr'}]}}, 'checkout', 100), null)
assert.equal(upiChoice({data: {cod: {available: true, id: 'cod'}, allMethods: []}}, 'checkout', 100), null, 'cash only: not offered from chat')
assert.equal(upiChoice(null, 'checkout', 100), null)
console.log('Instamart order checks passed')
