import assert from 'node:assert/strict'
import { buildDeterministicWeatherReply, isWeatherQuery } from '../lib/bot/handlers/deterministic'
import { detectIntent } from '../lib/bot/detect-intent'

// Permanent regression cases. Every past routing hijack gets a line here.
// TWO matchers claim weather. Both must be word-bounded, and both are tested:
//   lib/bot/handlers/deterministic.ts  isWeatherQuery
//   lib/bot/detect-intent.ts           weather_live  <- this is the live path

const notWeather = [
  'Find me direct trains from Bangalore to Mysuru on 20 September 2026',
  'show me trains to Mysuru',
  'irctc train availability',
  'I have training at 6am',
  'drain the cache',
  'book a temporary desk',
  'restrain the scope of this PR',
]
const isWeather = [
  'what is the weather in Bangalore',
  'will it rain tomorrow',
  'temperature in Dubai today',
  'rainfall this week',
  'Check storm warnings in Goa right now',
  'Show the forecast in Panaji, Goa from 2026-12-03 to 2026-12-05',
]

for (const text of notWeather) {
  assert.equal(isWeatherQuery(text), false, `isWeatherQuery must not claim: ${text}`)
  assert.notEqual(detectIntent(text).type, 'weather_live', `detectIntent must not claim: ${text}`)
}
for (const text of isWeather) {
  assert.equal(isWeatherQuery(text), true, `isWeatherQuery must claim: ${text}`)
  assert.equal(detectIntent(text).type, 'weather_live', `detectIntent must claim: ${text}`)
}

const previousFetch = globalThis.fetch
const previousKey = process.env.WEATHERAPI_KEY
const requests: URL[] = []
let alert: object[] | undefined = [{headline: 'Test storm warning'}, {headline: 'Expired warning', expires: '2000-01-01T00:00:00Z'}]
try {
  process.env.WEATHERAPI_KEY = 'fixture'
  globalThis.fetch = async input => {
    const url = new URL(String(input))
    requests.push(url)
    return Response.json({location: {name: 'Panaji'}, forecast: {forecastday: [
      {date: '2026-12-03', day: {condition: {text: 'Cloudy'}, daily_chance_of_rain: 0}},
      {date: '2026-12-05', day: {mintemp_c: 21, maxtemp_c: 28}},
      {date: '2026-12-06', day: {condition: {text: 'Unrequested day'}}},
    ]}, alerts: {alert}})
  }
  const range = await buildDeterministicWeatherReply('Show the forecast in Panaji, Goa from 2026-12-03 to 2026-12-05', 'Bengaluru')
  assert.equal(requests.at(-1)?.searchParams.get('q'), 'Panaji, Goa')
  assert.match(range, /2026-12-03 · Cloudy, 0% chance of rain/)
  assert.match(range, /2026-12-04 · Forecast unavailable/)
  assert.match(range, /2026-12-05 · 21–28°C/)
  assert.doesNotMatch(range, /2026-12-06/)
  const before = requests.length
  assert.match(await buildDeterministicWeatherReply('Forecast in Goa on 2026-02-30'), /valid date/)
  assert.match(await buildDeterministicWeatherReply('Forecast for 2026-12-03'), /Which city/)
  assert.equal(requests.length, before)
  const warning = await buildDeterministicWeatherReply('Check storm warnings in Goa right now')
  assert.equal(requests.at(-1)?.searchParams.get('alerts'), 'yes')
  assert.match(warning, /Test storm warning/)
  assert.doesNotMatch(warning, /Expired warning/)
  alert = []
  assert.match(await buildDeterministicWeatherReply('Check current weather alerts in Goa, India. Name the source.'), /reports no active/)
  assert.equal(requests.at(-1)?.searchParams.get('q'), 'Goa, India')
  alert = undefined
  assert.match(await buildDeterministicWeatherReply('Show weather alerts in Goa'), /did not return alert coverage/)
} finally {
  globalThis.fetch = previousFetch
  if (previousKey === undefined) delete process.env.WEATHERAPI_KEY
  else process.env.WEATHERAPI_KEY = previousKey
}

console.log('routing regression (weather vs train, both matchers) verification passed')
