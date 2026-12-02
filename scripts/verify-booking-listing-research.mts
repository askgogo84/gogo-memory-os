import assert from 'node:assert/strict'
import { tryBookingListingResearch } from '../lib/agent/booking-listing-research'

const prompt = 'Find stand-up comedy shows in Bengaluru on District this weekend. Research only. Do not reserve tickets.'
let calls = 0
const reply = await tryBookingListingResearch(prompt, async (query, options) => {
  calls++
  assert.match(query, /^site:district\.in /)
  assert.doesNotMatch(query, /Do not reserve/)
  assert.equal(options?.pageTextOnly, true)
  return [
    { title: 'An indexed venue', url: 'https://www.district.in/events/venue', snippet: '' },
    { title: 'Unrelated site', url: 'https://district.in.example.com/events/venue', snippet: '' },
  ]
})
assert.equal(calls, 1)
assert.match(reply ?? '', /https:\/\/www\.district\.in\/events\/venue/)
assert.doesNotMatch(reply ?? '', /example\.com/)
const unexpectedSearch = async () => { calls++; return [] }
assert.equal(await tryBookingListingResearch('Find shows on District and then book one.', unexpectedSearch), null)
assert.equal(await tryBookingListingResearch('Show me my booking on District.', unexpectedSearch), null)
assert.equal(calls, 1)
assert.match(await tryBookingListingResearch('Find restaurants on Zomato in Bengaluru.', async () => []) ?? '', /find public Zomato listings/)
console.log('Public District and Zomato discovery checks passed')
