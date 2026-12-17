// Payment limits (8 Dec): the decision, the amounts counted, and that each chat payment flow stops before anything
// is sent when a limit says so. Synthetic only: fake providers, no database, no payment.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const pl = await import('../lib/commerce/payment-limits')
const {tryFoodOrder} = await import('../lib/commerce/food-order')
const {tryInstamartOrder} = await import('../lib/commerce/instamart-order')

const L = {perPaymentPaise: 1500_00, perDayPaise: 3000_00, perMonthPaise: 15000_00, allowed: {food: true, grocery: true, tickets: true, hotels: false}, updatedAt: null}
// The decision.
assert.deepEqual(pl.limitDecision(L, 'food', 1500_00, 0, 0), {ok: true}, 'exactly at the limit is allowed')
const over = pl.limitDecision(L, 'food', 1500_01, 0, 0) as any
assert.equal(over.reason, 'per_payment'); assert.match(over.text, /₹1,500 for one payment/); assert.match(over.text, /Nothing was ordered or paid/); assert.ok(over.text.includes(pl.LIMITS_PAGE))
assert.equal((pl.limitDecision(L, 'food', 600_00, 2500_00, 2500_00) as any).reason, 'per_day')
assert.match((pl.limitDecision(L, 'food', 600_00, 2500_00, 2500_00) as any).text, /today's total to ₹3,100, above your daily limit of ₹3,000/)
assert.equal((pl.limitDecision(L, 'grocery', 600_00, 0, 14500_00) as any).reason, 'per_month')
assert.equal((pl.limitDecision(L, 'hotels', 100_00, 0, 0) as any).reason, 'kind_off')
// Validation: whole rupees, bounds, order.
assert.equal(pl.validateLimits({perPaymentPaise: 1500_00, perDayPaise: 3000_00, perMonthPaise: 15000_00, allowed: {food: true}}).ok, true)
assert.deepEqual((pl.validateLimits({perPaymentPaise: 1500_00, perDayPaise: 3000_00, perMonthPaise: 15000_00, allowed: {food: true, hotels: 'yes'}}) as any).limits.allowed, {food: true, grocery: false, tickets: false, hotels: false}, 'only an explicit true switches a kind on')
for (const bad of [{perPaymentPaise: 99_00, perDayPaise: 3000_00, perMonthPaise: 15000_00}, {perPaymentPaise: 1500_50, perDayPaise: 3000_00, perMonthPaise: 15000_00}, {perPaymentPaise: 4000_00, perDayPaise: 3000_00, perMonthPaise: 15000_00},
  {perPaymentPaise: 1500_00, perDayPaise: 3000_00, perMonthPaise: 2000_00}, {perPaymentPaise: '1500', perDayPaise: null, perMonthPaise: 1}, {perPaymentPaise: 1500_00, perDayPaise: 3000_00, perMonthPaise: 30_00_000_00}, null])
  assert.equal(pl.validateLimits(bad).ok, false)
// What counts as spent: only completed, placed, rupee payments.
assert.equal(pl.paidPaise('food_order', 'completed', {order_offer: {stage: 'placed', toPay: 260}}), 260_00)
assert.equal(pl.paidPaise('food_order', 'paused', {order_offer: {stage: 'pending_payment', toPay: 260}}), null, 'an unpaid order is not spending')
assert.equal(pl.paidPaise('food_order', 'failed', {order_offer: {stage: 'failed', toPay: 260}}), null)
assert.equal(pl.paidPaise('grocery_order', 'completed', {order_offer: {stage: 'placed', payablePaise: 261_00}}), 261_00)
assert.equal(pl.paidPaise('event_tickets', 'completed', {ticket_offer: {stage: 'placed', toPay: 998}}), 998_00)
assert.equal(pl.paidPaise('hotel_booking', 'completed', {hotel_booking: {stage: 'booked', price: 8450.5, currency: 'INR'}}), 8450_50)
assert.equal(pl.paidPaise('hotel_booking', 'completed', {hotel_booking: {stage: 'awaiting_payment', price: 8450, currency: 'INR'}}), null, 'a replaced or unpaid hotel choice is not spending')
assert.equal(pl.paidPaise('hotel_booking', 'completed', {hotel_booking: {stage: 'booked', price: 100, currency: 'USD'}}), null)
assert.equal(pl.paidPaise('price_comparison', 'completed', {order_offer: {stage: 'placed', toPay: 5}}), null)
// India-time windows: 00:10 IST on 1 Jan is still 31 Dec in UTC.
assert.deepEqual(pl.istWindows(Date.parse('2026-12-31T18:40:00Z')), {dayStart: '2026-12-31T18:30:00.000Z', monthStart: '2026-12-31T18:30:00.000Z'})
assert.deepEqual(pl.istWindows(Date.parse('2026-12-08T03:00:00Z')), {dayStart: '2026-12-07T18:30:00.000Z', monthStart: '2026-11-30T18:30:00.000Z'})

// The check: unset allows; unreadable limits or unreadable spending stop; a foreign currency stops.
const set = async () => ({state: 'set' as const, limits: L})
assert.deepEqual(await pl.checkPaymentLimit({owner: '7', kind: 'food', amountPaise: 99999_00}, {read: async () => ({state: 'unset', limits: null})}), {ok: true}, 'no limits saved: as before')
const down = await pl.checkPaymentLimit({owner: '7', kind: 'food', amountPaise: 100_00}, {read: async () => ({state: 'unavailable', limits: null})}) as any
assert.equal(down.ok, false); assert.match(down.text, /could not read your payment limits/); assert.match(down.text, /Nothing was ordered or paid/)
const blind = await pl.checkPaymentLimit({owner: '7', kind: 'food', amountPaise: 100_00}, {read: set, spent: async () => null}) as any
assert.equal(blind.ok, false); assert.match(blind.text, /could not add up/)
assert.equal((await pl.checkPaymentLimit({owner: '7', kind: 'tickets', amountPaise: 100_00, currency: 'USD'}, {read: set, spent: async () => ({dayPaise: 0, monthPaise: 0})}) as any).reason, 'currency')
assert.deepEqual(await pl.checkPaymentLimit({owner: '7', kind: 'food', amountPaise: 500_00}, {read: set, spent: async () => ({dayPaise: 1000_00, monthPaise: 1000_00})}), {ok: true})
assert.equal((await pl.checkPaymentLimit({owner: '7', kind: 'food', amountPaise: 500_00}, {read: set, spent: async () => ({dayPaise: 2600_00, monthPaise: 2600_00})}) as any).reason, 'per_day')
assert.equal((await pl.checkPaymentLimit({owner: '7', kind: 'food', amountPaise: NaN}, {read: set, spent: async () => ({dayPaise: 0, monthPaise: 0})}) as any).ok, false)

// In the flows: a stop means Swiggy never receives the order.
for (const kind of ['food', 'instamart'] as const) {
  const calls: string[] = []; let said = ''; let run: any = null
  const client: any = {
    readTool: async (tool: string) => tool === 'get_addresses' ? {addresses: [{id: 'a-home', addressLine: '12 Example Road', addressTag: 'Home', addressCategory: 'home'}], pagination: {hasMore: false}}
      : tool === 'get_food_cart' ? {restaurant: {id: 'r1', name: 'Priyadarshini Grand'}, items: [{menu_item_id: 'm1', name: 'Idly', quantity: 1}], pricing: {to_pay: 260, item_total: 210}}
      : tool === 'get_cart' ? {cartId: 'c1', items: [{spinId: 's1', skuId: 'k1', quantity: 1, itemName: 'Milk 500 ml', isInStockAndAvailable: true}], billBreakdown: {toPay: {value: '₹261'}}, selectedAddressDetails: {id: 'a-home', annotation: 'Home'}}
      : {placeOrderToolName: 'checkout', paymentAmount: '₹261', allMethods: [{id: 'upi-qr', kind: 'qr', enabled: true}]},
    readFoodPaymentOptions: async () => ({placeOrderToolName: 'place_food_order', agenticPaymentEligible: true, allMethods: [{id: 'gpay://upi/', kind: 'intent', enabled: true}]}),
    placeFoodOrder: async () => { calls.push('place'); return {refused: false, data: {}} }, placeInstamartOrder: async () => { calls.push('place'); return {refused: false, data: {}} },
  }
  const seen: any[] = []
  const deps: any = {now: () => Date.parse('2026-12-08T03:00:00Z'), enabled: () => true, token: async () => ({accessToken: 'fixture'}), client: () => client, lastAssistant: async () => said,
    latest: async () => run && run.status === 'paused' ? {id: 'run-1', updatedAt: 'v', offer: run.offer} : null, create: async (_o: string, offer: any) => { run = {status: 'paused', offer}; return 'run-1' },
    move: async (_o: string, _h: any, offer: any, status: string) => { run = {status, offer}; return true },
    limit: async (input: any) => { seen.push(input); return pl.limitDecision({...L, perPaymentPaise: 200_00}, input.kind, input.amountPaise, 0, 0) }}
  const go = async (text: string) => { const r = await (kind === 'food' ? tryFoodOrder : tryInstamartOrder as any)({telegramId: 7, text}, deps); if (r) said = r.text; return r }
  await go(kind === 'food' ? 'Place my food order' : 'Place my Instamart order')
  const r = await go('PLACE ORDER')
  assert.equal(r!.status, 'blocked', kind); assert.match(r!.text, /above your limit of ₹200 for one payment/); assert.equal(calls.length, 0, kind + ': nothing was sent to Swiggy')
  assert.deepEqual(seen[0], {owner: '7', kind: kind === 'food' ? 'food' : 'grocery', amountPaise: kind === 'food' ? 260_00 : 261_00})
  assert.notEqual(run.offer.stage, 'sent')
}
// Every paying flow asks, and asks before it sends.
for (const [file, send] of [['commerce/food-order', "stage: 'sent'}"], ['commerce/instamart-order', "stage: 'sent'}"], ['commerce/scenes-tickets', "stage: 'sent'}"], ['agent/hotel-booking', "stage: 'awaiting_payment'"]] as const) {
  const src = readFileSync(new URL('../lib/' + file + '.ts', import.meta.url), 'utf8')
  const at = src.indexOf('(deps.limit || checkPaymentLimit)(')
  assert.ok(at > 0 && at < src.indexOf(send, at), file + ': the limit is checked before the order or payment link')
}
// The store holds amounts and switches only.
const sql = readFileSync(new URL('../supabase/migrations/20261208090000_payment_limits.sql', import.meta.url), 'utf8')
assert.doesNotMatch(sql.replace(/^--.*$/gm, ''), /card|cvv|expiry|upi|account|token/i)
assert.match(sql, /enable row level security/); assert.match(sql, /revoke all on public\.payment_limits from public, anon, authenticated/)
const route = readFileSync(new URL('../app/api/dashboard/vault/payment-limits/route.ts', import.meta.url), 'utf8')
assert.ok(route.indexOf('verifySameOrigin(request)') < route.indexOf('savePaymentLimits('), 'same-origin and session before any write')
assert.doesNotMatch(route, /body\??\.(telegramId|owner)/, 'the owner comes from the session, never the request')
console.log('verify-payment-limits-dec08: ok')
