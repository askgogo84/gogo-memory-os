import assert from 'node:assert/strict'
import { parseBookingListingResearch, searchBookingListings } from '../lib/agent/booking-listing-research'

const prompt = 'Find stand-up comedy shows in Bengaluru on District this weekend. Research only. Do not reserve tickets.'
let calls = 0
const district = parseBookingListingResearch(prompt)
assert.ok(district)
const reply = await searchBookingListings(district, async (query, options) => {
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
assert.equal(parseBookingListingResearch('Find shows on District and then book one.'), null)
assert.equal(parseBookingListingResearch('Show me my booking on District.'), null)
const zomato = parseBookingListingResearch('Find restaurants on Zomato in Bengaluru.')
assert.ok(zomato)
assert.match(await searchBookingListings(zomato, async () => []), /find public Zomato listings/)
console.log('Public District and Zomato discovery checks passed')
