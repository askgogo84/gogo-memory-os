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

function extractWeatherLocation(userText: string): string | null {
  const raw = (userText || '').trim()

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

      if (cleaned) return titleCase(cleaned)
    }
  }

  return null
}

const forecastDayMs = 86_400_000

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
  const dates = requestedWeatherDates(userText)
  const alertRequest = /\b(?:weather|storm)\s+(?:alerts?|warnings?)\b/i.test(userText)
  if (dates && !dates.length) return 'Use a valid date or a range of up to 14 days in YYYY-MM-DD format.'
  if ((dates || alertRequest) && !explicitLocation && !fallbackLocation) return 'Which city should I check?'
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
