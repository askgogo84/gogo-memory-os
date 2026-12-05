import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import type { CrmReceipt, CrmSnapshot } from '../lib/workspace-crm/contracts'

const a = 'aaaaaaaa-0000-0000-0000-000000000000'
const b = 'bbbbbbbb-0000-0000-0000-000000000000'
const agent = '9007199254740993'
const admin = '2'
const sample = 'sample-current'
const expired = 'sample-expired'

test('workspace CRM synthetic lifecycle, policy, revision, audit and isolation', async () => {
  const db = new PGlite()
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table public.agent_artifacts (id uuid primary key);`)
    for (const name of ['20261023100000_secondbrain_workspaces.sql', '20261205120000_workspace_crm_pilot.sql']) {
      await db.exec(await readFile(new URL('../supabase/migrations/' + name, import.meta.url), 'utf8'))
    }
    await db.query("insert into public.workspaces (id,name,created_by) values ($1,'A','2'),($2,'B','3')", [a, b])
    await db.query(`insert into public.workspace_members (workspace_id,telegram_id,role)
      values ($1,$3,'member'),($1,'2','owner'),($1,'4','viewer'),($1,'5','admin'),($2,'3','owner')`, [a, b, agent])
    await db.exec('set role service_role')
    const read = async (workspace = a, actor = agent) => (await db.query<{ value: CrmSnapshot | null }>(
      'select public.workspace_crm_read($1,$2) as value', [workspace, actor],
    )).rows[0].value
    const run = async (command: string, actor = agent, id = sample, workspace = a, revision?: number) => {
      const currentRevision = revision ?? (await read(workspace, admin))?.cases.find(row => row.id === id)?.revision ?? 0
      return (await db.query<{ value: CrmReceipt | { error: string } }>(
        'select public.workspace_crm_command($1,$2,$3,$4,$5) as value', [workspace, actor, id, command, currentRevision],
      )).rows[0].value
    }
    const accepted = async (...args: Parameters<typeof run>) => {
      const result = await run(...args)
      assert.ok('receipt' in result, JSON.stringify(result))
      assert.equal(result.mode, 'synthetic')
      assert.match(result.receipt, /^\d+$/)
      return result.receipt
    }

    assert.equal(await read(), null)
    assert.deepEqual(await run('seed', agent, ''), { error: 'forbidden' })
    await accepted('seed', admin, '')
    assert.deepEqual(await run('seed', admin, ''), { error: 'already_seeded' })
    await accepted('seed', '3', '', b)
    assert.equal(await read(b), null)
    assert.equal(await read(a, '9007199254740992'), null)
    assert.deepEqual(await run('review', agent, sample, b), { error: 'forbidden' })
    assert.deepEqual(await run('review', '4'), { error: 'forbidden' })
    assert.equal((await read(a, '4'))?.cases.length, 2)
    assert.deepEqual(await run('propose_text'), { error: 'policy_denied' })
    await accepted('review')
    await accepted('opt_in')
    await accepted('propose_text')
    assert.deepEqual(await run('approve', agent), { error: 'forbidden' })
    const pending = (await read())?.cases.find(row => row.id === sample)
    assert.ok(pending)
    assert.equal(pending.reply_body, 'The fictional training exercise is at 10:00.')
    assert.equal(pending.requested_by_you, true)
    assert.ok(!('requested_by' in pending))
    assert.deepEqual(await run('approve', admin, sample, a, pending.revision - 1), { error: 'stale_case' })
    assert.deepEqual(await run('simulate_send'), { error: 'policy_denied' })
    await accepted('approve', admin)
    await accepted('escalate')
    assert.deepEqual(await run('simulate_send'), { error: 'policy_denied' })
    assert.deepEqual(await run('resolve_escalation'), { error: 'forbidden' })
    await accepted('resolve_escalation', admin)
    await accepted('propose_text')
    await accepted('approve', '5')
    await db.query("delete from public.workspace_members where workspace_id = $1 and telegram_id = '5'", [a])
    assert.deepEqual(await run('simulate_send'), { error: 'policy_denied' })
    await accepted('reject', admin)
    await accepted('propose_text')
    await accepted('approve', admin)
    await accepted('opt_out')
    assert.deepEqual(await run('simulate_send'), { error: 'policy_denied' })
    await accepted('opt_in')
    await accepted('propose_text')
    await accepted('approve', admin)
    const revision = (await read())?.cases.find(row => row.id === sample)?.revision
    assert.ok(revision)
    const results = await Promise.all([
      run('simulate_send', agent, sample, a, revision),
      run('simulate_send', agent, sample, a, revision),
    ])
    assert.equal(results.filter(result => 'receipt' in result).length, 1)
    assert.ok(results.some(result => 'error' in result && result.error === 'stale_case'))
    assert.deepEqual(await run('simulate_read'), { error: 'invalid_transition' })
    await accepted('simulate_delivered')
    const receipt = await accepted('simulate_read')
    const events = await db.query<{ action: string; metadata_json: { mode: string } }>(
      'select action,metadata_json from public.workspace_audit_log where workspace_id = $1 and id = $2', [a, receipt])
    assert.deepEqual(events.rows.map(row => [row.action, row.metadata_json.mode]), [['crm.synthetic.simulate_read', 'synthetic']])

    await accepted('review', agent, expired)
    await accepted('opt_in', agent, expired)
    assert.deepEqual(await run('propose_text', agent, expired), { error: 'policy_denied' })
    await accepted('propose_template', agent, expired)
    await accepted('approve', admin, expired)
    await db.exec('reset role')
    await db.query("update public.workspace_crm_cases set requested_at = now() - interval '31 minutes' where workspace_id = $1 and id = $2", [a, expired])
    await db.exec('set role service_role')
    assert.deepEqual(await run('simulate_send', agent, expired), { error: 'policy_denied' })
    await accepted('reject', admin, expired)
    await accepted('propose_template', agent, expired)
    await accepted('approve', admin, expired)
    await accepted('simulate_send', agent, expired)
    assert.equal((await read(b, '3'))?.cases.find(row => row.id === expired)?.delivery, 'none')

    await db.query('delete from public.workspace_members where workspace_id = $1 and telegram_id = $2', [a, agent])
    assert.equal(await read(), null)
    await db.exec('reset role')
    await db.query("update public.workspace_crm_pilots set expires_at = now() - interval '1 second' where workspace_id = $1", [a])
    assert.equal(await read(a, admin), null)
    assert.deepEqual(await run('review', admin), { error: 'not_found' })
    for (const role of ['anon', 'authenticated']) {
      await db.exec('set role ' + role)
      await assert.rejects(read, /permission denied/)
      await assert.rejects(() => db.query('select * from public.workspace_crm_cases'), /permission denied/)
      await db.exec('reset role')
    }
    await db.exec('set role service_role')
    await assert.rejects(() => db.query('select * from public.workspace_crm_cases'), /permission denied/)
  } finally {
    await db.close()
  }
})
