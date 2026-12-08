// 7 Dec live ("Compare iPhone 17 256GB prices"): Amazon and Flipkart pages were read but no price was reported.
// Page text below is what the two stores showed that day. Pure functions only; no network.
import assert from 'node:assert/strict'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://example.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'ci-placeholder-service-role-key'
const {comparisonQuote, comparisonWhatsAppSummary} = await import('../lib/commerce/comparison-model.ts')
const {productPagePriceEvidence} = await import('../lib/agent/secure-computer.ts')

const subject = 'iPhone 17 256GB'
const title = 'Apple iPhone 17 256 GB: 15.93 cm (6.3″) Display with Promotion, A19 Chip, Center Stage Front Camera for Smarter Group Selfies, Improved Scratch Resistance, All-Day Battery Life; Black'
const amazon: any = {provider: 'amazon', status: 'observed', sourceUrl: 'https://www.amazon.in/iPhone-17-256-Promotion-Resistance/dp/B0FQFYXCC4',
  checkedAt: '2026-12-07T07:34:00Z', evidence: `₹94,900.00 with 5 percent savings -5% ₹94,900 M.R.P.: ₹99,900.00\nSize: 256 GB\n${title}`}

// Amazon: the price line came first; the product title on a later line is the heading.
assert.deepEqual(comparisonQuote(subject, amazon), {price: '₹94,900', taxesIncluded: false})
assert.equal(comparisonQuote(subject, {...amazon, evidence: amazon.evidence.replace('iPhone 17 256 GB:', 'iPhone 17 Pro 256 GB:')}), null, 'a Pro page is never the standard model')
assert.equal(comparisonQuote(subject, {...amazon, evidence: amazon.evidence.replace('iPhone 17 256 GB:', 'iPhone 17 512 GB:')}), null, 'another storage size is never quoted')
assert.equal(comparisonQuote(subject, {...amazon, evidence: '₹94,900.00 with 5 percent savings\nSize: 256 GB'}), null, 'no line names the product: no quote')
// Name-first evidence is unchanged.
assert.deepEqual(comparisonQuote(subject, {provider: 'reliance', status: 'observed', sourceUrl: 'https://www.reliancedigital.in/product/apple-iphone-17-256-gb-black-mff8ru-93916', evidence: 'Apple iPhone 17 256 GB, Black ₹99,900.00\nMRP ₹99,900.00'} as any), {price: '₹99,900', taxesIncluded: false})

// Flipkart: the sale banner is not a discount amount; "+₹299 Protect Promise Fee" is a fee, never the item price.
const objective = 'Find the listed price of this product on Flipkart: "iPhone 17 256GB". This read is only about Flipkart.'
const page = 'Selected Color: Black Variant: 256 GB 512 GB ↓6% 1,24,900 ₹1,17,100 Apple iPhone 17 (Black, 256 GB) 4.6 | 52,467 Top Discount of the Sale ₹82,900 +₹299 Protect Promise Fee Buy at ₹78,900 Apply offers for maximum savings ₹78,900 Lowest price for you OR ₹28,420 x 3m Pay ₹85,260'
const ev = productPagePriceEvidence(objective, 'Apple iPhone 17 (Black, 256 GB)', page)
assert.deepEqual(ev, ['Apple iPhone 17 (Black, 256 GB)', '₹82,900 +₹299 Protect Promise Fee'])
// 7 Dec, after the first fix went live: a bare "₹82,900" was refused as a page quote (under 12 characters, and the
// heading equals the tab title). The evidence must pass the same check the browser read applies.
const {verifiedBrowserAnswer} = await import('../lib/agent/browser-evidence.ts')
assert.ok(verifiedBrowserAnswer({complete: true, evidence: ev}, page, 'Apple iPhone 17 (Black, 256 GB)'), 'evidence is accepted as exact page text')
const flipkart: any = {provider: 'flipkart', status: 'observed', sourceUrl: 'https://www.flipkart.com/apple-iphone-17/p/itm6eb39da622cdd', checkedAt: '2026-12-07T07:34:00Z', evidence: ev!.join('\n')}
assert.deepEqual(comparisonQuote(subject, flipkart), {price: '₹82,900', fee: '₹299 Protect Promise Fee', taxesIncluded: false})
// A fee alone is never taken as the price.
assert.equal(productPagePriceEvidence(objective, 'Apple iPhone 17 (Black, 256 GB)', 'Apple iPhone 17 (Black, 256 GB) 4.6 +₹299 Protect Promise Fee'), null)
// A real discount amount is still skipped.
assert.deepEqual(productPagePriceEvidence(objective, 'Apple iPhone 17 (Black, 256 GB)', 'Apple iPhone 17 (Black, 256 GB) Discount ₹4,000 ₹82,900 in stock'), ['Apple iPhone 17 (Black, 256 GB)', '₹82,900 in stock'])

// The phone summary names the product, not the price line, and picks the lowest.
const text = comparisonWhatsAppSummary({id: 'x', status: 'completed', title: subject, source: 'whatsapp', updated_at: '2026-12-07T07:36:00Z',
  metadata_json: {request: 'Compare iPhone 17 256GB prices', subject, providers: [amazon, flipkart]}} as any)
assert.match(text, /Amazon India\*: ₹94,900/)
assert.match(text, /Apple iPhone 17 256 GB: 15\.93 cm/)
assert.match(text, /Flipkart\*: ₹82,900 \+ ₹299 Protect Promise Fee/)
assert.doesNotMatch(text, /couldn’t pick out one price/)
console.log('verify-comparison-price-first-dec07: ok')

// 7 Dec live: "…on Zepto and Blinkit for 560086" stopped at Blinkit's location box. The store read now carries the
// pincode written in the request, and a read given a pincode may spend its first waves setting it.
{
  const {comparisonObjective} = await import('../lib/commerce/comparison-model.ts')
  const sc = await import('../lib/agent/secure-computer.ts')
  const {withDeliveryPincode} = await import('../lib/agent/delivery-pincode.ts')
  const saved = process.env.COMPARISON_PINCODE
  delete process.env.COMPARISON_PINCODE
  const task = (request: string): any => ({id: 'x', status: 'queued', title: 'Amul butter 500g', source: 'whatsapp', updated_at: '',
    metadata_json: {request, subject: 'Amul butter 500g', providers: []}})
  const withPin = comparisonObjective(task('Compare Amul butter 500g on Zepto and Blinkit for 560086'), 'blinkit')
  assert.match(withPin, /enter 560086, choose the first suggested location/)
  assert.match(withPin, /Do not add, remove or change cart items, order, pay or submit anything/)
  assert.doesNotMatch(comparisonObjective(task('Compare Amul butter 500g on Zepto and Blinkit'), 'blinkit'), /enter \d{6}/, 'no pincode written or saved: none invented')
  assert.doesNotMatch(comparisonObjective(task('Compare iPhone 17 on Amazon and Flipkart under 100000'), 'amazon'), /enter \d{6}/, 'a budget is not a pincode')
  process.env.COMPARISON_PINCODE = '560010'
  assert.match(comparisonObjective(task('Compare Amul butter 500g on Zepto and Blinkit'), 'blinkit'), /enter 560010/, 'saved pincode is the fallback')
  assert.match(comparisonObjective(task('Compare Amul butter 500g on Zepto and Blinkit for 560086'), 'blinkit'), /enter 560086/, 'the written pincode wins')
  if (saved === undefined) delete process.env.COMPARISON_PINCODE; else process.env.COMPARISON_PINCODE = saved
  // The generic store helper does not add a second pincode instruction to a comparison read.
  assert.equal(withDeliveryPincode(withPin, 'https://blinkit.com/s/?q=amul', {COMPARISON_PINCODE: '560010'}).pincode, null)
  assert.equal(sc.LOCATION_ENTRY_WAVES, 5)
  const {readFileSync} = await import('node:fs')
  const src = readFileSync(new URL('../lib/agent/secure-computer.ts', import.meta.url), 'utf8')
  assert.match(src, /needsBrowserDeliveryLocation\(page\)&&!\(pincodeGiven&&wave<LOCATION_ENTRY_WAVES\)/, 'the location pause is skipped only while a given pincode is being entered')
  assert.match(src, /if\(finalProviderBlock\)return[\s\S]{0,400}if\(params\.mode==='read'&&needsBrowserDeliveryLocation\(page\)\)\{/, 'a location box still open at the end always pauses')
  console.log('verify-comparison-price-first-dec07: pincode ok')
}

// 7 Dec live: Croma's page for the asked phone said "This item has been discontinued" and showed no price.
{
  const sc = await import('../lib/agent/secure-computer.ts')
  const {providerObservation, comparisonWhatsAppSummary: summary} = await import('../lib/commerce/comparison-model.ts')
  const {sanitizeBrowserReadDiagnostics} = await import('../lib/agent/browser-read-diagnostics.ts')
  const obj = 'Find the listed price of this product on Croma: "iPhone 17 256GB". This read is only about Croma.'
  const croma = 'Home Phones Apple iPhone 17 (256GB, Black) 4 (4 Ratings & 1 Review) This item has been discontinued Why not Explore this Category Brand Color Black White Internal Storage 256GB 512GB ZipCare ₹1000/month Learn more'
  assert.equal(sc.productPageUnavailable(obj, 'Buy Apple iPhone 17 (256GB, Black) Online - Croma', croma), true)
  assert.equal(sc.productPagePriceEvidence(obj, 'Buy Apple iPhone 17 (256GB, Black) Online - Croma', croma), null, 'an add-on plan price is never the phone price')
  assert.equal(sc.productPageUnavailable(obj, 'Buy Apple iPhone 17 (256GB, Black) Online - Croma', croma.replace('This item has been discontinued', '₹82,900 (Incl. all Taxes) Out of stock at your pincode')), false, 'a priced page is not "unavailable"')
  assert.equal(sc.productPageUnavailable(obj, 'Buy Apple iPhone 17 Pro (256GB, Black) Online - Croma', croma.replace('iPhone 17 (', 'iPhone 17 Pro (')), false, 'another model saying so is not this item')
  assert.equal(sc.productPageUnavailable('Read the page', 'Buy Apple iPhone 17 (256GB, Black) Online - Croma', croma), false)
  assert.deepEqual(sanitizeBrowserReadDiagnostics([{phase: 'assessment', reason: 'item_unavailable'}]), [{phase: 'assessment', reason: 'item_unavailable'}])
  const row = providerObservation('croma', {id: 'r1', status: 'failed', error: 'browser_objective_unverified', updated_at: '2026-12-07T07:36:00Z'},
    {status: 'failed', output_json: {diagnostics: [{phase: 'assessment', reason: 'item_unavailable'}]}}, 'iPhone 17 256GB')
  assert.equal(row.status, 'blocked', 'the store answered; no retry')
  assert.match(String(row.reason), /discontinued or out of stock/)
  const plain = providerObservation('croma', {id: 'r1', status: 'failed', error: 'browser_objective_unverified', updated_at: ''}, {status: 'failed', output_json: {}}, 'iPhone 17 256GB')
  assert.equal(plain.status, 'failed')
  const text = summary({id: 'x', status: 'paused', title: 'iPhone 17 256GB', source: 'whatsapp', updated_at: '', metadata_json: {request: 'Compare iPhone 17 256GB prices', subject: 'iPhone 17 256GB', providers: [row]}} as any)
  assert.match(text, /Croma\*: the store lists this item as discontinued or out of stock/)
  console.log('verify-comparison-price-first-dec07: unavailable ok')
}

// 8 Dec: Blinkit pages may reach the one parent-company host that was aborted in every stuck location run; nothing else new.
{
  const {browserPageAllowlist} = await import('../lib/agent/browser-page-network')
  const blinkit = Object.keys(browserPageAllowlist('https://blinkit.com/s/?q=amul%20butter'))
  assert.ok(blinkit.includes('www.zomato.com'))
  assert.ok(!blinkit.includes('cdn.grofers.com') && !blinkit.some(h => /googletagmanager/.test(h)))
  assert.ok(!Object.keys(browserPageAllowlist('https://www.zepto.com/search?query=amul')).includes('www.zomato.com'), 'only on Blinkit pages')
  console.log('verify-comparison-price-first-dec07: blinkit hosts ok')
}
