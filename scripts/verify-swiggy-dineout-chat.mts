import assert from 'node:assert/strict'
import type {CommerceMcpClient} from '../lib/commerce/mcp'

process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const {trySwiggyDineoutChat} = await import('../lib/commerce/swiggy-dineout-chat')

const query = 'Find Italian restaurants in Indiranagar, Bengaluru on Swiggy Dineout'
const calls: string[] = []
const deps = {
  enabled: () => true,
  connection: async () => ({accessToken: 'fixture'}),
  places: async () => [
    {title: 'Indiranagar, Bengaluru', address: 'Bengaluru, India', lat: 12.97, lng: 77.64},
  ],
  client: () => ({
    readTool: (async (name: string, args: Record<string, unknown>) => {
      calls.push(name)
      assert.equal(args.latitude, 12.97)
      assert.equal(args.longitude, 77.64)
      if (name === 'search_restaurants_dineout') return {
        restaurants: [{id: 'fixture-1', name: 'Example Kitchen', locality: 'Indiranagar'}],
      }
      assert.equal(name, 'get_available_slots')
      assert.equal(args.restaurantId, 'fixture-1')
      const time = Date.parse('2026-12-04T13:30:00Z')
      return {restaurantId: 'fixture-1', slots: [{slotId: 1, reservationTime: time, availableInventory: 1, isFree: true, displayTime: '7:00 PM'}]}
    }) as CommerceMcpClient['readTool'],
  }),
}
const ask = (text: string, overrides = {}) => trySwiggyDineoutChat({telegramId: '-42', text}, {...deps, ...overrides})
assert.equal(await ask('Find pizza on Swiggy'), null)
assert.equal((await ask(query, {enabled: () => false}))?.status, 'blocked')
assert.equal((await ask('Find Italian restaurants near my home on Swiggy Dineout'))?.status, 'blocked')
assert.equal((await ask(query, {places: async () => [{title: 'Delhi', address: 'India', lat: 28, lng: 77}]}))?.status, 'blocked')
assert.deepEqual(calls, [])
// 3 Dec live replay: the place record spells the city "Bangalore"; the neighbourhood must still match literally.
assert.equal((await ask(query, {places: async () => [{title: 'Indiranagar', address: 'Bangalore, Karnataka', lat: 12.97, lng: 77.64}]}))?.status, 'completed')
assert.equal((await ask(query, {places: async () => [{title: 'Koramangala', address: 'Bangalore, Karnataka', lat: 12.97, lng: 77.64}]}))?.status, 'blocked')
{ // The provider has no listing for the bare area; a venue inside it supplies the search centre.
  const asked: string[] = []
  const viaVenue = await ask(query, {places: async (q: string) => { asked.push(q); return asked.length === 1 ? [] : [{title: 'Example Trattoria', address: '12th Main Rd, Indiranagar, Bengaluru, Karnataka 560038', lat: 12.97, lng: 77.64}] }})
  assert.equal(viaVenue?.status, 'completed')
  assert.deepEqual(asked, ['Indiranagar, Bengaluru, India', 'Italian restaurants in Indiranagar, Bengaluru'])
  const elsewhere = await ask(query, {places: async () => [{title: 'Example Trattoria', address: 'Koramangala, Bengaluru', lat: 12.93, lng: 77.62}]})
  assert.equal(elsewhere?.status, 'blocked')
}
calls.length = 0
assert.match((await ask(query))!.text, /Powered by Dineout[\s\S]*Example Kitchen/)
const slots = await ask('Check slots at Example Kitchen in Indiranagar, Bengaluru on 2026-12-04 on Swiggy Dineout')
assert.match(slots!.text, /7:00 PM · free reservation/)
assert.ok(slots!.text.trimEnd().endsWith('https://www.swiggy.com/dineout'), 'the link is the last line')
assert.match(slots!.text, /Nothing is booked yet/)
assert.equal(slots!.mutated, false)
assert.deepEqual(calls, ['search_restaurants_dineout', 'search_restaurants_dineout', 'get_available_slots'])
{ // 4 Dec production: the same check in ordinary words must get through the entry gate, not only the parser.
  calls.length = 0
  const plain = await ask('Check Swiggy Dineout slots at Example Indiranagar for 2 people on 2026-12-04 at 8 pm')
  assert.match(plain!.text, /Example Kitchen · 2026-12-04 · 2 guests[\s\S]*Closest times:[\s\S]*7:00 PM/)
  assert.ok(calls.includes('get_available_slots'))
  assert.equal(await ask('what is swiggy dineout?'), null)
  calls.length = 0
}
{ // 3 Dec production: slot reads failed a strict shape check. Documented payload sits under `data`.
  const { readDineoutSlots } = await import('../lib/commerce/swiggy-read')
  const slot = {slotId: 7, displayTime: '8:00 PM', reservationTime: Date.parse('2026-12-05T14:30:00Z') / 1000, availableInventory: 4, isFree: true, deals: []}
  const reader = (payload: any) => ({readTool: async () => payload}) as any
  assert.equal((await readDineoutSlots(reader({data: {restaurantId: 'r1', slots: [slot]}}), 'r1', '2026-12-05', 12.9, 77.6)).length, 1)
  assert.equal((await readDineoutSlots(reader({restaurantId: 'r1', slots: [slot]}), 'r1', '2026-12-05', 12.9, 77.6)).length, 1)
  assert.equal((await readDineoutSlots(reader({data: {restaurantId: 123, slots: [slot]}}), '123', '2026-12-05', 12.9, 77.6)).length, 1)
  assert.equal((await readDineoutSlots(reader({data: {slots: [slot]}}), 'r1', '2026-12-05', 12.9, 77.6)).length, 1)
  await assert.rejects(readDineoutSlots(reader({data: {restaurantId: 'other', slots: [slot]}}), 'r1', '2026-12-05', 12.9, 77.6), /commerce_slots_invalid/)
  await assert.rejects(readDineoutSlots(reader({data: {}}), 'r1', '2026-12-05', 12.9, 77.6), /commerce_slots_invalid/)
  // A day with nothing bookable: {restaurantId, date, message} and no slots array.
  assert.deepEqual(await readDineoutSlots(reader({restaurantId: 'r1', date: '2026-12-05', latitude: 12.9, longitude: 77.6, message: 'No slots available'}), 'r1', '2026-12-05', 12.9, 77.6), [])
  // Production: a summary that reports slots but carries none must never be shown as an empty day.
  await assert.rejects(readDineoutSlots(reader({restaurantId: 'r1', date: '2026-12-06', message: 'Found 301 available slot(s) for 2026-12-06'}), 'r1', '2026-12-06', 12.9, 77.6), (error: any) => error.message === 'commerce_slots_unlisted' && error.reported === 301)
  // 4 Dec production: the times arrive as one prose line per day; only the asked day's line is read.
  const listing = 'Found 252 slot(s) across 7 day(s). Availability per date:\n  2026-12-05: Lunch (12:00 PM–03:45 PM, 16 slots); Dinner (06:00 PM–10:45 PM, 20 slots)\n  2026-12-06: Dinner (06:00 PM–10:45 PM, 1 slot)'
  const summary = {restaurantId: 'r1', date: '2026-12-05', message: 'Found 252 available slot(s)', providerText: listing}
  await assert.rejects(readDineoutSlots(reader(summary), 'r1', '2026-12-05', 12.9, 77.6), (error: any) => error.message === 'commerce_slots_unlisted'
    && JSON.stringify(error.sessions) === JSON.stringify([{name: 'Lunch', from: '12:00 PM', to: '03:45 PM', count: 16}, {name: 'Dinner', from: '06:00 PM', to: '10:45 PM', count: 20}]))
  await assert.rejects(readDineoutSlots(reader(summary), 'r1', '2026-12-06', 12.9, 77.6), (error: any) => error.sessions.length === 1 && error.sessions[0].count === 1)
  // A day missing from a listing that names other days has nothing bookable.
  assert.deepEqual(await readDineoutSlots(reader(summary), 'r1', '2026-12-09', 12.9, 77.6), [])
  // Toit, same evening: nothing structured, and prose that says the day has no bookable slots.
  assert.deepEqual(await readDineoutSlots(reader({providerText: 'No bookable slots for 2026-12-04. Do not retry this tool for the same date.'}), 'r1', '2026-12-04', 12.9, 77.6), [])
  await assert.rejects(readDineoutSlots(reader({providerText: 'No bookable slots for 2026-12-04.'}), 'r1', '2026-12-05', 12.9, 77.6), /commerce_slots_invalid/)
  // The listing alone, with no structured summary, is still read.
  await assert.rejects(readDineoutSlots(reader({providerText: listing}), 'r1', '2026-12-05', 12.9, 77.6), (error: any) => error.sessions.length === 2 && error.reported === 252)
  // No listing at all: still the truthful "could not read" path, with no sessions.
  await assert.rejects(readDineoutSlots(reader({restaurantId: 'r1', message: 'Found 9 available slot(s)'}), 'r1', '2026-12-05', 12.9, 77.6), (error: any) => error.sessions.length === 0 && error.reported === 9)
  { let seen: any; await readDineoutSlots({readTool: async (_t: string, _a: any, expect: any) => { seen = expect; return {restaurantId: 'r1', slots: [slot]} }} as any, 'r1', '2026-12-05', 12.9, 77.6); assert.deepEqual(seen, {key: 'slots'}, 'the reader names the field it needs') }
  await assert.rejects(readDineoutSlots(reader({restaurantId: 'other', date: '2026-12-05', message: 'No slots available'}), 'r1', '2026-12-05', 12.9, 77.6), /commerce_slots_invalid/)
}
{ // Ordinary wording for a slot check. Thursday 3 Dec 2026, 23:50 IST: "tomorrow" is the 4th in India.
  const { parseNaturalDineoutSlots } = await import('../lib/commerce/swiggy-dineout-chat')
  const late = Date.parse('2026-12-03T18:20:00Z')
  assert.deepEqual(parseNaturalDineoutSlots('Check Swiggy Dineout slots at Bologna Indiranagar for 2 people tomorrow at 8 pm', late), {query: 'Bologna', area: 'Indiranagar', date: '2026-12-04'})
  assert.deepEqual(parseNaturalDineoutSlots('Is there a table at Bologna Italian Restaurant in Indiranagar, Bengaluru tonight on Dineout?', late), {query: 'Bologna Italian Restaurant', area: 'Indiranagar, Bengaluru', date: '2026-12-03'})
  assert.deepEqual(parseNaturalDineoutSlots('book a table for 4 at Toit near Indiranagar on 2026-12-06 via swiggy dineout', late), {query: 'Toit', area: 'Indiranagar', date: '2026-12-06'})
  assert.equal(parseNaturalDineoutSlots('Find Italian restaurants in Indiranagar, Bengaluru on Swiggy Dineout', late), null)
  assert.equal(parseNaturalDineoutSlots('dineout slots at Bologna', late), null, 'an area is still required')
  assert.equal(parseNaturalDineoutSlots('book a table at Toit Indiranagar tomorrow', late), null, 'Dineout must be named')
}
console.log('Dineout chat fixtures passed')

// 5 Dec production layout: slots arrive from the result's _meta with the slot id on each deal, the time as a string
// of seconds, the day as dateStr, and no inventory count.
{
  const {readDineoutSlots} = await import('../lib/commerce/swiggy-read')
  const at = (iso: string) => String(Date.parse(iso) / 1000)
  const row = (displayTime: string, iso: string, group: string, deals: any[]) => ({displayTime, slotGroupName: group, dateStr: iso.slice(0, 10), reservationTime: at(iso), deals})
  const free = {itemId: '176866-47409', slotId: 1, isFree: true, title: 'Free reservation', bookingPrice: 0, dealCategory: 'RESERVATION'}
  const paid = {itemId: '176866-9', slotId: 2, isFree: false, title: 'Flat 20% off', bookingPrice: 25, displayFee: '₹25', dealCategory: 'DEAL'}
  const live = {slots: [
    row('12:00 PM', '2026-12-06T12:00:00+05:30', 'Lunch', [free]),
    row('07:30 PM', '2026-12-06T19:30:00+05:30', 'Dinner', [free, paid]),
    row('08:00 PM', '2026-12-06T20:00:00+05:30', 'Dinner', [paid]),
    row('08:30 PM', '2026-12-06T20:30:00+05:30', 'Dinner', []),
    row('08:00 PM', '2026-12-07T20:00:00+05:30', 'Dinner', [free]),
  ], providerText: 'Found 252 slots'}
  const read = await readDineoutSlots({readTool: async () => live} as any, 'r1', '2026-12-06', 12.9, 77.6)
  assert.deepEqual(read.map(slot => slot.displayTime), ['12:00 PM', '07:30 PM', '08:00 PM'], 'only the asked day, only times with a deal')
  assert.deepEqual(read[1].freeDeal, {slotId: 1, itemId: '176866-47409', title: 'Free reservation'})
  assert.equal(read[1].free, true); assert.equal(read[1].group, 'Dinner'); assert.equal(read[1].reservationTime, Date.parse('2026-12-06T19:30:00+05:30') / 1000)
  assert.equal(read[2].free, false, 'a paid-only time is never called free'); assert.equal(read[2].freeDeal, undefined); assert.equal(read[2].paidFee, '₹25')
  // A deal marked free that still carries a price is not treated as free.
  const odd = await readDineoutSlots({readTool: async () => ({slots: [row('09:00 PM', '2026-12-06T21:00:00+05:30', 'Dinner', [{...free, bookingPrice: 99}])]})} as any, 'r1', '2026-12-06', 12.9, 77.6)
  assert.equal(odd[0].free, false)
}
// The time and party size the person named.
const {dineoutTimeAndGuests, pickDineoutTimes} = await import('../lib/commerce/swiggy-dineout-chat')
assert.deepEqual(dineoutTimeAndGuests('book a table for 2 at Bologna Indiranagar tomorrow at 8 pm'), {minutes: 1200, guests: 2})
assert.deepEqual(dineoutTimeAndGuests('table for four at Toit Indiranagar tonight'), {guests: 4, meal: 'Dinner'})
assert.deepEqual(dineoutTimeAndGuests('slots at Toit Indiranagar at 12:30 pm for lunch'), {minutes: 750, meal: 'Lunch'})
assert.deepEqual(dineoutTimeAndGuests('slots at Toit Indiranagar'), {})
{
  const day = ['12:00 PM', '12:30 PM', '01:00 PM', '07:00 PM', '07:30 PM', '08:00 PM', '08:30 PM', '09:00 PM', '10:30 PM'].map(displayTime => ({displayTime, group: /^(?:12|01)/.test(displayTime) ? 'Lunch' : 'Dinner'}))
  assert.deepEqual(pickDineoutTimes(day, {minutes: 1200}, 3).map(slot => slot.displayTime), ['07:30 PM', '08:00 PM', '08:30 PM'], 'nearest the asked time, in clock order')
  assert.deepEqual(pickDineoutTimes(day, {meal: 'Lunch'}).map(slot => slot.displayTime), ['12:00 PM', '12:30 PM', '01:00 PM'])
  assert.equal(pickDineoutTimes(day, {}, 4).length, 4)
  assert.deepEqual(pickDineoutTimes(day, {minutes: 300}, 3).length, 3, 'nothing within two hours: a spread of the day instead')
}
console.log('Dineout live-layout slots, asked time and party size passed')
{ // 6 Dec: a venue Dineout does not list is marked notFound, so a default table ask can go to the venue's own page.
  const none = await ask('Table for 2 at Toit Indiranagar tonight at 8pm on Dineout', {client: () => ({readTool: (async () => ({restaurants: []})) as CommerceMcpClient['readTool']})})
  assert.equal(none?.notFound, true, 'no Dineout results for a named venue')
  const other = await ask('Table for 2 at Toit Indiranagar tonight at 8pm on Dineout', {client: () => ({readTool: (async () => ({restaurants: [{id: 'x', name: 'Example Kitchen', locality: 'Indiranagar'}]})) as CommerceMcpClient['readTool']})})
  assert.equal(other?.status, 'blocked')
  assert.equal(other?.notFound, true, 'results, but none is the venue')
  assert.equal((await ask(query, {client: () => ({readTool: (async () => ({restaurants: []})) as CommerceMcpClient['readTool']})}))?.notFound, undefined, 'a cuisine search with no results stays a reply')
  const found = await ask('Check slots at Example Kitchen in Indiranagar, Bengaluru on 2026-12-04 on Swiggy Dineout')
  assert.equal(found?.notFound, undefined)
  for (const route of ['app/api/dashboard/chat/route.ts', 'app/api/webhooks/whatsapp/route.ts'])
    assert.match((await import('node:fs')).readFileSync(route, 'utf8'), /if \(outing\?\.text && !\(table && \(outing\.notFound \|\| outing\.noSlots\)\)\)/, route)
  const empty = await ask('Check slots at Example Kitchen in Indiranagar, Bengaluru on 2026-12-04 on Swiggy Dineout', {client: () => ({readTool: (async (name: string) => name === 'search_restaurants_dineout' ? {restaurants: [{id: 'fixture-1', name: 'Example Kitchen', locality: 'Indiranagar'}]} : {restaurantId: 'fixture-1', slots: []}) as CommerceMcpClient['readTool']})})
  assert.match(empty!.text, /no available slots/)
  assert.equal(empty?.noSlots, true, '6 Dec: no Dineout slots lets a default table ask try the venue page')
  assert.equal(found?.noSlots, undefined)
  console.log('Dineout not-found hands a default table ask to the venue page')
}
