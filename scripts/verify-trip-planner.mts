// "Plan a trip to Goa next weekend" (6 Dec): one reply from the live pieces; nothing booked. Inert fixtures only.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture-only'
const t = await import('../lib/agent/trip-planner')
const hb = await import('../lib/agent/hotel-booking')

// Parsing
assert.deepEqual(t.parseTripAsk('Plan a trip to Goa next weekend'), {destination: 'Goa', origin: null, when: 'next weekend', adults: 2, adultsStated: false})
assert.deepEqual(t.parseTripAsk('plan a weekend getaway to Pondicherry from Chennai this weekend for 3 people'), {destination: 'Pondicherry', origin: 'Chennai', when: 'this weekend', adults: 3, adultsStated: true})
assert.deepEqual(t.parseTripAsk('Plan my trip to Goa from 18 to 20 December for me'), {destination: 'Goa', origin: null, when: '18 to 20 December', adults: 1, adultsStated: true})
assert.equal(t.parseTripAsk('Plan a trip to Goa')?.when, '')
assert.equal(t.parseTripAsk('plan my day'), null)
assert.equal(t.parseTripAsk('flights to Goa next weekend'), null)

// Weekends: Fri–Sun. Today Sun 6 Dec 2026.
const day = (iso: string) => new Date(iso + 'T00:00:00Z')
assert.deepEqual(t.weekendDates('next weekend', day('2026-12-06')), {checkin: '2026-12-11', checkout: '2026-12-13'}, 'Sunday: next weekend is the coming one')
assert.deepEqual(t.weekendDates('this weekend', day('2026-12-06')), {checkin: '2026-12-06', checkout: '2026-12-07'}, 'Sunday: this weekend is today')
assert.deepEqual(t.weekendDates('this weekend', day('2026-12-09')), {checkin: '2026-12-11', checkout: '2026-12-13'}, 'Wednesday: this weekend')
assert.deepEqual(t.weekendDates('next weekend', day('2026-12-09')), {checkin: '2026-12-18', checkout: '2026-12-20'}, 'Wednesday: next weekend is the one after')
assert.deepEqual(t.weekendDates('this weekend', day('2026-12-12')), {checkin: '2026-12-12', checkout: '2026-12-13'}, 'Saturday: from today')
assert.equal(t.dinnerDay('2026-12-11', '2026-12-13'), 'on Saturday')
// 6 Dec live: a 31 Dec event was listed for an 11–13 Dec trip.
assert.equal(t.eventInStay('Countdown To 2027 · Vagalumme, Arpora · Thu, 31 Dec onwards · Starts at ₹2000', '2026-12-11', '2026-12-13'), false)
assert.equal(t.eventInStay('Sexy Saturday · Club Tito\'s, Baga · Sat, 12 Dec onwards · Free', '2026-12-11', '2026-12-13'), true)
assert.equal(t.eventInStay('Parasailing · Baga · Mon, 07 Dec onwards · Starts at ₹1523', '2026-12-11', '2026-12-13'), true, 'running since before the trip')
assert.equal(t.eventInStay('New Year Brunch · Panaji · Fri, 01 Jan onwards', '2026-12-30', '2027-01-02'), true, 'across the year end')
assert.equal(t.eventInStay('Open mic · Panaji', '2026-12-11', '2026-12-13'), true, 'no date: kept')
assert.equal(t.dinnerDay('2026-12-14', '2026-12-16'), 'on Monday')

// The whole reply, with fake pieces.
const actor = {legacyTelegramId: 42, timezone: 'Asia/Kolkata'} as any
const seen: any = {}
const hotelText = 'Hotels in Goa · 2026-12-11 to 2026-12-13 · 2 adults\n\nMy pick: Alpha Inn (8.7): Deluxe, ₹9,000 for 2 nights (₹4,500/night).\n\nLive rates checked 6 Dec, 3:00 pm IST.\nTo book one, reply BOOK 1 or BOOK 2 (1 is my pick). Nothing booked yet.'
const deps = {
  now: () => new Date('2026-12-06T09:30:00Z'),
  homeCity: async () => 'Bengaluru',
  hotels: async (p: any) => { seen.hotels = p.text; return {text: hotelText, runId: 'run-h'} },
  flights: async (p: any) => { seen.flights = p.text },
  events: async () => '• Sunburn Arena · Vagator',
  weather: async () => 'Sunny, 22–33°C, little chance of rain',
}
const r = await t.tryPlanTrip({actor, surface: 'whatsapp', text: 'Plan a trip to Goa next weekend'}, deps)
assert.equal(seen.hotels, 'hotels in Goa from 11 December 2026 to 13 December 2026 for 2 adults')
assert.equal(seen.flights, 'round trip flights from Bengaluru to Goa departing 2026-12-11 returning 2026-12-13 for 2 adults')
assert.match(r!.text, /^Trip to Goa · Fri 11 Dec – Sun 13 Dec · 2 adults · from Bengaluru\n\(Planned for 2 adults; say "for 3 people" to change\.\)/)
assert.match(r!.text, /🌤 Weather: Sunny, 22–33°C/)
assert.match(r!.text, /✈️ Flights Bengaluru → Goa, return Sun 13 Dec: checking live fares now/)
assert.match(r!.text, /🏨 My pick: Alpha Inn[\s\S]*To book one, reply BOOK 1 or BOOK 2/)
assert.doesNotMatch(r!.text, /🏨 Hotels in Goa/, 'the hotel heading is folded into the trip heading')
assert.match(r!.text, /🎟 Things to do:\n• Sunburn Arena · Vagator\nTo buy tickets: book 2 tickets for <event name>/)
assert.match(r!.text, /Table for 2 at <restaurant> on Saturday 8pm/)
assert.match(r!.text, /Nothing is booked until you reply to book a piece of it\.$/)
assert.equal(r!.runId, 'run-h')
assert.equal(hb.offersHotels(r!.text), true, 'BOOK n binds to a trip plan that lists hotels')
assert.equal(hb.offersHotels('Trip to Goa · …\n🏨 Hotels: no live rates came back'), false)

// One question only when something is missing.
assert.match((await t.tryPlanTrip({actor, surface: 'web', text: 'Plan a trip to Goa'}, deps))!.text, /^When would you like to go\?/)
assert.match((await t.tryPlanTrip({actor, surface: 'web', text: 'Plan a trip to Goa next weekend'}, {...deps, homeCity: async () => null}))!.text, /^Which city are you travelling from\?/)
const own = await t.tryPlanTrip({actor, surface: 'web', text: 'Plan a trip to Goa next weekend from Mumbai for 4 people'}, deps)
assert.match(own!.text, /· 4 adults · from Mumbai\n\n🌤/, 'stated travellers: no "planned for" line')
const noHotel = await t.tryPlanTrip({actor, surface: 'web', text: 'Plan a trip to Goa next weekend'}, {...deps, hotels: async () => null, events: async () => null, weather: async () => null})
assert.match(noHotel!.text, /🏨 Hotels: no live rates came back for Goa/)
assert.doesNotMatch(noHotel!.text, /🎟|🌤/)

// Routes: narrow gate, before hotel booking, and the trip module never books.
for (const route of ['app/api/dashboard/chat/route.ts', 'app/api/webhooks/whatsapp/route.ts']) {
  const src = readFileSync(route, 'utf8')
  const trip = src.indexOf("import('@/lib/agent/trip-planner')"), hotel = src.indexOf("import('@/lib/agent/hotel-booking')")
  assert.ok(trip > 0 && trip < hotel, route)
}
const mod = readFileSync('lib/agent/trip-planner.ts', 'utf8')
assert.doesNotMatch(mod, /prebook|place_event_order|placeFoodOrder|bookDineoutTable|rates\/book/)
// 6 Dec live: the forecast source covered only the next 3 days, so an 11-13 Dec trip had no weather line.
{
  const realFetch = globalThis.fetch, key = process.env.WEATHERAPI_KEY
  process.env.WEATHERAPI_KEY = 'test-key'
  const day = (date: string) => ({date, day: {maxtemp_c: 33, mintemp_c: 22, avgtemp_c: 27, maxwind_kph: 10, daily_chance_of_rain: 5, condition: {text: 'Sunny'}}})
  globalThis.fetch = (async () => new Response(JSON.stringify({forecast: {forecastday: [day('2026-12-06'), day('2026-12-07'), day('2026-12-08')]}}), {status: 200})) as any
  assert.equal(await t.weatherFor('Goa', '2026-12-11', '2026-12-13', '2026-12-06'), t.WEATHER_LATER, 'trip days outside the forecast: said plainly')
  globalThis.fetch = (async () => new Response(JSON.stringify({forecast: {forecastday: [day('2026-12-11'), day('2026-12-12'), day('2026-12-13')]}}), {status: 200})) as any
  assert.equal(await t.weatherFor('Goa', '2026-12-11', '2026-12-13', '2026-12-10'), 'Sunny, 22–33°C, little chance of rain')
  globalThis.fetch = (async () => new Response('{}', {status: 500})) as any
  assert.equal(await t.weatherFor('Goa', '2026-12-11', '2026-12-13', '2026-12-10'), null, 'no forecast source: no weather line')
  assert.equal(await t.weatherFor('Goa', '2027-01-20', '2027-01-22', '2026-12-10'), null, 'far-off trip: not asked')
  globalThis.fetch = realFetch
  if (key === undefined) delete process.env.WEATHERAPI_KEY; else process.env.WEATHERAPI_KEY = key
}
console.log('Trip planner: dates, origin, one reply with weather, fares, hotels (BOOK n), things to do; nothing booked')
