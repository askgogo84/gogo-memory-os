// Live hotel rates for exact stay dates from LiteAPI (Nuitée). Search only: this module never prebooks,
// books or pays (booking is lib/agent/hotel-booking.ts, after the person replies BOOK <n>). Contract: docs.liteapi.travel — GET /data/places, POST /hotels/rates (v3.0).
// Owner decision 3 Dec 2026: chat hotel rates come from a hotel inventory API, not CreditIQ.

const BASE = 'https://api.liteapi.travel/v3.0'

export type LiveHotelOffer = {
  hotelId: string
  hotel: string
  address: string
  rating: number | null
  room: string
  board: string
  total: number
  currency: string
  perNight: number
  refundable: boolean
  cancelBy: string | null
  // LiteAPI's id for this room offer (roomTypes[].offerId), used only to prebook after BOOK <n>. Empty: not bookable.
  offerId: string
}
export type LiveHotelSearch = {offers: LiveHotelOffer[]; nights: number; sandbox: boolean; fetchedAt: string}
type Deps = {fetchImpl?: typeof fetch; key?: string; now?: () => Date; placeCache?: Map<string, {placeId: string; at: number}>}

const clean = (value: unknown, max = 160) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''
// Reasons only, never request or response content.
const miss = (reason: string) => { console.warn('LITEAPI_HOTELS_UNAVAILABLE:', JSON.stringify({reason})); return null }

async function call(fetchImpl: typeof fetch, key: string, path: string, init: RequestInit, ms: number): Promise<any | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    const response = await fetchImpl(BASE + path, {...init, headers: {'X-API-Key': key, accept: 'application/json', ...(init.body ? {'content-type': 'application/json'} : {})}, signal: controller.signal, cache: 'no-store'})
    if (!response.ok) { miss('http_' + response.status); return null }
    return await response.json().catch(() => null)
  } catch (error) {
    miss(error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'network')
    return null
  } finally { clearTimeout(timer) }
}

const PLACE_TTL_MS = 30 * 86_400_000
const PLACE_CACHE_MAX = 500
const PLACE_CACHE = new Map<string, {placeId: string; at: number}>()

export function stayNights(checkin: string, checkout: string): number {
  const nights = Math.round((Date.parse(checkout + 'T00:00:00Z') - Date.parse(checkin + 'T00:00:00Z')) / 86400000)
  return Number.isFinite(nights) ? nights : 0
}

export async function searchLiteApiHotels(params: {destination: string; checkin: string; checkout: string; adults?: number}, deps: Deps = {}): Promise<LiveHotelSearch | null> {
  const key = deps.key ?? process.env.LITEAPI_KEY
  if (!key) return miss('no_key')
  const nights = stayNights(params.checkin, params.checkout)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.checkin) || !/^\d{4}-\d{2}-\d{2}$/.test(params.checkout) || nights < 1 || nights > 30) return miss('dates')
  const destination = clean(params.destination, 120)
  if (!destination) return miss('destination')
  const fetchImpl = deps.fetchImpl ?? fetch

  // 5 Dec (owner): the place lookup is the only call Nuitée bills for (per its pricing page), and "Goa" resolves to
  // the same place every time. The answer is reused for 30 days; rates below are always fetched live, so prices and
  // availability are never cached. Held in memory, so the saving applies while a server instance stays warm.
  const cache = deps.placeCache ?? PLACE_CACHE
  const cacheKey = destination.toLowerCase()
  const now = (deps.now?.() ?? new Date()).getTime()
  const kept = cache.get(cacheKey)
  let placeId = kept && now - kept.at < PLACE_TTL_MS ? kept.placeId : ''
  const fromCache = Boolean(placeId)
  if (!placeId) {
    const places = await call(fetchImpl, key, '/data/places?textQuery=' + encodeURIComponent(destination + ', India'), {method: 'GET'}, 6000)
    placeId = clean(Array.isArray(places?.data) ? places.data[0]?.placeId : '', 200)
    if (!placeId) return miss('place_not_found')
    if (cache.size >= PLACE_CACHE_MAX) cache.delete(cache.keys().next().value as string)
    cache.set(cacheKey, {placeId, at: now})
  }

  const body = await call(fetchImpl, key, '/hotels/rates', {method: 'POST', body: JSON.stringify({
    placeId, checkin: params.checkin, checkout: params.checkout,
    occupancies: [{adults: Math.max(1, Math.min(6, Math.trunc(Number(params.adults) || 1)))}],
    currency: 'INR', guestNationality: 'IN', includeHotelData: true, maxRatesPerHotel: 1, roomMapping: false, limit: 40,
  })}, 14000)
  // A remembered place that no longer answers is forgotten, so the next search looks it up afresh.
  if (fromCache && (!body || !Array.isArray(body.data) || !body.data.length)) cache.delete(cacheKey)
  if (!body) return null
  if (!Array.isArray(body.data)) return miss('shape')

  const hotels = new Map<string, any>()
  for (const hotel of Array.isArray(body.hotels) ? body.hotels : []) if (clean(hotel?.id, 80)) hotels.set(clean(hotel.id, 80), hotel)

  const offers: LiveHotelOffer[] = []
  for (const row of body.data.slice(0, 200)) {
    const hotelId = clean(row?.hotelId, 80)
    const info = hotels.get(hotelId)
    const hotel = clean(info?.name, 120)
    // A price without a named property is not something a person can act on.
    if (!hotelId || !hotel) continue
    let best: LiveHotelOffer | null = null
    for (const roomType of Array.isArray(row.roomTypes) ? row.roomTypes.slice(0, 20) : []) {
      for (const rate of Array.isArray(roomType?.rates) ? roomType.rates.slice(0, 10) : []) {
        const price = Array.isArray(rate?.retailRate?.total) ? rate.retailRate.total[0] : null
        const total = Number(price?.amount), currency = clean(price?.currency, 3).toUpperCase()
        if (!Number.isFinite(total) || total <= 0 || !/^[A-Z]{3}$/.test(currency)) continue
        if (best && total >= best.total) continue
        const policy = rate.cancellationPolicies
        const cancelBy = clean(Array.isArray(policy?.cancelPolicyInfos) ? policy.cancelPolicyInfos[0]?.cancelTime : '', 25) || null
        best = {hotelId, hotel, address: clean(info?.address, 140), rating: Number.isFinite(Number(info?.rating)) && Number(info.rating) > 0 ? Number(info.rating) : null,
          room: clean(rate.name, 80) || 'Room', board: clean(rate.boardName, 60), total, currency, perNight: total / nights,
          refundable: clean(policy?.refundableTag, 8).toUpperCase() === 'RFN', cancelBy, offerId: clean(roomType?.offerId, 4000)}
      }
    }
    if (best) offers.push(best)
  }
  if (!offers.length) return miss('no_offers')
  offers.sort((a, b) => a.total - b.total)
  return {offers, nights, sandbox: body.sandbox === true, fetchedAt: (deps.now?.() ?? new Date()).toISOString()}
}

const money = (amount: number, currency: string) => currency === 'INR'
  ? '₹' + Math.round(amount).toLocaleString('en-IN')
  : currency + ' ' + amount.toFixed(2)

// "up to ₹6000 per night" → 6000. Only a rupee cap stated per night is honoured.
// 5 Dec production: "under 6000 per night" (no rupee sign) was not read as a cap, so the reply ignored it.
export function nightlyCapInr(text: string): number | null {
  const match = text.match(/\b(?:up\s*to|under|below|within|max(?:imum)?(?:\s+of)?|less\s+than)\s*(?:₹|rs\.?|inr)?\s*([\d,]{3,9})\s*(?:(?:rupees|rs\.?|inr)\s*)?(?:per|a|\/|each)\s*night\b/i)
  const value = match ? Number(match[1].replace(/,/g, '')) : NaN
  return Number.isFinite(value) && value > 0 ? value : null
}

export function requestedHotelCount(text: string): number {
  const word = text.match(/\b(one|two|three|four|five|[1-5])\s+(?:\w+\s+){0,2}?hotels?\b/i)?.[1]?.toLowerCase()
  const count = word ? ({one: 1, two: 2, three: 3, four: 4, five: 5} as Record<string, number>)[word] ?? Number(word) : 3
  return Math.max(1, Math.min(5, count || 3))
}

export const HOTEL_BOOK_NOTE = 'To book one, reply BOOK'
/** The offers a reply shows, in order: option n is shown[n - 1]. Shared with the booking step so BOOK 2 is the 2nd line. */
export function shownHotelOffers(search: LiveHotelSearch, text: string) {
  const cap = nightlyCapInr(text)
  const inr = search.offers.every(offer => offer.currency === 'INR')
  // The cap is in rupees; it is applied only when the provider priced in rupees. No currency conversion is guessed.
  const within = cap !== null && inr ? search.offers.filter(offer => offer.perNight <= cap) : search.offers
  return {cap, inr, within, shown: (within.length ? within : search.offers).slice(0, requestedHotelCount(text))}
}

export function formatLiveHotelReply(search: LiveHotelSearch, request: {text: string; destination: string; checkin: string; checkout: string; adults: number}): string {
  const {cap, inr, within, shown} = shownHotelOffers(search, request.text)
  const nightsLabel = search.nights === 1 ? '1 night' : search.nights + ' nights'
  const line = (offer: LiveHotelOffer, lead: string) => {
    const policy = offer.refundable ? 'free cancellation' + (offer.cancelBy ? ' until ' + offer.cancelBy + ' (provider time)' : '') : 'non-refundable'
    return `${lead}${offer.hotel}${offer.rating ? ' (' + offer.rating + ')' : ''}: ${offer.room}, ${money(offer.total, offer.currency)} for ${nightsLabel} (${money(offer.perNight, offer.currency)}/night)${offer.board ? ', ' + offer.board.toLowerCase() : ''}, ${policy}.${offer.address ? '\n' + offer.address : ''}`
  }
  const head = `Hotels in ${request.destination} · ${request.checkin} to ${request.checkout} · ${request.adults} adult${request.adults === 1 ? '' : 's'}`
  const capNote = cap === null ? ''
    : !inr ? `\n\nPrices came back in ${shown[0].currency}, so I did not apply your ₹${cap.toLocaleString('en-IN')} per-night cap.`
    : within.length ? `\n\n${shown.length === 1 ? 'This fits' : 'These fit'} your ₹${cap.toLocaleString('en-IN')} per-night cap.`
    : `\n\nNothing came back within ₹${cap.toLocaleString('en-IN')} per night; these are the lowest available.`
  const source = search.sandbox
    ? 'These are sandbox test rates, not real availability.'
    : `Live rates checked ${new Intl.DateTimeFormat('en-IN', {timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short'}).format(new Date(search.fetchedAt))} IST. Prices and availability can change, and taxes or hotel fees may be added at booking.`
  // 6 Dec: hotels can be booked from chat. Every shown option must be bookable for the BOOK line to appear.
  const bookable = shown.length > 0 && shown.every(offer => offer.offerId)
  const book = bookable ? `\n${HOTEL_BOOK_NOTE} ${shown.map((_, i) => i + 1).join(', BOOK ').replace(/, BOOK (\d)$/, ' or BOOK $1')} (1 is my pick). Nothing booked yet.` : '\nNothing booked.'
  return `${head}\n\n${shown.map((offer, index) => line(offer, index === 0 ? 'My pick: ' : `${index + 1}. `)).join('\n\n')}${capNote}\n\n${source}${book}`
}
