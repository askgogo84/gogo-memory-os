import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'

process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const { supabaseAdmin } = await import('../lib/supabase-admin')
const { handleDatedPreference, forgetDatedPreferences } = await import('../lib/agent/dated-preferences')
const pg = new PGlite()
const owner = '9007199254740993'
const other = '9007199254740992'
try {
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table public.users(id uuid primary key default gen_random_uuid(), telegram_id bigint, access_status text);
    create unique index idx_users_telegram_id on public.users(telegram_id);
    create table public.user_consent_settings(telegram_id bigint primary key, memory_enabled boolean);
    insert into public.users(telegram_id,access_status) values (${owner},'active'),(${other},'active');
  `)
  await pg.exec(readFileSync('supabase/migrations/20261201150000_dated_personal_preferences.sql', 'utf8'))
  supabaseAdmin.rpc = (async (name: string, args: Record<string, unknown>) => {
    assert.equal(name, 'gogo_dated_preference')
    const { rows } = await pg.query<{ data: unknown }>(
      'select public.gogo_dated_preference($1::bigint,$2::text,$3::text,$4::date,$5::text,$6::text) as data',
      [args.p_owner, args.p_action, args.p_subject, args.p_on, args.p_value, args.p_source],
    )
    return { data: rows[0].data, error: null }
  }) as unknown as typeof supabaseAdmin.rpc
  const now = new Date('2026-12-01T02:00:00Z')
  const run = (text: string, surface: 'dashboard' | 'whatsapp' = 'dashboard', actor = owner) =>
    handleDatedPreference(actor, text, surface, 'Asia/Kolkata', now)
  assert.match(await run('remember dated preference Meeting Time effective 2026-11-08 = Mornings'), /Saved/)
  assert.match(await run('remember dated preference meeting time effective 2026-12-01 = Afternoons', 'whatsapp'), /Saved/)
  assert.match(await run('remember dated preference meeting time effective 2026-12-01 = Evenings'), /different version/)
  assert.match(await run('remember dated preference meeting time effective 2026-12-01 = Afternoons'), /Saved/)
  assert.match(await run('show dated preference meeting time as of last month', 'whatsapp'), /2026-11-30.*Mornings.*2026-11-08.*dashboard/)
  assert.match(await run('show dated preference meeting time as of 2026-12-01'), /Afternoons.*whatsapp/)
  assert.match(await run('show dated preference meeting time as of 2026-11-01'), /found no/)
  assert.match(await run('show dated preference meeting time as of 2026-12-01', 'dashboard', other), /found no/)
  assert.match(await run('remember dated preference meeting time effective 2026-11-31 = Evenings'), /valid effective date/)
  assert.match(await run('remember dated preference password effective 2026-11-30 = fixture'), /Vault/)
  await pg.query('insert into public.user_consent_settings values ($1,false)', [owner])
  assert.match(await run('show dated preference meeting time as of 2026-12-01'), /Memory is off/)
  assert.equal(await forgetDatedPreferences(owner), 2)
  assert.equal((await pg.query('select * from public.dated_personal_preferences')).rows.length, 0)
  for (const role of ['anon', 'authenticated']) {
    const access = await pg.query<{ readable: boolean; executable: boolean }>(
      "select has_table_privilege($1,'public.dated_personal_preferences','SELECT') readable, has_function_privilege($1,'public.gogo_dated_preference(bigint,text,text,date,text,text)','EXECUTE') executable", [role])
    assert.deepEqual(access.rows[0], { readable: false, executable: false })
  }
} finally {
  await pg.close()
}
console.log('Dated preference migration and owner-scoped command fixtures passed')
