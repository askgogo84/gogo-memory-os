// Comparison result → Hachi-style proposal + exact approval binding + CreditIQ advisory (7 Dec). Fixtures only:
// no route, database, provider, vault or merchant traffic.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {compareQuotes, type Adapter, type Consent, type Mode, type Provider, type Quote, type Scope} from '../lib/commerce/parallel-quote-core'
import {selectQuote, selectionProposal, assertSelectionCurrent, advisoryFor, selectionLines, COMMERCE_SELECTION_POLICY, NO_ADVISORY, type CreditIqAdvisory} from '../lib/commerce/parallel-quote-selection'
import {assertApprovalBinding} from '../lib/agent/approval-binding'

const now = 1_800_000_000_000
const scope: Scope = {owner: 'fixture-owner', runId: 'fixture-run', service: 'mobility', equivalenceKey: 'fixture-route-class'}
const raw = (p: Provider, price: number, mode: Mode) => ({...scope, provider: p, mode, evidenceId: 'evidence-' + p, currency: 'INR', observedAt: now, expiresAt: now + 60_000, available: true, totalIncludesAllMandatoryFees: true, payablePaise: price, etaMinutes: 4})
const run = (mode: Mode, prices: Partial<Record<Provider, number>>) => compareQuotes({scope, providers: ['uber', 'ola', 'rapido'], mode, now: () => now, timeoutMs: 50,
  adapters: (Object.keys(prices) as Provider[]).map((p): Adapter => ({provider: p, mode, authorizedContract: true, read: async () => raw(p, prices[p]!, mode)})),
  consent: async (_o, p): Promise<Consent> => ({owner: scope.owner, provider: p, service: 'mobility', grantId: 'fixture-grant', purpose: 'quote_read', active: true, expiresAt: now + 60_000})})

// 7 Dec review: a zero total is not a quote and can never be "lowest".
const zero = await run('fixture', {uber: 0, ola: 80000, rapido: 90000})
assert.equal(zero.results[0].status, 'invalid_quote')
assert.equal(zero.lowestAmongQuoted?.provider, 'ola')

const live = await run('live', {uber: 84900, ola: 97500})
// The person names the provider; nothing is defaulted, and only a quote the comparison returned can be picked.
const picked = selectQuote({comparison: live, provider: 'ola', owner: scope.owner, runId: scope.runId, now})
assert.deepEqual([picked.provider, picked.payablePaise, picked.mode, picked.evidenceId], ['ola', 97500, 'live', 'evidence-ola'])
assert.ok(Object.isFrozen(picked))
assert.throws(() => selectQuote({comparison: live, provider: 'rapido', owner: scope.owner, runId: scope.runId, now}), /quote_not_in_comparison/)
assert.throws(() => selectQuote({comparison: live, provider: 'ola', owner: 'other-owner', runId: scope.runId, now}), /quote_not_selectable/)
assert.throws(() => selectQuote({comparison: live, provider: 'ola', owner: scope.owner, runId: 'other-run', now}), /quote_not_selectable/)
assert.throws(() => selectQuote({comparison: live, provider: 'ola', owner: scope.owner, runId: scope.runId, now: now + 60_000}), /quote_expired/)
assert.throws(() => selectQuote({comparison: {mode: 'live', ranked: [...live.ranked, live.ranked[0]]}, provider: live.ranked[0].provider, owner: scope.owner, runId: scope.runId, now}), /quote_not_in_comparison/, 'a duplicated provider is ambiguous')
assert.throws(() => selectQuote({comparison: {mode: 'fixture', ranked: live.ranked}, provider: 'ola', owner: scope.owner, runId: scope.runId, now}), /quote_not_selectable/, 'live and fixture never mix')
assert.throws(() => selectQuote({comparison: {mode: 'live', ranked: [{...live.ranked[0], totalIncludesAllMandatoryFees: false} as unknown as Quote]}, provider: live.ranked[0].provider, owner: scope.owner, runId: scope.runId, now}), /quote_not_selectable/)

// The proposal is Hachi's existing proposal shape and is never executable.
const proposal = selectionProposal(picked)
assert.deepEqual([proposal.kind, proposal.status, proposal.approval_required, proposal.execution_allowed], ['commerce_quote_selection', 'proposal_only', true, false])
assert.equal(proposal.policy_version, COMMERCE_SELECTION_POLICY)
assert.match(proposal.action_hash, /^[0-9a-f]{64}$/)
assert.equal(proposal.action_snapshot_json.amount, 97500)
assert.equal(proposal.action_snapshot_json.target, 'ola')
assert.deepEqual(proposal.advisory, NO_ADVISORY)
// It is main's own approval contract, not a second one: the stock assert accepts exactly this binding.
const approval = {action_hash: proposal.action_hash, policy_version: proposal.policy_version}
assert.equal(assertSelectionCurrent(picked, approval, now), true)

// Reapproval on any material change.
const repriced = selectQuote({comparison: await run('live', {uber: 84900, ola: 99900}), provider: 'ola', owner: scope.owner, runId: scope.runId, now})
assert.throws(() => assertSelectionCurrent(repriced, approval, now), /approval_action_changed/, 'price changed')
for (const [field, value] of [['evidenceId', 'evidence-other'], ['equivalenceKey', 'other-route'], ['provider', 'uber'], ['owner', 'other-owner'], ['runId', 'other-run'], ['expiresAt', now + 61_000]] as const)
  assert.throws(() => assertSelectionCurrent({...picked, [field]: value}, approval, now), /approval_action_changed/, field)
assert.throws(() => assertSelectionCurrent(picked, approval, now + 60_000), /quote_expired/)
assert.throws(() => assertSelectionCurrent(picked, null, now), /approval_binding_missing/)
assert.throws(() => assertSelectionCurrent(picked, {action_hash: proposal.action_hash, policy_version: 'brain-v1.1'}, now), /approval_binding_missing/, 'an approval made under another policy is not a commerce approval')
// A fixture selection can be proposed for display but never approved for anything.
const sample = selectQuote({comparison: await run('fixture', {uber: 84900, ola: 97500}), provider: 'uber', owner: scope.owner, runId: scope.runId, now})
const sampleProposal = selectionProposal(sample)
assert.equal(sampleProposal.execution_allowed, false)
assert.notEqual(sampleProposal.action_hash, selectionProposal({...sample, mode: 'live'}).action_hash, 'mode is inside the hash')
assert.throws(() => assertSelectionCurrent(sample, {action_hash: sampleProposal.action_hash, policy_version: sampleProposal.policy_version}, now), /fixture_selection_not_approvable/)

// CreditIQ: advice beside the price, never in it, never in the approval.
const advice: CreditIqAdvisory = {status: 'advisory', owner: scope.owner, runId: scope.runId, evidenceId: 'evidence-ola', payablePaise: 97500,
  cardLabel: 'HDFC Regalia ••4321', bankConfirmed: false, estimatedRewardPaise: 1950, source: 'CreditIQ catalogue', asOf: '2026-12-01T00:00:00Z', expiresAt: now + 60_000}
const withAdvice = selectionProposal(picked, advisoryFor(picked, advice, now))
assert.equal(withAdvice.action_hash, proposal.action_hash, 'the advisory is not part of what is approved')
assert.equal(withAdvice.selection.payablePaise, 97500, 'the payable is untouched')
const lines = selectionLines({...withAdvice, advisory: advisoryFor(picked, advice, now)})
assert.equal(lines.payable, 'To pay: ₹975 (all mandatory fees included)')
assert.match(lines.advisory!, /^CreditIQ estimate, separate from what you pay: about ₹19\.50 back with HDFC Regalia ••4321 \(self-reported card, not bank-confirmed\)\. Source: CreditIQ catalogue, as of 2026-12-01\. Not guaranteed by the issuer\.$/)
assert.equal(selectionLines(sampleProposal).payable, 'Sample total: ₹849 (all mandatory fees included)')
assert.equal(selectionLines(proposal).advisory, null)
for (const [patch, reason] of [[{payablePaise: 99900}, 'mismatched'], [{evidenceId: 'evidence-uber'}, 'mismatched'], [{owner: 'other-owner'}, 'mismatched'], [{estimatedRewardPaise: 97501}, 'mismatched'], [{source: ''}, 'mismatched'], [{asOf: 'soon'}, 'mismatched'], [{expiresAt: now}, 'expired']] as const)
  assert.deepEqual(advisoryFor(picked, {...advice, ...patch} as CreditIqAdvisory, now), {status: 'unavailable', reason}, JSON.stringify(patch))
assert.deepEqual(advisoryFor(picked, {status: 'unavailable', reason: 'not_linked'}, now), {status: 'unavailable', reason: 'not_linked'})

// 7 Dec review: Instamart is withheld from live comparisons by the existing Swiggy policy, and is never read.
{
  const grocery: Scope = {owner: 'fixture-owner', runId: 'fixture-run', service: 'grocery', equivalenceKey: 'fixture-basket'}
  let reads = 0
  const g = (p: Provider, price: number, mode: Mode): Adapter => ({provider: p, mode, authorizedContract: true, read: async () => { if (p === 'instamart') reads++; return {...grocery, provider: p, mode, evidenceId: 'evidence-' + p, currency: 'INR', observedAt: now, expiresAt: now + 60_000, available: true, totalIncludesAllMandatoryFees: true, payablePaise: price, etaMinutes: 10} }})
  const consent = async (_o: string, p: Provider): Promise<Consent> => ({owner: grocery.owner, provider: p, service: 'grocery', grantId: 'fixture-grant', purpose: 'quote_read', active: true, expiresAt: now + 60_000})
  const before = process.env.COMMERCE_SWIGGY_COMPARISON_APPROVED
  delete process.env.COMMERCE_SWIGGY_COMPARISON_APPROVED
  const held = await compareQuotes({scope: grocery, providers: ['zepto', 'instamart'], mode: 'live', now: () => now, timeoutMs: 50, consent, adapters: [g('zepto', 33900, 'live'), g('instamart', 30000, 'live')]})
  assert.deepEqual(held.results.map(r => r.status), ['quoted', 'contract_unverified'])
  assert.equal(reads, 0, 'a withheld provider is not read')
  assert.equal(held.lowestAmongQuoted, null, 'one quote is not a comparison')
  const sampleRun = await compareQuotes({scope: grocery, providers: ['zepto', 'instamart'], mode: 'fixture', now: () => now, timeoutMs: 50, consent, adapters: [g('zepto', 33900, 'fixture'), g('instamart', 30000, 'fixture')]})
  assert.deepEqual(sampleRun.results.map(r => r.status), ['quoted', 'quoted'], 'offline samples are unaffected')
  if (before !== undefined) process.env.COMMERCE_SWIGGY_COMPARISON_APPROVED = before
}

// Boundaries: pure module, no second approval or rewards engine, nothing from unmerged drafts.
const src = readFileSync('lib/commerce/parallel-quote-selection.ts', 'utf8')
assert.match(src, /from '@\/lib\/agent\/approval-binding'/)
assert.doesNotMatch(src, /supabase|fetch\(|process\.env|createHash|createHmac|connection-store|mcp'|native-checkout|purchase-|creditiq-rewards|governed-/)
assert.equal(typeof assertApprovalBinding, 'function')
console.log('Quote selection fixtures passed: proposal only, exact approval binding, reapproval on change, CreditIQ advice separate (no merchant traffic)')
