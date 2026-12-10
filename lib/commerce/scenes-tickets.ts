// Buying Swiggy Scenes event tickets from chat (6 Dec, owner: all use cases live). The only place that can call
// create_event_cart or place_event_order. Same order of events as lib/commerce/food-order.ts, each one required:
//   "book 2 tickets for <event> [in <city>]" → shows and ticket types, numbered (skipped when there is only one)
//   → a number → the ticket cart is created and its total shown → BOOK TICKETS → one order request
//   → paid tickets: Swiggy's payment link (UPI in the person's own app) → PAID → payment checked, order confirmed.
// The order request is marked as sent before it leaves and never repeated. A pending payment is never called a booking.
import {checkPaymentLimit, type LimitCheck, type PaymentKind} from '@/lib/commerce/payment-limits'
import {supabaseAdmin} from '@/lib/supabase-admin'
import {commerceEnabled, commerceOrigin} from './providers'
import {readCommerceConnection} from './connection-store'
import {CommerceMcpClient, CommerceMcpError} from './mcp'
import {upiChoice} from './instamart-order'
import {commerceHandoffUrl} from './evidence'
import {withSwiggyAttribution} from './swiggy-attribution'
import {locateSwiggyArea} from './swiggy-dineout-chat'
import {searchPlaces} from '../agent/places-search'
import {resolveIndiaPlace} from '../agent/india-locality'
import {readSwiggyAddressBook} from './addresses'

type Option = {n: number; showId: number; showTime: number; showLabel: string; ticketId: string; ticketTitle: string; price: string}
export type TicketOffer = {
  stage: 'shows' | 'confirm' | 'sent' | 'pending_payment' | 'confirming' | 'placed' | 'failed' | 'unknown'
  offeredAt: string
  event: {id: string; name: string}
  venue: {id: string; name: string}
  guests: number
  point: {lat: number; lng: number}
  options?: Option[]
  pick?: Option
  cartKey?: string
  mode?: 'FREE' | 'UPI'
  toPay?: number
  orderId?: string
  paasId?: string
  transactionId?: string
}
export type TicketResult = {text: string; handledBy: 'scenes-tickets'; status: 'paused' | 'completed' | 'blocked' | 'outcome_unknown'; runId: string | null; capability: 'commerce'; risk: 'low' | 'high'; mutated: boolean}
export const TICKET_PICK_NOTE = 'Reply with the number to book'
export const TICKET_CONFIRM_NOTE = 'Reply BOOK TICKETS to confirm'
export const TICKET_PAID_NOTE = 'After paying, reply PAID'
export const TICKET_STEP_TTL_MS = 15 * 60_000
export const TICKET_PAY_TTL_MS = 30 * 60_000
const HEAD = 'Swiggy Scenes tickets'
const CARE = 'For help with a booking, call Swiggy customer care on 080-67466729.'
const result = (text: string, status: TicketResult['status'], mutated = false, runId: string | null = null): TicketResult =>
  ({text, handledBy: 'scenes-tickets', status, runId, capability: 'commerce', risk: mutated ? 'high' : 'low', mutated})
const clean = (value: unknown, max = 120) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''
const short = (value: unknown, limit = 256) => typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : ''
const normalized = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const COUNTS: Record<string, number> = {a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10}
const STOP = new Set(['the', 'a', 'an', 'show', 'event', 'gig', 'concert', 'live', 'at', 'of', 'and'])

/** Pure. "book 2 tickets for Sunburn in Bengaluru", "buy a ticket to Comedy Night", "get me 3 tickets for X on Scenes". */
export function parseTicketAsk(text: string): {guests: number | null; query: string; city: string | null} | null {
  const value = String(text || '').replace(/[’]/g, "'").replace(/\s+/g, ' ').trim().replace(/\s*[.!?]+$/, '')
  if (value.length < 12 || value.length > 200) return null
  const m = value.match(/^(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+)?(?:(?:can|could)\s+you\s+)?(?:book|buy|get(?:\s+me)?)\s+(?:(\d{1,2}|an?|one|two|three|four|five|six|seven|eight|nine|ten)\s+)?tickets?\s+(?:for|to)\s+(.{2,120}?)(?:\s+on\s+(?:swiggy\s+)?scenes)?$/i)
  if (!m) return null
  let query = m[2].trim(), city: string | null = null
  const tail = query.match(/^(.{2,}?)\s+in\s+([\p{L}][\p{L} .'-]{1,40})$/iu)
  if (tail && resolveIndiaPlace(tail[2]).city) { query = tail[1].trim(); city = tail[2].trim() }
  if (/\b(?:flight|train|bus|movie|film|match|hotel)\b/i.test(query)) return null
  const raw = (m[1] || '').toLowerCase()
  const guests = raw ? (COUNTS[raw] ?? Number(raw)) : null
  if (guests !== null && (!Number.isSafeInteger(guests) || guests < 1 || guests > 20)) return null
  return {guests, query, city}
}

/** Pure. A reply to a step Gogo just showed. */
export function parseTicketReply(text: string): {kind: 'pick'; n: number} | {kind: 'confirm'} | {kind: 'paid'} | null {
  const value = String(text || '').trim().replace(/\s+/g, ' ').replace(/[.!]+$/, '')
  if (/^book (?:the )?tickets?$/i.test(value)) return {kind: 'confirm'}
  if (/^(?:paid|i(?:'ve| have)? paid|payment (?:is )?done|done paying|check (?:my |the )?payment)$/i.test(value)) return {kind: 'paid'}
  const n = value.match(/^(?:option\s+|number\s+|#)?(\d{1,2})$/i)
  return n ? {kind: 'pick', n: Number(n[1])} : null
}

/** Pure. Bookable show and ticket pairs from list_event_shows, numbered, at most eight. */
export function ticketOptions(data: any, guests: number): Option[] {
  const listing = data?.eventShowListing && typeof data.eventShowListing === 'object' ? data.eventShowListing : data
  const out: Option[] = []
  for (const day of Array.isArray(listing?.dateGroupedEventShow) ? listing.dateGroupedEventShow.slice(0, 10) : []) {
    for (const show of Array.isArray(day?.eventShow) ? day.eventShow.slice(0, 30) : []) {
      const showId = Number(show?.showId), showTime = Number(show?.show_time_unix)
      const label = clean(show?.show_time_ist, 60)
      if (!Number.isSafeInteger(showId) || !Number.isSafeInteger(showTime) || !label) continue
      if (typeof show?.availableSeats === 'number' && show.availableSeats < guests) continue
      for (const ticket of Array.isArray(show?.tickets) ? show.tickets.slice(0, 10) : []) {
        const ticketId = clean(String(ticket?.ticketId ?? ''), 256), title = clean(ticket?.ticketTitle, 60) || 'Ticket'
        if (!ticketId || out.length >= 8) continue
        const price = typeof ticket?.price === 'number' ? '₹' + ticket.price.toLocaleString('en-IN') : clean(String(ticket?.price ?? ''), 20)
        out.push({n: out.length + 1, showId, showTime, showLabel: label, ticketId, ticketTitle: title, price})
      }
    }
  }
  return out
}

type TicketClient = Pick<CommerceMcpClient, 'readTool' | 'createEventCart' | 'readEventPaymentOptions' | 'placeEventOrder' | 'checkPaymentStatus' | 'confirmPaidOrder'>
type Held = {id: string; updatedAt: string; offer: TicketOffer}
type Status = 'paused' | 'running' | 'completed' | 'failed' | 'outcome_unknown'
type Deps = {
  /** Payment limits check (8 Dec). Injected in tests; the real one reads the person's saved limits. */
  limit?: (input: {owner: string; kind: PaymentKind; amountPaise: number}) => Promise<LimitCheck>
  now?: () => number
  enabled?: () => boolean
  token?: (owner: string) => Promise<{accessToken: string} | null>
  client?: (token: string) => TicketClient
  homeCity?: (token: string) => Promise<string | null>
  places?: typeof searchPlaces
  lastAssistant?: (owner: string) => Promise<string>
  latest?: (owner: string) => Promise<Held | null>
  create?: (owner: string, offer: TicketOffer, surface: string) => Promise<string | null>
  move?: (owner: string, held: Held, offer: TicketOffer, status: Status, summary: string) => Promise<boolean>
}
const meta = (offer: TicketOffer) => ({plan_type: 'event_tickets', service: 'scenes', commerce: {provider: 'swiggy'}, ticket_offer: offer})

async function lastAssistantText(owner: string): Promise<string> {
  const {data} = await supabaseAdmin.from('conversations').select('content').eq('telegram_id', owner).eq('role', 'assistant').order('created_at', {ascending: false}).limit(1).maybeSingle()
  return String(data?.content || '')
}
async function latestTickets(owner: string): Promise<Held | null> {
  const {data, error} = await supabaseAdmin.from('agent_runs').select('id,status,updated_at,metadata_json').eq('telegram_id', owner).eq('type', 'event_tickets').order('updated_at', {ascending: false}).limit(1).maybeSingle()
  const offer = (data?.metadata_json as any)?.ticket_offer as TicketOffer | undefined
  // A paid booking whose confirmation was claimed ("confirming") stays findable while it runs (see the PAID branch).
  return error || !data?.id || !offer || !(data.status === 'paused' || (data.status === 'running' && offer.stage === 'confirming')) ? null : {id: String(data.id), updatedAt: String(data.updated_at), offer}
}
async function createTickets(owner: string, offer: TicketOffer, surface: string): Promise<string | null> {
  const now = new Date().toISOString()
  // One open ticket step per person: an older one is retired, never answered by a later reply.
  await supabaseAdmin.from('agent_runs').update({status: 'completed', summary: 'Replaced by a newer ticket request. Nothing was booked.', completed_at: now, updated_at: now})
    .eq('telegram_id', owner).eq('type', 'event_tickets').eq('status', 'paused')
  const {data, error} = await supabaseAdmin.from('agent_runs').insert({telegram_id: owner, type: 'event_tickets', capability: 'browser', status: 'paused', title: 'Tickets · ' + offer.event.name.slice(0, 120), progress: 0,
    source: surface, started_at: now, updated_at: now, summary: 'Choosing a show. Nothing is booked.', metadata_json: meta(offer)}).select('id').single()
  return error || !data?.id ? null : String(data.id)
}
async function moveTickets(owner: string, held: Held, offer: TicketOffer, status: Status, summary: string): Promise<boolean> {
  const now = new Date().toISOString()
  const {data, error} = await supabaseAdmin.from('agent_runs').update({status, progress: status === 'completed' ? 100 : offer.stage === 'pending_payment' ? 60 : status === 'running' ? 40 : 20, summary: summary.slice(0, 500), updated_at: now,
    ...(status === 'completed' || status === 'failed' || status === 'outcome_unknown' ? {completed_at: now} : {}), metadata_json: meta(offer)})
    .eq('id', held.id).eq('telegram_id', owner).eq('type', 'event_tickets').eq('updated_at', held.updatedAt).select('id,updated_at').maybeSingle()
  if (error || !data?.id) return false
  held.updatedAt = String(data.updated_at)
  return true
}
/** The city of the Swiggy Home address, read from the Food server (Scenes has no address tool). */
export async function swiggyHomeCity(accessToken: string): Promise<string | null> {
  const book = await readSwiggyAddressBook(new CommerceMcpClient('swiggy', 'food', accessToken))
  const home = book.addresses.length === 1 ? book.addresses[0] : book.addresses.find(row => row.category === 'Home' || /^home$/i.test(row.label.trim()))
  return home ? resolveIndiaPlace(home.addressLine).city || null : null
}

const rupees = (value: number) => '₹' + value.toLocaleString('en-IN')
function pickLine(offer: TicketOffer, pick: Option) {
  return pick.showLabel + ' · ' + pick.ticketTitle + ' × ' + offer.guests
}
export function ticketSummaryText(offer: TicketOffer): string {
  const pay = offer.mode === 'FREE' ? 'Free — no payment' : 'To pay, as Swiggy shows it now: ' + rupees(offer.toPay || 0) + '\nPayment: UPI. You pay in your own UPI app; I never see your UPI ID or PIN.'
  return 'Ready to book — nothing is booked yet\n' + HEAD + '\n' + offer.event.name + '\n' + offer.venue.name + '\n' + pickLine(offer, offer.pick!) + '\n' + pay + '\n\n' + TICKET_CONFIRM_NOTE + '.'
}

export async function tryEventTickets(params: {telegramId: number | string; text: string; surface?: string}, deps: Deps = {}): Promise<TicketResult | null> {
  const owner = String(params.telegramId || '')
  if (!/^-?\d{1,16}$/.test(owner)) return null
  const ask = parseTicketAsk(params.text)
  const reply = ask ? null : parseTicketReply(params.text)
  if (!ask && !reply) return null
  const now = (deps.now || Date.now)()
  let held: Held | null = null
  if (reply) {
    // Each reply binds only to the message it answers.
    const said = await (deps.lastAssistant || lastAssistantText)(owner).catch(() => '')
    held = await (deps.latest || latestTickets)(owner).catch(() => null)
    if (!held) return null
    const age = now - Date.parse(held.offer.offeredAt)
    if (reply.kind === 'pick' && (held.offer.stage !== 'shows' || !said.includes(TICKET_PICK_NOTE) || !said.includes(HEAD) || age > TICKET_STEP_TTL_MS)) return null
    if (reply.kind === 'confirm' && (held.offer.stage !== 'confirm' || !said.includes(TICKET_CONFIRM_NOTE) || !said.includes(HEAD) || age > TICKET_STEP_TTL_MS)) return null
    if (reply.kind === 'paid' && ((held.offer.stage !== 'pending_payment' && held.offer.stage !== 'confirming') || age > TICKET_PAY_TTL_MS)) return null
  }
  if (!(deps.enabled || (() => commerceEnabled('swiggy', owner)))()) return result('Swiggy cannot be used from AskGogo right now, so nothing was booked.', 'blocked', false, held?.id || null)
  const reconnect = 'Your Swiggy sign-in has expired, so nothing was booked. Reconnect here, then ask me again: ' + commerceOrigin() + '/dashboard/commerce'
  const token = await (deps.token || ((o: string) => readCommerceConnection(o, 'swiggy')))(owner).catch(() => null)
  if (!token) return result(reconnect, 'blocked', false, held?.id || null)
  const client = (deps.client || ((key: string) => new CommerceMcpClient('swiggy', 'scenes', key)))(token.accessToken)
  const move = deps.move || moveTickets
  const say = (text: string, status: TicketResult['status'], mutated = false, runId: string | null = held?.id || null) => result(withSwiggyAttribution(text, 'scenes'), status, mutated, runId)

  try {
    if (ask) {
      // No count, or an event Scenes does not list (a film, a match): left to the other handlers, never answered here.
      if (ask.guests === null) return null
      const city = ask.city || await (deps.homeCity || swiggyHomeCity)(token.accessToken).catch(() => null)
      if (!city) return say('Which city is it in? For example: book ' + ask.guests + ' tickets for ' + ask.query + ' in Bengaluru\nNothing was booked.', 'blocked', false, null)
      const {point} = await locateSwiggyArea(city, [city + ', India'], deps.places ?? searchPlaces)
      if (!point || point.lat === undefined || point.lng === undefined) return say('I could not place ' + city + ' on the map for Scenes. Nothing was booked.', 'blocked', false, null)
      const at = {lat: point.lat, lng: point.lng}
      // search_events is nationwide; only events whose location names the city, and whose name has the asked words.
      const found = await client.readTool('search_events', {query: ask.query.slice(0, 80), latitude: at.lat, longitude: at.lng}) as any
      const place = resolveIndiaPlace(city)
      const cityNames = (place.city ? place.aliases : [city]).map(normalized).filter(Boolean)
      const words = normalized(ask.query).split(' ').filter(word => word && !STOP.has(word))
      const seen = new Map<string, {id: string; name: string; location: string}>()
      for (const row of Array.isArray(found?.suggestions) ? found.suggestions.slice(0, 20) : []) {
        const id = clean(row?.eventId, 80), name = clean(row?.eventName, 120), location = clean(row?.location, 80)
        const where = ' ' + normalized(location) + ' ', hay = ' ' + normalized(name) + ' '
        if (id && name && cityNames.some(alias => where.includes(' ' + alias + ' ')) && words.every(word => hay.includes(' ' + word))) seen.set(id, {id, name, location})
      }
      const events = [...seen.values()]
      if (!events.length) { console.warn('SCENES_TICKETS_NOT_LISTED:', JSON.stringify({words: words.length, suggestions: Array.isArray(found?.suggestions) ? found.suggestions.length : null})); return null }
      if (events.length > 1) return say('More than one Scenes event matches "' + ask.query + '":\n' + events.slice(0, 5).map(e => '• ' + e.name + (e.location ? ' · ' + e.location : '')).join('\n') + '\n\nAsk again with the full event name. Nothing was booked.', 'blocked', false, null)
      const details = await client.readTool('get_event_details', {eventId: events[0].id, latitude: at.lat, longitude: at.lng}) as any
      const venueId = clean(details?.venueId, 256)
      if (!venueId) return say('Scenes did not give a venue for ' + events[0].name + ', so I cannot book it here. Nothing was booked.', 'blocked', false, null)
      const venueName = [clean(details?.venueName, 100), clean(details?.area, 60)].filter(Boolean).join(', ') || events[0].location
      const shows = await client.readTool('list_event_shows', {eventId: events[0].id, venueId, latitude: at.lat, longitude: at.lng})
      const options = ticketOptions(shows, ask.guests)
      const event = {id: events[0].id, name: clean(details?.eventName, 120) || events[0].name}
      if (!options.length) return say(event.name + '\n' + venueName + '\nNo show in the next five days has ' + ask.guests + ' seats left on Scenes. Nothing was booked.', 'blocked', false, null)
      const offer: TicketOffer = {stage: 'shows', offeredAt: new Date(now).toISOString(), event, venue: {id: venueId, name: venueName}, guests: ask.guests, point: at, options}
      const runId = await (deps.create || createTickets)(owner, offer, params.surface || 'chat').catch(() => null)
      if (!runId) return say('I could not prepare the booking just now. Nothing was booked.', 'blocked', false, null)
      if (options.length === 1) return await toCart({id: runId, updatedAt: '', offer}, options[0], true)
      const lines = options.map(o => o.n + '. ' + o.showLabel + ' · ' + o.ticketTitle + (o.price ? ' · ' + o.price + ' each' : ''))
      return say(HEAD + ' · ' + ask.guests + (ask.guests === 1 ? ' ticket' : ' tickets') + '\n' + event.name + '\n' + venueName + '\n' + lines.join('\n') + '\n\n' + TICKET_PICK_NOTE + '. Nothing is booked yet.', 'paused', false, runId)
    }

    const offer = held!.offer
    if (reply!.kind === 'pick') {
      const pick = (offer.options || []).find(o => o.n === (reply as {n: number}).n)
      if (!pick) return say('Pick one of the numbers I listed. Nothing was booked.', 'paused')
      return await toCart(held!, pick, false)
    }

    if (reply!.kind === 'confirm') {
      const pick = offer.pick!
      if (!offer.cartKey || !pick) return null
      let pay: {intentApp?: string; qr?: boolean} | null = null
      if (offer.mode === 'UPI') {
        try { pay = upiChoice(await client.readEventPaymentOptions(offer.cartKey), 'place_event_order', Math.round((offer.toPay || 0) * 100)) } catch { pay = null }
        if (!pay) return say('Swiggy is not offering UPI for these tickets right now, so nothing was booked. Book them in the Swiggy app under Scenes.', 'blocked')
      }
      // 8 Dec: the person's payment limits are checked before anything is sent to Swiggy. Over a limit, or limits
      // that cannot be read, stops here with nothing ordered.
      const cap = await (deps.limit || checkPaymentLimit)({owner, kind: 'tickets', amountPaise: Math.round((offer.toPay || 0) * 100)})
      if (cap.ok === false) return say(cap.text, 'blocked')
      if (!await move(owner, held!, {...offer, stage: 'sent'}, 'running', 'Ticket order sent to Swiggy: ' + offer.event.name)) return say('That booking was already being handled, so I did not send it again. Check your Scenes bookings in the Swiggy app.', 'blocked')
      const unsure = 'I sent the booking to Swiggy but did not get a clear answer back.\nCheck your Scenes bookings in the Swiggy app before trying again. I have not retried, and I have not asked you to pay.'
      try {
        const sent = await client.placeEventOrder(offer.mode === 'FREE'
          ? {cartKey: offer.cartKey, free: {venueId: offer.venue.id, showId: pick.showId, ticketId: pick.ticketId, showTime: pick.showTime, guestCount: offer.guests, latitude: offer.point.lat, longitude: offer.point.lng}}
          : {cartKey: offer.cartKey, ...pay!})
        const data = sent.data || {}
        const orderId = short(data.orderId), status = short(data.status, 40)
        if (offer.mode === 'FREE' && !sent.refused && orderId && (status === 'CONFIRMED' || status === 'PROCESSING')) {
          await move(owner, held!, {...offer, stage: status === 'CONFIRMED' ? 'placed' : 'unknown', orderId}, status === 'CONFIRMED' ? 'completed' : 'outcome_unknown', 'Free tickets ' + status.toLowerCase() + '. Swiggy order ' + orderId)
          return say((status === 'CONFIRMED' ? 'Tickets booked ✅' : 'Swiggy is confirming your free tickets') + '\n' + offer.event.name + '\n' + offer.venue.name + '\n' + pickLine(offer, pick) + '\nSwiggy order ID: ' + orderId + '\nSee them in the Swiggy app under Scenes → Bookings.\n' + CARE, status === 'CONFIRMED' ? 'completed' : 'outcome_unknown', true)
        }
        const paasId = short(data.paasId), transactionId = short(data.transactionId)
        const link = commerceHandoffUrl('swiggy', short(data.bridgeUrl, 2000) || null)
        if (offer.mode === 'UPI' && !sent.refused && orderId && paasId && link && status === 'PENDING_PAYMENT') {
          const next: TicketOffer = {...offer, stage: 'pending_payment', offeredAt: new Date((deps.now || Date.now)()).toISOString(), orderId, paasId, ...(transactionId ? {transactionId} : {})}
          // The payment link is shown only once the pending booking is saved; otherwise PAID could never find it.
          if (!await move(owner, held!, next, 'paused', 'Waiting for payment of ' + rupees(offer.toPay || 0) + '. Swiggy order ' + orderId).catch(() => false)) {
            console.warn('EVENT_TICKETS_PENDING_SAVE_FAILED:', JSON.stringify({run: held!.id}))
            return say('Swiggy is holding the tickets, but I could not save the booking on my side, so I cannot confirm the payment for you here.\nSwiggy order ID: ' + orderId + '\nFinish or cancel it in the Swiggy app under Scenes → Bookings. I have not retried.', 'outcome_unknown')
          }
          return say('Tickets held — waiting for your payment of ' + rupees(offer.toPay || 0) + '\n' + offer.event.name + '\n' + pickLine(offer, pick) + '\nSwiggy order ID: ' + orderId
            + '\nThey are booked only after you pay. ' + TICKET_PAID_NOTE + ' and I will confirm it with Swiggy.\n\nPay with UPI here:\n' + link, 'paused', true)
        }
        if (sent.refused && !orderId) {
          await move(owner, held!, {...offer, stage: 'failed'}, 'failed', 'Swiggy did not accept the ticket order.')
          return say('Swiggy did not accept the booking' + (clean(data.message, 160) ? ' (' + clean(data.message, 160) + ')' : '') + ', so nothing was booked and you were not asked to pay. The show may have sold out; ask me again to see what is left.', 'blocked')
        }
        await move(owner, held!, {...offer, stage: 'unknown', ...(orderId ? {orderId} : {})}, 'outcome_unknown', 'Unclear answer from Swiggy to the ticket order.')
        return say(unsure + (orderId ? '\nSwiggy reference: ' + orderId : ''), 'outcome_unknown')
      } catch (error) {
        console.warn('SCENES_ORDER_SEND_FAILED:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.name : 'unknown'}))
        await move(owner, held!, {...offer, stage: 'unknown'}, 'outcome_unknown', 'No clear answer from Swiggy to the ticket order.').catch(() => false)
        return say(unsure, 'outcome_unknown')
      }
    }

    // PAID
    const ref = 'Swiggy order ID: ' + offer.orderId
    const seen = await client.checkPaymentStatus({paasId: offer.paasId!, orderId: offer.orderId})
    const data = seen.data || {}
    if (seen.refused || typeof data.terminal !== 'boolean') return say('I could not check the payment with Swiggy just now. ' + ref + '\nReply PAID again in a minute, or look under Scenes → Bookings in the Swiggy app.', 'paused')
    if (!data.terminal) return say('Swiggy has not seen the payment yet. ' + ref + '\nIf you have paid, reply PAID again in a minute. If not, use the payment link above.', 'paused')
    if (data.isTerminalFailure === true || data.isTerminalSuccess !== true) {
      await move(owner, held!, {...offer, stage: 'failed'}, 'failed', 'Payment did not go through. No tickets were booked.')
      return say('Swiggy reports the payment did not go through, so the tickets were not booked.\nIf money left your account, Swiggy refunds it. ' + CARE, 'blocked')
    }
    let placed = data.confirmed === true
    // 5 Dec review (same rule as food and Instamart orders): confirm_order is sent at most once per saved claim.
    if (!placed && offer.stage === 'confirming')
      return say('Your payment went through. I have already asked Swiggy to confirm these tickets and have no clear answer yet, so I am not asking twice. ' + ref + '\nCheck Scenes → Bookings in the Swiggy app. Reply PAID in a few minutes and I will read the status again.', 'outcome_unknown')
    if (!placed) {
      const claimed: TicketOffer = {...offer, stage: 'confirming'}
      if (!await move(owner, held!, claimed, 'running', 'Confirming the paid tickets with Swiggy. Swiggy order ' + offer.orderId).catch(() => false))
        return say('These tickets are already being confirmed with Swiggy, so I did not ask twice. ' + ref + '\nReply PAID in a minute for the result.', 'paused')
      let done: Awaited<ReturnType<TicketClient['confirmPaidOrder']>>
      try {
        done = await client.confirmPaidOrder({orderId: offer.orderId!, paasId: offer.paasId!, ...(offer.transactionId ? {transactionId: offer.transactionId} : {})})
      } catch (error) {
        console.warn('EVENT_TICKETS_CONFIRM_UNCLEAR:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.name : 'unknown'}))
        await move(owner, held!, claimed, 'paused', 'No clear answer from Swiggy to the ticket confirmation. Not retried.').catch(() => false)
        return say('Your payment went through, but I did not get a clear answer from Swiggy when confirming the tickets. I have not retried. ' + ref + '\nCheck Scenes → Bookings in the Swiggy app. Reply PAID in a few minutes and I will read the status again.', 'outcome_unknown')
      }
      placed = !done.refused && (done.data?.result === 'success' || done.data?.confirmed === true)
      if (!placed) {
        await move(owner, held!, {...offer, stage: 'pending_payment'}, 'paused', 'Payment received. Swiggy has not confirmed the tickets yet. Swiggy order ' + offer.orderId).catch(() => false)
        return say('Your payment went through, and Swiggy is still confirming the tickets. ' + ref + '\nReply PAID again in a minute. If it stays like this, check Scenes → Bookings in the Swiggy app.', 'paused')
      }
    }
    if (!await move(owner, held!, {...offer, stage: 'placed'}, 'completed', 'Tickets booked. Swiggy order ' + offer.orderId).catch(() => false))
      console.warn('EVENT_TICKETS_RECEIPT_SAVE_FAILED:', JSON.stringify({run: held!.id}))
    return say('Tickets booked ✅\n' + offer.event.name + '\n' + offer.venue.name + '\n' + pickLine(offer, offer.pick!) + '\nPaid: ' + rupees(offer.toPay || 0) + '\n' + ref + '\nSee them in the Swiggy app under Scenes → Bookings.\n' + CARE, 'completed', true)
  } catch (error) {
    if (error instanceof CommerceMcpError && error.reason === 'reauth_required') return result(reconnect, 'blocked', false, held?.id || null)
    console.warn('SCENES_TICKETS_FAILED:', JSON.stringify({step: ask ? 'find' : reply?.kind, reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.message.slice(0, 60) : 'unknown'}))
    return say('I could not get an answer from Swiggy Scenes just now. Nothing was booked.', 'blocked')
  }

  /** The person chose one show and ticket type: create the ticket cart and show its total. Nothing is ordered here. */
  async function toCart(step: Held, pick: Option, only: boolean): Promise<TicketResult> {
    const offer = step.offer
    const cart = await client.createEventCart({venueId: offer.venue.id, showId: pick.showId, ticketId: pick.ticketId, showTime: pick.showTime, guestCount: offer.guests, latitude: offer.point.lat, longitude: offer.point.lng})
    const data: any = cart.data || {}
    const mode = data.checkoutMode === 'FREE' || data.checkoutMode === 'UPI' ? data.checkoutMode : null
    const cartKey = short(data.cartKey) || short(data.cart?.cartKey)
    const bill = typeof data.cart?.bill?.billToPay === 'number' ? data.cart.bill.billToPay : typeof data.cart?.bill?.dineoutPricingInfo?.billToPay === 'number' ? data.cart.bill.dineoutPricingInfo.billToPay : null
    if (cart.refused || !mode || !cartKey || (mode === 'UPI' && !(bill !== null && bill > 0))) {
      const why = clean(data.message || (cart as any).data?.error?.message, 160)
      return say((only ? offer.event.name + '\n' + offer.venue.name + '\n' + pickLine(offer, pick) + '\n' : '') + 'Scenes would not hold these tickets' + (why ? ' (' + why + ')' : '') + '. The show may be sold out or closed. Nothing was booked.', 'blocked', false, step.id)
    }
    const next: TicketOffer = {...offer, stage: 'confirm', offeredAt: new Date((deps.now || Date.now)()).toISOString(), pick, cartKey, mode, ...(mode === 'UPI' ? {toPay: bill!} : {toPay: 0})}
    if (step.updatedAt) { if (!await move(owner, step, next, 'paused', 'Waiting for BOOK TICKETS. Nothing is booked.')) return say('That step was already handled. Nothing was booked.', 'blocked', false, step.id) }
    else {
      const fresh = await (deps.latest || latestTickets)(owner).catch(() => null)
      if (!fresh || fresh.id !== step.id || !await move(owner, fresh, next, 'paused', 'Waiting for BOOK TICKETS. Nothing is booked.')) return say('I could not prepare the booking just now. Nothing was booked.', 'blocked', false, step.id)
    }
    return say(ticketSummaryText(next), 'paused', false, step.id)
  }
}
