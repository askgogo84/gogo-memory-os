// LiteAPI hotel search: request contract, parsing, cap handling and honest labelling. No network.
import assert from 'node:assert/strict'
import { formatLiveHotelReply, nightlyCapInr, requestedHotelCount, searchLiteApiHotels, stayNights } from '../lib/integrations/liteapi-hotels'

const ask = 'Find two hotel options in Indiranagar, Bengaluru, for 18 to 20 December 2026 for 2 adults, up to ₹6000 per night. Report only verified rates. Do not book.'
assert.equal(nightlyCapInr(ask), 6000)
assert.equal(nightlyCapInr('hotels in Goa under 6000'), null)
assert.equal(requestedHotelCount(ask), 2)
assert.equal(stayNights('2026-12-18', '2026-12-20'), 2)

const rate = (name: string, amount: number, currency = 'INR', tag = 'RFN') => ({name, boardName: 'Room Only', retailRate: {total: [{amount, currency}]}, cancellationPolicies: {refundableTag: tag, cancelPolicyInfos: [{cancelTime: '2026-12-16 23:59:00'}]}})
const payload = (sandbox = false, currency = 'INR') => ({sandbox, data: [
  {hotelId: 'h2', roomTypes: [{rates: [rate('Standard Double', 8416, currency, 'NRFN')]}]},
  {hotelId: 'h1', roomTypes: [{rates: [rate('Deluxe King', 9100, currency)]}, {rates: [rate('Deluxe King', 8409, currency)]}]},
  {hotelId: 'h3', roomTypes: [{rates: [rate('Suite', 30000, currency)]}]},
  {hotelId: 'h4', roomTypes: [{rates: [rate('Unnamed', 100, currency)]}]},
  {hotelId: 'h5', roomTypes: [{rates: [{name: 'Bad', retailRate: {total: [{amount: 'x', currency}]}}]}]},
], hotels: [{id: 'h1', name: 'Example Inn Indiranagar', address: '100 Feet Rd, Indiranagar', rating: 8.1}, {id: 'h2', name: 'Example Rooms'}, {id: 'h3', name: 'Example Grand'}, {id: 'h5', name: 'Example Bad'}]})

const calls: Array<{url: string; init: any}> = []
const fetchImpl = (body: any, placeOk = true) => (async (url: any, init: any) => {
  calls.push({url: String(url), init})
  const json = String(url).includes('/data/places') ? {data: placeOk ? [{placeId: 'place-1', displayName: 'Indiranagar'}] : []} : body
  return {ok: true, status: 200, json: async () => json} as any
}) as typeof fetch
const params = {destination: 'Indiranagar, Bengaluru', checkin: '2026-12-18', checkout: '2026-12-20', adults: 2}
const now = () => new Date('2026-12-03T13:30:00Z')

assert.equal(await searchLiteApiHotels(params, {key: '', fetchImpl: fetchImpl(payload())}), null)
assert.equal(calls.length, 0, 'no key: no provider call')

const live = await searchLiteApiHotels(params, {key: 'fixture-key', placeCache: new Map(), fetchImpl: fetchImpl(payload()), now})
assert.ok(live)
assert.equal(calls[0].url, 'https://api.liteapi.travel/v3.0/data/places?textQuery=Indiranagar%2C%20Bengaluru%2C%20India')
assert.equal(calls[0].init.headers['X-API-Key'], 'fixture-key')
assert.equal(calls[1].url, 'https://api.liteapi.travel/v3.0/hotels/rates')
assert.equal(calls.length, 2, 'search only: places then rates, never prebook or book')
assert.deepEqual(JSON.parse(calls[1].init.body), {placeId: 'place-1', checkin: '2026-12-18', checkout: '2026-12-20', occupancies: [{adults: 2}], currency: 'INR', guestNationality: 'IN', includeHotelData: true, maxRatesPerHotel: 1, roomMapping: false, limit: 40})
assert.deepEqual(live.offers.map(o => [o.hotelId, o.total]), [['h1', 8409], ['h2', 8416], ['h3', 30000]], 'cheapest rate per named hotel; unnamed and unpriced rows dropped')

const reply = formatLiveHotelReply(live, {text: ask, ...params})
assert.match(reply, /^Hotels in Indiranagar, Bengaluru · 2026-12-18 to 2026-12-20 · 2 adults/)
assert.match(reply, /My pick: Example Inn Indiranagar \(8\.1\): Deluxe King, ₹8,409 for 2 nights \(₹4,205\/night\), room only, free cancellation until 2026-12-16 23:59:00 \(provider time\)\./)
assert.match(reply, /2\. Example Rooms: Standard Double, ₹8,416 for 2 nights \(₹4,208\/night\), room only, non-refundable\./)
assert.doesNotMatch(reply, /Example Grand/, 'over the nightly cap and beyond the two asked for')
assert.match(reply, /These fit your ₹6,000 per-night cap\./)
assert.match(reply, /Live rates checked .* IST\.[\s\S]*Nothing booked\.$/)

const sandbox = await searchLiteApiHotels(params, {key: 'k', placeCache: new Map(), fetchImpl: fetchImpl(payload(true)), now})
assert.match(formatLiveHotelReply(sandbox!, {text: ask, ...params}), /sandbox test rates, not real availability/)
const usd = await searchLiteApiHotels(params, {key: 'k', placeCache: new Map(), fetchImpl: fetchImpl(payload(false, 'USD')), now})
const usdReply = formatLiveHotelReply(usd!, {text: ask, ...params})
assert.match(usdReply, /USD 8409\.00 for 2 nights/)
assert.match(usdReply, /Prices came back in USD, so I did not apply your ₹6,000 per-night cap\./)
const pricey = await searchLiteApiHotels(params, {key: 'k', placeCache: new Map(), fetchImpl: fetchImpl({data: [{hotelId: 'h3', roomTypes: [{rates: [rate('Suite', 30000)]}]}], hotels: [{id: 'h3', name: 'Example Grand'}]}), now})
assert.match(formatLiveHotelReply(pricey!, {text: ask, ...params}), /Nothing came back within ₹6,000 per night; these are the lowest available\./)

assert.equal(await searchLiteApiHotels(params, {key: 'k', placeCache: new Map(), fetchImpl: fetchImpl(payload(), false)}), null)
assert.equal(await searchLiteApiHotels(params, {key: 'k', placeCache: new Map(), fetchImpl: fetchImpl({data: []})}), null)
assert.equal(await searchLiteApiHotels({...params, checkout: '2026-12-18'}, {key: 'k', placeCache: new Map(), fetchImpl: fetchImpl(payload())}), null)
assert.equal(await searchLiteApiHotels(params, {key: 'k', placeCache: new Map(), fetchImpl: (async () => ({ok: false, status: 401, json: async () => ({})})) as any}), null)
// 6 Dec: the place lookup is reused for 30 days; rates are fetched live every time.
{
  const placeCache = new Map<string, {placeId: string; at: number}>()
  const day = 86_400_000
  const t0 = new Date('2026-12-06T00:00:00Z').getTime()
  const run = (at: number, body: any = payload()) => searchLiteApiHotels(params, {key: 'k', placeCache, fetchImpl: fetchImpl(body), now: () => new Date(at)})
  const places = () => calls.filter(c => c.url.includes('/data/places')).length
  const rates = () => calls.filter(c => c.url.endsWith('/hotels/rates')).length
  calls.length = 0
  assert.ok(await run(t0))
  assert.ok(await run(t0 + day))
  assert.ok(await searchLiteApiHotels({...params, destination: 'INDIRANAGAR, Bengaluru'}, {key: 'k', placeCache, fetchImpl: fetchImpl(payload()), now: () => new Date(t0 + day)}))
  assert.equal(places(), 1, 'same place, any casing: looked up once')
  assert.equal(rates(), 3, 'rates are fetched live on every search')
  assert.ok(await run(t0 + 31 * day))
  assert.equal(places(), 2, 'after 30 days the place is looked up again')
  assert.equal(await run(t0 + 32 * day, {data: []}), null)
  assert.equal(placeCache.size, 0, 'a remembered place that returns nothing is forgotten')
  assert.ok(await run(t0 + 32 * day))
  assert.equal(places(), 3, 'and looked up afresh on the next search')
  calls.length = 0
  assert.equal(await searchLiteApiHotels(params, {key: 'k', placeCache: new Map(), fetchImpl: fetchImpl(payload(), false)}), null)
  assert.equal(await searchLiteApiHotels(params, {key: 'k', placeCache, fetchImpl: fetchImpl(payload(), false)}).then(Boolean), true, 'only found places are remembered')
}
console.log('LiteAPI hotel fixtures passed')
