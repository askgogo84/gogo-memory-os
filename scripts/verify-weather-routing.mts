import assert from 'node:assert/strict'
import { buildDeterministicWeatherReply, isWeatherQuery, naturalWeatherDates } from '../lib/bot/handlers/deterministic'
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

const previousNow = Date.now
const previousFetch = globalThis.fetch
const previousKey = process.env.WEATHERAPI_KEY
const requests: URL[] = []
let alert: object[] | undefined = [{headline: 'Test storm warning'}, {headline: 'Expired warning', expires: '2000-01-01T00:00:00Z'}]
try {
  Date.now = () => Date.parse('2026-12-03T04:30:00Z')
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
  // 3 Dec production: "for <place>" and days named in words.
  alert = []
  assert.match(await buildDeterministicWeatherReply('Any severe weather alerts for Bengaluru?'), /no active weather alerts/)
  assert.equal(requests.at(-1)?.searchParams.get('q'), 'Bengaluru')
  const weekend = await buildDeterministicWeatherReply("What's the forecast for Goa this weekend?", 'Bengaluru')
  assert.equal(requests.at(-1)?.searchParams.get('q'), 'Goa')
  // On a Sunday (IST) "this weekend" is today alone, so the reply has one day line; any other day it has two.
  const weekendDays = naturalWeatherDates("What's the forecast for Goa this weekend?") ?? []
  assert.equal((weekend.match(/^\d{4}-\d{2}-\d{2} · /gm) ?? []).length, weekendDays.length)
  assert.match(weekend, /^\*Forecast for Panaji\*\n\d{4}-\d{2}-\d{2} · /)
  assert.deepEqual(naturalWeatherDates('forecast this weekend', Date.UTC(2026, 11, 2, 6)), ['2026-12-05', '2026-12-06'])
  assert.deepEqual(naturalWeatherDates('forecast this weekend', Date.UTC(2026, 11, 6, 6)), ['2026-12-06'])
  await buildDeterministicWeatherReply('Goa forecast for the next 3 days', 'Bengaluru')
  assert.equal(requests.at(-1)?.searchParams.get('q'), 'Goa')
  await buildDeterministicWeatherReply('Will it rain in New Delhi on Saturday?', 'Bengaluru')
  assert.equal(requests.at(-1)?.searchParams.get('q'), 'New Delhi')
  await buildDeterministicWeatherReply('forecast for tomorrow', 'Mysuru')
  assert.equal(requests.at(-1)?.searchParams.get('q'), 'Mysuru', 'a time phrase after "for" is not a place')
  await buildDeterministicWeatherReply('what is the weather forecast this weekend', 'Mysuru')
  assert.equal(requests.at(-1)?.searchParams.get('q'), 'Mysuru')
  for (const text of ['is it raining at home', 'do I need an umbrella for my meeting today', 'weather for the trip', 'will it rain in the evening']) {
    await buildDeterministicWeatherReply(text, 'Hubballi')
    assert.equal(requests.at(-1)?.searchParams.get('q'), 'Hubballi', text)
  }
  alert = undefined
  assert.match(await buildDeterministicWeatherReply('Show weather alerts in Goa'), /did not return alert coverage/)
} finally {
  Date.now = previousNow
  globalThis.fetch = previousFetch
  if (previousKey === undefined) delete process.env.WEATHERAPI_KEY
  else process.env.WEATHERAPI_KEY = previousKey
}

// Thursday 3 Dec 2026, 10:00 IST.
const thu = Date.parse('2026-12-03T04:30:00Z')
assert.deepEqual(naturalWeatherDates('forecast for Goa this weekend', thu), ['2026-12-05', '2026-12-06'])
assert.deepEqual(naturalWeatherDates('Goa next weekend', thu), ['2026-12-12', '2026-12-13'])
assert.deepEqual(naturalWeatherDates('next 3 days in Goa', thu), ['2026-12-03', '2026-12-04', '2026-12-05'])
assert.deepEqual(naturalWeatherDates('rain in Delhi on Saturday', thu), ['2026-12-05'])
assert.deepEqual(naturalWeatherDates('weather on thursday', thu), ['2026-12-03'])
assert.deepEqual(naturalWeatherDates('weather in Goa on 5 Dec', thu), ['2026-12-05'])
assert.deepEqual(naturalWeatherDates('weather in Goa on December 6th', thu), ['2026-12-06'])
assert.deepEqual(naturalWeatherDates('weather in Goa on 2 Jan', thu), ['2027-01-02'])
assert.deepEqual(naturalWeatherDates('day after tomorrow in Goa', thu), ['2026-12-05'])
assert.equal(naturalWeatherDates('rainfall this week', thu)?.length, 7)
assert.deepEqual(naturalWeatherDates('forecast for the next 30 days', thu), [])
assert.equal(naturalWeatherDates('weather in Goa tomorrow', thu), null)
assert.equal(naturalWeatherDates('what is the weather in Bangalore', thu), null)
// Late Saturday night in India is still Saturday there even though UTC has not rolled over the same way.
assert.deepEqual(naturalWeatherDates('this weekend', Date.parse('2026-12-05T19:00:00Z')), ['2026-12-06'])

console.log('routing regression (weather vs train, both matchers) verification passed')
