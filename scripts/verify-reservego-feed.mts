// 19 Oct live: the browser timed out (browser_read_deadline) driving Toit's ReserveGo widget. The widget reads
// a public times feed; Gogo now reads the same feed. Fixture = the real response shape observed on 19 Oct.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture-only'
process.env.OPENAI_API_KEY ||= 'fixture-only'
process.env.ANTHROPIC_API_KEY ||= 'fixture-only'
const rg = await import('../lib/agent/reservego')
const OUTLET = '63c18b9791da76efde2d82ec'
const WIDGET = `https://widget.reservego.co/reserveOutlets/${OUTLET}?source=9`
const feed = {code: 'SUCCESS', message: 'Success', timeslots: [
  {slotName: 'Breakfast', status: 1, slots: [{Time: '08:30 AM', status: 1, available: 287, amount: '0'}]},
  {slotName: 'Lunch', status: 1, slots: [{Time: '12:00 PM', status: 1, available: 89, amount: '0'}, {Time: '12:30 PM', status: 0, available: 0, amount: '0'}]},
  {slotName: 'Dinner', status: 1, slots: [{Time: '05:30 PM', status: 1, available: 62, amount: '0'}, {Time: '06:00 PM', status: 1, available: 62, amount: '0'}, {Time: '06:30 PM', status: 1, available: 62, amount: '0'}, {Time: '07:00 PM', status: 1, available: 62, amount: '500'}, {Time: '07:30 PM', status: 1, available: 0, amount: '0'}]},
  {slotName: 'Late', status: 0, slots: [{Time: '10:00 PM', status: 1, available: 9, amount: '0'}]},
]}
let calls: any[] = []
const fetcher = (async (url: any, init: any = {}) => {
  calls.push({url: String(url), init})
  if (String(url).startsWith('https://api.reservego.co/api/bookings/widgets/timeSlots')) return new Response(JSON.stringify(feed), {status: 200})
  if (String(url) === 'https://toit.in/bangalore-reservation/') return new Response(`<a href="${WIDGET.replace('&', '&amp;')}">Toit Bangalore</a>`, {status: 200})
  return new Response('not found', {status: 404})
}) as any

assert.equal(rg.reservegoOutletId(WIDGET), OUTLET)
assert.equal(rg.reservegoOutletId('https://widget.reservego.com/reserveOutlets/' + OUTLET), OUTLET)
assert.equal(rg.reservegoOutletId('https://evil.example/reserveOutlets/' + OUTLET), null, 'only reservego hosts')
assert.equal(rg.reservegoClock('07:00 PM'), '19:00'); assert.equal(rg.reservegoClock('12:00 PM'), '12:00'); assert.equal(rg.reservegoClock('12:30 AM'), '00:30')

// The restaurant's own page links the widget → outlet found; a direct widget URL needs no page fetch.
assert.deepEqual(await rg.findReservegoWidget('https://toit.in/bangalore-reservation/', fetcher), {outletId: OUTLET, widgetUrl: WIDGET})
calls = []
assert.equal((await rg.findReservegoWidget(WIDGET, fetcher))?.outletId, OUTLET)
assert.equal(calls.length, 0)
assert.equal(await rg.findReservegoWidget('https://nowidget.example/', fetcher), null)

calls = []
const out = await rg.fetchReservegoSlots(OUTLET, '2026-10-20', fetcher)
assert.deepEqual(out.slots, ['08:30', '12:00', '17:30', '18:00', '18:30', '19:00'], 'full, closed and closed-group times excluded')
assert.deepEqual(out.feeSlots, ['19:00'])
assert.deepEqual(JSON.parse(calls[0].init.body), {outletId: OUTLET, channel: 'Widget', date: '2026-10-20', widgetSlotNames: 1})
assert.equal(calls[0].init.method, 'POST')
await assert.rejects(rg.fetchReservegoSlots(OUTLET, '2026-10-20', (async () => new Response('{}', {status: 200})) as any), /reservego_shape/)
await assert.rejects(rg.fetchReservegoSlots(OUTLET, '2026-10-20', (async () => new Response('x', {status: 503})) as any), /reservego_http_503/)
await assert.rejects(rg.fetchReservegoSlots('nothex', '2026-10-20', fetcher), /reservego_bad_input/)

const src = readFileSync('lib/agent/restaurant-reservation.ts', 'utf8')
const fast = src.indexOf('fetchReservegoSlots(widget.outletId'), browser = src.indexOf('const inspectProvider=(candidate:ReservationProvider,publicOnly=false)=>runSecureBrowser({')
assert.ok(src.indexOf('inspected=await inspectProvider(provider)') > browser && browser > 0, 'the first provider read invokes the read-only browser helper')
assert.ok(fast > 0 && fast < browser, 'feed read runs before the browser read')
assert.match(src, /RESERVEGO_FEED_FAILED/, 'feed failure falls back to the browser read')
assert.match(src, /reservego\\\.co\(\?:m\)\?\$/, 'widget.reservego.co counts as first party')
process.stdout.write('ReserveGo feed: outlet discovery, slot parsing (open/full/closed/fee), errors, wired before the browser read.\n')

// 6 Dec live: Toit's own page (no fetcher in production) now maps to its observed ReserveGo outlet.
for (const page of ['https://toit.in/bangalore-reservation', 'https://www.toit.in/bangalore-reservation/', 'https://TOIT.in/Bangalore-Reservation'])
  assert.deepEqual(await rg.findReservegoWidget(page), {outletId: OUTLET, widgetUrl: WIDGET}, page)
for (const page of ['http://toit.in/bangalore-reservation', 'https://toit.in/mumbai-reservation', 'https://toit.in.evil.example/bangalore-reservation', 'https://toit.in:8443/bangalore-reservation'])
  assert.equal(await rg.findReservegoWidget(page), null, page)
console.log('ReserveGo known venue pages: Toit Bengaluru reads the feed without a browser.')

// 6 Dec: the browser stops at its first look when the venue page embeds a ReserveGo widget (read mode only).
{
  const {readFileSync} = await import('node:fs')
  const engine = readFileSync('lib/agent/secure-computer.ts', 'utf8')
  assert.match(engine, /reservegoWidgets:Array\.from\(document\.querySelectorAll\('iframe\[src\],a\[href\]'\)\)/)
  assert.match(engine, /if\(params\.stopAtReservegoWidget&&params\.mode==='read'\)\{/)
  assert.match(engine, /\/\^https:\\\/\\\/widget\\\.reservego\\\.co\\\/reserveOutlets\\\/\[a-f0-9\]\{24\}/)
  // 8 Dec: Toit Mahadevapura's own reservation page maps to its own outlet, never Indiranagar's.
{
  const {knownEmbeddedReservego} = await import('../lib/agent/reservego')
  assert.equal(knownEmbeddedReservego('https://toit.in/toit-bangalore-mahadevapura-reservation/')?.outletId, '66c353316529285142f82077')
  assert.equal(knownEmbeddedReservego('https://www.toit.in/bangalore-reservation/')?.outletId, '63c18b9791da76efde2d82ec')
  assert.equal(knownEmbeddedReservego('https://toit.in/pune-reservation/'), null, 'an unobserved outlet is never guessed')
}
console.log('ReserveGo widget seen by the browser: stop at first look, read the feed')
}
