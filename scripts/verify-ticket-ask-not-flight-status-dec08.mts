// 8 Dec live: "Book Tomorrow land tickets when it opens up 6" got a flight-status reply ("up 6" read as flight UP6,
// "land" as a landing). Pure routing check; no network.
import assert from 'node:assert/strict'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://example.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'ci-placeholder-service-role-key'
const {detectIntent} = await import('../lib/bot/detect-intent')
const status = async (t: string) => ((await (detectIntent as any)(t))?.meta?.flightStatus === true)
for (const t of ['Book Tomorrow land tickets when it opens up 6', 'Book Tomorrowland tickets when it opens up 6', 'Buy 2 tickets for UP 6 show', 'get me passes for the UP 6 landing party'])
  assert.equal(await status(t), false, t)
for (const t of ['has EY1 landed?', 'status of AI 505', 'is 6E203 delayed due to weather?', 'Did UP6 land on time'])
  assert.equal(await status(t), true, t)
console.log('verify-ticket-ask-not-flight-status-dec08: ok')
