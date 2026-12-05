import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { capabilityComparison, parseAnalysis, parseBatch, proposals, researchEvidence, tokenMatches } from '../../lib/intelligence/contracts'

const ids = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]
const evidence = [
  { id: ids[0], category: 'competitor', status: 'primary_source', title: 'Meeting transcripts through MCP', source: 'Granola', url: 'https://docs.granola.ai/', excerpt: 'Transcript search', deadline: null },
  { id: ids[1], category: 'sales', status: 'primary_source', title: 'Active tender', source: 'Find a Tender', url: 'https://www.find-tender.service.gov.uk/Notice/000001-2026', excerpt: 'Buyer', deadline: null },
  { id: ids[2], category: 'competitor', status: 'unknown', title: 'Meeting transcripts through MCP', source: 'Fireflies', url: 'https://fireflies.ai/', excerpt: '', deadline: null },
]
const raw = { version: 1, health: { Granola: 'ok', Fireflies: 'partial' }, evidence }
const batch = parseBatch(raw)
const rec = (evidence_ids: string[]) => ({ evidence_ids, implication: 'Potential gap', next_step: 'Verify internally', unknown: 'Plan eligibility' })
const analysis = { model: 'fixture', recommendations: [rec([ids[0]]), rec([ids[1]]), rec([ids[0], ids[1]])] }

test('bounded batch rejects duplicates and unsafe URLs', () => {
  assert.throws(() => parseBatch({ ...raw, evidence: [evidence[0], evidence[0]] }))
  assert.throws(() => parseBatch({ ...raw, evidence: [{ ...evidence[0], url: 'javascript:alert(1)' }] }))
  assert.throws(() => parseBatch({ ...raw, health: { unknown: 'success' } }))
  assert.throws(() => parseBatch({ ...raw, evidence: [{ ...evidence[0], excerpt: 'x'.repeat(401) }] }))
})

test('analysis requires resolvable citations and explicit unknowns', () => {
  assert.deepEqual(parseAnalysis(JSON.stringify(analysis), batch.evidence, 'fixture'), analysis)
  assert.throws(() => parseAnalysis(JSON.stringify({ recommendations: [rec(['invented'])] }), batch.evidence, 'fixture'))
  assert.throws(() => parseAnalysis(JSON.stringify({ recommendations: [{ ...rec([ids[0]]), unknown: '' }] }), batch.evidence, 'fixture'))
})

test('large funding feeds leave room for sales and product evidence', () => {
  const funding = Array.from({ length: 35 }, (_, index) => ({
    ...batch.evidence[1], category: 'fundraising' as const, id: index.toString(16).padStart(64, '0'),
  }))
  const selected = researchEvidence([...funding, ...batch.evidence])
  assert.equal(selected.filter(row => row.category === 'fundraising').length, 4)
  assert.ok(selected.some(row => row.category === 'sales'))
  assert.ok(selected.some(row => row.category === 'competitor'))
  assert.ok(selected.every(row => row.status === 'primary_source'))
})

test('handoffs are primary-source proposals and comparisons retain unknowns', () => {
  for (const target of ['journal', 'hachi'] as const) {
    const [proposal, ...rest] = proposals(batch.evidence, target)
    assert.equal(rest.length, 0)
    assert.equal(proposal.id, ids[0])
    assert.equal(proposal.approval_required, true)
    assert.equal(proposal.execution_allowed, false)
  }
  assert.deepEqual(capabilityComparison(batch.evidence).vendors.map(row => row.status), ['documented', 'unknown', 'unknown'])
})

test('bearer scopes reject missing, swapped, and query-string tokens', () => {
  const journal = 'j'.repeat(32)
  const token = 'h'.repeat(32)
  const url = `https://example.org/?secret=${journal}`
  assert.equal(tokenMatches(new Request(url), journal), false)
  const request = new Request(url, { headers: { authorization: `Bearer ${token}` } })
  assert.equal(tokenMatches(request, journal), false)
  assert.equal(tokenMatches(request, token), true)
  assert.equal(tokenMatches(request, undefined), false)
})

test('workspace report route uses the authenticated session and exposes only reads', async () => {
  const route = await readFile(new URL('../../app/api/intelligence/workspace/[id]/route.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(route, /export async function (POST|PUT|PATCH|DELETE)/)
  assert.match(route, /requireAgentSession\(request\)[\s\S]*isAgentSession\(session\)[\s\S]*workspaceIntelligence\(id, String\(session\.telegramId\), profile\)/)
  assert.match(route, /from '@\/lib\/workspaces\/access'/)
})

test('SQL finalization is atomic, profile-scoped, revocable and service-only', async () => {
  const db = new PGlite()
  const a = 'aaaaaaaa-0000-0000-0000-000000000000'
  const b = 'bbbbbbbb-0000-0000-0000-000000000000'
  const day = '2026-12-05'
  const read = async (workspace: string, user: string, profile: string) =>
    (await db.query<{ result: { report: { evidence: { id: string }[]; recommendations: unknown[] } } | null }>(
      'select public.intelligence_read($1, $2, $3) as result', [workspace, user, profile])).rows[0].result
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table public.agent_artifacts (id uuid primary key);`)
    for (const name of ['20261023100000_secondbrain_workspaces.sql', '20261205054926_8mynd_intelligence.sql',
      '20261205065527_8mynd_intelligence_analysis_retry.sql']) {
      await db.exec(await readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'))
    }
    await db.exec('set role service_role')
    await db.query("insert into public.workspaces (id,name,created_by) values ($1,'Workspace A','1'),($2,'Workspace B','9')", [a, b])
    await db.query("insert into public.workspace_members (workspace_id,telegram_id,role) values ($1,'1','owner'),($1,'9007199254740993','member'),($2,'9','owner')", [a, b])
    await db.query("insert into public.intelligence_profiles values ($1,'product'),($1,'growth'),($2,'growth')", [a, b])
    await db.query("insert into public.intelligence_profile_members values ($1,'product','9007199254740993')", [a])
    await db.query("insert into public.intelligence_runs(day,batch,status) values ($1,$2,'running')", [day, JSON.stringify(batch)])
    const complete = (status: string) => db.query<{ done: boolean }>('select public.intelligence_complete($1,$2,$3) as done', [day, status, status === 'ready' ? JSON.stringify(analysis) : null])
    assert.equal((await complete('evidence_only')).rows[0].done, true)
    const claimRetry = () => db.query("update public.intelligence_runs set status='running', analysis_retry_at=now() where day=$1 and status='evidence_only' and analysis_retry_at is null returning day", [day])
    assert.equal((await claimRetry()).rows.length, 1)
    assert.equal((await claimRetry()).rows.length, 0)
    assert.equal((await complete('ready')).rows[0].done, true)
    assert.equal((await complete('evidence_only')).rows[0].done, false)
    assert.deepEqual((await read(a, '1', 'product'))?.report.evidence.map(row => row.id), [ids[0], ids[2]])
    assert.deepEqual((await read(a, '1', 'growth'))?.report.recommendations, [rec([ids[1]])])
    assert.deepEqual((await read(a, '9007199254740993', 'product'))?.report.recommendations, [rec([ids[0]])])
    assert.equal(await read(a, '9007199254740992', 'product'), null)
    assert.equal(await read(a, '9007199254740993', 'growth'), null)
    assert.equal(await read(b, '1', 'growth'), null)
    assert.equal(await read(a, '9', 'product'), null)
    await db.query("delete from public.workspace_members where workspace_id = $1 and telegram_id = '9007199254740993'", [a])
    assert.equal(await read(a, '9007199254740993', 'product'), null)
    await db.exec('reset role; set role authenticated')
    await assert.rejects(() => db.query('select * from public.intelligence_runs'), /permission denied/)
    await assert.rejects(() => read(a, '1', 'growth'), /permission denied/)
    await db.exec('reset role; set role anon')
    await assert.rejects(() => db.query('select * from public.intelligence_reports'), /permission denied/)
  } finally {
    await db.close()
  }
})
