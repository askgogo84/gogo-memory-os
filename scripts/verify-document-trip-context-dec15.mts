// 15 Dec live: a Taiwan travel authorisation was explained without the saved Taiwan trip and filed under a sentence.
// Synthetic only: pure functions and source checks. No model, no database, no message sent.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'; process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'; process.env.OPENAI_API_KEY ||= 'fixture'
const r = await import('../lib/services/image-note-reader')
const d = await import('../lib/services/document-store')

// The owner's itinerary: Bangalore → Hong Kong → Taipei on 31 Dec, back on 8 Jan.
const flights = [
  {from: 'Hong Kong', to: 'Bangalore', departAt: '2027-01-08T10:15:00Z', arriveAt: '2027-01-08T18:45:00Z', tz: 'Asia/Hong_Kong'},
  {from: 'Bangalore', to: 'Hong Kong', departAt: '2026-12-30T19:50:00Z', arriveAt: '2026-12-30T22:40:00Z', tz: 'Asia/Kolkata'},
  {from: 'Hong Kong', to: 'Taipei', departAt: '2026-12-30T23:55:00Z', arriveAt: '2026-12-31T01:45:00Z', tz: 'Asia/Hong_Kong'},
  {from: 'Taipei', to: 'Hong Kong', departAt: '2027-01-08T05:15:00Z', arriveAt: '2027-01-08T07:25:00Z', tz: 'Asia/Taipei'},
]
const stays = r.staysFromFlights(flights)
// One real stay; the two changes of planes in Hong Kong are not stays. Nights are counted in code.
assert.deepEqual(stays, [{place: 'Taipei', from: '2026-12-31', to: '2027-01-08', nights: 8}])
assert.equal(r.stayLines(stays), '1. Taipei: arrive 2026-12-31, leave 2027-01-08 (8 nights)')
assert.deepEqual(r.staysFromFlights([]), []); assert.deepEqual(r.staysFromFlights([flights[1]]), [])
assert.deepEqual(r.staysFromFlights([{from: 'A', to: 'B', departAt: 'not a date'} as any]), [])

// "Remind me on 12 Mar to enter Taiwan before it expires" is dropped when the stay it is for starts before that date.
const offer = {kind: 'reminder', date: '2027-03-15', time: null, what: 'enter Taiwan before the authorization expires'}
assert.equal(r.offerAfterTrip(offer, 1, stays), true)
assert.equal(r.offerAfterTrip(offer, null, stays), false); assert.equal(r.offerAfterTrip(offer, 2, stays), false); assert.equal(r.offerAfterTrip(offer, '1', stays), false)
// Something due before the trip is still offered; a calendar offer is untouched.
assert.equal(r.offerAfterTrip({...offer, date: '2026-12-20'}, 1, stays), false); assert.equal(r.offerAfterTrip({...offer, kind: 'calendar'}, 1, stays), false)

// The trip rules reach the model only as an extra instruction; the base instruction is unchanged.
for (const must of ['"trip"', 'do not count days yourself', 'do not offer a reminder about entering', 'do not mention their travel at all']) assert.ok(r.TRIP_SYSTEM.includes(must), must)
const src = readFileSync(new URL('../lib/services/image-note-reader.ts', import.meta.url), 'utf8')
assert.ok(src.includes("...(stays.length ? [{ role: 'system' as const, content: TRIP_SYSTEM }] : [])")); assert.ok(src.includes('offerAfterTrip(parsed?.offer, parsed?.trip, stays) ? null : buildImageOffer('))
assert.ok(src.includes(".eq('telegram_id', owner).eq('type', 'flight')"))
const wa = readFileSync(new URL('../app/api/webhooks/whatsapp/route.ts', import.meta.url), 'utf8')
assert.equal((wa.match(/explainReaderNoteWithOffer\?\.\(\{[^}]*owner: resolvedUser\.telegramId \}\)/g) || []).length, 3)

// Filing title: the thing's name, not the sentence about it.
assert.equal(d.tidyNoteTitle('This is a Taiwan (R.O.C.) Travel Authorization Certificate for Indian citizens, allowing entry without a visa'), 'Taiwan (R.O.C.) Travel Authorization Certificate')
assert.equal(d.tidyNoteTitle('The document is an electricity bill issued by BESCOM for November'), 'Electricity bill')
assert.equal(d.tidyNoteTitle('Rental agreement between Divya and Nithin'), 'Rental agreement between Divya and Nithin')
assert.equal(d.tidyNoteTitle('Shopping note'), 'Shopping note'); assert.equal(d.tidyNoteTitle('Menu for Friday dinner'), 'Menu for Friday dinner'); assert.equal(d.tidyNoteTitle(''), '')
const reader = '*Summary*\n- This is a Taiwan (R.O.C.) Travel Authorization Certificate for Indian citizens.\n- Valid until 2027/03/15.\n\n*Extracted text*\nx'
assert.equal(d.deriveNoteTitleFromReader(reader), 'Taiwan (R.O.C.) Travel Authorization Certificate')
console.log('document trip context: ok')
