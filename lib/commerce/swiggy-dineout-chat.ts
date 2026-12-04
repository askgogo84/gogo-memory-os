import {searchPlaces} from '../agent/places-search'
import {readCommerceConnection} from './connection-store'
import {CommerceMcpClient, CommerceMcpError} from './mcp'
import {commerceEnabled, commerceOrigin} from './providers'
import {withSwiggyAttribution} from './swiggy-attribution'
import {readDineoutRestaurants, readDineoutSlots} from './swiggy-read'
import {resolveIndiaPlace} from '../agent/india-locality'

type DineoutResult = {text: string; handledBy: 'swiggy-dineout-chat'; status: 'completed' | 'blocked'; capability: 'commerce'; risk: 'low'; mutated: false}
const discoveryExample = 'Find Italian restaurants in Indiranagar, Bengaluru on Swiggy Dineout'
const slotExample = 'Check slots at <restaurant> in Indiranagar, Bengaluru on YYYY-MM-DD on Swiggy Dineout'
const dineoutUrl = 'https://www.swiggy.com/dineout'
const normalized = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/**
 * 4 Dec production: "Check Swiggy Dineout slots at Bologna Indiranagar for 2 people tomorrow at 8 pm" missed the
 * fixed sentence shape and went to the browser agent. This reads the same ask in ordinary words: the venue, the
 * area (after "in"/"near", or the last word), and today / tomorrow / a date in India time.
 */
export function parseNaturalDineoutSlots(text: string, now = Date.now()) {
  let rest = text.trim().replace(/\s+/g, ' ').replace(/\s*[.!?]+$/, '')
  if (rest.length > 240 || !/\bdineout\b/i.test(rest) || !/\b(?:slots?|availability|available|tables?|book|reserve)\b/i.test(rest)) return null
  const day = (offset: number) => new Date(now + 19_800_000 + offset * 86_400_000).toISOString().slice(0, 10)
  const date = /\b\d{4}-\d{2}-\d{2}\b/.exec(rest)?.[0] || (/\bday after (?:tomorrow|tmrw)\b/i.test(rest) ? day(2) : /\b(?:tomorrow|tmrw)\b/i.test(rest) ? day(1) : day(0))
  rest = rest
    .replace(/\b(?:on|using|via|in|through|from)\s+(?:the\s+)?(?:swiggy\s+)?dineout\b/gi, ' ').replace(/\b(?:swiggy\s+)?dineout\b/gi, ' ').replace(/\bswiggy\b/gi, ' ')
    .replace(/\b(?:a\s+)?(?:table\s+)?for\s+(?:\d{1,2}|two|three|four|five|six)\s*(?:people|persons?|pax|guests?|of us|adults?)?\b/gi, ' ')
    .replace(/\b(?:at|around|by)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi, ' ')
    .replace(/\b(?:on\s+)?\d{4}-\d{2}-\d{2}\b|\b(?:for\s+|on\s+)?(?:the\s+)?day after (?:tomorrow|tmrw)\b|\b(?:for\s+|on\s+)?(?:today|tonight|tomorrow|tmrw)(?:\s+(?:night|evening|afternoon))?\b|\b(?:for\s+)?(?:lunch|dinner)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim()
    .replace(/^(?:please\s+)?(?:can you\s+|could you\s+)?(?:check|find|show(?:\s+me)?|get(?:\s+me)?|book(?:\s+me)?|reserve(?:\s+me)?|see|are there|is there|any)\s+(?:if\s+)?(?:there (?:are|is)\s+)?(?:any\s+|a\s+|the\s+)?(?:available\s+|free\s+|open\s+)?(?:slots?|availability|tables?)?\s*(?:available\s+)?(?:at|for|in)?\s+/i, '')
    .replace(/^(?:any\s+|a\s+|the\s+)?(?:available\s+|free\s+|open\s+)?(?:slots?|availability|tables?)\s*(?:available\s+)?(?:at|for|in)?\s+/i, '').replace(/^(?:at|for)\s+/i, '')
    .replace(/\s+(?:available|free)$/i, '').trim()
  const split = /^(.{2,80}?)\s*,?\s+(?:in|near|at)\s+(.{2,80})$/i.exec(rest)
  const words = rest.split(' ')
  const query = split ? split[1] : words.length > 1 ? words.slice(0, -1).join(' ') : ''
  const area = split ? split[2] : words.length > 1 ? words[words.length - 1] : ''
  return query.trim().length >= 2 && area.trim().length >= 2 ? {query: query.trim().replace(/,$/, ''), area: area.trim(), date} : null
}

function parseDineout(text: string) {
  const natural = /\b(?:on|using|via)\s+(?:swiggy\s+)?dineout\s*[.!?]*$/i.test(text.trim()) && !/\b(?:tomorrow|tmrw|today|tonight)\b|\bfor\s+\d/i.test(text) ? null : parseNaturalDineoutSlots(text)
  if (natural && /^[\p{L}][\p{L}\p{M} ,.'’()-]+$/u.test(natural.area) && !/\b(?:my|home|address)\b/i.test(natural.area)) return natural
  const request = text.trim().replace(/\s+/g, ' ').replace(/\s*[.!?]+$/, '').replace(/[.!?]\s+(?:Do not|Don't)\s+(?:book|reserve|pay)(?:\s+or\s+(?:book|reserve|pay))?$/i, '')
  if (request.length > 240 || !/\b(?:on|using|via)\s+(?:swiggy\s+)?dineout$/i.test(request)) return null
  const discovery = request.match(/^(?:please\s+)?(?:find|search for|show me|list)\s+(.{2,80}?)\s+(?:in|near|around)\s+(.{2,80}?)\s+(?:on|using|via)\s+(?:swiggy\s+)?dineout$/i)
  const slots = request.match(/^(?:please\s+)?(?:check|find|show me)\s+(?:available\s+)?(?:slots|availability)\s+(?:at|for)\s+(.{2,80}?)\s+(?:in|near)\s+(.{2,80}?)\s+on\s+(\d{4}-\d{2}-\d{2})\s+(?:on|using|via)\s+(?:swiggy\s+)?dineout$/i)
  const match = slots || discovery
  if (!match) return null
  if ( !/^[\p{L}][\p{L}\p{M} ,.'’()-]+$/u.test(match[2]) || /\b(?:my|home|address)\b/i.test(match[2])) return null
  return {query: match[1], area: match[2], date: slots?.[3]}
}

function result(text: string, status: DineoutResult['status'] = 'completed'): DineoutResult {
  return {text, status, handledBy: 'swiggy-dineout-chat', capability: 'commerce', risk: 'low', mutated: false}
}

// Resolves a named neighbourhood and city to a search centre. Shared by Dineout and Scenes.
export async function locateSwiggyArea(area: string, lookups: string[], search: typeof searchPlaces) {
  const areas = area.split(',').map(normalized).filter(Boolean)
  // A city may be written either way ("Bengaluru" in the ask, "Bangalore" in the place record); the neighbourhood
  // itself must still appear literally. 3 Dec: the documented example area failed on production.
  const accepted = areas.map(area => {
    const place = resolveIndiaPlace(area)
    // Only a part that is the city itself gains aliases; a neighbourhood's resolver aliases also list its city.
    return place.city && place.querySuffix === place.city + ' India' ? place.aliases.map(normalized) : [area]
  })
  // A bare neighbourhood is not a business listing, so the places provider can return nothing for it
  // (3 Dec production: zero places for the documented example). A venue inside the named area gives the
  // same search centre, so fall back to listings there; every candidate must still name each area part.
  const inArea = (place: {title: string; address: string; lat?: number; lng?: number}) => {
    const location = ' ' + normalized(place.title + ' ' + place.address) + ' '
    return place.lat !== undefined && place.lng !== undefined && accepted.every(names => names.some(name => location.includes(' ' + name + ' ')))
  }
  let places: Awaited<ReturnType<typeof searchPlaces>> = []
  let point: (typeof places)[number] | undefined
  for (const lookup of lookups) {
    places = await search(lookup)
    point = places.find(inArea)
    // A venue lookup already names the city in its query, and listings often omit the city from the address
    // ("80 Feet Rd, Koramangala 4th Block, Karnataka"). There the neighbourhood alone must appear literally.
    if (!point && lookup !== lookups[0]) point = places.find(place => place.lat !== undefined && place.lng !== undefined
      && accepted[0].some(name => (' ' + normalized(place.title + ' ' + place.address) + ' ').includes(' ' + name + ' ')))
    if (point) break
  }
  return {point, places, parts: areas.length}
}

export async function trySwiggyDineoutChat(input: {telegramId: string | number; text: string}, deps: {
  enabled?: () => boolean
  connection?: (owner: string) => Promise<{accessToken: string} | null>
  places?: typeof searchPlaces
  client?: (token: string) => Pick<CommerceMcpClient, 'readTool'>
} = {}): Promise<DineoutResult | null> {
  // 4 Dec production: this gate turned away a slot check in ordinary words before the parser saw it.
  const fixedShape = /^(?:please\s+)?(?:find|search for|show me|list|check)\b/i.test(input.text.trim()) && /\b(?:on|using|via)\s+(?:swiggy\s+)?dineout\b/i.test(input.text)
  if (!fixedShape && !parseNaturalDineoutSlots(input.text)) return null
  const ask = parseDineout(input.text)
  if (!ask) return result('For Dineout, name the restaurant or cuisine and the city or area. Try: ' + discoveryExample + '. For availability, use: ' + slotExample + '.', 'blocked')
  if (!(deps.enabled ?? (() => commerceEnabled('swiggy', input.telegramId)))()) return result('Swiggy Dineout access is disabled for this AskGogo account.', 'blocked')
  const owner = String(input.telegramId)
  if (!/^-?\d{1,16}$/.test(owner)) return null
  const connectLink = commerceOrigin() + '/dashboard/commerce'
  const token = await (deps.connection ?? (id => readCommerceConnection(id, 'swiggy')))(owner).catch(() => null)
  if (!token) return result('Connect Swiggy before searching Dineout: ' + connectLink, 'blocked')

  let venue = ''
  try {
    const {point, places, parts} = await locateSwiggyArea(ask.area, [ask.area + ', India', (ask.date ? 'restaurants' : ask.query) + ' in ' + ask.area, 'restaurants in ' + ask.area], deps.places ?? searchPlaces)
    // Counts only, never place text, so a provider shape change is diagnosable.
    if (!point) console.warn('DINEOUT_AREA_UNVERIFIED:', JSON.stringify({places: places.length, withPoint: places.filter(place => place.lat !== undefined && place.lng !== undefined).length, parts}))
    if (!point || point.lat === undefined || point.lng === undefined) return result('I could not verify that Dineout search area. Include the neighborhood and city, such as Indiranagar, Bengaluru.', 'blocked')
    const client = (deps.client ?? (key => new CommerceMcpClient('swiggy', 'dineout', key)))(token.accessToken)
    const found = await readDineoutRestaurants(client, ask.query, point.lat, point.lng)
    // 3 Dec WhatsApp replay: an Indiranagar search listed Sarjapur Road and Rajajinagar venues. When any result is in
    // the named neighbourhood, show only those; otherwise keep the provider's list and say so.
    const neighbourhood = normalized(ask.area.split(',')[0])
    const local = found.filter(row => (' ' + normalized(row.locality) + ' ').includes(' ' + neighbourhood + ' '))
    const restaurants = ask.date || !local.length ? found : local
    if (!restaurants.length) return result(withSwiggyAttribution('Dineout returned no matching restaurants near ' + ask.area + '.', 'dineout'))
    if (ask.date) {
      // 4 Dec production: "Bologna" did not match "Bologna Italian Restaurant". An exact name wins; otherwise a short
      // name is accepted only when it is the start of exactly one result, preferring the named neighbourhood. Two or
      // more candidates are listed for the person to choose, never guessed between.
      const wanted = normalized(ask.query)
      const exact = restaurants.filter(row => normalized(row.name) === wanted)
      const starts = (rows: typeof restaurants) => rows.filter(row => (normalized(row.name) + ' ').startsWith(wanted + ' '))
      const matches = exact.length ? exact : starts(local).length ? starts(local) : starts(restaurants)
      if (matches.length > 1) return result(withSwiggyAttribution('More than one Dineout restaurant matches "' + ask.query + '":\n' + matches.slice(0, 5).map(row => row.name + ' · ' + row.locality).join('\n') + '\n\nSay which one, with its full name.', 'dineout'), 'blocked')
      if (matches.length !== 1) return result(withSwiggyAttribution('I could not identify one exact Dineout restaurant. Try its full name and locality.', 'dineout'), 'blocked')
      const restaurant = matches[0]
      venue = restaurant.name
      const slots = await readDineoutSlots(client, restaurant.id, ask.date, point.lat, point.lng)
      const times = slots.slice(0, 8).map(slot => slot.displayTime + (slot.free ? ' (free reservation option)' : slot.paidFee ? ' (' + slot.paidFee + ')' : ''))
      return result(withSwiggyAttribution(
        restaurant.name + ' on ' + ask.date + ' (India time)\n' + (times.length ? times.join('\n') : 'Dineout returned no available slots for that date.') + '\n\nConfirm party size and reserve in Swiggy: ' + dineoutUrl,
        'dineout',
      ))
    }
    const rows = restaurants.map(row => [row.name, row.locality, row.rating && 'Rating ' + row.rating, row.costForTwo].filter(Boolean).join(' · '))
    return result(withSwiggyAttribution(
      'Dineout restaurants ' + (local.length ? 'in ' : 'near ') + ask.area + (local.length ? '' : ' (none listed in ' + ask.area.split(',')[0].trim() + ' itself)') + '\n' + rows.join('\n') + '\n\nFor live slots, ask: ' + slotExample.replace('<restaurant>', restaurants[0].name).replace('Indiranagar, Bengaluru', ask.area) + '.\nReserve in Swiggy: ' + dineoutUrl,
      'dineout',
    ))
  } catch (error) {
    if (error instanceof CommerceMcpError && error.reason === 'reauth_required') return result('Reconnect your Swiggy account to search Dineout: ' + connectLink, 'blocked')
    if (error instanceof Error && error.message === 'commerce_slots_unlisted' && ask.date) {
      const reported = Number((error as any).reported)
      const sessions: {name: string; from: string; to: string; count: number}[] = Array.isArray((error as any).sessions) ? (error as any).sessions : []
      const reserve = '\n\nPick a time and party size and reserve in Swiggy: https://www.swiggy.com/dineout'
      if (sessions.length) return result(withSwiggyAttribution((venue || ask.query) + ' on ' + ask.date + ' (India time)\n' + sessions.map(row => row.name + ': ' + row.from + ' to ' + row.to + ' (' + row.count + ' slot' + (row.count === 1 ? '' : 's') + ')').join('\n') + reserve, 'dineout'))
      // Swiggy's count spans the coming week, so it is not presented as that one day's total.
      return result(withSwiggyAttribution('Swiggy Dineout reports ' + reported + ' available slot' + (reported === 1 ? '' : 's') + ' from ' + ask.date + ' onwards, but I could not read the times for that day.' + reserve, 'dineout'))
    }
    // Internal reason codes only (never provider text): the 3 Dec slot failure left no trace at all.
    console.warn('DINEOUT_READ_FAILED:', JSON.stringify({stage: ask.date ? 'slots' : 'search', reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error && /^commerce_[a-z_]+$/.test(error.message) ? error.message : error instanceof Error ? error.name : 'unknown'}))
    return result('I could not verify a response from Swiggy Dineout. Try again shortly.', 'blocked')
  }
}
