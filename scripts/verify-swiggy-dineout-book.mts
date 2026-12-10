// Free table booking from chat: times → the person's time → summary → BOOK TABLE → exactly one request.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const {parseTableReply, bookableSlots, tryTableBookingReply, tableSummaryText, TABLE_TIME_NOTE, TABLE_CONFIRM_NOTE, TABLE_TTL_MS} = await import('../lib/commerce/swiggy-dineout-book')

assert.equal(parseTableReply('8 pm'), 1200); assert.equal(parseTableReply('book 8:00 PM'), 1200); assert.equal(parseTableReply('8.30pm'), 1230)
assert.equal(parseTableReply('book it for 7:45 pm.'), 1185); assert.equal(parseTableReply('12 am'), 0); assert.equal(parseTableReply('12:15 PM'), 735)
assert.equal(parseTableReply('BOOK TABLE'), 'confirm'); assert.equal(parseTableReply('book the table'), 'confirm')
for (const no of ['yes', 'ok', 'book', 'book it', 'remind me at 8 pm', '8', '13 pm', '8:75 pm', 'book a table at Toit', 'call Divya at 8 pm']) assert.equal(parseTableReply(no), null, no)

// Only free reservations are bookable from chat.
const at = (hhmm: string) => Date.parse('2026-12-06T' + hhmm + ':00+05:30') / 1000
const day = [
  {slotId: 1, date: '2026-12-06', displayTime: '07:30 PM', reservationTime: at('19:30'), free: true, paidFee: null, group: 'Dinner', freeDeal: {slotId: 1, itemId: '176866-47409', title: 'Free reservation'}},
  {slotId: 2, date: '2026-12-06', displayTime: '08:00 PM', reservationTime: at('20:00'), free: true, paidFee: '₹25', group: 'Dinner', freeDeal: {slotId: 1, itemId: '176866-47409', title: 'Free reservation'}},
  {slotId: 3, date: '2026-12-06', displayTime: '08:30 PM', reservationTime: at('20:30'), free: false, paidFee: '₹25', group: 'Dinner'},
]
const free = bookableSlots(day as any)
assert.deepEqual(free.map(s => s.displayTime), ['07:30 PM', '08:00 PM'])
assert.deepEqual(free[1], {displayTime: '08:00 PM', reservationTime: at('20:00'), slotId: 1, itemId: '176866-47409'})

const T0 = Date.parse('2026-12-05T06:00:00Z')
const fresh = () => ({stage: 'times' as const, offeredAt: new Date(T0).toISOString(), restaurant: {id: '176866', name: 'Bologna Italian Restaurant'}, date: '2026-12-06', guests: 2, latitude: 12.97, longitude: 77.64, slots: free})
function world(offer: any, lastAssistant: string) {
  const state = {held: {id: 'run-1', updatedAt: 'v1', offer, lastAssistant}, version: 1, status: 'paused', booked: [] as any[], moves: [] as string[]}
  const deps = {
    now: () => T0 + 60_000, enabled: () => true, token: async () => ({accessToken: 'fixture'}),
    latest: async () => state.status === 'paused' ? {...state.held, offer: state.held.offer} : null,
    move: async (_owner: string, held: any, next: any, status: string) => {
      if (held.updatedAt !== 'v' + state.version) return false
      state.version++; state.held = {...state.held, offer: next, updatedAt: 'v' + state.version}; held.updatedAt = state.held.updatedAt; state.status = status; state.moves.push(next.stage + ':' + status); return true
    },
    client: () => ({bookDineoutTable: async (args: any) => { state.booked.push(args); return {refused: false, data: {orderId: 'DO-778812', status: 'CONFIRMED', restaurantName: 'Bologna Italian Restaurant', guestCount: 2}} }}),
  }
  return {state, deps}
}
const timesMessage = 'Bologna Italian Restaurant · 2026-12-06 · 2 guests\nPowered by Dineout\n…\n\n' + TABLE_TIME_NOTE + ' 08:00 PM'

// 1. A time → a summary. Nothing is sent to Swiggy.
{
  const {state, deps} = world(fresh(), timesMessage)
  const r = await tryTableBookingReply({telegramId: 7, text: '8 pm'}, deps as any)
  assert.equal(r!.status, 'paused'); assert.equal(r!.mutated, false)
  assert.match(r!.text, /Ready to book — nothing is booked yet\nPowered by Dineout\nBologna Italian Restaurant\nSun, 6 Dec · 08:00 PM · 2 guests/)
  assert.match(r!.text, /No payment\./); assert.match(r!.text, /080-67466729/); assert.ok(r!.text.includes(TABLE_CONFIRM_NOTE))
  assert.equal(state.booked.length, 0); assert.equal(state.held.offer.stage, 'confirm')

  // 2. BOOK TABLE → exactly one request, with exactly the fields Swiggy documents, and no payment field.
  state.held.lastAssistant = r!.text
  const done = await tryTableBookingReply({telegramId: 7, text: 'BOOK TABLE'}, deps as any)
  assert.equal(done!.status, 'completed'); assert.equal(done!.mutated, true)
  assert.match(done!.text, /Table booked ✅[\s\S]*Swiggy booking ID: DO-778812[\s\S]*Status, as Swiggy reports it: CONFIRMED[\s\S]*nothing was paid/)
  assert.deepEqual(state.booked, [{restaurantId: '176866', slotId: 1, itemId: '176866-47409', reservationTime: at('20:00'), guestCount: 2, latitude: 12.97, longitude: 77.64}])
  assert.deepEqual(state.moves, ['confirm:paused', 'sent:running', 'booked:completed'], 'marked as sent before the request leaves')
  // 3. A second BOOK TABLE finds nothing waiting.
  assert.equal(await tryTableBookingReply({telegramId: 7, text: 'BOOK TABLE'}, deps as any), null)
  assert.equal(state.booked.length, 1)
}
// BOOK TABLE without a chosen time, a time that is not free, and a paid-only time: never a booking.
{
  const {state, deps} = world(fresh(), timesMessage)
  assert.match((await tryTableBookingReply({telegramId: 7, text: 'BOOK TABLE'}, deps as any))!.text, /Pick a time first[\s\S]*Nothing is booked/, 'the summary was never shown')
  assert.equal(state.booked.length, 0)
  const miss = await tryTableBookingReply({telegramId: 7, text: '8:30 pm'}, deps as any)
  assert.match(miss!.text, /no free reservation at that time[\s\S]*Closest free times: 08:00 PM, 07:30 PM/); assert.equal(state.booked.length, 0); assert.equal(state.held.offer.stage, 'times')
}
// Bound only to Gogo's last message and only while fresh.
{
  const {deps} = world(fresh(), 'Reminder set for 8 pm.')
  assert.equal(await tryTableBookingReply({telegramId: 7, text: '8 pm'}, deps as any), null, 'another topic came in between')
  const old = world(fresh(), timesMessage); (old.deps as any).now = () => T0 + TABLE_TTL_MS + 1
  assert.equal(await tryTableBookingReply({telegramId: 7, text: '8 pm'}, old.deps as any), null, 'stale times are not bookable')
  assert.equal(await tryTableBookingReply({telegramId: 7, text: 'what time is it'}, deps as any), null)
}
// Two confirmations racing: one request.
{
  const chosen = {...fresh(), stage: 'confirm' as const, chosen: free[1]}
  const {state, deps} = world(chosen, tableSummaryText(chosen as any))
  const snapshot = {...state.held}
  const racing = {...deps, latest: async () => ({...snapshot})}
  const [a, b] = await Promise.all([tryTableBookingReply({telegramId: 7, text: 'book table'}, racing as any), tryTableBookingReply({telegramId: 7, text: 'book table'}, racing as any)])
  assert.equal(state.booked.length, 1, 'never two bookings from one summary')
  assert.equal([a, b].filter(r => /already being handled/.test(r!.text)).length, 1)
}
// Unclear or failed answers are never retried and never reported as booked.
for (const [answer, expect] of [
  [async () => ({refused: true, data: null}), /Swiggy returned an error[\s\S]*I have not retried/],
  [async () => ({refused: false, data: {status: 'CONFIRMED'}}), /did not get a clear confirmation[\s\S]*I have not retried/],
  [async () => ({refused: false, data: {orderId: 'X1', status: 'PENDING_PAYMENT'}}), /did not get a clear confirmation[\s\S]*Swiggy reference: X1/],
  [async () => { throw new Error('socket hang up') }, /did not get a clear confirmation[\s\S]*I have not retried/],
] as const) {
  const chosen = {...fresh(), stage: 'confirm' as const, chosen: free[1]}
  const {state, deps} = world(chosen, tableSummaryText(chosen as any))
  let calls = 0
  const r = await tryTableBookingReply({telegramId: 7, text: 'BOOK TABLE'}, {...deps, client: () => ({bookDineoutTable: async () => { calls++; return (answer as any)() }})} as any)
  assert.equal(r!.status, 'outcome_unknown'); assert.equal(r!.mutated, false); assert.match(r!.text, expect); assert.ok(!/Table booked/.test(r!.text)); assert.equal(calls, 1)
  assert.equal(state.status, 'outcome_unknown')
}
// Not connected or disabled: nothing is sent.
{
  const chosen = {...fresh(), stage: 'confirm' as const, chosen: free[1]}
  const {state, deps} = world(chosen, tableSummaryText(chosen as any))
  assert.match((await tryTableBookingReply({telegramId: 7, text: 'BOOK TABLE'}, {...deps, token: async () => null} as any))!.text, /sign-in has expired, so nothing was booked/)
  assert.match((await tryTableBookingReply({telegramId: 7, text: 'BOOK TABLE'}, {...deps, enabled: () => false} as any))!.text, /nothing was booked/)
  assert.equal(state.booked.length, 0)
}
// Source guards: one caller, no payment field on the call, book_table not on the generic read list.
const mcp = readFileSync('lib/commerce/mcp.ts', 'utf8')
const call = mcp.slice(mcp.indexOf('async bookDineoutTable'), mcp.indexOf('async updateFoodCart'))
assert.ok(call.includes("name: 'book_table'") && !/paymentMethod|cartKey|intentApp|generateUPIQR/.test(call.replace(/\/\/.*$/gm, '')), 'no payment field can be sent')
assert.ok(!/book_table/.test((mcp.split('\n').find(l => /^\s*dineout: \[/.test(l)) || '')), 'book_table is not a generic tool')
const callers = ['lib/commerce/swiggy-dineout-chat.ts', 'lib/commerce/swiggy-read.ts', 'lib/commerce/swiggy-cart-view.ts', 'app/api/dashboard/chat/route.ts', 'app/api/webhooks/whatsapp/route.ts'].filter(f => readFileSync(f, 'utf8').includes('bookDineoutTable('))
assert.deepEqual(callers, [], 'only the booking executor calls it')

// The times reply offers booking only for a booking ask with a party size and a free time.
{
  const {trySwiggyDineoutChat} = await import('../lib/commerce/swiggy-dineout-chat')
  const saved: any[] = []
  const live = {slots: [
    {displayTime: '07:30 PM', slotGroupName: 'Dinner', dateStr: '2026-12-06', reservationTime: String(at('19:30')), deals: [{itemId: '176866-47409', slotId: 1, isFree: true, title: 'Free reservation', bookingPrice: 0}]},
    {displayTime: '08:00 PM', slotGroupName: 'Dinner', dateStr: '2026-12-06', reservationTime: String(at('20:00')), deals: [{itemId: '176866-47409', slotId: 1, isFree: true, title: 'Free reservation', bookingPrice: 0}]},
  ]}
  const deps = {enabled: () => true, connection: async () => ({accessToken: 'fixture'}), saveOffer: async (_o: string, offer: any) => { saved.push(offer); return 'run-9' },
    places: (async () => [{title: 'Indiranagar', address: 'Indiranagar, Bengaluru, Karnataka', lat: 12.97, lng: 77.64}]) as any,
    client: () => ({readTool: async (tool: string) => tool === 'search_restaurants_dineout' ? {restaurants: [{id: '176866', name: 'Bologna Italian Restaurant', locality: 'Indiranagar'}]} : live}) as any}
  const booked = await trySwiggyDineoutChat({telegramId: 7, text: 'book a table for 2 at Bologna Indiranagar on 2026-12-06 at 8 pm on Dineout'}, deps)
  assert.ok(booked!.text.includes(TABLE_TIME_NOTE + ' 07:30 PM') || booked!.text.includes(TABLE_TIME_NOTE + ' 08:00 PM'), booked!.text)
  assert.ok(booked!.text.trimEnd().endsWith('https://www.swiggy.com/dineout'), 'the link stays last')
  assert.equal(saved.length, 1); assert.equal(saved[0].guests, 2); assert.equal(saved[0].restaurant.id, '176866'); assert.equal(saved[0].slots.length, 2); assert.equal(saved[0].stage, 'times')
  const looking = await trySwiggyDineoutChat({telegramId: 7, text: 'check slots at Bologna Indiranagar for 2 people on 2026-12-06 at 8 pm on Dineout'}, deps)
  assert.ok(!looking!.text.includes(TABLE_TIME_NOTE), 'a look-up does not start a booking'); assert.equal(saved.length, 1)
  const noSize = await trySwiggyDineoutChat({telegramId: 7, text: 'book a table at Bologna Indiranagar on 2026-12-06 at 8 pm on Dineout'}, deps)
  assert.ok(!noSize!.text.includes(TABLE_TIME_NOTE), 'no party size, no booking offer'); assert.equal(saved.length, 1)
}
console.log('Dineout table booking checks passed')
