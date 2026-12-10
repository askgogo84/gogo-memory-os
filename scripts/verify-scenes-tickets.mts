// Event tickets from chat (6 Dec): find → show pick → cart and total → BOOK TICKETS → one order → payment link → PAID.
// Inert fixtures only: no Swiggy, database or network call.
import assert from 'node:assert/strict'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture-only'
process.env.OPENAI_API_KEY ||= 'fixture-only'
process.env.ANTHROPIC_API_KEY ||= 'fixture-only'
const t = await import('../lib/commerce/scenes-tickets')
const {parseTicketAsk, parseTicketReply, ticketOptions, tryEventTickets, TICKET_PICK_NOTE, TICKET_CONFIRM_NOTE} = t

// Parsing
assert.deepEqual(parseTicketAsk('Book 2 tickets for Comedy Night in Bengaluru'), {guests: 2, query: 'Comedy Night', city: 'Bengaluru'})
assert.deepEqual(parseTicketAsk('buy a ticket to Sunday Live Music on Scenes'), {guests: 1, query: 'Sunday Live Music', city: null})
assert.deepEqual(parseTicketAsk('get me three tickets for Live in Concert'), {guests: 3, query: 'Live in Concert', city: null}, '"in Concert" is not a city')
assert.equal(parseTicketAsk('book tickets for Comedy Night')?.guests, null)
assert.equal(parseTicketAsk('book 2 tickets for the flight to Delhi'), null)
assert.equal(parseTicketAsk('book 40 tickets for Comedy Night'), null)
assert.equal(parseTicketAsk('book a table for 2 at Toit'), null)
assert.deepEqual(parseTicketReply('BOOK TICKETS'), {kind: 'confirm'})
assert.deepEqual(parseTicketReply('2'), {kind: 'pick', n: 2})
assert.deepEqual(parseTicketReply('Paid'), {kind: 'paid'})
assert.equal(parseTicketReply('book 2 tickets'), null)

const FUTURE = Math.floor(Date.UTC(2030, 0, 10, 14) / 1000)
const shows = {eventShowListing: {dateGroupedEventShow: [{date: '2030-01-10', eventShow: [
  {showId: 11, show_time_unix: FUTURE, show_time_ist: 'Thu, 10 Jan, 7:30 pm', availableSeats: 40, tickets: [{ticketId: 'early', ticketTitle: 'Early Bird', price: 499}, {ticketId: 'vip', ticketTitle: 'VIP', price: 1499}]},
  {showId: 12, show_time_unix: FUTURE + 86400, show_time_ist: 'Fri, 11 Jan, 7:30 pm', availableSeats: 1, tickets: [{ticketId: 'early', ticketTitle: 'Early Bird', price: 499}]},
]}]}}
const opts = ticketOptions(shows, 2)
assert.deepEqual(opts.map(o => [o.n, o.showId, o.ticketId, o.price]), [[1, 11, 'early', '₹499'], [2, 11, 'vip', '₹1,499']], 'a show with too few seats is left out')

// A fake world: one held run, the last assistant message, and a Swiggy client that records calls.
function world(opts: {mode?: 'UPI' | 'FREE'; suggestions?: any[]; homeCity?: string | null; refuseOrder?: boolean} = {}) {
  const calls: Array<{tool: string; args: any}> = []
  let held: any = null, said = '', clock = Date.UTC(2030, 0, 5, 6)
  const client = {
    readTool: async (tool: string, args: any) => {
      calls.push({tool, args})
      if (tool === 'search_events') return {suggestions: opts.suggestions ?? [{eventId: 'ev1', eventName: 'Comedy Night with Divya', location: 'Indiranagar, Bengaluru'}, {eventId: 'ev9', eventName: 'Comedy Night with Divya', location: 'Mumbai'}]}
      if (tool === 'get_event_details') return {eventId: 'ev1', eventName: 'Comedy Night with Divya', venueId: 'v1', venueName: 'Example Club', area: 'Indiranagar'}
      if (tool === 'list_event_shows') return shows
      throw new Error('unexpected read ' + tool)
    },
    createEventCart: async (args: any) => { calls.push({tool: 'create_event_cart', args}); return {refused: false, data: {cartKey: 'ck1', checkoutMode: opts.mode ?? 'UPI', cart: {cartKey: 'ck1', bill: {billToPay: opts.mode === 'FREE' ? 0 : 998}}}} },
    readEventPaymentOptions: async (cartKey: string) => { calls.push({tool: 'get_payment_options', args: {cartKey}}); return {allMethods: [{id: 'com.phonepe.app', kind: 'intent'}, {id: 'qr', kind: 'qr'}], placeOrderToolName: 'place_event_order', paymentAmount: '₹998'} },
    placeEventOrder: async (args: any) => {
      calls.push({tool: 'place_event_order', args})
      if (opts.refuseOrder) return {refused: true, data: {message: 'Show sold out'}}
      return args.free ? {refused: false, data: {orderId: 'o1', cartKey: 'ck2', status: 'CONFIRMED', paymentMethod: 'FREE'}}
        : {refused: false, data: {orderId: 'o1', paasId: 'p1', transactionId: 'tx1', bridgeUrl: 'https://www.swiggy.com/pay/bridge?x=1', status: 'PENDING_PAYMENT'}}
    },
    checkPaymentStatus: async (args: any) => { calls.push({tool: 'check_payment_status', args}); return {refused: false, data: {terminal: true, isTerminalSuccess: true, isTerminalFailure: false}} },
    confirmPaidOrder: async (args: any) => { calls.push({tool: 'confirm_order', args}); return {refused: false, data: {result: 'success'}} },
  }
  const deps = {
    now: () => clock,
    limit: async () => ({ok: true as const}), enabled: () => true,
    token: async () => ({accessToken: 'fixture'}),
    client: () => client as any,
    homeCity: async () => opts.homeCity === undefined ? 'Bengaluru' : opts.homeCity,
    places: async () => [{title: 'Bengaluru', address: 'Bengaluru, Karnataka, India', lat: 12.97, lng: 77.59}],
    lastAssistant: async () => said,
    latest: async () => held ? {...held} : null,
    create: async (_o: string, offer: any) => { held = {id: 'run1', updatedAt: 'u0', offer}; return 'run1' },
    move: async (_o: string, h: any, offer: any, status: string) => { held = status === 'paused' ? {id: h.id, updatedAt: 'u' + Math.random(), offer} : null; h.updatedAt = 'moved'; return true },
  }
  const send = async (text: string) => { const r = await tryEventTickets({telegramId: '42', text, surface: 'whatsapp'}, deps); if (r) said = r.text; return r }
  return {send, calls, tick: (ms: number) => { clock += ms }, get held() { return held }}
}

{ // Paid tickets, end to end.
  const w = world()
  const list = await w.send('Book 2 tickets for Comedy Night in Bengaluru')
  assert.equal(list?.status, 'paused')
  assert.match(list!.text, /Swiggy Scenes tickets · 2 tickets\nPowered by Swiggy Scenes\nComedy Night with Divya\nExample Club, Indiranagar\n1\. Thu, 10 Jan, 7:30 pm · Early Bird · ₹499 each\n2\. Thu, 10 Jan, 7:30 pm · VIP · ₹1,499 each/)
  assert.ok(list!.text.includes(TICKET_PICK_NOTE))
  assert.ok(!w.calls.some(c => c.tool === 'create_event_cart'), 'no cart before a pick')
  assert.deepEqual(w.calls.find(c => c.tool === 'list_event_shows')!.args, {eventId: 'ev1', venueId: 'v1', latitude: 12.97, longitude: 77.59}, 'the Mumbai listing is never used')
  const summary = await w.send('1')
  assert.match(summary!.text, /Ready to book — nothing is booked yet[\s\S]*Thu, 10 Jan, 7:30 pm · Early Bird × 2\nTo pay, as Swiggy shows it now: ₹998/)
  assert.ok(summary!.text.includes(TICKET_CONFIRM_NOTE))
  assert.deepEqual(w.calls.find(c => c.tool === 'create_event_cart')!.args, {venueId: 'v1', showId: 11, ticketId: 'early', showTime: FUTURE, guestCount: 2, latitude: 12.97, longitude: 77.59})
  assert.ok(!w.calls.some(c => c.tool === 'place_event_order'), 'no order before BOOK TICKETS')
  const pay = await w.send('BOOK TICKETS')
  assert.equal(pay?.mutated, true)
  assert.match(pay!.text, /Tickets held — waiting for your payment of ₹998[\s\S]*booked only after you pay/)
  assert.ok(pay!.text.trimEnd().endsWith('https://www.swiggy.com/pay/bridge?x=1'), 'the payment link is the last line')
  assert.deepEqual(w.calls.find(c => c.tool === 'place_event_order')!.args, {cartKey: 'ck1', qr: true})
  assert.equal(w.calls.filter(c => c.tool === 'place_event_order').length, 1)
  assert.equal(await w.send('BOOK TICKETS'), null, 'a second BOOK TICKETS binds to nothing and sends nothing')
  assert.equal(w.calls.filter(c => c.tool === 'place_event_order').length, 1)
  const done = await w.send('PAID')
  assert.match(done!.text, /^Tickets booked ✅/)
  assert.deepEqual(w.calls.find(c => c.tool === 'confirm_order')!.args, {orderId: 'o1', paasId: 'p1', transactionId: 'tx1'})
}

{ // Free tickets, and a single option goes straight to the summary.
  const w = world({mode: 'FREE'})
  const one = await w.send('book 2 tickets for Comedy Night in Bengaluru')
  assert.ok(one!.text.includes(TICKET_PICK_NOTE))
  const s = await w.send('2')
  assert.match(s!.text, /Free — no payment/)
  const booked = await w.send('book tickets')
  assert.match(booked!.text, /^Tickets booked ✅/)
  const order = w.calls.find(c => c.tool === 'place_event_order')!.args
  assert.equal(order.free.showId, 11)
  assert.equal(w.calls.some(c => c.tool === 'get_payment_options'), false, 'free tickets never touch payment tools')
}

{ // Guards
  const none = world({suggestions: []})
  assert.equal(await none.send('book 2 tickets for Unknown Gig in Bengaluru'), null, 'an event Scenes does not list is left to other handlers')
  const two = world({suggestions: [{eventId: 'a', eventName: 'Comedy Night One', location: 'Bengaluru'}, {eventId: 'b', eventName: 'Comedy Night Two', location: 'Bengaluru'}]})
  assert.match((await two.send('book 2 tickets for Comedy Night in Bengaluru'))!.text, /More than one Scenes event matches/)
  const noCity = world({homeCity: null})
  assert.match((await noCity.send('book 2 tickets for Comedy Night'))!.text, /Which city is it in\?/)
  const howMany = world()
  assert.equal(await howMany.send('book tickets for Jailer 2'), null, 'no count: left to other handlers (films, matches)')
  const stray = world()
  assert.equal(await stray.send('1'), null, 'a bare number with no ticket step binds to nothing')
  const late = world()
  await late.send('Book 2 tickets for Comedy Night in Bengaluru')
  late.tick(16 * 60_000)
  assert.equal(await late.send('1'), null, 'an expired pick binds to nothing')
  const refused = world({refuseOrder: true})
  await refused.send('Book 2 tickets for Comedy Night in Bengaluru'); await refused.send('1')
  assert.match((await refused.send('BOOK TICKETS'))!.text, /did not accept the booking \(Show sold out\)/)
}

{ // Routes reach the module through a narrow gate, before the order flows.
  const {readFileSync} = await import('node:fs')
  for (const route of ['app/api/dashboard/chat/route.ts', 'app/api/webhooks/whatsapp/route.ts']) {
    const src = readFileSync(route, 'utf8')
    const at = src.indexOf("import('@/lib/commerce/scenes-tickets')")
    assert.ok(at > 0 && at < src.indexOf("import('@/lib/commerce/instamart-order')"), route)
  }
  const gate = /^\s*(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+)?(?:(?:can|could)\s+you\s+)?(?:book|buy|get(?:\s+me)?)\s+(?:\d{1,2}|an?|one|two|three|four|five|six|seven|eight|nine|ten)\s+tickets?\s+(?:for|to)\s/i
  assert.ok(gate.test('Book 2 tickets for Comedy Night'))
  assert.ok(!gate.test('book tickets for Jailer 2'), 'no count, no gate')
  const mcp = readFileSync('lib/commerce/mcp.ts', 'utf8')
  assert.doesNotMatch(mcp, /scenes: \[[^\]]*(?:create_event_cart|place_event_order)/, 'ticket writes are never on the generic read list')
}
console.log('Scenes tickets: find, pick, cart, BOOK TICKETS once, payment link last, PAID confirms; guards hold')
