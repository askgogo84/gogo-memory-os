// Swiggy Scenes read-only discovery: parsing, genre chips, name match, honest fallbacks. No network.
import assert from 'node:assert/strict'
import { parseScenesAsk, trySwiggyScenesChat } from '../lib/commerce/swiggy-scenes-chat'

assert.deepEqual(parseScenesAsk('Find live music events in Indiranagar, Bengaluru on Swiggy Scenes'), {query: 'live music events', area: 'Indiranagar, Bengaluru'})
assert.deepEqual(parseScenesAsk('Show me comedy shows near Koramangala, Bengaluru on Scenes. Do not book or pay.'), {query: 'comedy shows', area: 'Koramangala, Bengaluru'})
assert.equal(parseScenesAsk('Book tickets for the concert in Indiranagar, Bengaluru on Swiggy Scenes'), null)
assert.equal(parseScenesAsk('Find events near my home on Swiggy Scenes'), null)
assert.equal(await trySwiggyScenesChat({telegramId: 1, text: 'what is the scenes feature'}), null, 'not a Scenes lookup: left to other handlers')

const calls: Array<[string, any]> = []
const place = async () => [{title: 'Example Hall', address: '12th Main, Indiranagar, Bengaluru', lat: 12.97, lng: 77.64}]
const home = {events: [
  {eventId: 'e1', eventName: 'Example Standup Night', venueName: 'Example Hall', area: 'Indiranagar', date: 'Sat, 5 Dec', price: '₹499 onwards'},
  {eventId: 'e2', eventName: 'DJ Divya Live', venueName: 'Example Bar', area: 'Indiranagar', date: 'Fri, 4 Dec', price: '₹999'},
  {eventId: 'e2', eventName: 'duplicate', venueName: '', area: '', date: '', price: ''},
  {eventName: 'no id'},
], collectionChips: [{collectionIdentifier: 'col-music', label: 'Music'}, {collectionIdentifier: 'col-comedy', label: 'Comedy'}]}
const deps = (collection: any = {events: [{eventId: 'm1', eventName: 'Example Indie Gig', venueName: 'Example Club', area: 'Indiranagar', date: 'Sun, 6 Dec', price: '₹750'}]}) => ({
  enabled: () => true, connection: async () => ({accessToken: 'fixture'}), places: place as any,
  client: () => ({readTool: async (tool: string, args: any) => { calls.push([tool, args]); return tool === 'discover_events' ? home : collection }}),
})
const run = (text: string, d = deps()) => trySwiggyScenesChat({telegramId: -3902574319362690, text}, d)

const music = await run('Find live music events in Indiranagar, Bengaluru on Swiggy Scenes')
assert.equal(music?.status, 'completed')
assert.deepEqual(calls, [['discover_events', {latitude: 12.97, longitude: 77.64}], ['get_events_collection', {collectionIdentifier: 'col-music', latitude: 12.97, longitude: 77.64}]])
assert.match(music!.text, /^Music events near Indiranagar, Bengaluru\nPowered by Swiggy Scenes\nExample Indie Gig · Example Club, Indiranagar · Sun, 6 Dec · ₹750/)
assert.match(music!.text, /To buy tickets, say: book 2 tickets for <event name>\. Nothing was booked\.$/)
assert.equal(music!.mutated, false)

calls.length = 0
await run('Find gigs in Indiranagar, Bengaluru on Swiggy Scenes')
assert.deepEqual(calls.map(c => c[0]), ['discover_events', 'get_events_collection'], '"gigs" reaches the Music collection')
calls.length = 0
const named = await run('Find DJ Divya in Indiranagar, Bengaluru on Swiggy Scenes')
assert.deepEqual(calls.map(c => c[0]), ['discover_events'], 'an artist name is matched in the listing, not sent to a collection')
assert.match(named!.text, /Events matching "DJ Divya" near Indiranagar, Bengaluru[\s\S]*DJ Divya Live · Example Bar, Indiranagar · Fri, 4 Dec · ₹999/)
assert.doesNotMatch(named!.text, /Standup/)

const none = await run('Find jazz in Indiranagar, Bengaluru on Swiggy Scenes')
assert.match(none!.text, /^Events near Indiranagar, Bengaluru[\s\S]*Example Standup Night[\s\S]*Nothing matched "jazz" exactly/)
{ // No chips and no name match: Swiggy's own event search supplies up to four suggestions.
  const seen: string[] = []
  const viaSearch = await run('Find jazz in Indiranagar, Bengaluru on Swiggy Scenes', {...deps(), client: () => ({readTool: async (tool: string, args: any) => {
    seen.push(tool)
    if (tool === 'discover_events') return {events: home.events, collectionChips: []}
    assert.deepEqual(args, {query: 'jazz', latitude: 12.97, longitude: 77.64})
    return {suggestions: [{eventId: 's1', eventName: 'Example Jazz Quartet', location: 'Indiranagar, Bangalore'}, {eventId: 's2', eventName: 'Example Jazz Night', location: 'Kodambakkam, Chennai'}, {eventName: 'no id'}]}
  }})})
  assert.deepEqual(seen, ['discover_events', 'search_events'])
  assert.match(viaSearch!.text, /^Scenes matches for "jazz" in Bengaluru\nPowered by Swiggy Scenes\nExample Jazz Quartet · Indiranagar, Bangalore\n\n[\s\S]*Nothing was booked\.$/)
  assert.doesNotMatch(viaSearch!.text, /Chennai/, 'another city is never listed for a Bengaluru ask')
}
const all = await run('Find events in Indiranagar, Bengaluru on Swiggy Scenes')
assert.doesNotMatch(all!.text, /Nothing matched/)
assert.equal((all!.text.match(/duplicate|no id/g) || []).length, 0)

assert.equal((await run('Find events in Indiranagar, Bengaluru on Swiggy Scenes', {...deps(), places: (async () => []) as any}))?.status, 'blocked')
assert.match((await run('Find events in Indiranagar, Bengaluru on Swiggy Scenes', {...deps(), connection: async () => null}))!.text, /Connect Swiggy before searching Scenes/)
assert.match((await run('Find events in Indiranagar, Bengaluru on Swiggy Scenes', {...deps(), enabled: () => false}))!.text, /disabled/)
const broken = await run('Find events in Indiranagar, Bengaluru on Swiggy Scenes', {...deps(), client: () => ({readTool: async () => ({})})})
assert.equal(broken?.status, 'blocked')
assert.match(broken!.text, /could not verify a response from Swiggy Scenes/)
assert.match((await run('Find something on Swiggy Scenes'))!.text, /name the kind of event and the area and city/)
console.log('Scenes chat fixtures passed')
