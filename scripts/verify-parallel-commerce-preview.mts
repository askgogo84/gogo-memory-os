import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {commercePreviewEnabled,parsePreviewScenario,runCommercePreview} from '../lib/commerce/parallel-quote-preview'
const env={VERCEL_ENV:'preview',COMMERCE_COMPARE_FIXTURE_PREVIEW:'on',COMMERCE_COMPARE_FIXTURE_OWNERS:'123, 456'}
assert.equal(commercePreviewEnabled(env,'123'),true)
assert.equal(commercePreviewEnabled(env,'456'),true)
for(const owner of ['12','1234','*','',undefined])assert.equal(commercePreviewEnabled(env,owner),false)
for(const deployment of ['production','development',undefined])assert.equal(commercePreviewEnabled({...env,VERCEL_ENV:deployment},'123'),false)
for(const flag of ['off','true',undefined])assert.equal(commercePreviewEnabled({...env,COMMERCE_COMPARE_FIXTURE_PREVIEW:flag},'123'),false)
assert.equal(commercePreviewEnabled({...env,COMMERCE_COMPARE_FIXTURE_OWNERS:'*'},'123'),false)
for(const raw of ['live','checkout','__proto__',['mobility'],null])assert.equal(parsePreviewScenario(raw),null)
await assert.rejects(runCommercePreview(env,'999','mobility'),/preview_not_available/)
await assert.rejects(runCommercePreview({...env,VERCEL_ENV:'production'},'123','mobility'),/preview_not_available/)
const originalFetch=globalThis.fetch
globalThis.fetch=async()=>{throw new Error('unexpected network request')}
try {
  const mobility=await runCommercePreview(env,'123','mobility')
  assert.equal(mobility.mode,'fixture');assert.equal(mobility.coverage,'complete');assert.equal(mobility.lowest,'uber')
  assert.equal(mobility.rows[0].payablePaise,84900)
  const grocery=await runCommercePreview(env,'123','grocery')
  assert.equal(grocery.coverage,'partial');assert.equal(grocery.lowest,'zepto');assert.equal(grocery.rows[2].status,'unconfigured')
  const denied=await runCommercePreview(env,'123','consent-denied')
  assert.equal(denied.lowest,null);assert.equal(denied.rows[1].status,'consent_required')
  const mismatch=await runCommercePreview(env,'123','mismatched-basket')
  assert.equal(mismatch.rows[1].status,'invalid_quote');assert.equal(mismatch.lowest,'blinkit')
  for(const output of [mobility,grocery,denied,mismatch]) {
    assert.doesNotMatch(JSON.stringify(output),/synthetic-preview-owner|synthetic-grant|evidenceId|grantId|equivalenceKey|checkoutUrl/)
    assert.equal(output.rows.length,3)
  }
}finally{globalThis.fetch=originalFetch}
// Static route boundary regression; this is not a signed-in browser test.
const page=readFileSync('app/dashboard/(app)/commerce-preview/page.tsx','utf8')
assert.ok(page.indexOf("process.env.VERCEL_ENV!=='preview'")<page.indexOf('await getSession()'))
assert.ok(page.indexOf('await getSession()')<page.indexOf('await runCommercePreview('))
assert.match(page,/commercePreviewEnabled\(process\.env,session\.telegramId\)/)
assert.match(page,/no live prices/)
assert.doesNotMatch(page,/process\.env\.NEXT_PUBLIC_|fetch\(|checkout\(|bookRide\(/)
console.log('Commerce preview gate and offline scenarios passed (no live merchant traffic; route source checks only)')
