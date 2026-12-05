// Read-only Swiggy Scenes discovery: events, live music, comedy, parties near a named area.
// No cart, order or payment tool is reachable from here (see READ_TOOLS in mcp.ts).
import {searchPlaces} from '../agent/places-search'
import {readCommerceConnection} from './connection-store'
import {CommerceMcpClient, CommerceMcpError} from './mcp'
import {commerceEnabled, commerceOrigin} from './providers'
import {withSwiggyAttribution} from './swiggy-attribution'
import {locateSwiggyArea} from './swiggy-dineout-chat'
import {resolveIndiaPlace} from '../agent/india-locality'

type ScenesResult = {text: string; handledBy: 'swiggy-scenes-chat'; status: 'completed' | 'blocked'; capability: 'commerce'; risk: 'low'; mutated: false}
type SceneEvent = {id: string; name: string; venue: string; area: string; date: string; price: string}
const example = 'Find live music events in Indiranagar, Bengaluru on Swiggy Scenes'
const normalized = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const clean = (value: unknown, max = 100) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''
const result = (text: string, status: ScenesResult['status'] = 'completed'): ScenesResult =>
  ({text, status, handledBy: 'swiggy-scenes-chat', capability: 'commerce', risk: 'low', mutated: false})
// Words that describe the ask rather than a genre or artist.
const FILLER = new Set(['events', 'event', 'shows', 'show', 'nights', 'night', 'things', 'to', 'do', 'happening', 'any', 'some', 'the', 'a', 'and', 'or', 'live', 'this', 'weekend', 'tonight', 'today', 'tomorrow', 'upcoming', 'best', 'good'])

const GENRE_WORDS = [['music', 'gig', 'concert'], ['comedy', 'standup', 'stand', 'comic', 'mic'], ['party', 'partie', 'nightlife', 'club', 'clubbing', 'nye'], ['workshop', 'class'], ['food', 'drink', 'tasting']]

export function parseScenesAsk(text: string): {query: string; area: string} | null {
  const request = text.trim().replace(/\s+/g, ' ').replace(/\s*[.!?]+$/, '').replace(/[.!?]\s+(?:Read only\.\s*)?(?:Do not|Don't)\s+(?:book|buy|pay|order)(?:(?:,|\s+or)\s+(?:book|buy|pay|order))*(?:\s+(?:anything|tickets?))?$/i, '').replace(/[.!?]\s+Read only$/i, '')
  if (request.length > 240) return null
  const match = request.match(/^(?:please\s+)?(?:find|search for|show me|list|what are|what's on)\s+(.{2,80}?)\s+(?:in|near|around)\s+(.{2,80}?)\s+(?:on|using|via)\s+(?:swiggy\s+)?scenes$/i)
  if (!match || !/^[\p{L}][\p{L}\p{M} ,.'’()-]+$/u.test(match[2]) || /\b(?:my|home|address)\b/i.test(match[2])) return null
  if (/\b(?:book|buy|pay|order|cart|tickets?\s+for\s+me)\b/i.test(match[1])) return null
  return {query: match[1].trim(), area: match[2].trim()}
}

function events(data: any): SceneEvent[] {
  const rows: SceneEvent[] = []
  for (const row of Array.isArray(data?.events) ? data.events.slice(0, 60) : []) {
    const id = clean(row?.eventId, 80), name = clean(row?.eventName, 120)
    if (!id || !name || rows.some(event => event.id === id)) continue
    rows.push({id, name, venue: clean(row.venueName), area: clean(row.area, 60), date: clean(row.date, 60), price: clean(row.price, 40)})
  }
  return rows
}

export async function trySwiggyScenesChat(input: {telegramId: string | number; text: string}, deps: {
  enabled?: () => boolean
  connection?: (owner: string) => Promise<{accessToken: string} | null>
  places?: typeof searchPlaces
  client?: (token: string) => Pick<CommerceMcpClient, 'readTool'>
} = {}): Promise<ScenesResult | null> {
  if (!/^(?:please\s+)?(?:find|search for|show me|list|what)\b/i.test(input.text.trim()) || !/\b(?:on|using|via)\s+(?:swiggy\s+)?scenes\b/i.test(input.text)) return null
  const ask = parseScenesAsk(input.text)
  if (!ask) return result('For Swiggy Scenes, name the kind of event and the area and city. Try: ' + example + '. I can look up events but not book tickets.', 'blocked')
  if (!(deps.enabled ?? (() => commerceEnabled('swiggy', input.telegramId)))()) return result('Swiggy Scenes access is disabled for this AskGogo account.', 'blocked')
  const owner = String(input.telegramId)
  if (!/^-?\d{1,16}$/.test(owner)) return null
  const connectLink = commerceOrigin() + '/dashboard/commerce'
  const token = await (deps.connection ?? (id => readCommerceConnection(id, 'swiggy')))(owner).catch(() => null)
  if (!token) return result('Connect Swiggy before searching Scenes: ' + connectLink, 'blocked')

  let stage = 'area'
  try {
    const {point, places} = await locateSwiggyArea(ask.area, [ask.area + ', India', 'restaurants in ' + ask.area, 'cafes in ' + ask.area, 'event venues in ' + ask.area], deps.places ?? searchPlaces)
    if (!point) console.warn('SCENES_AREA_UNVERIFIED:', JSON.stringify({places: places.length, withPoint: places.filter(place => place.lat !== undefined && place.lng !== undefined).length}))
    if (!point || point.lat === undefined || point.lng === undefined) return result('I could not verify that Scenes search area. Include the neighborhood and city, such as Indiranagar, Bengaluru.', 'blocked')
    const client = (deps.client ?? (key => new CommerceMcpClient('swiggy', 'scenes', key)))(token.accessToken)
    stage = 'discover'
    const home = await client.readTool('discover_events', {latitude: point.lat, longitude: point.lng})
    if (!Array.isArray(home?.events)) throw new Error('commerce_catalogue_invalid')
    const words = normalized(ask.query).split(' ').filter(word => word && !FILLER.has(word))
    let listed = events(home), heading = 'Events near ' + ask.area, matched = !words.length

    if (words.length) {
      // A genre ask ("comedy", "music") maps to one of Swiggy's own collection chips; anything else is matched by name.
      const chips = Array.isArray(home.collectionChips) ? home.collectionChips.slice(0, 40) : []
      // Swiggy's genre labels vary ("Music", "Gigs", "Stand-up"); match the ask's words and their everyday equivalents.
      const wanted = new Set(words.flatMap(word => [word, word.replace(/s$/, ''), ...(GENRE_WORDS.find(group => group.includes(word.replace(/s$/, ''))) ?? [])]))
      const chip = chips.find((row: any) => { const label = normalized(clean(row?.label, 60)).split(' ').map(part => part.replace(/s$/, '')); return clean(row?.collectionIdentifier, 120) && label.some(part => wanted.has(part)) })
      // Genre labels are Swiggy catalogue text, not user data; recorded when nothing matched so the list can be tuned.
      if (!chip) console.warn('SCENES_GENRE_UNMATCHED:', JSON.stringify({chips: chips.map((row: any) => clean(row?.label, 30)).slice(0, 20), keys: Object.keys(home).sort().slice(0, 12)}))
      if (chip) {
        stage = 'collection'
        const collection = events(await client.readTool('get_events_collection', {collectionIdentifier: clean(chip.collectionIdentifier, 120), latitude: point.lat, longitude: point.lng}))
        if (collection.length) { listed = collection; heading = clean(chip.label, 60) + ' events near ' + ask.area; matched = true }
      }
      if (!matched) {
        const byName = listed.filter(event => { const hay = ' ' + normalized(event.name + ' ' + event.venue) + ' '; return words.some(word => hay.includes(' ' + word + ' ')) })
        if (byName.length) { listed = byName; heading = 'Events matching "' + ask.query + '" near ' + ask.area; matched = true }
      }
      if (!matched) {
        // Production returned no genre chips, so a genre or artist ask falls back to Swiggy's own event search
        // (at most four suggestions, matched by show or artist name).
        stage = 'search'
        const found = await client.readTool('search_events', {query: words.join(' ').slice(0, 80), latitude: point.lat, longitude: point.lng})
        const suggestions: string[] = []
        // Live run on cfd1522: this search is nationwide (Chennai, Mumbai and Noida shows came back for a Bengaluru
        // ask). Keep only suggestions whose location names the city that was asked for.
        const city = resolveIndiaPlace(ask.area.split(',').pop() || '')
        const cityNames = (city.city ? city.aliases : [ask.area.split(',').pop() || '']).map(normalized).filter(Boolean)
        for (const row of Array.isArray(found?.suggestions) ? found.suggestions.slice(0, 4) : []) {
          const name = clean(row?.eventName, 120), location = clean(row?.location, 80)
          const where = ' ' + normalized(location) + ' '
          if (name && clean(row?.eventId, 80) && cityNames.some(alias => where.includes(' ' + alias + ' '))) suggestions.push([name, location].filter(Boolean).join(' · '))
        }
        if (suggestions.length) return result(withSwiggyAttribution('Scenes matches for "' + ask.query + '" in ' + (city.city || ask.area) + '\n' + suggestions.join('\n')
          + '\n\nDates and prices are shown in the Swiggy app under Scenes. I can look these up but not book tickets. Nothing was booked.', 'scenes'))
      }
    }
    if (!listed.length) return result(withSwiggyAttribution('Scenes returned no events near ' + ask.area + '.', 'scenes'))
    const rows = listed.slice(0, 6).map(event => [event.name, [event.venue, event.area].filter(Boolean).join(', '), event.date, event.price].filter(Boolean).join(' · '))
    const note = matched ? '' : '\n\nNothing matched "' + ask.query + '" exactly, so these are the events Scenes lists nearby.'
    return result(withSwiggyAttribution(heading + '\n' + rows.join('\n') + note + '\n\nI can look these up but not book tickets; book in the Swiggy app under Scenes. Nothing was booked.', 'scenes'))
  } catch (error) {
    if (error instanceof CommerceMcpError && error.reason === 'reauth_required') return result('Reconnect your Swiggy account to search Scenes: ' + connectLink, 'blocked')
    console.warn('SCENES_READ_FAILED:', JSON.stringify({stage, reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error && /^commerce_[a-z_]+$/.test(error.message) ? error.message : error instanceof Error ? error.name : 'unknown'}))
    return result('I could not verify a response from Swiggy Scenes. Try again shortly.', 'blocked')
  }
}
