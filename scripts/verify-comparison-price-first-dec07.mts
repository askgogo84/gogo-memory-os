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
