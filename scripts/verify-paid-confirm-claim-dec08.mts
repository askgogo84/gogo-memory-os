// 5 Dec review finding (issue #1623): after payment, confirm_order was sent with no saved claim, so two PAID replies
// could both send it; a lost answer invited another send; and save results were ignored.
// Synthetic only: a fake Swiggy client and an in-memory compare-and-set store. No provider, no database, no payment.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const {tryFoodOrder} = await import('../lib/commerce/food-order')
const {tryInstamartOrder} = await import('../lib/commerce/instamart-order')

type Over = {status?: () => any; confirm?: () => Promise<any>; failMove?: (stage: string, n: number) => boolean}
function world(kind: 'food' | 'instamart', over: Over = {}) {
  const state = {said: '', run: null as any, version: 0, calls: [] as string[], moves: [] as string[]}
  const id = kind === 'food' ? 'FD-9001' : 'IM-5521'
  const client: any = {
    readTool: async (tool: string) => {
      if (tool === 'get_addresses') return {addresses: [{id: 'a-home', addressLine: '12 Example Road, Rajajinagar', addressTag: 'Home', addressCategory: 'home'}], pagination: {hasMore: false}}
      if (tool === 'get_food_cart') return {restaurant: {id: 'r1', name: 'Priyadarshini Grand'}, items: [{menu_item_id: 'm1', name: 'Idly (2 Pcs)', quantity: 1}], pricing: {to_pay: 260, item_total: 210}}
      if (tool === 'get_cart') return {cartId: 'cart-1', items: [{spinId: 's1', skuId: 'k1', quantity: 1, itemName: 'Nandini Toned Milk 500 ml', isInStockAndAvailable: true}], billBreakdown: {toPay: {value: '₹261'}}, selectedAddressDetails: {id: 'a-home', annotation: 'Home'}}
      if (tool === 'get_payment_options') return {placeOrderToolName: 'checkout', paymentAmount: '₹261', allMethods: [{id: 'upi-qr', kind: 'qr', enabled: true}]}
      throw new Error('unexpected ' + tool) },
    readFoodPaymentOptions: async () => ({placeOrderToolName: 'place_food_order', agenticPaymentEligible: true, allMethods: [{id: 'gpay://upi/', kind: 'intent', enabled: true}]}),
    placeFoodOrder: async () => { state.calls.push('place'); return {refused: false, data: {orderId: id, paasId: 'paas-4', transactionId: 't-1', cartId: 'fc-1', bridgeUrl: 'https://www.swiggy.com/pay/bridge/xyz', status: 'PENDING_PAYMENT'}} },
    placeInstamartOrder: async () => { state.calls.push('place'); return {refused: false, data: {orderId: id, paasId: 'paas-4', transactionId: 't-1', bridgeUrl: 'https://www.swiggy.com/pay/bridge/abc', status: 'PENDING_PAYMENT'}} },
    checkPaymentStatus: async () => { state.calls.push('status'); return over.status ? over.status() : {refused: false, data: {status: 'SUCCESS', terminal: true, isTerminalSuccess: true, isTerminalFailure: false}} },
    confirmPaidOrder: async () => { state.calls.push('confirm'); return over.confirm ? over.confirm() : {refused: false, data: {orderId: id, result: 'success', orderStatus: 'CONFIRMED'}} },
  }
  let n = 0
  const deps: any = {
    now: () => Date.parse('2026-12-08T03:00:00Z'), limit: async () => ({ok: true as const}), enabled: () => true, token: async () => ({accessToken: 'fixture'}), client: () => client, lastAssistant: async () => state.said,
    // Mirrors the real lookup: paused, or running while "confirming".
    latest: async () => state.run && (state.run.status === 'paused' || (state.run.status === 'running' && state.run.offer.stage === 'confirming')) ? {id: 'run-1', updatedAt: 'v' + state.version, offer: state.run.offer} : null,
    create: async (_o: string, offer: any) => { state.run = {status: 'paused', offer}; return 'run-1' },
    move: async (_o: string, held: any, offer: any, status: string) => {
      if (over.failMove?.(offer.stage, ++n)) return false
      if (held.updatedAt !== 'v' + state.version) return false
      state.version++; held.updatedAt = 'v' + state.version; state.run = {status, offer}; state.moves.push(offer.stage + '/' + status); return true },
  }
  const run = kind === 'food' ? tryFoodOrder : tryInstamartOrder
  const say = async (text: string) => { const r = await (run as any)({telegramId: 7, text}, deps); if (r) state.said = r.text; return r }
  const toPayment = async () => { await say(kind === 'food' ? 'Place my food order' : 'Place my Instamart order'); return say('PLACE ORDER') }
  const count = (c: string) => state.calls.filter(x => x === c).length
  return {state, say, toPayment, count, id}
}

for (const kind of ['food', 'instamart'] as const) {
  // 1. Two PAID replies at the same moment: one confirm_order, one "placed", the other told it is in hand.
  {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const w = world(kind, {confirm: async () => { await gate; return {refused: false, data: {result: 'success', orderStatus: 'CONFIRMED'}} }})
    const pay = await w.toPayment(); assert.match(pay!.text, /Pay with UPI here:/, kind)
    const first = w.say('paid'), second = w.say('PAID')
    await new Promise(r => setTimeout(r, 20)); release()
    const [a, b] = await Promise.all([first, second])
    assert.equal(w.count('confirm'), 1, kind + ': exactly one confirm_order for two PAID replies')
    const texts = [a!.text, b!.text]
    assert.equal(texts.filter(t => /Order placed ✅/.test(t)).length, 1, kind + ': one receipt')
    assert.equal(texts.filter(t => /not ask(?:ing)? twice|did not ask twice/.test(t)).length, 1, kind + ': the other is told it is in hand')
    assert.equal(w.state.run.offer.stage, 'placed'); assert.equal(w.state.run.status, 'completed')
  }
  // 2. The answer to confirm_order never arrives: no retry, now or on later PAID replies; a later read settles it.
  {
    let confirmed = false
    const w = world(kind, {confirm: async () => { throw new Error('socket hang up') },
      status: () => ({refused: false, data: {status: 'SUCCESS', terminal: true, isTerminalSuccess: true, isTerminalFailure: false, ...(confirmed ? {confirmed: true, orderStatus: 'CONFIRMED'} : {})}})})
    await w.toPayment()
    const lost = await w.say('paid')
    assert.equal(lost!.status, 'outcome_unknown'); assert.match(lost!.text, /did not get a clear answer from Swiggy when confirming the order\. I have not retried/); assert.doesNotMatch(lost!.text, /Order placed/)
    assert.equal(w.state.run.offer.stage, 'confirming'); assert.equal(w.state.run.status, 'paused')
    const again = await w.say('paid')
    assert.equal(w.count('confirm'), 1, kind + ': a lost answer is never followed by a second confirm_order')
    assert.equal(again!.status, 'outcome_unknown'); assert.match(again!.text, /not asking twice/); assert.ok(again!.text.includes(w.id))
    confirmed = true
    const settled = await w.say('paid')
    assert.match(settled!.text, /Order placed ✅/); assert.equal(settled!.status, 'completed'); assert.equal(w.count('confirm'), 1, kind + ': settled by a read, not another write')
  }
  // 3. A clear "not yet" from Swiggy releases the claim: each later PAID may ask once, never twice at a time.
  {
    let ok = false
    const w = world(kind, {confirm: async () => ok ? {refused: false, data: {result: 'success', orderStatus: 'CONFIRMED'}} : {refused: false, data: {result: 'pending'}}})
    await w.toPayment()
    const wait = await w.say('paid'); assert.match(wait!.text, /Swiggy is still confirming the order/); assert.equal(w.state.run.offer.stage, 'pending_payment'); assert.equal(w.state.run.status, 'paused')
    ok = true
    const done = await w.say('paid'); assert.match(done!.text, /Order placed ✅/); assert.equal(w.count('confirm'), 2)
  }
  // 4. The pending order could not be saved after checkout: no payment link is shown, and the truth is told.
  {
    const w = world(kind, {failMove: stage => stage === 'pending_payment'})
    const pay = await w.toPayment()
    assert.equal(pay!.status, 'outcome_unknown'); assert.doesNotMatch(pay!.text, /Pay with UPI here|swiggy\.com\/pay/); assert.ok(pay!.text.includes('Swiggy order ID: ' + w.id)); assert.match(pay!.text, /I have not retried/)
    assert.equal(w.count('place'), 1)
  }
  // 5. The claim could not be saved: confirm_order is not sent at all.
  {
    const w = world(kind, {failMove: stage => stage === 'confirming'})
    await w.toPayment()
    const r = await w.say('paid'); assert.equal(w.count('confirm'), 0, kind + ': no claim, no write'); assert.match(r!.text, /did not ask twice/); assert.doesNotMatch(r!.text, /Order placed/)
  }
  // 6. Swiggy confirmed but the receipt could not be saved: the person is still told the truth, and nothing is resent.
  {
    const w = world(kind, {failMove: stage => stage === 'placed'})
    await w.toPayment()
    const r = await w.say('paid'); assert.match(r!.text, /Order placed ✅/); assert.equal(w.count('confirm'), 1)
    const again = await w.say('paid'); assert.equal(w.count('confirm'), 1, kind + ': a later PAID does not write again'); assert.doesNotMatch(String(again?.text || ''), /Order placed ✅[\s\S]*Order placed ✅/)
  }
  // 7. Payment not seen / failed: confirm_order is never sent.
  {
    const w = world(kind, {status: () => ({refused: false, data: {status: 'PENDING', terminal: false}})})
    await w.toPayment(); const r = await w.say('paid'); assert.match(r!.text, /has not seen the payment yet/); assert.equal(w.count('confirm'), 0)
    const f = world(kind, {status: () => ({refused: false, data: {status: 'FAILED', terminal: true, isTerminalSuccess: false, isTerminalFailure: true}})})
    await f.toPayment(); const x = await f.say('paid'); assert.match(x!.text, /payment did not go through/); assert.equal(f.count('confirm'), 0)
  }
}
for (const file of ['food-order', 'instamart-order', 'scenes-tickets']) {
  const src = readFileSync(new URL('../lib/commerce/' + file + '.ts', import.meta.url), 'utf8')
  assert.equal(src.split('client.confirmPaidOrder(').length - 1, 1, file + ': one call site')
  assert.ok(src.indexOf("stage: 'confirming'}") < src.indexOf('client.confirmPaidOrder('), file + ': the claim is saved before the write')
  assert.match(src, /data\.status === 'running' && offer\.stage === 'confirming'/, file + ': a claimed order stays findable')
}
console.log('verify-paid-confirm-claim-dec08: ok')
