type WeatherDay = {
  date: string
  maxtemp_c: number
  mintemp_c: number
  avgtemp_c: number
  maxwind_kph: number
  daily_chance_of_rain?: number | string
  condition?: {
    text?: string
  }
}

type WeatherForecastResponse = {
  location?: {
    name?: string
    region?: string
    country?: string
  }
  current?: {
    temp_c?: number
    feelslike_c?: number
    humidity?: number
    wind_kph?: number
    condition?: {
      text?: string
    }
  }
  forecast?: {
    forecastday?: Array<{
      date: string
      day: WeatherDay
    }>
  }
  alerts?: {
    alert?: Array<{ headline?: string; event?: string; expires?: string }>
  }
}

export async function fetchWeatherForecast(location: string, days = 2, includeAlerts = false): Promise<WeatherForecastResponse | null> {
  const apiKey = process.env.WEATHERAPI_KEY
  if (!apiKey) {
    console.error('WEATHERAPI_KEY missing')
    return null
  }

  const url =
    `https://api.weatherapi.com/v1/forecast.json?key=${apiKey}` +
    `&q=${encodeURIComponent(location)}` +
    `&days=${days}` +
    `&aqi=no&alerts=${includeAlerts ? 'yes' : 'no'}`

  try {
    const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8_000) })
    if (!res.ok) {
      console.error('Weather API failed:', res.status)
      return null
    }
    return await res.json()
  } catch {
    console.error('Weather API request failed')
    return null
  }
}

export function formatDatedWeather(data: WeatherForecastResponse, dates: string[], requestedLocation: string) {
  const location = data.location?.name || requestedLocation
  const days = new Map(data.forecast?.forecastday?.map(row => [row.date, row.day]))
  const lines = dates.map(date => {
    const day = days.get(date)
    const conditions = [day?.condition?.text]
    if (Number.isFinite(day?.mintemp_c) && Number.isFinite(day?.maxtemp_c)) {
      conditions.push(`${day?.mintemp_c}–${day?.maxtemp_c}°C`)
    }
    const rain = day?.daily_chance_of_rain
    if (rain !== undefined && String(rain).trim() && Number(rain) >= 0 && Number(rain) <= 100) {
      conditions.push(`${rain}% chance of rain`)
    }
    return `${date} · ${conditions.filter(Boolean).join(', ') || 'Forecast unavailable for this date'}`
  })
  return [`*Forecast for ${location}*`, ...lines, 'Source: WeatherAPI.com'].join('\n')
}

export function formatWeatherAlerts(data: WeatherForecastResponse, requestedLocation: string, now = Date.now()) {
  const location = data.location?.name || requestedLocation
  const alerts = data.alerts?.alert
  if (!Array.isArray(alerts)) return `WeatherAPI did not return alert coverage for ${location}.`
  const current = alerts.filter(alert => !alert.expires || !(Date.parse(alert.expires) <= now))
  if (!current.length) return `WeatherAPI reports no active weather alerts for ${location}.`
  const headlines = current.map(alert => alert.headline?.trim() || alert.event?.trim()).filter(Boolean)
  if (!headlines.length) return `WeatherAPI reports active alerts for ${location} but did not provide readable headlines.`
  return [`*Weather alerts for ${location}*`, ...headlines.slice(0, 5), 'Source: WeatherAPI.com'].join('\n')
}

export function formatCurrentWeather(data: WeatherForecastResponse) {
  const location = data.location?.name || 'the selected location'
  const current = data.current || {}

  const pieces: string[] = []
  pieces.push(`*Current weather in ${location}:*`)

  const line1: string[] = []
  if (current.condition?.text) line1.push(current.condition.text)
  if (typeof current.temp_c === 'number') line1.push(`${current.temp_c}°C`)
  if (typeof current.feelslike_c === 'number') line1.push(`feels like ${current.feelslike_c}°C`)
  if (line1.length) pieces.push(line1.join(', '))

  const line2: string[] = []
  if (typeof current.humidity === 'number') line2.push(`Humidity ${current.humidity}%`)
  if (typeof current.wind_kph === 'number') line2.push(`Wind ${current.wind_kph} km/h`)
  if (line2.length) pieces.push(line2.join(' • '))

  return pieces.join('\n')
}

export function formatTomorrowWeather(data: WeatherForecastResponse) {
  const location = data.location?.name || 'the selected location'
  const tomorrow = data.forecast?.forecastday?.[1]?.day

  if (!tomorrow) {
    return `I couldn't fetch tomorrow's weather right now. Please try again in a moment.`
  }

  const pieces: string[] = []
  pieces.push(`*Tomorrow in ${location}:*`)

  const line1: string[] = []
  if (tomorrow.condition?.text) line1.push(tomorrow.condition.text)
  if (typeof tomorrow.avgtemp_c === 'number') line1.push(`avg ${tomorrow.avgtemp_c}°C`)
  if (typeof tomorrow.maxtemp_c === 'number' && typeof tomorrow.mintemp_c === 'number') {
    line1.push(`high ${tomorrow.maxtemp_c}°C / low ${tomorrow.mintemp_c}°C`)
  }
  if (line1.length) pieces.push(line1.join(', '))

  const line2: string[] = []
  if (tomorrow.daily_chance_of_rain !== undefined) line2.push(`Rain chance ${tomorrow.daily_chance_of_rain}%`)
  if (typeof tomorrow.maxwind_kph === 'number') line2.push(`Wind up to ${tomorrow.maxwind_kph} km/h`)
  if (line2.length) pieces.push(line2.join(' • '))

  return pieces.join('\n')
}

