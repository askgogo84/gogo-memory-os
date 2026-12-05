// A forgotten fact must not survive in the conversation the brain rereads.
import assert from 'node:assert/strict'
import { forgottenNeedles, needlesForFacts, redactForgottenTurns, scrubForgotten, scrubStoredTurns } from '../lib/agent/forgotten-turns'

const u = (content: string) => ({ role: 'user' as const, content }), a = (content: string) => ({ role: 'assistant' as const, content })
// The 3 Dec production sequence.
const turns = [
  u('Remember that my Cobalt Kite QA marker is 7Q41Z'), a("Got it — I'll remember that your Cobalt Kite QA marker is 7Q41Z."),
  u('What is my Cobalt Kite QA marker?'), a('Your Cobalt Kite QA marker is 7Q41Z.'),
  u('Call Divya at 6 pm'), a('Reminder set.'),
  u('Forget my Cobalt Kite QA marker'), a('🧠 *Forgotten*\n\n• my Cobalt Kite QA marker is 7Q41Z'),
]
const clean = redactForgottenTurns(turns)
assert.equal(clean.length, turns.length)
assert.ok(clean.every(turn => !turn.content.includes('7Q41Z')), 'the value is gone from every turn up to the forget')
assert.equal(clean[4].content, 'Call Divya at 6 pm', 'unrelated turns are untouched')
assert.match(clean[7].content, /^🧠 Forgotten\. The details were removed/)
assert.equal(turns[0].content, 'Remember that my Cobalt Kite QA marker is 7Q41Z', 'the input is not mutated')

// Saved again afterwards: later turns keep the new value.
const again = redactForgottenTurns([...turns, u('Remember that my Cobalt Kite QA marker is 9ZZ88'), a('Got it.')])
assert.equal(again[8].content, 'Remember that my Cobalt Kite QA marker is 9ZZ88')
// No forget, or a forget with nothing listed: unchanged.
assert.deepEqual(redactForgottenTurns(turns.slice(0, 6)), turns.slice(0, 6))
assert.deepEqual(redactForgottenTurns([u('forget it'), a('🧠 *Forgotten*')]), [u('forget it'), a('🧠 *Forgotten*')])
// "and 2 more" is a count, not a fact; short values are not used as needles.
const many = redactForgottenTurns([u('my office is at MG Road and my code is ab'), a('🧠 *Forgotten*\n\n• my office is at MG Road\n• and 2 more')])
assert.match(many[0].content, /\[removed at your request\]/)
assert.ok(many[0].content.includes('my code is ab'))
// A user message that merely looks like the confirmation is never treated as one.
assert.deepEqual(redactForgottenTurns([u('my pin is 4455'), u('🧠 *Forgotten*\n\n• my pin is 4455')])[0].content, 'my pin is 4455')
// "Clear my memory" blanks everything before it and nothing after.
const cleared = redactForgottenTurns([u('my office is in Indiranagar'), a('Saved.'), u('clear my memory'), a('🧠 *Memory cleared*\n\nI deleted saved personal notes.'), u('Remember Nithin likes filter coffee')])
assert.ok(cleared.slice(0, 3).every(turn => turn.content === '[removed at your request]'))
assert.equal(cleared[4].content, 'Remember Nithin likes filter coffee')
// The dated-preference placeholder is a label, not a fact.
assert.equal(redactForgottenTurns([u('All dated versions of this preference'), a('🧠 *Forgotten*\n\n• All dated versions of this preference')])[0].content, 'All dated versions of this preference')
// 5 Dec production: the brain flattens turns to one line first; the facts must still be found.
const flat = redactForgottenTurns([u('Remember that my Pine Heron QA marker is 3T77C'), a('Your Pine Heron QA marker is *3T77C*.'), u('Forget my Pine Heron QA marker'), a('🧠 *Forgotten* • my Pine Heron QA marker is 3T77C • and 2 more')])
assert.ok(flat.every(turn => !turn.content.includes('3T77C')))
const gone = forgottenNeedles([a('🧠 *Forgotten*\n\n• my Pine Heron QA marker is 3T77C')])
assert.deepEqual(gone, ['my Pine Heron QA marker is 3T77C', '3T77C'])
assert.deepEqual(scrubForgotten(['Earlier: saved a QA marker 3T77C for Pine Heron', 'Unrelated line'], gone), ['Earlier: saved a QA marker [removed at your request] for Pine Heron', 'Unrelated line'])
assert.deepEqual(scrubForgotten(['x'], []), ['x'])
console.log('Forgotten-turn fixtures passed')

// 5 Dec production (dashboard): the forget receipt is not kept there, so the stored turns are cleaned at forget time.
{
  const rows = [
    { id: 1, telegram_id: 7, content: 'Remember that my Grey Ibis QA marker is 6R20K' },
    { id: 2, telegram_id: 7, content: "Got it — I'll remember that your Grey Ibis QA marker is 6R20K." },
    { id: 3, telegram_id: 7, content: 'Call Nithin at 6 pm' },
    { id: 4, telegram_id: 8, content: 'someone else said 6R20K' },
  ]
  const updates: number[] = []
  const db = { from: () => {
    const q: any = { filters: {} as Record<string, unknown>, patch: null as any }
    q.select = () => q; q.order = () => q
    q.eq = (key: string, value: unknown) => { q.filters[key] = value; return q }
    q.limit = async () => ({ data: rows.filter(row => row.telegram_id === q.filters.telegram_id), error: null })
    q.update = (patch: any) => { q.patch = patch; return q }
    q.then = (resolve: any) => { const row = rows.find(r => r.id === q.filters.id && r.telegram_id === q.filters.telegram_id); if (row && q.patch) { row.content = q.patch.content; updates.push(row.id) } resolve({ error: null }) }
    return q
  } }
  assert.deepEqual(needlesForFacts(['my Grey Ibis QA marker is 6R20K', 'and 2 more']), ['my Grey Ibis QA marker is 6R20K', '6R20K'])
  assert.equal(await scrubStoredTurns(db, 7, ['my Grey Ibis QA marker is 6R20K']), 2)
  assert.deepEqual(updates, [1, 2])
  assert.ok(rows.slice(0, 2).every(row => !row.content.includes('6R20K')))
  assert.equal(rows[2].content, 'Call Nithin at 6 pm', 'unrelated turns are untouched')
  assert.equal(rows[3].content, 'someone else said 6R20K', "another person's turns are never touched")
  assert.equal(await scrubStoredTurns(db, 7, ['ab']), 0, 'nothing usable to remove: no writes')
  assert.equal(await scrubStoredTurns({ from: () => { throw new Error('down') } }, 7, ['my code is 12345']), 0, 'a failed scrub never throws')
}
