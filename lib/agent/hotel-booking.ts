// Booking a hotel from chat (6 Dec, owner: all use cases live). LiteAPI (Nuitée) flow, docs.nuitee.com:
//   hotel list → "BOOK 2" → prebook that exact offer (usePaymentSdk) → summary with Nuitée's final price and a private
//   payment link → the person pays by card on Nuitée's own payment form (Stripe) → its return URL → one book call →
//   confirmation sent here on WhatsApp.
// AskGogo never sees, asks for or stores card details. The book call is made once (compare-and-set on the stage), only
// after the return from a payment, and a booking is reported only when LiteAPI answers CONFIRMED.
import {checkPaymentLimit, type LimitCheck, type PaymentKind} from '@/lib/commerce/payment-limits'
import { createHash, randomBytes } from 'node:crypto'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { HOTEL_BOOK_NOTE } from '@/lib/integrations/liteapi-hotels'

const BOOK_BASE = 'https://book.liteapi.travel/v3.0'
export const HOTEL_PICK_TTL_MS = 30 * 60_000
export const HOTEL_PAY_TTL_MS = 30 * 60_000
const APP = () => (process.env.NEXT_PUBLIC_APP_URL || 'https://app.askgogo.in').replace(/\/$/, '')
const clean = (value: unknown, max = 160) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''
export const tokenHash = (token: string) => createHash('sha256').update('askgogo-hotel-pay:' + token).digest('hex')
const money = (amount: number, currency: string) => currency === 'INR' ? '₹' + Math.round(amount).toLocaleString('en-IN') : currency + ' ' + amount.toFixed(2)

export type Shown = {n: number; offerId: string; hotelId: string; hotel: string; room: string; board: string; total: number; currency: string; refundable: boolean; cancelBy: string | null}
export type HotelBooking = {
  stage: 'awaiting_payment' | 'booking' | 'booked' | 'failed' | 'unknown' | 'cancelled'
  token_hash: string
  createdAt: string
  sandbox: boolean
  prebookId: string
  transactionId: string
  secretKey: string
  hotel: string; room: string; board: string
  checkin: string; checkout: string; adults: number
  price: number; currency: string
  refundable: boolean; cancelBy: string | null
  holder: {firstName: string; lastName: string; email: string} | null
  bookingId?: string; confirmation?: string
}
export type HotelBookResult = {text: string; handledBy: 'hotel-booking'; status: 'paused' | 'blocked'; runId: string | null; capability: 'travel'; risk: 'low'; mutated: false}
const result = (text: string, status: HotelBookResult['status'], runId: string | null = null): HotelBookResult => ({text, handledBy: 'hotel-booking', status, runId, capability: 'travel', risk: 'low', mutated: false})

/** Pure. "BOOK 2", "book hotel 1", "book option 3". */
export function parseHotelBookReply(text: string): number | null {
  const m = String(text || '').trim().match(/^book\s+(?:hotel\s+|option\s+|#)?([1-5])\s*[.!]*$/i)
  return m ? Number(m[1]) : null
}
/** Pure. A stored account name split for the booking holder; null when there is no usable first and last name. */
export function holderFromName(name: string, email: string): HotelBooking['holder'] {
  const parts = clean(name, 120).split(' ').filter(part => /^[\p{L}][\p{L}'.-]{0,40}$/u.test(part))
  const mail = clean(email, 160)
  return parts.length >= 2 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail) ? {firstName: parts[0], lastName: parts.slice(1).join(' '), email: mail} : null
}

type Deps = {
  /** Payment limits check (8 Dec). Injected in tests. */
  limit?: (input: {owner: string; kind: PaymentKind; amountPaise: number; currency?: string}) => Promise<LimitCheck>
  key?: string
  fetchImpl?: typeof fetch
  now?: () => number
  lastAssistant?: (owner: string) => Promise<string>
  latestSearch?: (owner: string) => Promise<{id: string; metadata: any} | null>
  account?: (owner: string) => Promise<{name: string; email: string}>
  save?: (owner: string, booking: HotelBooking, surface: string) => Promise<string | null>
}

/** The newest of the last three assistant messages that offered hotels to book (a trip plan's flight fares can arrive
 *  after its hotel list), or the latest message when none did. */
async function lastAssistantText(owner: string) {
  const {data} = await supabaseAdmin.from('conversations').select('content').eq('telegram_id', owner).eq('role', 'assistant').order('created_at', {ascending: false}).limit(3)
  const rows = (data || []).map(row => String(row.content || ''))
  return rows.find(offersHotels) || rows[0] || ''
}
/** Pure. A message that offered live hotels to book: a hotel list, or a trip plan that contains one. */
export function offersHotels(text: string) {
  return text.includes(HOTEL_BOOK_NOTE) && (/^Hotels in /.test(text) || /^Trip to /.test(text))
}
async function latestHotelSearch(owner: string) {
  const {data, error} = await supabaseAdmin.from('agent_runs').select('id,metadata_json').eq('telegram_id', owner).eq('type', 'travel_research')
    .eq('metadata_json->>plan_type', 'live_hotel_research').order('started_at', {ascending: false, nullsFirst: false}).limit(1).maybeSingle()
  if (error) console.warn('HOTEL_SEARCH_READ_FAILED:', JSON.stringify({code: error.code || null, message: String(error.message || '').slice(0, 120)}))
  return error || !data?.id ? null : {id: String(data.id), metadata: data.metadata_json}
}
async function accountFor(owner: string) {
  const {data} = await supabaseAdmin.from('users').select('name,email,gmail_email').eq('telegram_id', owner).maybeSingle()
  return {name: String(data?.name || ''), email: String(data?.email || data?.gmail_email || '')}
}
async function saveBooking(owner: string, booking: HotelBooking, surface: string) {
  const now = new Date().toISOString()
  // One open hotel payment per person: an older unpaid one is retired, and its link stops working.
  await supabaseAdmin.from('agent_runs').update({status: 'completed', summary: 'Replaced by a newer hotel choice. Nothing was booked.', completed_at: now, updated_at: now})
    .eq('telegram_id', owner).eq('type', 'hotel_booking').eq('status', 'paused')
  const {data, error} = await supabaseAdmin.from('agent_runs').insert({telegram_id: owner, type: 'hotel_booking', capability: 'travel', status: 'paused', progress: 40,
    title: 'Hotel · ' + booking.hotel.slice(0, 120), summary: 'Waiting for card payment on the Nuitée payment page. Nothing is booked.', source: surface,
    started_at: now, updated_at: now, metadata_json: {plan_type: 'hotel_booking', provider: 'liteapi', hotel_booking: booking}}).select('id').single()
  return error || !data?.id ? null : String(data.id)
}

export async function tryHotelBooking(params: {telegramId: string | number; surface?: string; text: string}, deps: Deps = {}): Promise<HotelBookResult | null> {
  const n = parseHotelBookReply(params.text)
  const owner = String(params.telegramId || '')
  if (!n || !/^-?\d{1,16}$/.test(owner)) return null
  // BOOK <n> binds only to the hotel list it answers.
  const said = await (deps.lastAssistant || lastAssistantText)(owner).catch(() => '')
  if (!offersHotels(said)) return null
  const search = await (deps.latestSearch || latestHotelSearch)(owner).catch(() => null)
  const meta = search?.metadata
  const now = (deps.now || Date.now)()
  const age = meta ? now - Date.parse(String(meta.shown_at || '')) : NaN
  if (!meta || !Array.isArray(meta.shown) || !meta.query || !(age <= HOTEL_PICK_TTL_MS)) {
    console.warn('HOTEL_BOOK_NO_LIST:', JSON.stringify({search: Boolean(search), shown: Array.isArray(meta?.shown), query: Boolean(meta?.query), ageMin: Number.isFinite(age) ? Math.round(age / 60_000) : null}))
    return result(Number.isFinite(age) && age > HOTEL_PICK_TTL_MS ? 'That hotel list has expired. Ask me for hotels again and I will check live rates. Nothing was booked.'
      : 'I could not find the hotel list to book from. Ask me for hotels again and reply BOOK with the number. Nothing was booked.', 'blocked', search?.id || null)
  }
  const pick = (meta.shown as Shown[]).find(row => row.n === n)
  if (!pick?.offerId) return result('Pick one of the numbers from the list. Nothing was booked.', 'blocked', search!.id)
  const key = deps.key ?? process.env.LITEAPI_KEY
  if (!key) return result('Hotel booking is not available right now. Nothing was booked.', 'blocked', search!.id)

  // Prebook: Nuitée re-checks the offer and opens the payment session. It can take 5–10 seconds.
  let data: any = null
  try {
    const res = await (deps.fetchImpl || fetch)(BOOK_BASE + '/rates/prebook', {method: 'POST', headers: {'X-API-Key': key, accept: 'application/json', 'content-type': 'application/json'},
      body: JSON.stringify({offerId: pick.offerId, usePaymentSdk: true}), signal: AbortSignal.timeout(25_000)})
    const body = await res.json().catch(() => null)
    data = res.ok ? body?.data : null
    if (!data) console.warn('LITEAPI_PREBOOK_FAILED:', JSON.stringify({http: res.status, code: body?.error?.code ?? null}))
  } catch (error: any) { console.warn('LITEAPI_PREBOOK_FAILED:', JSON.stringify({reason: String(error?.name || 'error').slice(0, 40)})) }
  const prebookId = clean(data?.prebookId, 200), transactionId = clean(data?.transactionId, 200), secretKey = clean(data?.secretKey, 400)
  const price = Number(data?.price), currency = clean(data?.currency, 3).toUpperCase()
  if (!prebookId || !transactionId || !secretKey || !Number.isFinite(price) || price <= 0 || !/^[A-Z]{3}$/.test(currency))
    return result(`${pick.hotel} could not hold that room just now (it may have sold out or changed). Nothing was booked and you were not charged. Ask me for hotels again for fresh rates.`, 'blocked', search!.id)
  // 8 Dec: the person's payment limits are checked on the hotel's final price, before any payment link exists.
  // The room hold made above takes no money and lapses by itself.
  const cap = await (deps.limit || checkPaymentLimit)({owner, kind: 'hotels', amountPaise: Math.round(price * 100), currency})
  if (cap.ok === false) return result(cap.text.replace('Nothing was ordered or paid.', 'Nothing was booked and you were not charged.'), 'blocked', search!.id)
  const policy = data?.roomTypes?.[0]?.rates?.[0]?.cancellationPolicies
  const refundable = policy ? clean(policy.refundableTag, 8).toUpperCase() === 'RFN' : pick.refundable
  const cancelBy = (Array.isArray(policy?.cancelPolicyInfos) ? clean(policy.cancelPolicyInfos[0]?.cancelTime, 25) : '') || (policy ? null : pick.cancelBy)
  const account = await (deps.account || accountFor)(owner).catch(() => ({name: '', email: ''}))
  const token = randomBytes(24).toString('base64url')
  const booking: HotelBooking = {stage: 'awaiting_payment', token_hash: tokenHash(token), createdAt: new Date(now).toISOString(), sandbox: meta.sandbox === true,
    prebookId, transactionId, secretKey, hotel: pick.hotel, room: pick.room, board: pick.board,
    checkin: clean(meta.query.checkin, 10), checkout: clean(meta.query.checkout, 10), adults: Number(meta.query.adults) || 2,
    price, currency, refundable, cancelBy, holder: holderFromName(account.name, account.email)}
  const runId = await (deps.save || saveBooking)(owner, booking, params.surface || 'chat').catch(() => null)
  if (!runId) return result('I could not prepare the payment just now. Nothing was booked and you were not charged.', 'blocked', search!.id)
  const changed = Math.round(price) !== Math.round(pick.total) && currency === pick.currency ? ` (the list showed ${money(pick.total, pick.currency)}; this is the price now)` : ''
  const policyLine = refundable ? 'Free cancellation' + (cancelBy ? ' until ' + cancelBy + ' (provider time)' : '') : 'Non-refundable'
  return result(['Ready to book — nothing is booked yet', booking.hotel, booking.room + (booking.board ? ', ' + booking.board.toLowerCase() : ''),
    `${booking.checkin} to ${booking.checkout} · ${booking.adults} adult${booking.adults === 1 ? '' : 's'}`,
    `Total: ${money(price, currency)}${changed}`, policyLine,
    `Pay by card on Nuitée's secure payment page. I never see your card. The room is booked only after the payment goes through, and I'll send the confirmation here.${booking.sandbox ? ' Test mode: use card 4242 4242 4242 4242.' : ''}`,
    '', 'Pay here (link works for 30 minutes):', `${APP()}/api/hotels/pay?t=${token}`].join('\n'), 'paused', runId)
}

/** Owner-scoped lookup for the pay and return routes. The token itself is never stored, only its hash. */
export async function findHotelBooking(token: string): Promise<{id: string; owner: string; updatedAt: string; booking: HotelBooking} | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null
  const {data, error} = await supabaseAdmin.from('agent_runs').select('id,telegram_id,updated_at,metadata_json').eq('type', 'hotel_booking')
    .eq('metadata_json->hotel_booking->>token_hash', tokenHash(token)).limit(1).maybeSingle()
  const booking = (data?.metadata_json as any)?.hotel_booking as HotelBooking | undefined
  return error || !data?.id || !booking ? null : {id: String(data.id), owner: String(data.telegram_id), updatedAt: String(data.updated_at), booking}
}
export async function moveHotelBooking(row: {id: string; updatedAt: string}, booking: HotelBooking, status: 'paused' | 'running' | 'completed' | 'failed' | 'outcome_unknown', summary: string) {
  const now = new Date().toISOString()
  const {data, error} = await supabaseAdmin.from('agent_runs').update({status, summary: summary.slice(0, 500), updated_at: now, progress: status === 'completed' ? 100 : 60,
    ...(status === 'completed' || status === 'failed' || status === 'outcome_unknown' ? {completed_at: now} : {}),
    metadata_json: {plan_type: 'hotel_booking', provider: 'liteapi', hotel_booking: booking}}).eq('id', row.id).eq('type', 'hotel_booking').eq('updated_at', row.updatedAt).select('updated_at').maybeSingle()
  if (error || !data) return false
  row.updatedAt = String(data.updated_at)
  return true
}

/** After the payment page returns: book once. CONFIRMED is the only answer reported as booked. */
export async function completeHotelBooking(token: string, deps: {key?: string; fetchImpl?: typeof fetch; now?: () => number; notify?: (owner: string, text: string) => Promise<void>} = {}) {
  const row = await findHotelBooking(token)
  if (!row) return {state: 'not_found' as const}
  const b = row.booking
  if (b.stage === 'booked') return {state: 'booked' as const, booking: b}
  if (b.stage !== 'awaiting_payment') return {state: b.stage, booking: b}
  if (!b.holder) return {state: 'needs_holder' as const, booking: b}
  if (!await moveHotelBooking(row, {...b, stage: 'booking'}, 'running', 'Payment returned; booking with the hotel.')) return {state: 'busy' as const, booking: b}
  const key = deps.key ?? process.env.LITEAPI_KEY
  let data: any = null, http = 0, code: unknown = null
  try {
    const res = await (deps.fetchImpl || fetch)(BOOK_BASE + '/rates/book', {method: 'POST', headers: {'X-API-Key': String(key || ''), accept: 'application/json', 'content-type': 'application/json'},
      body: JSON.stringify({prebookId: b.prebookId, holder: b.holder, payment: {method: 'TRANSACTION_ID', transactionId: b.transactionId},
        guests: [{occupancyNumber: 1, firstName: b.holder.firstName, lastName: b.holder.lastName, email: b.holder.email}]}), signal: AbortSignal.timeout(45_000)})
    http = res.status
    const body = await res.json().catch(() => null)
    data = body?.data; code = body?.error?.code ?? null
  } catch (error: any) { code = String(error?.name || 'error').slice(0, 40) }
  const status = clean(data?.status, 30).toUpperCase(), bookingId = clean(data?.bookingId, 120), confirmation = clean(data?.hotelConfirmationCode, 120)
  const notify = deps.notify || notifyOwner
  if (status === 'CONFIRMED' && bookingId) {
    const done: HotelBooking = {...b, stage: 'booked', bookingId, ...(confirmation ? {confirmation} : {})}
    await moveHotelBooking(row, done, 'completed', 'Hotel booked. Booking ' + bookingId)
    await notify(row.owner, ['Hotel booked ✅', b.hotel, b.room, `${b.checkin} to ${b.checkout} · ${b.adults} adult${b.adults === 1 ? '' : 's'}`, 'Paid: ' + money(b.price, b.currency),
      'Booking ID: ' + bookingId + (confirmation ? '\nHotel confirmation: ' + confirmation : ''), b.refundable ? 'Free cancellation' + (b.cancelBy ? ' until ' + b.cancelBy + ' (provider time)' : '') : 'Non-refundable'].join('\n')).catch(() => {})
    return {state: 'booked' as const, booking: done}
  }
  console.warn('LITEAPI_BOOK_NOT_CONFIRMED:', JSON.stringify({http, code, status: status || null, hasBooking: Boolean(bookingId)}))
  // Not confirmed: never retried here. If a payment was taken, Nuitée reverses it when no booking is made.
  const unknown: HotelBooking = {...b, stage: 'unknown', ...(bookingId ? {bookingId} : {})}
  await moveHotelBooking(row, unknown, 'outcome_unknown', 'Booking not confirmed after payment return.')
  await notify(row.owner, [`I could not confirm the booking at ${b.hotel}.`, bookingId ? 'Reference: ' + bookingId : 'No booking reference was returned.',
    'I have not retried. If your card was charged and no booking is confirmed, the payment is reversed; reply here and I will help you check.'].join('\n')).catch(() => {})
  return {state: 'unknown' as const, booking: unknown}
}

async function notifyOwner(owner: string, text: string) {
  const {data} = await supabaseAdmin.from('users').select('whatsapp_id').eq('telegram_id', owner).maybeSingle()
  const phone = String(data?.whatsapp_id || '').trim()
  if (!phone) return
  const {sendWhatsAppMessage} = await import('@/lib/channels/whatsapp')
  await sendWhatsAppMessage(phone, text)
  await supabaseAdmin.from('conversations').insert({telegram_id: owner, role: 'assistant', content: text}).then(() => {}, () => {})
}

// ── Cancelling a booked hotel (6 Dec) ─────────────────────────────────────────────────────────────────────────────
// "cancel my hotel" shows the booking and what cancelling costs; only "CANCEL HOTEL", answering that message, sends
// the one cancellation request (PUT /bookings/{id}). A non-refundable booking is cancelled only after the person has
// been told it gives no refund.
export const HOTEL_CANCEL_NOTE = 'Reply CANCEL HOTEL to confirm'
export function parseHotelCancel(text: string): 'ask' | 'confirm' | null {
  const value = String(text || '').trim().replace(/[.!]+$/, '')
  if (/^cancel hotel$/i.test(value)) return 'confirm'
  if (/^(?:please\s+)?cancel\s+(?:my|the)\s+(?:hotel|stay)(?:\s+booking)?(?:\s+(?:in|at)\s+[\p{L} .'-]{2,60})?$/iu.test(value)) return 'ask'
  return null
}
async function latestAssistantText(owner: string) {
  const {data} = await supabaseAdmin.from('conversations').select('content').eq('telegram_id', owner).eq('role', 'assistant').order('created_at', {ascending: false}).limit(1).maybeSingle()
  return String(data?.content || '')
}
async function latestBookedHotel(owner: string) {
  const {data, error} = await supabaseAdmin.from('agent_runs').select('id,updated_at,metadata_json').eq('telegram_id', owner).eq('type', 'hotel_booking')
    .eq('metadata_json->hotel_booking->>stage', 'booked').order('started_at', {ascending: false, nullsFirst: false}).limit(1).maybeSingle()
  const booking = (data?.metadata_json as any)?.hotel_booking as HotelBooking | undefined
  return error || !data?.id || !booking?.bookingId ? null : {id: String(data.id), updatedAt: String(data.updated_at), booking}
}
export async function tryHotelCancel(params: {telegramId: string | number; text: string}, deps: {key?: string; fetchImpl?: typeof fetch; now?: () => number
  lastAssistant?: (owner: string) => Promise<string>; latestBooked?: (owner: string) => Promise<{id: string; updatedAt: string; booking: HotelBooking} | null>
  move?: typeof moveHotelBooking} = {}): Promise<HotelBookResult | null> {
  const kind = parseHotelCancel(params.text)
  const owner = String(params.telegramId || '')
  if (!kind || !/^-?\d{1,16}$/.test(owner)) return null
  const row = await (deps.latestBooked || latestBookedHotel)(owner).catch(() => null)
  if (!row) return kind === 'ask' ? result('I could not find a hotel you booked through me. Bookings made elsewhere are cancelled with that site or the hotel.', 'blocked') : null
  const b = row.booking
  const today = new Date((deps.now || Date.now)() + 330 * 60_000).toISOString().slice(0, 10)
  if (b.checkin <= today) return result(`${b.hotel} starts ${b.checkin}, so it can no longer be cancelled here. Contact the hotel directly. Booking ID: ${b.bookingId}`, 'blocked', row.id)
  const freeUntil = b.refundable && b.cancelBy && b.cancelBy.slice(0, 10) >= today
  const terms = freeUntil ? `Free cancellation until ${b.cancelBy} (provider time), so you should get a full refund of ${money(b.price, b.currency)}.`
    : b.refundable ? 'The free cancellation window has passed; cancelling may carry a charge, and the refund (if any) is set by the hotel.'
    : 'This booking is non-refundable: cancelling frees the room but you will not get your money back.'
  if (kind === 'ask') return result([`Cancel this hotel?`, b.hotel, b.room, `${b.checkin} to ${b.checkout}`, `Booking ID: ${b.bookingId}`, terms, '', HOTEL_CANCEL_NOTE + '. Nothing is cancelled yet.'].join('\n'), 'paused', row.id)
  const said = await (deps.lastAssistant || latestAssistantText)(owner).catch(() => '')
  if (!said.includes(HOTEL_CANCEL_NOTE) || !said.includes(String(b.bookingId))) return null
  const move = deps.move || moveHotelBooking
  if (!await move(row, {...b, stage: 'cancelled'}, 'completed', 'Cancellation sent for booking ' + b.bookingId)) return result('That cancellation was already sent. Check your WhatsApp for the result.', 'blocked', row.id)
  let http = 0, data: any = null, code: unknown = null
  try {
    const res = await (deps.fetchImpl || fetch)(`${BOOK_BASE}/bookings/${encodeURIComponent(String(b.bookingId))}?timeout=20`, {method: 'PUT', headers: {'X-API-Key': String(deps.key ?? process.env.LITEAPI_KEY ?? ''), accept: 'application/json'}, signal: AbortSignal.timeout(30_000)})
    http = res.status
    const body = await res.json().catch(() => null)
    data = body?.data ?? body; code = body?.error?.code ?? null
  } catch (error: any) { code = String(error?.name || 'error').slice(0, 40) }
  const status = clean(data?.status, 40).toUpperCase()
  if (http >= 200 && http < 300 && (status === 'CANCELLED' || status === 'CANCELLED_WITH_CHARGES' || http === 204)) {
    const refund = Number(data?.refundAmount ?? data?.refund?.amount)
    return result([`Hotel cancelled ✅`, b.hotel, `${b.checkin} to ${b.checkout}`, `Booking ID: ${b.bookingId}`,
      status === 'CANCELLED_WITH_CHARGES' ? 'Cancelled with charges' + (Number.isFinite(refund) && refund > 0 ? `; refund ${money(refund, b.currency)}` : '; no refund') + '.'
        : 'Cancelled without charges' + (Number.isFinite(refund) && refund > 0 ? `; refund ${money(refund, b.currency)}` : '') + '. Refunds usually reach your card in 5–10 working days.'].join('\n'), 'paused', row.id)
  }
  // Not cancelled: put the booking back as booked so it can be tried again.
  await move(row, b, 'completed', 'Cancellation not accepted; booking stays confirmed.').catch(() => false)
  console.warn('LITEAPI_CANCEL_NOT_DONE:', JSON.stringify({http, code, status: status || null}))
  const busy = code === 40906 || code === '40906'
  return result(busy ? `The hotel is updating this booking right now, so it was not cancelled yet. It stays confirmed. Say "cancel my hotel" again in a few minutes.`
    : `The hotel did not accept the cancellation, so ${b.hotel} stays booked and nothing was refunded. Booking ID: ${b.bookingId}`, 'blocked', row.id)
}
