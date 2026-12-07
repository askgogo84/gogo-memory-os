// Seam from a comparison result to Same Brain / Hachi and CreditIQ (7 Dec). Pure: no route, adapter, database,
// provider call, flag or checkout. It does not add a second approval system or a second rewards engine:
//   • the selection is bound with main's existing exact-approval contract (lib/agent/approval-binding.ts), so the
//     same hash that an approval row stores decides whether a later quote is still the one that was approved;
//   • the shape handed to Hachi is the proposal shape lib/intelligence/contracts.ts already uses
//     (proposal_only, approval required, execution not allowed);
//   • CreditIQ advice is carried beside the selection and is never part of the payable or of the approval hash.
// Nothing here can make a purchase or booking executable. A later reviewed dispatch must re-read the merchant,
// call assertSelectionCurrent with the stored approval, claim the dispatch once, and read the result back.
import {buildApprovalBinding, assertApprovalBinding} from '@/lib/agent/approval-binding'
import {PROVIDER_SERVICES, type Mode, type Provider, type Quote, type Service} from './parallel-quote-core'

export const COMMERCE_SELECTION_POLICY = 'commerce-quote-selection-v1'
const token = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 256 && x.trim() === x
const paise = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 1
const time = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
const reject = (reason: string): never => { throw new Error(reason) }

export type ComparisonForSelection = Readonly<{mode: Mode; ranked: readonly Quote[]}>
export type QuoteSelection = Readonly<{
  owner: string; runId: string; service: Service; provider: Provider; mode: Mode;
  equivalenceKey: string; evidenceId: string; payablePaise: number; currency: 'INR';
  observedAt: number; expiresAt: number;
}>

/** What the approval hash covers: who, which run, which exact thing, from whom, at what total, on which evidence. */
function approvalInput(s: QuoteSelection) {
  return {
    missionId: s.runId, stepId: 'commerce_quote_selection', capability: 'commerce', actionType: 'select_quote',
    target: s.provider, amount: s.payablePaise, objectRef: s.equivalenceKey, objectVersion: s.evidenceId,
    payload: {owner: s.owner, service: s.service, mode: s.mode, currency: s.currency, expiresAt: s.expiresAt},
    policyVersion: COMMERCE_SELECTION_POLICY,
  }
}

/**
 * The person picked one provider from a comparison. Only a quote that the comparison itself returned as fresh and
 * comparable can be selected; the provider must be named by the person, never defaulted to the cheapest.
 */
export function selectQuote(input: {comparison: ComparisonForSelection; provider: Provider; owner: string; runId: string; now?: number}): QuoteSelection {
  const now = input.now ?? Date.now()
  if (!time(now) || !token(input.owner) || !token(input.runId) || !Object.hasOwn(PROVIDER_SERVICES, input.provider) ||
      !input.comparison || !['live', 'fixture'].includes(input.comparison.mode) || !Array.isArray(input.comparison.ranked)) return reject('invalid_quote_selection')
  const matches = input.comparison.ranked.filter(q => q.provider === input.provider)
  if (matches.length !== 1) return reject('quote_not_in_comparison')
  const q = matches[0]
  if (q.owner !== input.owner || q.runId !== input.runId || q.mode !== input.comparison.mode || q.service !== PROVIDER_SERVICES[q.provider] ||
      q.currency !== 'INR' || q.available !== true || q.totalIncludesAllMandatoryFees !== true || !paise(q.payablePaise) ||
      !token(q.equivalenceKey) || !token(q.evidenceId) || !time(q.observedAt) || !time(q.expiresAt) || q.observedAt > now) return reject('quote_not_selectable')
  if (q.expiresAt <= now) return reject('quote_expired')
  return Object.freeze({owner: q.owner, runId: q.runId, service: q.service, provider: q.provider, mode: q.mode,
    equivalenceKey: q.equivalenceKey, evidenceId: q.evidenceId, payablePaise: q.payablePaise, currency: 'INR',
    observedAt: q.observedAt, expiresAt: q.expiresAt})
}

export type SelectionProposal = Readonly<{
  kind: 'commerce_quote_selection'; status: 'proposal_only'; approval_required: true; execution_allowed: false;
  selection: QuoteSelection; expires_at: string;
  // Same three fields the existing approval ledger stores for every exact approval.
  action_hash: string; policy_version: string; action_snapshot_json: Record<string, unknown>;
  advisory: CreditIqAdvisory;
}>

/**
 * The proposal Same Brain shows and Hachi receives. It is never executable: fixture or live, this slice has no
 * dispatch. The approval binding is produced so a later reviewed dispatch can prove the approved thing is unchanged.
 */
export function selectionProposal(selection: QuoteSelection, advisory: CreditIqAdvisory = NO_ADVISORY): SelectionProposal {
  const binding = buildApprovalBinding(approvalInput(selection))
  return Object.freeze({kind: 'commerce_quote_selection', status: 'proposal_only', approval_required: true, execution_allowed: false,
    selection, expires_at: new Date(selection.expiresAt).toISOString(), ...binding, advisory: advisoryFor(selection, advisory)})
}

/**
 * Reapproval rule. `current` is a selection rebuilt from a fresh comparison just before any future dispatch. Any
 * change to owner, run, provider, basket or route, evidence, total, currency, mode or expiry changes the hash and
 * throws approval_action_changed; an expired selection throws quote_expired. Fixture selections never pass.
 */
export function assertSelectionCurrent(current: QuoteSelection, approval: {action_hash?: string | null; policy_version?: string | null} | null | undefined, now: number = Date.now()): true {
  if (current.mode !== 'live') return reject('fixture_selection_not_approvable')
  if (!time(now) || current.expiresAt <= now) return reject('quote_expired')
  if (approval?.policy_version !== COMMERCE_SELECTION_POLICY) return reject('approval_binding_missing')
  assertApprovalBinding(approvalInput(current), approval)
  return true
}

// ── CreditIQ advisory ───────────────────────────────────────────────────────────────────────────────────────────────
// Advice only. It is bound to the exact selection it was computed for, it never changes the payable, and it is not in
// the approval hash, so approving a purchase is never approving a reward. No issuer benefit is assumed: an estimate is
// shown only with a named source and date, and a self-reported (not bank-confirmed) card is always labelled as such.
export type CreditIqAdvisory = Readonly<
  {status: 'unavailable'; reason: 'not_linked' | 'no_cards' | 'no_reviewed_rate' | 'not_requested' | 'mismatched' | 'expired'} |
  {status: 'advisory'; owner: string; runId: string; evidenceId: string; payablePaise: number;
    cardLabel: string; bankConfirmed: boolean; estimatedRewardPaise: number; source: string; asOf: string; expiresAt: number}
>
export const NO_ADVISORY: CreditIqAdvisory = Object.freeze({status: 'unavailable', reason: 'not_requested'})

/** Keep an advisory only when it was computed for exactly this owner, run, evidence and total, and is still current. */
export function advisoryFor(selection: QuoteSelection, advisory: CreditIqAdvisory, now: number = Date.now()): CreditIqAdvisory {
  if (!advisory || advisory.status !== 'advisory') return advisory?.status === 'unavailable' ? advisory : NO_ADVISORY
  const a = advisory
  if (a.owner !== selection.owner || a.runId !== selection.runId || a.evidenceId !== selection.evidenceId || a.payablePaise !== selection.payablePaise ||
      !token(a.cardLabel) || typeof a.bankConfirmed !== 'boolean' || !time(a.estimatedRewardPaise) || a.estimatedRewardPaise > selection.payablePaise ||
      !token(a.source) || !Number.isFinite(Date.parse(a.asOf))) return Object.freeze({status: 'unavailable', reason: 'mismatched'})
  if (!time(a.expiresAt) || a.expiresAt <= now) return Object.freeze({status: 'unavailable', reason: 'expired'})
  return Object.freeze({...a})
}

const rupees = (value: number) => '₹' + (value / 100).toLocaleString('en-IN', {minimumFractionDigits: value % 100 ? 2 : 0, maximumFractionDigits: 2})
/** The two lines Same Brain may show. The payable line never includes the reward; the advice line says it is an estimate. */
export function selectionLines(proposal: SelectionProposal): {payable: string; advisory: string | null} {
  const s = proposal.selection, a = proposal.advisory
  return {
    payable: `${s.mode === 'fixture' ? 'Sample total' : 'To pay'}: ${rupees(s.payablePaise)} (all mandatory fees included)`,
    advisory: a.status !== 'advisory' ? null
      : `CreditIQ estimate, separate from what you pay: about ${rupees(a.estimatedRewardPaise)} back with ${a.cardLabel}${a.bankConfirmed ? '' : ' (self-reported card, not bank-confirmed)'}. Source: ${a.source}, as of ${a.asOf.slice(0, 10)}. Not guaranteed by the issuer.`,
  }
}
