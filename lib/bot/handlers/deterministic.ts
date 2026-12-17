import { searchWeb } from '@/lib/web-search'
import { formatGoldAnswer, formatIplStandingsAnswer } from './formatters'
import { fetchWeatherForecast, formatCurrentWeather, formatDatedWeather, formatTomorrowWeather, formatWeatherAlerts } from '@/lib/services/weather'

function normalize(text: string) {
  return (text || '').toLowerCase().trim()
}

export function isWeatherQuery(text: string) {
  const t = normalize(text)
  // Word-boundary matching, never raw substring. includes('rain') matched "trains",
  // which routed "direct trains from Bangalore to Mysuru" to the weather handler.
  return /\b(weather|temperature|temp|rain|raining|rainfall|forecast|storm\s+(?:alerts?|warnings?))\b/.test(t)
}

export function isGoldQuery(text: string) {
  const t = normalize(text)
  return (
    t.includes('gold price') ||
    t.includes('gold rate') ||
    t.includes('silver price') ||
    t.includes('silver rate')
  )
}

export function isIplStandingsQuery(text: string) {
  const t = normalize(text)
  return (
    t.includes('ipl table') ||
    t.includes('points table') ||
    t.includes('table toppers') ||
    t.includes('ipl standings') ||
    t.includes('ipl topper')
  )
}

function titleCase(input: string) {
  return input
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ')
}

const NOT_A_PLACE = /^(?:(?:the|this|next|coming|a|an)\s+)*(?:(?:the|this|next|coming|a|an)$|me|us|it|today|tonight|tomorrow|tmrw|now|weekend|week|month|day|days|morning|evening|afternoon|night|rest of .*|few days|(?:mon|tues|wednes|thurs|fri|satur|sun)day|my\b.*|our\b.*|home|office|work|outside|here|there|trip|meeting|event|match|wedding|party|flight|commute|run|walk|drive|picnic)\b/i

function extractWeatherLocation(userText: string): string | null {
  const raw = (userText || '').trim()

  // 3 Dec production: "forecast for Goa this weekend" answered for Bengaluru and "severe weather alerts for
  // Bengaluru" asked which city, because only "in <place>" was read. A place after for/in/at/near is read up to
  // the first time word; a time phrase in that position ("forecast for tomorrow") is not a place.
  const named = raw.match(/\b(?:weather|forecast|temperature|rain(?:fall|ing)?|alerts?|warnings?|storms?|umbrella)\b[^.?!]*?\b(?:for|in|at|near)\s+([\p{L}][\p{L}\s,'’.-]*?)(?=\s+(?:today|tonight|tomorrow|tmrw|this|next|on|from|for|over|during|between|until|till|right now|now|in the|the day|and)\b|\s+\d|\s*[?!]|\.(?=\s|$)|$)/iu)?.[1]?.trim()
  if (named && !NOT_A_PLACE.test(named)) return titleCase(named.replace(/\s+/g, ' '))
  // "Goa forecast", "Panaji weather": only when typed as a name, so "the weather" and "today's forecast" stay out.
  const leading = userText.match(/\b((?:[A-Z][\p{L}'’-]+)(?:\s+[A-Z][\p{L}'’-]+)?)\s+(?:weather|forecast)\b/u)?.[1]?.trim()
  if (leading && !NOT_A_PLACE.test(leading) && !/^(?:what|whats|show|check|get|give|tell|is|any|severe|current|live|local|daily|hourly|weekly|the|my|a|please|will|how|and)\b/i.test(leading)) return titleCase(leading)

  const patterns = [
    /\bin\s+([\p{L}][\p{L}\s,'’.-]*?)(?=\s+(?:(?:on|from|for)\s+\d{4}-\d{2}-\d{2}|right now|now)\b)/iu,
    /\b(?:weather|storm)\s+(?:alerts?|warnings?)\s+in\s+([\p{L}][\p{L}\s,'’.-]*?)(?=\s+today\b|[?!]|\.(?=\s|$)|$)/iu,
    /\bweather\s+in\s+([a-zA-Z\s]+?)(?:\s+tomorrow|\s+tmrw|\s+today|\?|$)/i,
    /\brain\s+in\s+([a-zA-Z\s]+?)(?:\s+tomorrow|\s+tmrw|\s+today|\?|$)/i,
    /\btemperature\s+in\s+([a-zA-Z\s]+?)(?:\s+tomorrow|\s+tmrw|\s+today|\?|$)/i,
    /\bin\s+([a-zA-Z\s]+?)(?:\s+weather|\s+temperature|\s+rain|\s+today|\s+tomorrow|\s+tmrw|\?|$)/i,
  ]

  for (const pattern of patterns) {
    const match = raw.match(pattern)
    if (match?.[1]) {
      const cleaned = match[1]
        .replace(/\b(today|tomorrow|tmrw|now|right now)\b/gi, '')
        .replace(/[^\p{L}\s,'’.-]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()

      if (cleaned && !NOT_A_PLACE.test(cleaned)) return titleCase(cleaned)
    }
  }

  return null
}

const forecastDayMs = 86_400_000

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/**
 * Days named in ordinary words — "this weekend", "next 3 days", "on Saturday", "5 Dec" — as calendar dates.
 * "Today" is the date in India, where AskGogo's users are. Plain "tomorrow" keeps its own shorter reply.
 */
export function naturalWeatherDates(text: string, now = Date.now()): string[] | null {
  const t = text.toLowerCase()
  const today = Math.floor((now + 19_800_000) / forecastDayMs)
  const iso = (day: number) => new Date(day * forecastDayMs).toISOString().slice(0, 10)
  const span = (first: number, count: number) => Array.from({length: count}, (_, i) => iso(first + i))
  const weekday = new Date(today * forecastDayMs).getUTCDay()
  if (/\bday after (?:tomorrow|tmrw)\b/.test(t)) return [iso(today + 2)]
  if (/\bweekend\b/.test(t)) {
    const saturday = today + ((6 - weekday + 7) % 7) + (/\bnext weekend\b/.test(t) && weekday !== 0 ? 7 : 0)
    return weekday === 0 && !/\bnext weekend\b/.test(t) ? [iso(today)] : span(saturday, 2)
  }
  const count = /\b(?:next|coming|for(?: the next)?)\s+(\d{1,2}|two|three|four|five|six|seven)\s+days\b/.exec(t)?.[1] || /\b(\d{1,2})[- ]day\b/.exec(t)?.[1]
  if (count) {
    const n = Number(count) || ['two', 'three', 'four', 'five', 'six', 'seven'].indexOf(count) + 2
    return n >= 1 && n <= 14 ? span(today, n) : []
  }
  if (/\b(?:this|the|rest of the|coming) week\b|\bweekly\b/.test(t)) return span(today, 7)
  const dated = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/.exec(t) || /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\b/.exec(t)
  if (dated) {
    const dayFirst = /^\d/.test(dated[1])
    const month = MONTHS.indexOf(dayFirst ? dated[2] : dated[1]), date = Number(dayFirst ? dated[1] : dated[2])
    const year = new Date(today * forecastDayMs).getUTCFullYear()
    let at = Date.UTC(year, month, date)
    if (new Date(at).getUTCDate() !== date) return []
    if (at / forecastDayMs < today) at = Date.UTC(year + 1, month, date)
    return [iso(at / forecastDayMs)]
  }
  const named = new RegExp(`\\b(?:(next)\\s+)?(${WEEKDAYS.join('|')})\\b`).exec(t)
  if (named) {
    const ahead = (WEEKDAYS.indexOf(named[2]) - weekday + 7) % 7
    return [iso(today + (named[1] && ahead === 0 ? 7 : ahead))]
  }
  return null
}

function requestedWeatherDates(text: string): string[] | null {
  const matches = text.match(/\b\d{4}-\d{2}-\d{2}\b/g)
  if (!matches) return null
  if (matches.length > 2) return []
  const times = matches.map(date => {
    const time = Date.parse(`${date}T00:00:00Z`)
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date ? time : NaN
  })
  const start = times[0]
  const count = ((times.at(-1)! - start) / forecastDayMs) + 1
  if (!Number.isSafeInteger(count) || count < 1 || count > 14) return []
  return Array.from({length: count}, (_, day) => new Date(start + day * forecastDayMs).toISOString().slice(0, 10))
}

/**
 * A place named in the sentence always wins. With none named, the caller's fallback is used (the dashboard
 * passes the person's approximate location when they allowed it); without either, Bangalore as before.
 */
export async function buildDeterministicWeatherReply(userText: string, fallbackLocation?: string | null) {
  const explicitLocation = extractWeatherLocation(userText)
  const exactDates = requestedWeatherDates(userText)
  const alertRequest = /\b(?:weather|storm)\s+(?:alerts?|warnings?)\b/i.test(userText)
  if (exactDates && !exactDates.length) return 'Use a valid date or a range of up to 14 days in YYYY-MM-DD format.'
  if ((exactDates || alertRequest) && !explicitLocation && !fallbackLocation) return 'Which city should I check?'
  const spoken = exactDates || alertRequest ? null : naturalWeatherDates(userText)
  if (spoken && !spoken.length) return 'I can show a forecast for up to 14 days ahead. Which days should I check?'
  const dates = exactDates || spoken
  const location = explicitLocation || fallbackLocation || 'Bangalore'
  if (dates) {
    // Ask for one extra day to cover destinations already on their next local date.
    const today = Math.floor(Date.now() / forecastDayMs)
    const last = Date.parse(`${dates.at(-1)}T00:00:00Z`) / forecastDayMs
    const days = Math.min(14, Math.max(3, last - today + 2))
    const forecast = await fetchWeatherForecast(location, days) ||
      (days > 3 ? await fetchWeatherForecast(location, 3) : null)
    return forecast ? formatDatedWeather(forecast, dates, location) : `I couldn't fetch the forecast for ${location} and those dates.`
  }
  const forecast = await fetchWeatherForecast(location, 2, alertRequest)

  if (!forecast) {
    return `I couldn't fetch the weather for ${location} right now. Please try again in a moment.`
  }

  if (alertRequest) return formatWeatherAlerts(forecast, location)

  if (/tmrw|tomorrow/i.test(userText)) {
    return formatTomorrowWeather(forecast)
  }

  return formatCurrentWeather(forecast)
}

export async function buildDeterministicGoldReply(userText: string) {
  const t = normalize(userText)
  // " — 24K gold" is a picked option appended to the request (pending-question resolver), not part of the place.
  const place = t.match(/\bin\s+([a-z][a-z ]{2,30}?)\s*(?:today|now|\?|[—–]|$)/i)?.[1]?.trim() || 'india'
  const query = t.toLowerCase().includes('silver')
    ? `silver price today in ${place}`
    : `gold rate per gram today in ${place} 24 carat 22 carat`

  const context = await searchWeb(query)

  if (!context.trim()) {
    return `I couldn't fetch the latest metal price right now. Please try again in a moment.`
  }

  return formatGoldAnswer(userText, context)
}

export async function buildDeterministicIplStandingsReply(userText: string) {
  const query = 'IPL 2026 points table standings top teams'
  const context = await searchWeb(query)

  if (!context.trim()) {
    return `I couldn't fetch the live IPL table right now. Please try again in a moment.`
  }

  return formatIplStandingsAnswer(context)
}
