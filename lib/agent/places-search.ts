import { redactSecretShapedText } from '../bot/memory-redaction'

// Local places (24 Oct live): "Suggest 3 South Indian restaurants in Rajajinagar" named ITC Windsor's Dakshin and a
// Crescent Road hotel, neither in Rajajinagar, from a web search. Place asks now use Google local results (via
// Serper's places search): real names, the area they are actually in, rating and a Maps link. Read-only.

export type PlaceAsk = { query: string; area: string; count: number }

const KIND = /\b(restaurants?|caf(?:e|é)s?|coffee (?:shops?|places?)|bars?|pubs?|breweries|brewery|bakery|bakeries|places? to eat|dhabas?|darshinis?|mess(?:es)?|biryani|dosa|pizza|burgers?|ice ?cream|desserts?|sweets? shops?|gyms?|salons?|spas?|parks?|hospitals?|clinics?|pharmac(?:y|ies)|chemists?|hotels?|stays?|co-?working spaces?|malls?|supermarkets?|barbers?|barber ?shops?|dentists?|dental clinics?|doctors?|pediatricians?|dermatologists?|physiotherapists?|plumbers?|electricians?|carpenters?|mechanics?|car service(?: centres?| centers?)?|bike service(?: centres?| centers?)?|tailors?|laundr(?:y|ies)|dry cleaners?|vets?|veterinar(?:y|ians?)(?: clinics?)?|pet shops?|opticians?|florists?|atms?|petrol (?:pumps?|bunks?)|ev chargers?|charging stations?)\b/i
// 7 Nov live: "dentist near me" had no verb, went to a web search and asked for a city although home is saved.
// A bare "<kind> near me / in <area>" is a place ask too, so LEAD is optional when the text is just kind + place.
const LEAD = /^(?:please\s+)?(?:can you\s+|could you\s+)?(?:suggest|recommend|find|show(?: me)?|list|give me|what are|which are|any|best|top|good|nice|where can i (?:get|find|eat|have))\b/i
const BARE = new RegExp('^(?:(?:a|an|the|some|good|best|top|nice|cheap|open|veg|non-veg|\\d{1,2})\\s+){0,3}' + KIND.source + '\\s*(?:near|nearby|in|around|close to)\\b', 'i')
const leads = (t: string) => LEAD.test(t) || BARE.test(t)
/** Route gate: a verb-led or kind-led place ask ("dentist near me", "barbers in Rajajinagar"). Pure. */
export const looksLikePlaceAsk = (text: string) => { const t = String(text || '').trim(); return t.length <= 200 && leads(t) && KIND.test(t) }
const COUNT_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 }

// 26 Oct live: "Find hotels near Mumbai Airport for 12–16 November for 2 adults" sent the dates and guests to the
// places search (zero results). A place search names the place; stay dates, nights, rooms and guests are not
// searchable listing attributes, and their rates/availability are never verified here.
// Whole month tokens only: 'Marwari', 'Marriott', 'Mayura', 'Junior', 'Decent' are not months (26 Oct review).
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])'
const DAY = '\\d{1,2}(?:st|nd|rd|th)?'
const STAY_DATE = new RegExp(`\\b(?:from|on|for|between|check-?in|checking in|check-?out)?\\s*(?:${DAY}\\s*(?:[–—-]|to|and|until|till)\\s*${DAY}\\s+${MONTH}|${DAY}\\s+${MONTH}(?:\\s*(?:[–—-]|to|and|until|till)\\s*${DAY}(?:\\s+${MONTH})?)?|${MONTH}\\s+${DAY}(?:\\s*(?:[–—-]|to|and|until|till)\\s*${DAY})?)(?:\\s+20\\d{2})?\\b`, 'gi')
const STAY_PARTY = /\b(?:for\s+)?\d{1,2}\s+(?:adults?|kids?|children|child|nights?|rooms?|guests?)\b/gi
const STAY_BUDGET = /\b(?:budget(?:\s+of)?|up to|under|below|within|at most|max(?:imum)?)\s*[:=]?\s*(?:₹|INR\s*|Rs\.?\s*|USD\s*|\$)\s*\d[\d,]*(?:\.\d{1,2})?(?:\s*(?:per\s+(?:night|stay|room)|\/\s*night|total))?/gi
function stripStayQualifiers(text: string) {
  return text.replace(STAY_DATE, ' ').replace(STAY_PARTY, ' ').replace(STAY_BUDGET, ' ')
    .replace(/\b(?:options?|available)\s+(?=(?:in|near|around)\b)/gi, '')
    .replace(/\b(?:check-?in|check-?out|checking in)\b/gi, ' ')
    .replace(/\s*,(?:\s*,)+/g, ',').replace(/(?:\s*,)+\s*$/, '').replace(/\s+(?:for|from|on|and)\s*$/i, '')
}
const OTHER_PLACE = /\b(?:bengaluru|bangalore|mumbai|delhi|new delhi|chennai|hyderabad|pune|kolkata|dubai|india|goa|jaipur|udaipur|jodhpur|kochi|cochin|mysuru|mysore|ooty|coorg|madikeri|chikmagalur|hampi|manali|shimla|agra|varanasi|rishikesh|kerala|munnar|alleppey|pondicherry|puducherry|gurgaon|gurugram|noida|ahmedabad|chandigarh|lonavala|amritsar|darjeeling|gangtok|leh|srinagar|london|singapore|bangkok|bali)\b/i
const STAY_KIND = /\b(?:hotels?|stays?|resorts?|hostels?|lodges?|homestays?|guest ?houses?)\b/i
const FOOD_KIND = /\b(?:restaurants?|caf(?:e|é)s?|coffee|bars?|pubs?|brewer(?:y|ies)|bakery|bakeries|places? to eat|dhabas?|darshinis?|mess(?:es)?|biryani|dosa|pizza|burgers?|ice ?cream|desserts?|sweets?)\b/i

export function placeAsk(text: string): PlaceAsk | null {
  // 5 Nov live: the brain wrote "suggest cafes near Rajajinagar 560086"; a pincode after the area broke the match.
  // A pincode beside an area is dropped (the area is searched); a pincode alone is kept as the area.
  const t = String(text || '').trim().replace(/[?.!]+$/, '').replace(/\b([A-Za-z]+)(\s*,?\s*)\(?\b(\d{6})\b\)?/g, (m, word: string) => /^(?:in|near|at|around|to|pincode|pin)$/i.test(word) ? m : word)
  if (!t || t.length > 200) return null
  if (!leads(t) || !KIND.test(t)) return null
  // A negated action is a safety constraint, not an instruction to book.
  // Keep affirmative booking/ordering requests on their separate approval-gated routes.
  // Bound negation at punctuation, contrast or another action. Explicitly
  // coordinated negatives stay negative: "do not book or reserve a table".
  const action = '(?:book|reserve|order|buy|purchase)'
  const object = `(?:(?!\\b(?:${action}|call|deliver|but|then|however|instead|rather|and|or)\\b)[^.!?;,\\n])*`
  const negated = new RegExp(`\\b(?:do\\s+not|don['’]?t|never|without)\\s+${action}\\b${object}(?:\\b(?:and|or)\\s+${action}\\b${object})*`, 'gi')
  const affirmative = t.replace(negated, (match, offset: number) =>
    /^\s*(?:instead|rather)\b/i.test(t.slice(offset + match.length)) ? match : '')
  if (/\b(?:book|reserve|order|buy|purchase|deliver|table for|call|reviews? of|menu of|timings? of)\b/i.test(affirmative)) return null
  // Search the place, not its party size, dinner time or safety/availability instructions.
  const primary = t.split(/(?:[!?;\n]|\.(?=\s+(?:show|report|research|read|do|don['’]?t|only|without)\b))/i)[0]
    .split(/\b(?:do\s+not|don['’]?t|never|without)\s+(?:book|reserve|order|buy|purchase)\b/i)[0]
    .replace(/[\s,]+$/, '').trim()
  if (!KIND.test(primary)) return null
  const area = primary.match(/\b(?:in|near|around|at|close to)\s+([A-Za-z][A-Za-z .'-]{2,40}?|\d{6})(?=,|\s+(?:for|with|that|which|open|under|below|within|from|on|between|check-?in|checking in)\b|$)/i)?.[1]?.trim()
  if (!area || /^(?:me|here|my (?:area|place|home|office))$/i.test(area)) return null
  // Only an explicit requested number of venues sets result count; "for 2 people" is party size.
  const countPrefix = /^(?:(?:me|the|best|top|good|nice)\s+)*(\d{1,2}|one|two|three|four|five|six|seven|eight)\s+/i
  const explicitCount = primary.replace(LEAD, '').trimStart().match(countPrefix)?.[1]?.toLowerCase()
  const count = Math.max(1, Math.min(8, explicitCount ? (COUNT_WORDS[explicitCount] || Number(explicitCount)) : 5))
  // Only a stay ask drops dates/nights/rooms/guests; a food ask keeps its words ("open on 25 Dec").
  const discovery = (STAY_KIND.test(primary) ? stripStayQualifiers(primary) : primary)
    .replace(/\bfor\s+\d{1,2}\s+(?:people|persons?|guests?|pax)\b/gi, ' ')
    .replace(/\b(?:today|tonight|tomorrow)\b/gi, ' ')
    .replace(/\b(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi, ' ')
    .replace(LEAD, '').trimStart()
    .replace(countPrefix, '')
    .replace(/[\s,]+$/, '').replace(/\s+/g, ' ').trim()
  if (!discovery) return null
  // A place outside Bengaluru keeps its own city (26 Oct review: "hotels in Goa" became "…, Bengaluru").
  return { query: OTHER_PLACE.test(discovery) ? discovery : `${discovery}, Bengaluru`, area, count }
}

export type Place = { title: string; address: string; rating?: number; ratingCount?: number; category?: string; phone?: string; website?: string; cid?: string; placeId?: string; lat?: number; lng?: number }

// A source identifier must survive JSON transport losslessly. A rounded number
// cannot identify the provider's original listing; arbitrary URLs are not a fallback.
function canonicalPlaceCid(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return undefined
  const cid = String(value)
  if (!/^[1-9]\d{0,19}$/.test(cid) || BigInt(cid) > BigInt('18446744073709551615')) return undefined
  return cid
}

// 26 Oct: production hotel results carried no usable cid, so every listing was omitted. A Google place id is an
// equally exact provider identifier and has an official Maps URL form. Arbitrary URLs are still never a fallback.
function canonicalPlaceId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const id = value.trim()
  return /^[A-Za-z0-9_-]{16,300}$/.test(id) ? id : undefined
}

// 26 Oct production: Serper hotel results carry only title, latitude, longitude and ratings (no address, cid or
// place id), so all nine were omitted. The provider's own coordinates locate the listing, so a Google Maps pin at
// that point (documented URL form) is shown and labelled as a map pin, not a listing page. Coordinates must be real
// numbers in range; no invented or free-text URL.
function canonicalCoord(value: unknown, limit: number): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d{1,3}(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN
  return Number.isFinite(n) && Math.abs(n) <= limit ? Math.round(n * 1e6) / 1e6 : undefined
}
function canonicalPoint(lat: unknown, lng: unknown): { lat: number; lng: number } | undefined {
  const a = canonicalCoord(lat, 90), b = canonicalCoord(lng, 180)
  return a !== undefined && b !== undefined && !(a === 0 && b === 0) ? { lat: a, lng: b } : undefined
}

export function placeSourceUrl(p: Pick<Place, 'cid' | 'placeId' | 'lat' | 'lng'>): string | undefined {
  const cid = canonicalPlaceCid(p.cid)
  if (cid) return `https://maps.google.com/?cid=${encodeURIComponent(cid)}`
  const id = canonicalPlaceId(p.placeId)
  if (id) return `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(id)}`
  const point = canonicalPoint(p.lat, p.lng)
  return point ? `https://www.google.com/maps/search/?api=1&query=${point.lat}%2C${point.lng}` : undefined
}

function privatePlaceQuery(query: string) {
  // The shared text filter can mistake a following "in <city>" for an expiry
  // sentence. Keep an explicit short labelled identifier out of public search.
  return redactSecretShapedText(query) !== query
    || /\b(?:passport|pin)\b\s*(?:(?:number|no\.?|is)\s*)?(?:[:=-]\s*)?[a-z0-9]*\d[a-z0-9]*\b/i.test(query)
}

export async function searchPlaces(query: string, fetchImpl: typeof fetch = fetch): Promise<Place[]> {
  if (privatePlaceQuery(query)) return []
  const key = process.env.SERPER_API_KEY
  // An unset key used to look exactly like "no places found".
  if (!key) { console.warn('PLACES_KEY_MISSING'); return [] }
  const res = await fetchImpl('https://google.serper.dev/places', {
    method: 'POST', headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, gl: 'in', hl: 'en' }), signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) throw new Error(`serper_places_${res.status}`)
  const data: any = await res.json()
  const raw: any[] = Array.isArray(data?.places) ? data.places : []
  if (!raw.length) console.warn('PLACES_EMPTY:', JSON.stringify({ queryChars: query.length, fields: Object.keys(data || {}).sort().slice(0, 12) }))
  const unlinked = raw.filter(p => !canonicalPlaceCid(p?.cid) && !canonicalPlaceId(p?.placeId) && !canonicalPoint(p?.latitude, p?.longitude))
  // Field names only (never values) so a provider shape change is diagnosable.
  if (unlinked.length) console.warn('PLACES_UNLINKED:', JSON.stringify({ count: unlinked.length, of: raw.length, fields: [...new Set(unlinked.flatMap(p => Object.keys(p || {})))].sort().slice(0, 30) }))
  return raw.map((p: any): Place => ({
    title: String(p.title || '').trim(), address: String(p.address || '').trim(), rating: Number(p.rating) || undefined,
    ratingCount: Number(p.ratingCount) || undefined, category: p.category ? String(p.category) : undefined,
    phone: p.phoneNumber ? String(p.phoneNumber) : undefined, website: p.website ? String(p.website) : undefined, cid: canonicalPlaceCid(p.cid), placeId: canonicalPlaceId(p.placeId),
    ...(canonicalPoint(p.latitude, p.longitude) || {}),
  })).filter((p: Place) => p.title)
}

function inArea(p: Place, area: string) {
  const a = area.toLowerCase().replace(/\s+/g, ' ')
  const words = a.split(' ').filter(w => w.length > 3)
  const hay = `${p.address} ${p.title}`.toLowerCase().replace(/rajaji nagar/g, 'rajajinagar')
  return hay.includes(a) || (words.length > 0 && words.every(w => hay.includes(w)))
}

const GENERIC = new Set(['restaurant', 'restaurants', 'place', 'places', 'good', 'best', 'top', 'nice', 'near', 'around', 'bengaluru', 'bangalore', 'some', 'with', 'that', 'open', 'cafe', 'cafes', 'food'])
/** "South Indian restaurants" must not return a North Indian dhaba first: match the asked kind against category/title. */
function kindMatch(p: Place, ask: PlaceAsk) {
  const words = ask.query.toLowerCase().replace(/,.*$/, '').replace(new RegExp(`\\b(?:in|near|around|at)\\s+${ask.area.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), '')
    .split(/[^a-z]+/).filter(w => w.length > 2 && !GENERIC.has(w))
  if (!words.length) return true
  const hay = `${p.category || ''} ${p.title}`.toLowerCase()
  const phrase = words.join(' ')
  return hay.includes(phrase) || words.every(w => hay.includes(w))
}

export function formatPlaces(ask: PlaceAsk, places: Place[]) {
  const linked = places.flatMap(p => {
    const source = placeSourceUrl(p)
    return source ? [{ ...p, source }] : []
  })
  const omitted = places.length - linked.length
  if (places.length && !linked.length) return `${omitted} ${omitted === 1 ? 'listing' : 'listings'} omitted because no valid Maps source link was supplied. I will not recommend unlinked listings. No booking was made.`
  // Prefer places whose address is really in the area asked for, then better-rated, well-reviewed ones.
  const kindOk = linked.filter(p => kindMatch(p, ask))
  const pool = kindOk.length >= Math.min(ask.count, 2) ? kindOk : linked
  // 26 Oct live: hotel results listed one property twice as room types ("Home2 Suites … - Deluxe Room",
  // "… - One-Bedroom Apartment"). One entry per property: the name before a room-type suffix, or the same pin.
  const stayAsk = STAY_KIND.test(ask.query) && !FOOD_KIND.test(ask.query)
  const seen = new Set<string>()
  const distinct = <T extends Place>(list: T[]) => list.filter(p => {
    const name = p.title.split(/\s+[-–—]\s+/)[0].toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    // Same-pin merging is for stays only: different restaurants can share a mall or food-court pin.
    const pin = stayAsk && p.lat !== undefined && p.lng !== undefined ? `${p.lat.toFixed(4)},${p.lng.toFixed(4)}` : ''
    // Room-type suffixes only exist for stays; restaurant branches ("X - Indiranagar") stay separate entries.
    const byName = stayAsk && Boolean(name)
    if ((byName && seen.has('n:' + name)) || (pin && seen.has('p:' + pin))) return false
    if (byName) seen.add('n:' + name); if (pin) seen.add('p:' + pin)
    return true
  })
  const ranked = distinct([...pool].sort((x, y) => Number(inArea(y, ask.area)) - Number(inArea(x, ask.area)) || (y.rating || 0) * Math.log10((y.ratingCount || 1) + 9) - (x.rating || 0) * Math.log10((x.ratingCount || 1) + 9)))
  const local = ranked.filter(p => inArea(p, ask.area))
  // Without addresses "in the area" can only be guessed from names, so no listing is dropped on that guess.
  const addressKnown = ranked.some(p => p.address)
  const shown = (addressKnown && local.length >= Math.min(ask.count, 2) ? local : ranked).slice(0, ask.count)
  if (!shown.length) return null
  const lines = shown.map((p, i) => {
    const rating = p.rating ? ` · ${p.rating}★${p.ratingCount ? ` (${new Intl.NumberFormat('en-IN').format(p.ratingCount)})` : ''}` : ''
    // A coordinate pin opens a dropped pin, not the listing, so it is labelled as such.
    const pinOnly = !canonicalPlaceCid(p.cid) && !canonicalPlaceId(p.placeId)
    const maps = `\n${pinOnly ? 'Map pin: ' : ''}${p.source}`
    const detail = [p.address, p.category].filter(Boolean).join(' · ')
    // 4 Nov (retest): the phone came back from search but was never shown, and calling a salon needs it.
    const phone = p.phone && /^[+\d][\d\s()-]{6,18}\d$/.test(p.phone.trim()) ? `\n📞 ${p.phone.trim()}` : ''
    return `${i + 1}. *${p.title}*${rating}${detail ? `\n${detail}` : ''}${phone}${maps}`
  })
  // Without an address we cannot tell whether a listing is inside the area, so we say that instead of guessing.
  const unaddressed = shown.every(p => !p.address)
  const note = unaddressed ? `\n\nThe provider didn't supply addresses here, so check each location on its Maps link.`
    : local.length < Math.min(ask.count, 2) ? `\n\nFew results were inside ${ask.area}, so some are nearby.` : ''
  const sourceNote = omitted ? `\n\n${omitted} ${omitted === 1 ? 'listing' : 'listings'} omitted because no valid Maps source link was supplied.` : ''
  return `📍 ${shown.length === 1 ? 'A good pick' : `${shown.length} good picks`} ${unaddressed ? 'near' : 'in'} ${ask.area}\n\n${lines.join('\n\n')}${note}${sourceNote}\n\nAsk "which of these is open late?" or "book a table at <name>".`
}

export async function answerPlaces(text: string, fetchImpl: typeof fetch = fetch) {
  const ask = placeAsk(text)
  if (!ask) return null
  if (privatePlaceQuery(ask.query)) return 'I cannot send a request containing sensitive details to public search. Remove those details and ask again. No booking was made.'
  const places = await searchPlaces(ask.query, fetchImpl).catch((err: any) => { console.error('PLACES_SEARCH_FAILED:', String(err?.message || err).slice(0, 120)); return [] })
  const stay = STAY_KIND.test(ask.query) && !FOOD_KIND.test(ask.query)
  if (!places.length) return stay
    ? `I couldn't verify hotel listings in ${ask.area} right now. I won't invent hotels, source links, room rates or availability. No booking was made.`
    : FOOD_KIND.test(ask.query)
      ? `I couldn't verify local listings in ${ask.area} right now. I won't invent restaurants, source links or table availability. No booking was made.`
      : `I couldn't verify local listings in ${ask.area} right now. I won't invent places or source links. No booking was made.`
  const listing = formatPlaces(ask, places)
  if (!listing) return `I couldn't verify local listings in ${ask.area} right now. No booking was made.`
  // A place listing verifies the property, never a room rate or availability for dates.
  // When every listing was omitted, the line already says no booking was made; don't repeat it.
  if (stay && /I will not recommend unlinked listings\. No booking was made\.$/.test(listing)) return listing
  if (stay) return listing.replace(/\n\nAsk "which of these is open late\?" or "book a table at <name>"\.$/, '')
    + '\n\nRoom rates and availability for your dates are not verified here; no booking was made.'
  const tableRequest = /\bfor\s+\d{1,2}\s+(?:people|persons?|guests?|pax)\b/i.test(text)
    && /\b(?:today|tomorrow|tonight|\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i.test(text)
  // Google Places verifies a listing, not a real-time reservation slot.
  if (tableRequest) return listing.replace(/\n\nAsk "which of these is open late\?" or "book a table at <name>"\.$/, '')
    + '\n\nThese are directory listings, not live table availability. Your requested party/date/time is unverified; no booking was made.'
  return listing
}

// 5 Nov live: "I love pizza, can you find one nearby" became a web search with Mumbai and Hyderabad lists, then
// asked for the city. "Nearby" now means the area the person told Gogo they live in; without one, Gogo asks once.
export const NEARBY = /\b(?:nearby|near\s+by|near\s+me|around\s+me|close\s+to\s+me|close\s+by|around\s+here|near\s+here|near\s+my\s+(?:home|house|place))\b/i
/** The home area from memories the person saved ("I live in Rajajinagar"). Pure; null when none is stated. */
export function homeAreaFrom(contents: string[]): string | null {
  for (const c of contents) {
    const m = String(c || '').match(/\b(?:i\s+(?:live|stay)|i\s*'?m\s+based|we\s+(?:live|stay)|my\s+home\s+is|home\s+is)\s+(?:in|at|near|around)\s+([A-Za-z][A-Za-z .'-]{2,40}?)(?=[,.;!]|\s+(?:and|but|with|since|for|near)\b|$)/i)
    if (m && !/^(?:a|an|the|my|our)\b/i.test(m[1].trim())) return m[1].trim().replace(/\s+/g, ' ')
  }
  return null
}
/** "Find pizza nearby" with a home area becomes "Find pizza in <area>"; null when it is not a nearby place ask. */
export function nearbyRewrite(text: string, homeArea: string | null): { text: string } | { needArea: true } | null {
  const t = String(text || '').trim()
  if (!NEARBY.test(t) || !leads(t) || !KIND.test(t)) return null
  if (!homeArea) return { needArea: true }
  return { text: t.replace(NEARBY, `in ${homeArea}`) }
}
export function nearbyNeedsArea(text: string) {
  const kind = (String(text).match(KIND)?.[1] || 'places').toLowerCase()
  return `Which area should I look in? Reply like "${kind} in Rajajinagar".\n\nSay "I live in <area>" once and I'll use it whenever you ask for something nearby.`
}
