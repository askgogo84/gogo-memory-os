import assert from 'node:assert/strict'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const {browserRecallTarget,tryRecallBrowserMetadata} = await import('../lib/agent/browser-result-recall')
const prompt = 'What heading did you find on the IANA page in the recent AskGogo browser task? Give the heading and source only.'
assert.deepEqual(browserRecallTarget(prompt), {kind:'heading',site:'iana'})
assert.deepEqual(browserRecallTarget('What title did you find on www.iana.org in my most recent browser task?'), {kind:'title',site:'iana.org'})
assert.equal(browserRecallTarget(prompt + ' Send it to someone else.'), null)
assert.equal(browserRecallTarget('Open iana.org and tell me the heading.'), null)
assert.match((await tryRecallBrowserMetadata('9007199254740993.1',prompt))!, /no verified browser result/)
console.log('Browser result recall preserves explicit read intent and exact owner boundaries')
