// Hotel booking from chat (6 Dec): BOOK <n> → prebook → payment link; pay page; book once after the return.
// Inert fixtures only: no LiteAPI, Supabase or WhatsApp call.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture-only'
const hb = await import('../lib/agent/hotel-booking')
const page = await import('../lib/agent/hotel-pay-page')
const hotels = await import('../lib/integrations/liteapi-hotels')

assert.equal(hb.parseHotelBookReply('BOOK 2'), 2)
assert.equal(hb.parseHotelBookReply('book hotel 1'), 1)
assert.equal(hb.parseHotelBookReply('book 2 tickets'), null)
assert.equal(hb.parseHotelBookReply('book 9'), null)
assert.deepEqual(hb.holderFromName('Goverdhan M D', 'g@example.com'), {firstName: 'Goverdhan', lastName: 'M D', email: 'g@example.com'})
assert.equal(hb.holderFromName('Goverdhan', 'g@example.com'), null, 'a last name is required by the hotel')
assert.equal(hb.holderFromName('Divya Rao', 'not-an-email'), null)

// The search reply offers BOOK only when every shown option is bookable.
const offer = (hotel: string, total: number, offerId: string) => ({hotelId: hotel, hotel, address: '', rating: 8, room: 'Deluxe', board: 'Room Only', total, currency: 'INR', perNight: total / 2, refundable: true, cancelBy: '2030-01-08 23:59:00', offerId})
const live = {offers: [offer('Alpha Inn', 8000, 'off-a'), offer('Beta Stay', 9000, 'off-b')], nights: 2, sandbox: false, fetchedAt: '2030-01-01T06:00:00Z'}
const ask = 'two hotels in Goa from 2030-01-10 to 2030-01-12 for 2 adults'
const reply = hotels.formatLiveHotelReply(live, {text: ask, destination: 'Goa', checkin: '2030-01-10', checkout: '2030-01-12', adults: 2})
assert.match(reply, /To book one, reply BOOK 1 or BOOK 2 \(1 is my pick\)\. Nothing booked yet\.$/)
assert.match(hotels.formatLiveHotelReply({...live, offers: [offer('Alpha Inn', 8000, '')]}, {text: ask, destination: 'Goa', checkin: '2030-01-10', checkout: '2030-01-12', adults: 2}), /Nothing booked\.$/)
assert.deepEqual(hotels.shownHotelOffers(live, ask).shown.map(o => o.offerId), ['off-a', 'off-b'])

// BOOK 2 prebooks exactly the second shown offer and sends a private link last.
const shown = hotels.shownHotelOffers(live, ask).shown.map((o, i) => ({n: i + 1, offerId: o.offerId, hotelId: o.hotelId, hotel: o.hotel, room: o.room, board: o.board, total: o.total, currency: o.currency, refundable: o.refundable, cancelBy: o.cancelBy}))
const NOW = Date.UTC(2030, 0, 1, 6, 5)
let saved: any = null, prebook: any = null
const deps = (over: any = {}) => ({
  key: 'fixture-key', now: () => NOW, limit: async () => ({ok: true as const}),
  lastAssistant: async () => reply,
  latestSearch: async () => ({id: 'run-search', metadata: {plan_type: 'live_hotel_research', sandbox: false, shown, shown_at: '2030-01-01T06:00:00Z', query: {destination: 'Goa', checkin: '2030-01-10', checkout: '2030-01-12', adults: 2}}}),
  account: async () => ({name: 'Goverdhan M D', email: 'g@example.com'}),
  save: async (_o: string, b: any) => { saved = b; return 'run-hotel' },
  fetchImpl: (async (url: string, init: any) => { prebook = {url, body: JSON.parse(init.body), key: init.headers['X-API-Key']}
    return new Response(JSON.stringify({data: {prebookId: 'pb1', transactionId: 'tx1', secretKey: 'pi_secret_1', price: 9150, currency: 'INR', roomTypes: [{rates: [{cancellationPolicies: {refundableTag: 'NRFN', cancelPolicyInfos: []}}]}]}}), {status: 200}) }) as any,
  ...over,
})
const r = await hb.tryHotelBooking({telegramId: '42', text: 'BOOK 2', surface: 'whatsapp'}, deps())
assert.equal(prebook.url, 'https://book.liteapi.travel/v3.0/rates/prebook')
assert.deepEqual(prebook.body, {offerId: 'off-b', usePaymentSdk: true})
assert.equal(r?.status, 'paused')
assert.match(r!.text, /^Ready to book — nothing is booked yet\nBeta Stay\nDeluxe, room only\n2030-01-10 to 2030-01-12 · 2 adults\nTotal: ₹9,150 \(the list showed ₹9,000; this is the price now\)\nNon-refundable\n/)
assert.match(r!.text, /I never see your card/)
const link = r!.text.trim().split('\n').pop()!
assert.match(link, /^https:\/\/app\.askgogo\.in\/api\/hotels\/pay\?t=[A-Za-z0-9_-]{32}$/, 'the private link is the last line')
assert.equal(saved.token_hash, hb.tokenHash(link.split('t=')[1]), 'only the hash of the token is stored')
assert.ok(!JSON.stringify(saved).includes(link.split('t=')[1]))
assert.deepEqual(saved.holder, {firstName: 'Goverdhan', lastName: 'M D', email: 'g@example.com'})
assert.equal(saved.stage, 'awaiting_payment')

// Binding and expiry
assert.equal(await hb.tryHotelBooking({telegramId: '42', text: 'BOOK 2'}, deps({lastAssistant: async () => 'Something else'})), null, 'BOOK binds only to a hotel list')
assert.match((await hb.tryHotelBooking({telegramId: '42', text: 'BOOK 2'}, deps({now: () => NOW + 31 * 60_000})))!.text, /expired/)
assert.match((await hb.tryHotelBooking({telegramId: '42', text: 'BOOK 2'}, deps({latestSearch: async () => null})))!.text, /could not find the hotel list/, '6 Dec: a missing list is not called expired')
assert.match((await hb.tryHotelBooking({telegramId: '42', text: 'BOOK 2'}, deps({latestSearch: async () => ({id: 'old', metadata: {plan_type: 'live_hotel_research', query: {}}})})))!.text, /could not find the hotel list/, 'an older search without saved options')
assert.match(readFileSync('lib/agent/hotel-booking.ts', 'utf8'), /order\('started_at', \{ascending: false, nullsFirst: false\}\)/, 'newest search first, by the start time every insert sets')
const sold = await hb.tryHotelBooking({telegramId: '42', text: 'BOOK 1'}, deps({fetchImpl: (async () => new Response(JSON.stringify({error: {code: 4002}}), {status: 400})) as any}))
assert.match(sold!.text, /could not hold that room[\s\S]*not charged/)

// Pay page: Nuitée's form with the right environment; values are escaped; no card field of our own.
const b = {...saved, hotel: 'Beta <Stay>'}
const pay = page.paymentPage(b, 'tok_abcdefghijklmnopqrstuvwxyz', 'https://app.askgogo.in')
assert.match(pay, /payment-wrapper\.liteapi\.travel\/dist\/liteAPIPayment\.js/)
assert.match(pay, /"publicKey":"live"/)
assert.match(pay, /"returnUrl":"https:\/\/app\.askgogo\.in\/api\/hotels\/return\?t=tok_abcdefghijklmnopqrstuvwxyz"/)
assert.match(pay, /Beta &lt;Stay&gt;/)
assert.doesNotMatch(pay, /name="card|cardNumber|cvc/i)
assert.match(page.paymentPage({...saved, sandbox: true}, 'tok_abcdefghijklmnopqrstuvwxyz', 'https://app.askgogo.in'), /"publicKey":"sandbox"[\s\S]*4242/)

// The book step: once, after the return, CONFIRMED only.
const src = readFileSync('lib/agent/hotel-booking.ts', 'utf8')
assert.match(src, /if \(b\.stage !== 'awaiting_payment'\) return \{state: b\.stage, booking: b\}/)
assert.match(src, /if \(!await moveHotelBooking\(row, \{\.\.\.b, stage: 'booking'\}, 'running'/, 'marked booking before the call, compare-and-set')
assert.match(src, /if \(status === 'CONFIRMED' && bookingId\)/)
assert.match(src, /payment: \{method: 'TRANSACTION_ID', transactionId: b\.transactionId\}/)
for (const route of ['app/api/dashboard/chat/route.ts', 'app/api/webhooks/whatsapp/route.ts'])
  assert.ok(readFileSync(route, 'utf8').includes("import('@/lib/agent/hotel-booking')"), route)
console.log('Hotel booking: BOOK n prebooks the shown offer, private link last, Nuitée card form, book once on return')

// 6 Dec: cancelling a booked hotel — ask shows the cost, only CANCEL HOTEL answering it sends one PUT.
{
  assert.equal(hb.parseHotelCancel('cancel my hotel'), 'ask')
  assert.equal(hb.parseHotelCancel('Cancel my hotel booking in Goa'), 'ask')
  assert.equal(hb.parseHotelCancel('CANCEL HOTEL'), 'confirm')
  assert.equal(hb.parseHotelCancel('cancel my flight'), null)
  const booked = {...saved, stage: 'booked', bookingId: 'BK1', checkin: '2030-01-10', checkout: '2030-01-12', refundable: true, cancelBy: '2030-01-08 23:59:00', price: 9150, currency: 'INR'}
  let row: any = {id: 'run-b', updatedAt: 'u1', booking: booked}, calls: any[] = [], said = ''
  const cdeps = (over: any = {}) => ({key: 'k', now: () => NOW, latestBooked: async () => row, lastAssistant: async () => said,
    move: async (r: any, b: any) => { row = b.stage === 'booked' ? {...row, booking: b} : null; r.updatedAt = 'moved'; return true },
    fetchImpl: (async (url: string, init: any) => { calls.push({url, method: init.method}); return new Response(JSON.stringify({data: {status: 'CANCELLED', refundAmount: 9150}}), {status: 200}) }) as any, ...over})
  const ask = await hb.tryHotelCancel({telegramId: '42', text: 'cancel my hotel'}, cdeps())
  assert.match(ask!.text, /^Cancel this hotel\?[\s\S]*Booking ID: BK1\nFree cancellation until 2030-01-08 23:59:00 \(provider time\), so you should get a full refund of ₹9,150\.\n\nReply CANCEL HOTEL to confirm\. Nothing is cancelled yet\.$/)
  assert.equal(calls.length, 0, 'asking never cancels')
  assert.equal(await hb.tryHotelCancel({telegramId: '42', text: 'CANCEL HOTEL'}, cdeps()), null, 'CANCEL HOTEL binds only to the ask')
  said = ask!.text
  const done = await hb.tryHotelCancel({telegramId: '42', text: 'CANCEL HOTEL'}, cdeps())
  assert.match(done!.text, /^Hotel cancelled ✅[\s\S]*Cancelled without charges; refund ₹9,150\./)
  assert.deepEqual(calls, [{url: 'https://book.liteapi.travel/v3.0/bookings/BK1?timeout=20', method: 'PUT'}])
  row = {id: 'run-b', updatedAt: 'u2', booking: {...booked, refundable: false, cancelBy: null}}
  assert.match((await hb.tryHotelCancel({telegramId: '42', text: 'cancel my hotel'}, cdeps()))!.text, /non-refundable: cancelling frees the room but you will not get your money back/)
  row = {id: 'run-b', updatedAt: 'u3', booking: booked}; said = (await hb.tryHotelCancel({telegramId: '42', text: 'cancel my hotel'}, cdeps()))!.text
  const refused = await hb.tryHotelCancel({telegramId: '42', text: 'CANCEL HOTEL'}, cdeps({fetchImpl: (async () => new Response(JSON.stringify({error: {code: 40901}}), {status: 409})) as any}))
  assert.match(refused!.text, /did not accept the cancellation[\s\S]*stays booked/)
  assert.equal(row?.booking?.stage, 'booked', 'a refused cancellation puts the booking back')
  console.log('Hotel cancel: ask shows the cost, CANCEL HOTEL sends one PUT, refusals keep the booking')
}
