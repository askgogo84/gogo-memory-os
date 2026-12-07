import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {parseGrantState,validCredentialVersion,validGrantOwner,validGrantProvider,validGrantRevision} from '../lib/commerce/parallel-quote-grant-contract'
import {createQuoteConsentResolver} from '../lib/commerce/parallel-quote-consent'
const owner='fixture-owner',provider='zepto' as const
const revision='11111111-1111-4111-8111-111111111111'
const rev2='22222222-2222-4222-8222-222222222222'
const grant='33333333-3333-4333-8333-333333333333'
const version='a'.repeat(64)
const now=1800000000000
const row={owner_id:owner,provider,revision,grant_id:grant,credential_version:version,expires_at:new Date(now+120000).toISOString(),active:true}
assert.equal(parseGrantState(null,owner,provider),null)
const state=parseGrantState(row,owner,provider)!
assert.equal(state.revision,revision)
assert.equal(state.grant?.purpose,'quote_read')
assert.equal(state.grant?.credentialVersion,version)
assert.equal(state.grant?.expiresAt,now+120000)
const tombstone={...row,revision:rev2,active:false,grant_id:null,credential_version:null,expires_at:null}
assert.deepEqual(parseGrantState(tombstone,owner,provider),{revision:rev2,grant:null})
for(const invalid of [{...row,owner_id:'other'},{...row,provider:'instamart'},{...row,revision:'bad'},{...row,grant_id:null},{...row,active:'true'},{...row,expires_at:'invalid'},{...row,credential_version:'token'},{...row,active:false},[],undefined]){
  assert.throws(()=>parseGrantState(invalid,owner,provider))
}
assert.equal(validGrantOwner(' '),false)
assert.equal(validGrantProvider('uber'),false)
assert.equal(validGrantRevision('bad'),false)
assert.equal(validCredentialVersion('a'.repeat(63)),false)
let raw:unknown=row
const resolve=createQuoteConsentResolver({enabled:()=>true,now:()=>now,
  readGrant:async()=>parseGrantState(raw,owner,provider)?.grant??null,
  readCredential:async()=>({owner,provider,version,active:true,expiresAt:now+180000,scope:'tools:read dev.ucp.shopping.catalog.lookup:read'})
})
const initial=await resolve(owner,provider,'grocery');assert.ok(initial)
raw=tombstone;assert.equal(await resolve(owner,provider,'grocery'),null)
raw={...row,revision:rev2};assert.notEqual((await resolve(owner,provider,'grocery'))?.grantId,initial.grantId)
raw={...row,expires_at:new Date(now).toISOString()};assert.equal(await resolve(owner,provider,'grocery'),null)
// Static SQL contract assertions only. These do not execute Postgres or prove RLS/concurrency.
const sql=readFileSync('supabase/migrations/20261207060000_commerce_quote_purpose_grants.sql','utf8')
for(const fragment of ['enable row level security','from public, anon, authenticated','primary key (owner_id,provider)','on conflict (owner_id,provider) do nothing','and revision=p_expected_revision','on conflict(owner_id,provider) do update','active=false, grant_id=null, credential_version=null, expires_at=null',"interval '24 hours'",'security invoker','to service_role'])assert.ok(sql.includes(fragment),fragment)
const store=readFileSync('lib/commerce/parallel-quote-grant-store.ts','utf8')
for(const fragment of [".eq('owner_id',owner).eq('provider',provider)",'c.version!==input.reviewedCredentialVersion','p_expected_revision:input.expectedRevision','c.expiresAt-60000','createVaultQuoteConsentResolver(readPersistedQuoteGrant)'])assert.ok(store.includes(fragment),fragment)
// 7 Dec review: the draft carries the owner-approval and staging-only warning and has a rollback (repo convention).
assert.match(sql,/DO NOT RUN WITHOUT OWNER APPROVAL\. Staging only: never apply to qenhjcooyecmatwducpu/)
const rollback=readFileSync('supabase/migrations/20261207060000_commerce_quote_purpose_grants.rollback.sql','utf8')
for(const fragment of ['drop function if exists public.commerce_quote_grant_issue(text,text,uuid,text,timestamptz)','drop function if exists public.commerce_quote_grant_revoke(text,text)','drop table if exists public.commerce_quote_purpose_grants'])assert.ok(rollback.includes(fragment),fragment)
console.log('Commerce purpose grant fixtures and SQL source checks passed (no database, vault or merchant traffic)')
