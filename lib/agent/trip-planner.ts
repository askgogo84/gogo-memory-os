// "Plan a trip to Goa next weekend" (6 Dec, owner: one flow from flights to hotel to things to do).
// One reply, built from the live pieces that already exist, each still governed by its own module:
//   • hotels: lib/agent/live-hotel-research.ts (live LiteAPI rates; saves the shown options, so BOOK n works)
//   • flights: lib/agent/travel-research.ts (live fares, sent as a follow-up message a minute later)
//   • things to do: lib/commerce/swiggy-scenes-chat.ts (events in the destination, read only)
//   • weather for the trip days, when they are inside the forecast window
// Nothing here books, pays or holds anything. Each booking is the person's own next reply (BOOK n, "book 2 tickets
// for …", "Table for 2 at … Saturday 8pm"), handled by the module that owns it.
import {supabaseAdmin} from '@/lib/supabase-admin'
import type {AgentActor} from './actor'
import type {AgentSurface} from './orchestrator'
import {declaredHomeCity} from './contextual-travel-watchers'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const iso = (d: Date) => d.toISOString().slice(0, 10)
const label = (value: string) => { const d = new Date(value + 'T00:00:00Z'); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` }
const COUNTS: Record<string, number> = {one: 1, two: 2, three: 3, four: 4, five: 5, six: 6}

export type TripAsk = {destination: string; origin: string | null; when: string; adults: number; adultsStated: boolean}
/** Pure. "plan a trip to Goa next weekend", "plan a weekend getaway to Pondicherry from Chennai for 3 people". */
export function parseTripAsk(text: string): TripAsk | null {
  const value = String(text || '').replace(/[’]/g, "'").replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '')
  if (value.length < 14 || value.length > 220) return null
  const m = value.match(/^(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+|can you\s+|could you\s+)?(?:help me\s+)?(?:plan|organi[sz]e|arrange)\s+(?:a\s+|my\s+|our\s+|me\s+a\s+|us\s+a\s+)?(?:short\s+|quick\s+|family\s+|weekend\s+)?(?:trip|getaway|holiday|vacation|break)\s+to\s+(.+)$/i)
  if (!m) return null
  let rest = ' ' + m[1] + ' '
  let adults = 2, adultsStated = false
  const n = rest.match(/\sfor\s+(\d{1,2}|one|two|three|four|five|six)\s+(?:adults?|people|persons?|guests?|of us)\s/i)
  if (n) { adults = COUNTS[n[1].toLowerCase()] ?? Number(n[1]); adultsStated = true; rest = rest.replace(n[0], ' ') }
  else if (/\sfor\s+(?:me|myself)\s|\bsolo\b/i.test(rest)) { adults = 1; adultsStated = true; rest = rest.replace(/\sfor\s+(?:me|myself)\s|\bsolo\b/i, ' ') }
  if (!Number.isSafeInteger(adults) || adults < 1 || adults > 9) return null
  const from = rest.match(/\sfrom\s+([\p{L}][\p{L} .'-]{1,40}?)(?=\s(?:next|this|on|for|between|from)\s|\s\d|\s$)/iu)
  const origin = from && !/^\d/.test(from[1]) && !/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(from[1]) ? from[1].trim() : null
  if (origin) rest = rest.replace(' from ' + from![1], ' ')
  const whenMatch = rest.match(/\s((?:this|next|coming)\s+weekend|(?:from\s+|on\s+|between\s+)?\d{1,2}(?:st|nd|rd|th)?\s*(?:to|[-–—]|and)\s*\d{1,2}(?:st|nd|rd|th)?\s+[a-z]+(?:\s+20\d{2})?|(?:from\s+|between\s+)?\d{1,2}(?:st|nd|rd|th)?\s+[a-z]+(?:\s+20\d{2})?\s+(?:to|and|[-–—])\s+\d{1,2}(?:st|nd|rd|th)?\s+[a-z]+(?:\s+20\d{2})?)\s/i)
  const when = whenMatch ? whenMatch[1].replace(/^(?:from|on|between)\s+/i, '').trim() : ''
  const destination = (whenMatch ? rest.slice(0, rest.indexOf(whenMatch[0])) : rest).replace(/\s+(?:for|on|in)\s*$/i, '').trim()
  if (!destination || !/^[\p{L}][\p{L} .'-]{1,40}$/u.test(destination) || /\b(?:my|the office|work)\b/i.test(destination)) return null
  return {destination, origin, when, adults, adultsStated}
}

/** Pure. Friday to Sunday. On Mon–Thu "this weekend" is the coming one and "next weekend" the one after; on Fri–Sun
 *  "this weekend" is the current one (from today) and "next weekend" the coming Friday. `today` is the local day. */
export function weekendDates(when: string, today: Date): {checkin: string; checkout: string} | null {
  const kind = /^(?:this|coming)\s+weekend$/i.test(when) ? 'this' : /^next\s+weekend$/i.test(when) ? 'next' : null
  if (!kind) return null
  const day = today.getUTCDay() // 0 Sun … 6 Sat
  const toFriday = (5 - day + 7) % 7
  const inWeekend = day === 5 || day === 6 || day === 0
  const at = (n: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + n))
  if (kind === 'this' && inWeekend) return {checkin: iso(today), checkout: iso(at(day === 0 ? 1 : 7 - day))}
  const friday = kind === 'this' || inWeekend ? toFriday || 7 : toFriday + 7
  return {checkin: iso(at(friday)), checkout: iso(at(friday + 2))}
}

const FULL_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
/** Pure. The Saturday inside the stay when there is one, otherwise the arrival weekday ("on Friday"). */
export function dinnerDay(checkin: string, checkout: string) {
  for (let t = Date.parse(checkin + 'T00:00:00Z'); t < Date.parse(checkout + 'T00:00:00Z'); t += 86400000) if (new Date(t).getUTCDay() === 6) return 'on Saturday'
  return 'on ' + FULL_DAYS[new Date(checkin + 'T00:00:00Z').getUTCDay()]
}

export type TripResult = {text: string; handledBy: 'trip-planner'; status: 'completed' | 'blocked'; runId: string | null; capability: 'travel'; risk: 'low'; mutated: false}
const result = (text: string, status: TripResult['status'], runId: string | null = null): TripResult => ({text, handledBy: 'trip-planner', status, runId, capability: 'travel', risk: 'low', mutated: false})

type Deps = {
  now?: () => Date
  homeCity?: (owner: string) => Promise<string | null>
  hotels?: (params: {actor: AgentActor; surface: AgentSurface; text: string}) => Promise<{text: string; runId?: string | null} | null>
  flights?: (params: {actor: AgentActor; surface: AgentSurface; text: string}) => Promise<unknown>
  events?: (owner: string, destination: string, checkin: string, checkout: string) => Promise<string | null>
  weather?: (destination: string, checkin: string, checkout: string, today: string) => Promise<string | null>
}

async function homeCityFor(owner: string): Promise<string | null> {
  const {data} = await supabaseAdmin.from('memories').select('content').eq('telegram_id', owner).limit(200)
  const declared = declaredHomeCity(data || [])
  if (declared) return declared
  try {
    const {readCommerceConnection} = await import('@/lib/commerce/connection-store')
    const token = await readCommerceConnection(owner, 'swiggy')
    if (!token) return null
    const {swiggyHomeCity} = await import('@/lib/commerce/scenes-tickets')
    return await swiggyHomeCity(token.accessToken)
  } catch { return null }
}
/** Pure. Keep an event line only when its first date is inside the stay or before it ("… onwards"); an event that starts
 *  after checkout (6 Dec live: a 31 Dec party on an 11–13 Dec trip) is dropped. Lines without a readable date stay. */
export function eventInStay(line: string, checkin: string, checkout: string) {
  const m = line.match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/i)
  if (!m) return true
  const year = Number(checkin.slice(0, 4)), month = MONTHS.findIndex(x => x.toLowerCase() === m[2].slice(0, 3).toLowerCase())
  let at = Date.UTC(year, month, Number(m[1]))
  if (at < Date.parse(checkin + 'T00:00:00Z') - 180 * 86400000) at = Date.UTC(year + 1, month, Number(m[1]))
  return at <= Date.parse(checkout + 'T00:00:00Z')
}
async function eventsIn(owner: string, destination: string, checkin: string, checkout: string): Promise<string | null> {
  const {trySwiggyScenesChat} = await import('@/lib/commerce/swiggy-scenes-chat')
  const out: any = await trySwiggyScenesChat({telegramId: owner, text: `find events in ${destination} on Swiggy Scenes`})
  if (!out?.text || out.status !== 'completed') return null
  // Only the listed events; the module's own footer lines are replaced by the trip's.
  const lines = String(out.text).split('\n').filter(line => /^\S.*·/.test(line) && !/^Scenes matches|^Powered by/i.test(line) && eventInStay(line, checkin, checkout)).slice(0, 4)
  return lines.length ? lines.map(line => '• ' + line).join('\n') : null
}
export const WEATHER_LATER = 'the forecast for these dates is not out yet. Ask me a couple of days before you leave.'
export async function weatherFor(destination: string, checkin: string, checkout: string, today: string): Promise<string | null> {
  const ahead = Math.round((Date.parse(checkin + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000)
  const span = Math.round((Date.parse(checkout + 'T00:00:00Z') - Date.parse(checkin + 'T00:00:00Z')) / 86400000) + 1
  if (ahead < 0 || ahead + span > 14) return null
  const {fetchWeatherForecast} = await import('@/lib/services/weather')
  const data = await fetchWeatherForecast(destination + ', India', Math.min(14, ahead + span))
  const days = (data?.forecast?.forecastday || []).filter(d => d.date >= checkin && d.date <= checkout)
  // 6 Dec live: an 11-13 Dec trip had no weather line. The forecast source answered, but only for the next few
  // days (its plan's limit), so the trip days were not in it. Say so plainly; never show another day's weather.
  if (!days.length) return data?.forecast?.forecastday?.length ? WEATHER_LATER : null
  const lo = Math.round(Math.min(...days.map(d => d.day.mintemp_c))), hi = Math.round(Math.max(...days.map(d => d.day.maxtemp_c)))
  const rain = Math.max(...days.map(d => Number(d.day.daily_chance_of_rain) || 0))
  const sky = String(days[0].day.condition?.text || '').trim()
  return `${sky ? sky + ', ' : ''}${lo}–${hi}°C${rain >= 30 ? `, up to ${rain}% chance of rain` : ', little chance of rain'}`
}

export async function tryPlanTrip(params: {actor: AgentActor; surface: AgentSurface; text: string}, deps: Deps = {}): Promise<TripResult | null> {
  const ask = parseTripAsk(params.text)
  if (!ask) return null
  const owner = String(params.actor.legacyTelegramId)
  const now = (deps.now || (() => new Date()))()
  const today = new Date(new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10) + 'T00:00:00Z') // IST day
  let checkin: string, checkout: string
  const weekend = ask.when ? weekendDates(ask.when, today) : null
  if (weekend) ({checkin, checkout} = weekend)
  else if (ask.when) {
    const {creditIQHotelQuery} = await import('./travel-research')
    const q = creditIQHotelQuery(`hotels in ${ask.destination} from ${ask.when}`, now)
    if (!q) return result(`I could not read the dates "${ask.when}". Try: plan a trip to ${ask.destination} from 18 to 20 December. Nothing was booked.`, 'blocked')
    checkin = q.checkin; checkout = q.checkout
  } else return result(`When would you like to go? For example: plan a trip to ${ask.destination} next weekend, or from 18 to 20 December. Nothing was booked.`, 'blocked')
  if (checkin < iso(today)) return result('Those dates have passed. Pick dates from today onwards. Nothing was booked.', 'blocked')
  const origin = ask.origin || await (deps.homeCity || homeCityFor)(owner).catch(() => null)
  if (!origin) return result(`Which city are you travelling from? For example: plan a trip to ${ask.destination} ${ask.when} from Bengaluru. Nothing was booked.`, 'blocked')

  const people = `${ask.adults} adult${ask.adults === 1 ? '' : 's'}`
  const words = (value: string) => { const d = new Date(value + 'T00:00:00Z'); return `${d.getUTCDate()} ${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][d.getUTCMonth()]} ${d.getUTCFullYear()}` }
  // The wording each existing parser reads (creditIQHotelQuery; flightSearchPreferences' round-trip form).
  const stayText = `hotels in ${ask.destination} from ${words(checkin)} to ${words(checkout)} for ${ask.adults} adults`
  const flightText = `round trip flights from ${origin} to ${ask.destination} departing ${checkin} returning ${checkout} for ${ask.adults} adults`
  const [hotels, events, weather] = await Promise.all([
    (deps.hotels || (async (p: any) => (await import('./live-hotel-research')).tryRunLiveHotelResearch(p)))({actor: params.actor, surface: params.surface, text: stayText}).catch(() => null),
    (deps.events || eventsIn)(owner, ask.destination, checkin, checkout).catch(() => null),
    (deps.weather || weatherFor)(ask.destination, checkin, checkout, iso(today)).catch(() => null),
  ])
  // Flights: the existing live fare search, which sends the fares as its own message when ready.
  let flightsQueued = false
  try { await (deps.flights || (async (p: any) => (await import('./travel-research')).tryRunTravelResearch(p)))({actor: params.actor, surface: params.surface, text: flightText}); flightsQueued = true }
  catch (error: any) { console.warn('TRIP_FLIGHTS_FAILED:', String(error?.message || error).slice(0, 80)) }

  const sameCity = origin.toLowerCase().replace('bangalore', 'bengaluru') === ask.destination.toLowerCase().replace('bangalore', 'bengaluru')
  const parts = [`Trip to ${ask.destination} · ${label(checkin)} – ${label(checkout)} · ${people} · from ${origin}`]
  if (!ask.adultsStated) parts.push(`(Planned for ${people}; say "for 3 people" to change.)`)
  if (weather) parts.push(`\n🌤 Weather: ${weather}`)
  parts.push(sameCity ? '\n✈️ Flights: not needed, you are already in ' + origin + '.' : flightsQueued ? `\n✈️ Flights ${origin} → ${ask.destination}, return ${label(checkout)}: checking live fares now; they follow in a minute with booking links.` : `\n✈️ Flights: I could not start the fare search. Ask "flights from ${origin} to ${ask.destination} on ${checkin} back ${checkout}".`)
  if (hotels?.text) {
    // The hotel block as the hotel module wrote it, without its first heading line (the trip heading covers it).
    parts.push('\n🏨 ' + hotels.text.split('\n').slice(1).join('\n').trim())
  } else parts.push(`\n🏨 Hotels: no live rates came back for ${ask.destination} on these dates. Try "hotels in ${ask.destination} from ${checkin} to ${checkout}".`)
  if (events) parts.push(`\n🎟 Things to do:\n${events}\nTo buy tickets: book 2 tickets for <event name>`)
  parts.push(`\n🍽 Dinner: say "Table for ${ask.adults} at <restaurant> ${dinnerDay(checkin, checkout)} 8pm".`)
  parts.push('Nothing is booked until you reply to book a piece of it.')
  console.log('TRIP_PLANNED:', JSON.stringify({nights: Math.round((Date.parse(checkout) - Date.parse(checkin)) / 86400000), hotels: Boolean(hotels?.text), events: Boolean(events), weather: Boolean(weather), flights: flightsQueued}))
  return result(parts.join('\n'), 'completed', hotels?.runId ?? null)
}
