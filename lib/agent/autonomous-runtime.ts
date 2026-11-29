import { runMeteredTask } from '@/lib/metering/core'
import { createHash } from 'node:crypto'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { capabilityForSpecialist, selectSpecialistRoute, type SpecialistRoute } from './specialist-registry'
import type { AgentActor } from './actor'
import { notifyRunOutcome } from './run-notify'
import { assertApprovalBinding } from './approval-binding'
import { isApprovalExpired, type ApprovalTtlRow } from './approval-ttl'
import { currentGovernedForeground, currentGovernedRun } from './governed-run-context'

export const AUTONOMOUS_RUNTIME_VERSION = 'gogo-autonomous-v1'
const DEFAULT_LEASE_MINUTES = 10
const DEFAULT_MAX_ATTEMPTS = 4
const RETRY_MINUTES = [2, 10, 30, 120]

export type RuntimeApprovalAction = { capability: string; actionType: string; target: string; payload: unknown; amount?: string | number | null; objectRef?: string | null; objectVersion?: string | number | null }

export type AutonomousPlanStep = {
  key: string
  title: string
  toolName: string
  dependsOn?: string[]
  lane?: string
  maxAttempts?: number
  requiresApproval?: boolean
  verificationRequired?: boolean
  mutation?: boolean
  approvalAction?: RuntimeApprovalAction
}

export type AutonomousPlan = {
  objective: string
  steps: AutonomousPlanStep[]
  route?: SpecialistRoute
  metadata?: Record<string, unknown>
}

export type RuntimeStepMetadata = {
  stepKey: string
  dependsOn: string[]
  lane: string
  maxAttempts: number
  attempt: number
  requiresApproval: boolean
  verificationRequired: boolean
  mutation: boolean
  idempotencyKey: string
  leaseUntil?: string | null
  retryAt?: string | null
  approvalId?: string | null
  approvalGrantedId?: string | null
  approvalAction?: RuntimeApprovalAction | null
  verifiedAt?: string | null
  lastError?: string | null
  governanceRequired?: boolean
  /** Active Focus: the step reached a point only the person can pass (sign-in, OTP, captcha, a page handed back, a payment). */
  waitingUser?: WaitingUser | null
}
export type WaitingUserReason = 'sign_in' | 'otp' | 'captcha' | 'handback' | 'payment'
export type WaitingUser = { reason: WaitingUserReason; resumeUrl: string | null; since: string; note: string | null }

export type RuntimeStepRow = {
  id: string
  run_id: string
  ordinal: number
  tool_name: string
  title: string
  status: string
  output_json?: Record<string, any> | null
  error?: string | null
  started_at?: string | null
  completed_at?: string | null
}

export type AutonomousToolResult =
  | { status: 'completed'; output?: Record<string, unknown>; verified?: boolean }
  | { status: 'waiting_approval'; approvalId: string; output?: Record<string, unknown> }
  | { status: 'retryable_failure'; error: string; output?: Record<string, unknown> }
  | { status: 'blocked'; error: string; output?: Record<string, unknown> }
  /** The step cannot continue until the person does something (sign in, enter a code, finish a page). Not a failure: no retry budget spent, no outcome_unknown, resumes exactly where it stopped. */
  | { status: 'waiting_user'; reason: WaitingUserReason; resumeUrl?: string | null; note?: string | null; output?: Record<string, unknown> }

export type AutonomousToolContext = {
  actor: AgentActor
  runId: string
  objective: string
  step: RuntimeStepRow
  runtime: RuntimeStepMetadata
  idempotencyKey: string
}

export type AutonomousToolHandler = (context: AutonomousToolContext) => Promise<AutonomousToolResult>
export type AutonomousToolRegistry = Record<string, AutonomousToolHandler>

function safe(value: unknown, max = 1200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function isoPlusMinutes(minutes: number) {
  return new Date(Date.now() + Math.max(1, minutes) * 60_000).toISOString()
}

function requiresWorkerGovernance(owner:string){
  const env:Record<string,string|undefined>=typeof process==='undefined'?{}:process.env
  return !!currentGovernedRun()||currentGovernedForeground()?.governanceRequired===true||
    env.GOGO_HACHI_ENFORCEMENT==='1'&&String(env.GOGO_HACHI_PERSONAL_OWNERS||'').split(',').some(value=>value.trim()===owner)
}

function runtimeMeta(row: RuntimeStepRow): RuntimeStepMetadata {
  const runtime = (row.output_json as any)?.runtime || {}
  return {
    stepKey: safe(runtime.stepKey || row.tool_name || row.id, 160),
    dependsOn: Array.isArray(runtime.dependsOn) ? runtime.dependsOn.map((x: unknown) => safe(x, 160)).filter(Boolean) : [],
    lane: safe(runtime.lane || 'default', 80),
    maxAttempts: Math.max(1, Math.min(10, Number(runtime.maxAttempts || DEFAULT_MAX_ATTEMPTS))),
    attempt: Math.max(0, Number(runtime.attempt || 0)),
    requiresApproval: Boolean(runtime.requiresApproval),
    verificationRequired: Boolean(runtime.verificationRequired),
    mutation: Boolean(runtime.mutation),
    ...(runtime.governanceRequired===true?{governanceRequired:true}:{}),
    idempotencyKey: safe(runtime.idempotencyKey || '', 200),
    leaseUntil: runtime.leaseUntil || null,
    retryAt: runtime.retryAt || null,
    approvalId: runtime.approvalId || null,
    approvalGrantedId: runtime.approvalGrantedId || null,
    approvalAction: runtime.approvalAction || null,
    verifiedAt: runtime.verifiedAt || null,
    lastError: runtime.lastError || null,
    waitingUser: runtime.waitingUser && typeof runtime.waitingUser === 'object' ? { reason: safe(runtime.waitingUser.reason, 20) as WaitingUserReason, resumeUrl: runtime.waitingUser.resumeUrl ? safe(runtime.waitingUser.resumeUrl, 500) : null, since: safe(runtime.waitingUser.since, 40), note: runtime.waitingUser.note ? safe(runtime.waitingUser.note, 300) : null } : null,
  }
}

function mergeRuntimeOutput(row: RuntimeStepRow, runtime: RuntimeStepMetadata, output: Record<string, unknown> = {}) {
  return { ...(row.output_json || {}), ...output, runtime }
}

function idempotencyKey(runId: string, stepKey: string) {
  return createHash('sha256').update(`${AUTONOMOUS_RUNTIME_VERSION}:${runId}:${stepKey}`).digest('hex')
}

/** Fence immutable handler inputs separately from mutable lease/checkpoint fields. */
type RuntimeRunInputs={id:string;title?:string;metadata_json?:(Record<string,unknown> & {plan_revision?:string|number})|null}
type RuntimeApprovalRecord=ApprovalTtlRow & {action_hash?:string|null;policy_version?:string|null}
function dispatchInputDigest(run:RuntimeRunInputs,row:RuntimeStepRow) {
  const definition={...row} as Record<string,unknown>
  for(const key of ['status','started_at','completed_at','error','updated_at','output_json'])delete definition[key]
  const policy={...runtimeMeta(row)} as Record<string,unknown>
  for(const key of ['attempt','leaseUntil','retryAt','approvalId','approvalGrantedId','verifiedAt','lastError','governanceRequired'])delete policy[key]
  const output={...(row.output_json||{})};delete output.runtime
  const stable=(value:unknown):unknown=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'
    ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable((value as Record<string,unknown>)[key])])):value
  return createHash('sha256').update(JSON.stringify(stable({definition,output,policy,runId:run.id,title:run.title,
    objective:run.metadata_json?.objective,inputText:run.metadata_json?.input_text,
    plan:run.metadata_json?.persistent_plan_steps,revision:run.metadata_json?.plan_revision}))).digest('hex')
}

/** Concrete adapters must stage/display this exact action; legacy/unbound grants fail closed. */
export function autonomousStepApprovalInput(run: RuntimeRunInputs, row: RuntimeStepRow, ownerId: string) {
  const meta = runtimeMeta(row), action = meta.approvalAction
  if (!action || !safe(action.capability, 120) || !safe(action.actionType, 120) || !safe(action.target, 1200) || !meta.idempotencyKey) throw new Error('autonomous_approval_action_binding_required')
  return { missionId: String(run.id), stepId: row.id, capability: action.capability, actionType: action.actionType, target: action.target,
    payload: { ownerId, objective: safe(run.metadata_json?.objective || run.title, 4000), stepKey: meta.stepKey,
      toolName: row.tool_name, title: row.title, idempotencyKey: meta.idempotencyKey, action: action.payload,
      planDefinition: run.metadata_json?.persistent_plan_steps || null, inputText: run.metadata_json?.input_text || null, actionVersion: action.objectVersion || null },
    amount: action.amount, objectRef: action.objectRef, objectVersion: run.metadata_json?.plan_revision || 1, policyVersion: 'runtime-step-v1' }
}
function assertRuntimeApproval(run: RuntimeRunInputs, row: RuntimeStepRow, ownerId: string, approval: RuntimeApprovalRecord) {
  const requested = Date.parse(String(approval?.requested_at || ''))
  if (!Number.isFinite(requested) || requested > Date.now() || isApprovalExpired(approval) || approval?.policy_version !== 'runtime-step-v1') throw new Error('autonomous_approval_required_or_expired')
  assertApprovalBinding(autonomousStepApprovalInput(run, row, ownerId), approval)
}

function validatePlan(plan: AutonomousPlan) {
  if (!safe(plan.objective, 2000)) throw new Error('autonomous_objective_required')
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) throw new Error('autonomous_plan_steps_required')
  const keys = new Set<string>()
  for (const step of plan.steps) {
    const key = safe(step.key, 160)
    if (!key || !safe(step.toolName, 180) || !safe(step.title, 240)) throw new Error('autonomous_step_invalid')
    if (keys.has(key)) throw new Error(`autonomous_duplicate_step:${key}`)
    keys.add(key)
  }
  for (const step of plan.steps) {
    for (const dep of step.dependsOn || []) if (!keys.has(dep)) throw new Error(`autonomous_missing_dependency:${step.key}:${dep}`)
  }
}

async function activity(telegramId: string, runId: string, eventType: string, message: string, metadata: Record<string, unknown> = {}) {
  const { error } = await supabaseAdmin.from('agent_activity').insert({
    telegram_id: telegramId,
    run_id: runId,
    event_type: eventType,
    message: safe(message, 900),
    metadata_json: metadata,
  })
  if (error) console.error('AUTONOMOUS_ACTIVITY_FAILED:', error.message)
}

export { capabilityForSpecialist } from './specialist-registry'

export async function createAutonomousRun(params: {
  actor: AgentActor
  source: string
  plan: AutonomousPlan
}) {
  validatePlan(params.plan)
  const telegramId = String(params.actor.legacyTelegramId)
  const governanceRequired=requiresWorkerGovernance(telegramId)
  const route = params.plan.route || selectSpecialistRoute(params.plan.objective)
  const now = new Date().toISOString()
  const { data: run, error } = await supabaseAdmin.from('agent_runs').insert({
    telegram_id: telegramId,
    type: 'autonomous',
    capability: capabilityForSpecialist(route.primary),
    status: 'running',
    title: safe(params.plan.objective, 180),
    summary: 'I’m working through this request.',
    progress: 1,
    why: `Gogo routed this outcome to ${route.primary}${route.supporting.length ? ` with ${route.supporting.join(', ')}` : ''}.`,
    source: safe(params.source, 100),
    metadata_json: {
      runtime_version: AUTONOMOUS_RUNTIME_VERSION,
      objective: safe(params.plan.objective, 4000),
      plan_revision: 1,
      state: 'executing',
      ...(params.plan.metadata || {}),
      hachi_governance_required:governanceRequired,
      route,
    },
    started_at: now,
    updated_at: now,
  }).select('id').single()
  if (error || !run?.id) throw new Error(`autonomous_run_create_failed:${error?.message || 'unknown'}`)
  const runId = String(run.id)

  const rows = params.plan.steps.map((step, index) => ({
    telegram_id: telegramId,
    run_id: runId,
    ordinal: index + 1,
    tool_name: safe(step.toolName, 180),
    title: safe(step.title, 240),
    status: 'queued',
    output_json: {
      runtime: {
        stepKey: safe(step.key, 160),
        dependsOn: (step.dependsOn || []).map((x) => safe(x, 160)).filter(Boolean),
        lane: safe(step.lane || 'default', 80),
        maxAttempts: Math.max(1, Math.min(10, Number(step.maxAttempts || DEFAULT_MAX_ATTEMPTS))),
        attempt: 0,
        requiresApproval: Boolean(step.requiresApproval),
        verificationRequired: Boolean(step.verificationRequired),
        mutation: Boolean(step.mutation),
        idempotencyKey: idempotencyKey(runId, step.key),
        leaseUntil: null,
        retryAt: null,
        approvalId: null,
        approvalAction: step.approvalAction || null,
      } satisfies RuntimeStepMetadata,
    },
  }))
  const { error: stepError } = await supabaseAdmin.from('agent_steps').insert(rows)
  if (stepError) {
    await Promise.resolve(supabaseAdmin.from('agent_runs').update({ status: 'failed', error: `step_create_failed:${stepError.message}`, completed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', runId).eq('telegram_id', telegramId)).catch(() => {})
    throw new Error(`autonomous_steps_create_failed:${stepError.message}`)
  }
  await activity(telegramId, runId, 'autonomous_plan_created', `Gogo created a ${rows.length}-step persistent plan.`, {
    runtime_version: AUTONOMOUS_RUNTIME_VERSION,
    route,
    steps: rows.map((row) => ({ ordinal: row.ordinal, tool: row.tool_name, title: row.title })),
  })
  return { runId, route }
}

export function readyAutonomousSteps(rows: RuntimeStepRow[], now = new Date()) {
  const byKey = new Map(rows.map((row) => [runtimeMeta(row).stepKey, row]))
  const runningLanes = new Set(rows.filter((row) => row.status === 'running').map((row) => runtimeMeta(row).lane))
  return rows
    .filter((row) => row.status === 'queued')
    .filter((row) => {
      const meta = runtimeMeta(row)
      if (meta.retryAt && Date.parse(meta.retryAt) > now.getTime()) return false
      if (meta.approvalId || (meta.requiresApproval && !meta.approvalGrantedId)) return false
      if (meta.waitingUser) return false
      if (runningLanes.has(meta.lane)) return false
      return meta.dependsOn.every((dep) => byKey.get(dep)?.status === 'completed')
    })
    .sort((a, b) => Number(a.ordinal) - Number(b.ordinal))
}

export async function loadAutonomousRun(runId: string, telegramId: string) {
  const [{ data: run, error: runError }, { data: steps, error: stepError }] = await Promise.all([
    supabaseAdmin.from('agent_runs').select('id,status,title,summary,progress,metadata_json,error,started_at,completed_at,updated_at').eq('id', runId).eq('telegram_id', telegramId).maybeSingle(),
    supabaseAdmin.from('agent_steps').select('id,run_id,ordinal,tool_name,title,status,output_json,error,started_at,completed_at').eq('run_id', runId).eq('telegram_id', telegramId).order('ordinal', { ascending: true }),
  ])
  if (runError) throw new Error(`autonomous_run_read_failed:${runError.message}`)
  if (stepError) throw new Error(`autonomous_steps_read_failed:${stepError.message}`)
  if (!run) throw new Error('autonomous_run_missing')
  return { run, steps: (steps || []) as RuntimeStepRow[] }
}

async function claimStep(row: RuntimeStepRow, telegramId: string, governanceRequired:boolean) {
  const meta = runtimeMeta(row)
  const attempt = meta.attempt + 1
  const nextMeta: RuntimeStepMetadata = { ...meta, ...(governanceRequired?{governanceRequired:true}:{}), attempt, leaseUntil: isoPlusMinutes(DEFAULT_LEASE_MINUTES), retryAt: null, lastError: null }
  const now = new Date().toISOString()
  let claim = supabaseAdmin.from('agent_steps').update({
    status: 'running',
    started_at: now,
    error: null,
    output_json: mergeRuntimeOutput(row, nextMeta),
  }).eq('id', row.id).eq('telegram_id', telegramId).eq('status', 'queued').eq('output_json->runtime->>attempt', meta.attempt)
  claim = meta.retryAt ? claim.eq('output_json->runtime->>retryAt', meta.retryAt) : claim.is('output_json->runtime->>retryAt', null)
  claim = meta.approvalId ? claim.eq('output_json->runtime->>approvalId', meta.approvalId) : claim.is('output_json->runtime->>approvalId', null)
  const { data, error } = await claim.select('id').maybeSingle()
  if (error) throw new Error(`autonomous_step_claim_failed:${error.message}`)
  return data?.id ? nextMeta : null
}

async function markCompleted(row: RuntimeStepRow, telegramId: string, meta: RuntimeStepMetadata, output: Record<string, unknown> = {}, verified = true) {
  const now = new Date().toISOString()
  const nextMeta: RuntimeStepMetadata = { ...meta, leaseUntil: null, retryAt: null, approvalId: null, verifiedAt: verified ? now : null, lastError: null }
  const { data, error } = await supabaseAdmin.from('agent_steps').update({
    status: 'completed',
    completed_at: now,
    error: null,
    output_json: mergeRuntimeOutput(row, nextMeta, output),
  }).eq('id', row.id).eq('telegram_id', telegramId).eq('status', 'running').eq('output_json->runtime->>attempt', meta.attempt).select('id')
  if (error) throw new Error(`autonomous_step_complete_failed:${error.message}`)
  return rowsUpdated(data)
}

async function markWaitingApproval(row: RuntimeStepRow, telegramId: string, meta: RuntimeStepMetadata, approvalId: string, output: Record<string, unknown> = {}) {
  const nextMeta: RuntimeStepMetadata = { ...meta, leaseUntil: null, retryAt: null, requiresApproval: true, approvalGrantedId: null, approvalId: safe(approvalId, 120), lastError: null }
  const { data, error } = await supabaseAdmin.from('agent_steps').update({
    status: 'queued',
    error: null,
    output_json: mergeRuntimeOutput(row, nextMeta, output),
  }).eq('id', row.id).eq('telegram_id', telegramId).eq('status', 'running').eq('output_json->runtime->>attempt', meta.attempt).select('id')
  if (error) throw new Error(`autonomous_step_approval_wait_failed:${error.message}`)
  return rowsUpdated(data)
}

/** Waiting on the person is not an attempt spent: the attempt counter is given back, the lease released, and the step
 *  stays queued but unready until resumeWaitingUserStep clears waitingUser. Fenced on attempt like every other write. */
async function markWaitingUser(row: RuntimeStepRow, telegramId: string, meta: RuntimeStepMetadata, waiting: WaitingUser, output: Record<string, unknown> = {}) {
  const nextMeta: RuntimeStepMetadata = { ...meta, attempt: Math.max(0, meta.attempt - 1), leaseUntil: null, retryAt: null, lastError: null, waitingUser: waiting }
  const { data, error } = await supabaseAdmin.from('agent_steps').update({ status: 'queued', error: null, output_json: mergeRuntimeOutput(row, nextMeta, output) })
    .eq('id', row.id).eq('telegram_id', telegramId).eq('status', 'running').eq('output_json->runtime->>attempt', meta.attempt).select('id')
  if (error) throw new Error(`autonomous_step_waiting_user_failed:${error.message}`)
  return rowsUpdated(data)
}

async function markFailure(row: RuntimeStepRow, telegramId: string, meta: RuntimeStepMetadata, errorMessage: string, retryable: boolean, output: Record<string, unknown> = {}) {
  const message = safe(errorMessage, 500) || 'autonomous_step_failed'
  // A mutation may already have taken effect before a timeout, crash or failed read-back.
  // A stable key alone does not prove the downstream provider enforces idempotency.
  const unknown = retryable && meta.mutation
  const canRetry = retryable && !meta.mutation && meta.attempt < meta.maxAttempts
  const retryAt = canRetry ? isoPlusMinutes(RETRY_MINUTES[Math.min(Math.max(meta.attempt - 1, 0), RETRY_MINUTES.length - 1)]) : null
  const nextMeta: RuntimeStepMetadata = { ...meta, leaseUntil: null, retryAt, approvalId: null, lastError: message }
  const { data, error } = await supabaseAdmin.from('agent_steps').update({
    status: canRetry ? 'queued' : 'failed',
    completed_at: canRetry ? null : new Date().toISOString(),
    error: message,
    output_json: mergeRuntimeOutput(row, nextMeta, { ...output, ...(unknown ? { outcome_state: 'unknown', reconciliation_required: true } : {}) }),
  }).eq('id', row.id).eq('telegram_id', telegramId).eq('status', 'running').eq('output_json->runtime->>attempt', meta.attempt).select('id')
  if (error) throw new Error(`autonomous_step_failure_update_failed:${error.message}`)
  return rowsUpdated(data) ? { canRetry, retryAt, superseded: false } : { canRetry: false, retryAt: null, superseded: true }
}

// Statuses reconcileRun may move a run out of. createAutonomousRun starts runs as 'running'; reconcile itself writes
// 'waiting_approval'; persistent plans can be 'queued' or 'paused' before a resume. Terminal rows (completed, failed —
// including a user cancel, which is failed/'user_cancelled' — and outcome_unknown) are never rewritten, so a wave that
// finishes after the user cancelled cannot resurrect the run or send a "Done:" message for it.
export const RECONCILABLE_RUN_STATUSES = ['queued', 'running', 'waiting_approval', 'paused'] as const

// The run left an active status between our read and our write (a user cancel, or another worker finishing it).
function rowsUpdated(data: unknown) {
  return Array.isArray(data) ? data.length > 0 : Boolean(data)
}

function isReconcilable(run: {status?:unknown;error?:unknown}) {
  return (RECONCILABLE_RUN_STATUSES as readonly string[]).includes(String(run?.status)) && String(run?.error || '') !== 'user_cancelled'
}

// notifyOutcome is set only by background drivers (the autonomous-runs cron). A run that finishes inside the live
// WhatsApp request is already answered by that reply, so it must not get a second message.
async function reconcileRun(runId: string, telegramId: string, opts: { notifyOutcome?: boolean } = {}): Promise<string> {
  const { run, steps } = await loadAutonomousRun(runId, telegramId)
  // Already terminal (e.g. cancelled while this wave ran): leave it exactly as it is, write nothing, notify nobody.
  if (!isReconcilable(run)) return String(run.status)
  const total = Math.max(1, steps.length)
  const completed = steps.filter((step) => step.status === 'completed').length
  const failed = steps.filter((step) => step.status === 'failed')
  const waitingApproval = steps.some((step) => { const meta = runtimeMeta(step); return Boolean(meta.approvalId || (meta.requiresApproval && !meta.approvalGrantedId)) })
  const progress = Math.min(100, Math.max(1, Math.round((completed / total) * 100)))
  const now = new Date().toISOString()
  const noticeRequest = opts.notifyOutcome ? { outcome_notice_requested: true } : {}

  const uncertain = steps.some(step => step.output_json?.reconciliation_required === true)
  if (uncertain) {
    const metadata = { ...(run.metadata_json || {}), ...noticeRequest, state: 'outcome_unknown', outcome_state: 'unknown', reconciliation_required: true }
    const { data: updated, error } = await supabaseAdmin.from('agent_runs').update({ status: 'outcome_unknown', progress, completed_at: now, updated_at: now, metadata_json: metadata }).eq('id', runId).eq('telegram_id', telegramId).in('status', [...RECONCILABLE_RUN_STATUSES]).select('id')
    if (error) throw new Error(`autonomous_run_unknown_failed:${error.message}`)
    if (!rowsUpdated(updated)) return 'superseded'
    await activity(telegramId, runId, 'autonomous_outcome_unknown', 'A mutation may have completed; provider reconciliation is required before any retry.')
    if (opts.notifyOutcome) await notifyRunOutcome({ ...run, id: runId, telegram_id: telegramId, status: 'outcome_unknown', metadata_json: metadata })
    return 'outcome_unknown'
  }
  if (completed === steps.length) {
    const { data: updated, error } = await supabaseAdmin.from('agent_runs').update({ status: 'completed', progress: 100, summary: 'Completed and verified.', completed_at: now, updated_at: now, metadata_json: { ...((run.metadata_json as any) || {}), ...noticeRequest, state: 'completed' } }).eq('id', runId).eq('telegram_id', telegramId).in('status', [...RECONCILABLE_RUN_STATUSES]).select('id')
    if (error) throw new Error(`autonomous_run_complete_failed:${error.message}`)
    if (!rowsUpdated(updated)) return 'superseded'
    await activity(telegramId, runId, 'autonomous_run_completed', 'Gogo completed and verified the full plan.', { completed_steps: completed, total_steps: total })
    if (opts.notifyOutcome) await notifyRunOutcome({ ...run, id: runId, telegram_id: telegramId, type: 'autonomous', status: 'completed', summary: 'Completed and verified.', metadata_json: { ...((run.metadata_json as any) || {}), state: 'completed' } })
    return 'completed' as const
  }
  if (failed.length) {
    const { data: updated, error } = await supabaseAdmin.from('agent_runs').update({ status: 'failed', progress, error: safe(failed[0].error, 500), completed_at: now, updated_at: now, metadata_json: { ...((run.metadata_json as any) || {}), ...noticeRequest, state: 'failed' } }).eq('id', runId).eq('telegram_id', telegramId).in('status', [...RECONCILABLE_RUN_STATUSES]).select('id')
    if (error) throw new Error(`autonomous_run_fail_failed:${error.message}`)
    if (!rowsUpdated(updated)) return 'superseded'
    await activity(telegramId, runId, 'autonomous_run_failed', 'Gogo stopped because a step exhausted safe retries or hit a hard boundary.', { failed_step_ids: failed.map((step) => step.id) })
    if (opts.notifyOutcome) await notifyRunOutcome({ ...run, id: runId, telegram_id: telegramId, type: 'autonomous', status: 'failed', error: safe(failed[0].error, 500), metadata_json: { ...((run.metadata_json as any) || {}), state: 'failed' } })
    return 'failed' as const
  }
  const waitingUser = steps.find((step) => step.status === 'queued' && runtimeMeta(step).waitingUser)
  if (waitingUser && !waitingApproval) {
    const meta = runtimeMeta(waitingUser)
    const already = String((run.metadata_json as any)?.state) === 'waiting_user' && (run.metadata_json as any)?.waiting_user?.stepKey === meta.stepKey
    const metadata = { ...((run.metadata_json as any) || {}), state: 'waiting_user', waiting_user: { stepKey: meta.stepKey, reason: meta.waitingUser!.reason, resumeUrl: meta.waitingUser!.resumeUrl, since: meta.waitingUser!.since, note: meta.waitingUser!.note } }
    const { data: paused, error: pauseError } = await supabaseAdmin.from('agent_runs').update({ status: 'paused', progress, updated_at: now, metadata_json: metadata }).eq('id', runId).eq('telegram_id', telegramId).in('status', [...RECONCILABLE_RUN_STATUSES]).select('id')
    if (pauseError) throw new Error(`autonomous_run_waiting_user_failed:${pauseError.message}`)
    if (!rowsUpdated(paused)) return 'superseded'
    if (!already) await activity(telegramId, runId, 'autonomous_run_waiting_user', `Gogo is waiting for you: ${WAITING_USER_TEXT[meta.waitingUser!.reason]}`, { step_key: meta.stepKey, reason: meta.waitingUser!.reason, resume_url: meta.waitingUser!.resumeUrl })
    return 'waiting_user'
  }
  const status = waitingApproval ? 'waiting_approval' : 'running'
  const { data: updated, error } = await supabaseAdmin.from('agent_runs').update({ status, progress, updated_at: now, metadata_json: { ...((run.metadata_json as any) || {}), state: waitingApproval ? 'waiting_approval' : 'executing' } }).eq('id', runId).eq('telegram_id', telegramId).in('status', [...RECONCILABLE_RUN_STATUSES]).select('id')
  if (error) throw new Error(`autonomous_run_reconcile_failed:${error.message}`)
  if (!rowsUpdated(updated)) return 'superseded'
  return status
}

export async function executeAutonomousRun(params: {
  actor: AgentActor
  runId: string
  registry: AutonomousToolRegistry
  maxParallel?: number
  notifyOutcome?: boolean
}) {
  const telegramId = String(params.actor.legacyTelegramId)
  const { run, steps } = await loadAutonomousRun(params.runId, telegramId)
  if (!isReconcilable(run)) return { runId: params.runId, status: run.status, executed: 0 }
  const governanceRequired=run.metadata_json?.hachi_governance_required===true||
    steps.some(step=>runtimeMeta(step).governanceRequired===true)||requiresWorkerGovernance(telegramId)
  const objective = safe((run.metadata_json as any)?.objective || run.title, 4000)
  const candidates = readyAutonomousSteps(steps).slice(0, Math.max(1, Math.min(8, Number(params.maxParallel || 3))))
  if (!candidates.length) return { runId: params.runId, status: await reconcileRun(params.runId, telegramId, { notifyOutcome: params.notifyOutcome }), executed: 0 }

  const executions = await Promise.all(candidates.map(async (row) => {
    const claimed = await claimStep(row, telegramId, governanceRequired)
    if (!claimed) return { stepId: row.id, claimed: false }
    const handler = params.registry[row.tool_name]
    if (!handler) {
      await markFailure(row, telegramId, claimed, `autonomous_tool_missing:${row.tool_name}`, false)
      return { stepId: row.id, claimed: true, status: 'failed' }
    }
    await activity(telegramId, params.runId, 'autonomous_step_started', row.title, { step_id: row.id, step_key: claimed.stepKey, tool: row.tool_name, attempt: claimed.attempt, lane: claimed.lane })
    try {
      // Resolve any grant first, then recheck parent/step authority after the final await.
      let approved: RuntimeApprovalRecord | null = null
      if (claimed.requiresApproval) {
        const response = await supabaseAdmin.from('agent_approvals').select('id,status,run_id,action_hash,policy_version,requested_at,execution_payload')
          .eq('id', claimed.approvalGrantedId || '').eq('telegram_id', telegramId).eq('run_id', params.runId).eq('status', 'approved').maybeSingle()
        if (response.error || !response.data) {
          await markFailure(row, telegramId, claimed, 'autonomous_approval_required', false)
          return { stepId: row.id, claimed: true, status: 'blocked' }
        }
        approved = response.data
      }
      const current = await loadAutonomousRun(params.runId, telegramId)
      const fresh = current.steps.find(step => step.id === row.id)
      const authority = fresh ? runtimeMeta(fresh) : null
      if (!isReconcilable(current.run) || fresh?.status !== 'running' || authority?.attempt !== claimed.attempt
        || authority.idempotencyKey !== claimed.idempotencyKey || authority.approvalId !== claimed.approvalId || authority.governanceRequired!==claimed.governanceRequired
        || authority.approvalGrantedId !== claimed.approvalGrantedId || dispatchInputDigest(run,row) !== dispatchInputDigest(current.run,fresh) || !authority.leaseUntil
        || !Number.isFinite(Date.parse(authority.leaseUntil)) || Date.parse(authority.leaseUntil) <= Date.now()) {
        return { stepId: row.id, claimed: true, status: 'superseded' }
      }
      if (claimed.requiresApproval) {
        try { assertRuntimeApproval(current.run, fresh, telegramId, approved) }
        catch {
          const boundary = await markFailure(row, telegramId, claimed, 'autonomous_approval_invalid_or_expired', false)
          return { stepId: row.id, claimed: true, status: boundary.superseded ? 'superseded' : 'blocked' }
        }
      }
      const invoke=()=>runMeteredTask(telegramId, {runId:params.runId,stepId:row.id,attempt:claimed.attempt,approvalId:claimed.approvalGrantedId||claimed.approvalId||undefined}, () => handler({ actor: params.actor, runId: params.runId, objective, step: row, runtime: claimed, idempotencyKey: claimed.idempotencyKey }))
      let result:AutonomousToolResult
      if(!claimed.governanceRequired&&requiresWorkerGovernance(telegramId)){
        result={status:'blocked',error:'governed_worker_policy_changed'}
      }else if(claimed.governanceRequired){
        // Recheck the actual claimed row, immutable dispatch digest, lease and
        // exact approval after the budget RPCs, before every nested dispatch.
        const authorize=async()=>{
          const latest=await loadAutonomousRun(params.runId,telegramId)
          const step=latest.steps.find(x=>x.id===row.id),meta=step?runtimeMeta(step):null
          if(!step||!meta||!isReconcilable(latest.run)||step.status!=='running'||meta.governanceRequired!==true||meta.attempt!==claimed.attempt||meta.idempotencyKey!==claimed.idempotencyKey||meta.approvalId!==claimed.approvalId||meta.approvalGrantedId!==claimed.approvalGrantedId||dispatchInputDigest(run,row)!==dispatchInputDigest(latest.run,step)||!(Date.parse(meta.leaseUntil||'')>Date.now()))return false
          if(claimed.requiresApproval){
            const r=await supabaseAdmin.from('agent_approvals').select('id,status,run_id,action_hash,policy_version,requested_at,execution_payload').eq('id',claimed.approvalGrantedId||'').eq('telegram_id',telegramId).eq('run_id',params.runId).eq('status','approved').maybeSingle()
            if(r.error||!r.data)return false
            try{assertRuntimeApproval(latest.run,step,telegramId,r.data)}catch{return false}
          }
          return true
        }
        const runtime=await import('./governed-runtime').then(m=>m.openPersonalGovernedRuntime(params.actor,{missionId:params.runId,authorize})).catch(()=>null)
        const attempt=runtime?await runtime.workerStep(row.tool_name,'worker:'+row.id+':'+claimed.attempt,invoke,()=>Date.parse(claimed.leaseUntil||'')>Date.now()):null
        if(!attempt||attempt.state!=='completed'){
          const unknown=attempt?.state==='unknown'
          const reason=attempt&&attempt.state!=='completed'?attempt.reason:'policy_unavailable'
          result={status:'blocked',error:'governed_worker_'+reason,output:unknown?{outcome_state:'unknown',reconciliation_required:true}:{}}
        }else if(attempt.value.status==='retryable_failure'){
          // A governed step may have nested provider reservations outstanding.
          // Do not let the generic worker retry it without reconciliation.
          result={status:'blocked',error:'governed_worker_reconciliation_required',output:{...attempt.value.output,outcome_state:'unknown',reconciliation_required:true}}
        }else result=attempt.value
      }else result=await invoke()
      if (result.status === 'waiting_approval') {
        if (!await markWaitingApproval(row, telegramId, claimed, result.approvalId, result.output || {})) return { stepId: row.id, claimed: true, status: 'superseded' }
        await activity(telegramId, params.runId, 'autonomous_step_waiting_approval', row.title, { step_id: row.id, step_key: claimed.stepKey, approval_id: result.approvalId })
        return { stepId: row.id, claimed: true, status: result.status }
      }
      if (result.status === 'waiting_user') {
        const waiting: WaitingUser = { reason: result.reason, resumeUrl: result.resumeUrl || null, since: new Date().toISOString(), note: result.note || null }
        if (!await markWaitingUser(row, telegramId, claimed, waiting, result.output || {})) return { stepId: row.id, claimed: true, status: 'superseded' }
        await activity(telegramId, params.runId, 'autonomous_step_waiting_user', row.title, { step_id: row.id, step_key: claimed.stepKey, reason: result.reason, resume_url: result.resumeUrl || null })
        return { stepId: row.id, claimed: true, status: result.status }
      }
      if (result.status === 'blocked') {
        const blocked = await markFailure(row, telegramId, claimed, result.error, false, result.output || {})
        if (blocked.superseded) return { stepId: row.id, claimed: true, status: 'superseded' }
        await activity(telegramId, params.runId, 'autonomous_step_blocked', row.title, { step_id: row.id, step_key: claimed.stepKey, error: safe(result.error, 300) })
        return { stepId: row.id, claimed: true, status: result.status }
      }
      if (result.status === 'retryable_failure') {
        const retry = await markFailure(row, telegramId, claimed, result.error, true, result.output || {})
        if (retry.superseded) return { stepId: row.id, claimed: true, status: 'superseded' }
        await activity(telegramId, params.runId, retry.canRetry ? 'autonomous_step_retry_scheduled' : 'autonomous_step_failed', row.title, { step_id: row.id, step_key: claimed.stepKey, error: safe(result.error, 300), retry_at: retry.retryAt })
        return { stepId: row.id, claimed: true, status: retry.canRetry ? 'retrying' : 'failed' }
      }
      const verified = result.verified === true || !claimed.verificationRequired
      if (!verified) {
        const retry = await markFailure(row, telegramId, claimed, 'autonomous_verification_failed', true, result.output || {})
        if (retry.superseded) return { stepId: row.id, claimed: true, status: 'superseded' }
        await activity(telegramId, params.runId, retry.canRetry ? 'autonomous_verification_retry' : 'autonomous_verification_failed', row.title, { step_id: row.id, step_key: claimed.stepKey, retry_at: retry.retryAt })
        return { stepId: row.id, claimed: true, status: retry.canRetry ? 'retrying' : 'failed' }
      }
      if (!await markCompleted(row, telegramId, claimed, result.output || {}, verified)) return { stepId: row.id, claimed: true, status: 'superseded' }
      await activity(telegramId, params.runId, 'autonomous_step_completed', row.title, { step_id: row.id, step_key: claimed.stepKey, tool: row.tool_name, verified })
      return { stepId: row.id, claimed: true, status: 'completed' }
    } catch (error: any) {
      const retry = await markFailure(row, telegramId, claimed, safe(error?.message || error, 500), true)
      if (retry.superseded) return { stepId: row.id, claimed: true, status: 'superseded' }
      await activity(telegramId, params.runId, retry.canRetry ? 'autonomous_step_retry_scheduled' : 'autonomous_step_failed', row.title, { step_id: row.id, step_key: claimed.stepKey, error: safe(error?.message || error, 300), retry_at: retry.retryAt })
      return { stepId: row.id, claimed: true, status: retry.canRetry ? 'retrying' : 'failed' }
    }
  }))

  const status = await reconcileRun(params.runId, telegramId, { notifyOutcome: params.notifyOutcome })
  return { runId: params.runId, status, executed: executions.filter((item) => item.claimed).length, executions }
}

export const WAITING_USER_TEXT: Record<WaitingUserReason, string> = {
  sign_in: 'sign in on the page I opened, then tap Resume',
  otp: 'enter the one-time code yourself on that page (never in chat), then tap Resume',
  captcha: 'pass the site\'s human check yourself, then tap Resume',
  handback: 'finish the page I handed back to you, then tap Resume',
  payment: 'complete the payment yourself on that page, then tap Resume',
}

/** The person did their part: clear the wait so the same step (same idempotency key, no attempt spent) runs on the next wave. */
export async function resumeWaitingUserStep(params: { actor: AgentActor; runId: string; stepKey: string }) {
  const telegramId = String(params.actor.legacyTelegramId)
  const { run, steps } = await loadAutonomousRun(params.runId, telegramId)
  if (!isReconcilable(run)) return { resumed: false, reason: 'run_not_active' as const }
  const row = steps.find((step) => runtimeMeta(step).stepKey === params.stepKey)
  if (!row) return { resumed: false, reason: 'step_not_found' as const }
  const meta = runtimeMeta(row)
  if (!meta.waitingUser || row.status !== 'queued') return { resumed: false, reason: 'not_waiting' as const }
  const nextMeta: RuntimeStepMetadata = { ...meta, waitingUser: null, retryAt: null }
  const { data, error } = await supabaseAdmin.from('agent_steps').update({ output_json: mergeRuntimeOutput(row, nextMeta, { waiting_user_resumed_at: new Date().toISOString() }) })
    .eq('id', row.id).eq('telegram_id', telegramId).eq('status', 'queued').eq('output_json->runtime->>attempt', meta.attempt).select('id')
  if (error) throw new Error(`autonomous_step_resume_failed:${error.message}`)
  if (!rowsUpdated(data)) return { resumed: false, reason: 'superseded' as const }
  const now = new Date().toISOString()
  const { metadata_json: metaJson } = run as any
  const { waiting_user: _dropped, ...rest } = (metaJson || {}) as Record<string, unknown>
  await supabaseAdmin.from('agent_runs').update({ status: 'running', updated_at: now, metadata_json: { ...rest, state: 'executing' } }).eq('id', params.runId).eq('telegram_id', telegramId).in('status', [...RECONCILABLE_RUN_STATUSES])
  await activity(telegramId, params.runId, 'autonomous_run_resumed', 'Gogo is continuing where it stopped.', { step_key: params.stepKey, after: meta.waitingUser.reason })
  return { resumed: true as const }
}

export async function releaseApprovedAutonomousStep(params: { actor: AgentActor; runId: string; stepKey: string }) {
  const telegramId = String(params.actor.legacyTelegramId)
  const { run, steps } = await loadAutonomousRun(params.runId, telegramId)
  if (!isReconcilable(run)) throw new Error('autonomous_run_terminal')
  const row = steps.find((step) => runtimeMeta(step).stepKey === params.stepKey)
  if (!row) throw new Error('autonomous_step_missing')
  const meta = runtimeMeta(row)
  if (!meta.approvalId || row.status !== 'queued') throw new Error('autonomous_step_not_waiting_approval')
  const { data: approval, error } = await supabaseAdmin.from('agent_approvals').select('id,status,run_id,action_hash,policy_version,requested_at,execution_payload').eq('id', meta.approvalId).eq('telegram_id', telegramId).eq('run_id', params.runId).maybeSingle()
  if (error) throw new Error(`autonomous_approval_read_failed:${error.message}`)
  if (!approval || approval.status !== 'approved') throw new Error('autonomous_approval_required')
  assertRuntimeApproval(run, row, telegramId, approval)
  const nextMeta: RuntimeStepMetadata = { ...meta, approvalId: null, approvalGrantedId: approval.id, retryAt: null, leaseUntil: null }
  const { data: released, error: updateError } = await supabaseAdmin.from('agent_steps').update({ output_json: mergeRuntimeOutput(row, nextMeta) }).eq('id', row.id).eq('telegram_id', telegramId).eq('status', 'queued')
    .eq('output_json->runtime->>approvalId', meta.approvalId).eq('output_json->runtime->>attempt', meta.attempt).select('id')
  if (updateError) throw new Error(`autonomous_approval_release_failed:${updateError.message}`)
  if (!rowsUpdated(released)) throw new Error('autonomous_approval_superseded')
  await activity(telegramId, params.runId, 'autonomous_approval_released', row.title, { step_id: row.id, step_key: params.stepKey, approval_id: approval.id })
  await reconcileRun(params.runId, telegramId)
}

export async function recoverStaleAutonomousSteps(params: { actor: AgentActor; runId: string; staleMinutes?: number; notifyOutcome?: boolean }) {
  const telegramId = String(params.actor.legacyTelegramId)
  const staleBefore = new Date(Date.now() - Math.max(2, Number(params.staleMinutes || DEFAULT_LEASE_MINUTES)) * 60_000).toISOString()
  const { data, error } = await supabaseAdmin.from('agent_steps').select('id,run_id,ordinal,tool_name,title,status,output_json,error,started_at,completed_at').eq('run_id', params.runId).eq('telegram_id', telegramId).eq('status', 'running').lte('started_at', staleBefore)
  if (error) throw new Error(`autonomous_stale_read_failed:${error.message}`)
  let recovered = 0
  for (const row of (data || []) as RuntimeStepRow[]) {
    const meta = runtimeMeta(row)
    // Reuse the failure boundary: reads can recover within budget, mutations require reconciliation.
    const result = await markFailure(row, telegramId, meta, 'stale_worker_recovered', true)
    if (!result.superseded) recovered++
  }
  if (recovered) await activity(telegramId, params.runId, 'autonomous_run_resumed', `Gogo recovered ${recovered} stale execution step${recovered === 1 ? '' : 's'} after an interruption.`, { recovered })
  await reconcileRun(params.runId, telegramId, { notifyOutcome: params.notifyOutcome })
  return { recovered }
}

export async function appendAutonomousReplan(params: { actor: AgentActor; runId: string; reason: string; steps: AutonomousPlanStep[] }) {
  if (!params.steps.length) return { added: 0 }
  const telegramId = String(params.actor.legacyTelegramId)
  const { run, steps: existing } = await loadAutonomousRun(params.runId, telegramId)
  if (!isReconcilable(run) || existing.some(step => step.output_json?.reconciliation_required === true)) throw new Error('autonomous_run_terminal_or_unreconciled')
  const existingKeys = new Set(existing.map((step) => runtimeMeta(step).stepKey))
  for (const step of params.steps) {
    if (existingKeys.has(step.key)) throw new Error(`autonomous_duplicate_replan_step:${step.key}`)
    for (const dep of step.dependsOn || []) if (!existingKeys.has(dep) && !params.steps.some((candidate) => candidate.key === dep)) throw new Error(`autonomous_missing_replan_dependency:${step.key}:${dep}`)
  }
  const startOrdinal = existing.reduce((max, step) => Math.max(max, Number(step.ordinal || 0)), 0)
  const rows = params.steps.map((step, index) => ({
    telegram_id: telegramId,
    run_id: params.runId,
    ordinal: startOrdinal + index + 1,
    tool_name: safe(step.toolName, 180),
    title: safe(step.title, 240),
    status: 'queued',
    output_json: { runtime: { stepKey: safe(step.key, 160), dependsOn: step.dependsOn || [], lane: safe(step.lane || 'default', 80), maxAttempts: Math.max(1, Math.min(10, Number(step.maxAttempts || DEFAULT_MAX_ATTEMPTS))), attempt: 0, requiresApproval: Boolean(step.requiresApproval), verificationRequired: Boolean(step.verificationRequired), mutation: Boolean(step.mutation), approvalAction: step.approvalAction || null, idempotencyKey: idempotencyKey(params.runId, step.key), leaseUntil: null, retryAt: null, approvalId: null } satisfies RuntimeStepMetadata },
  }))
  const { error } = await supabaseAdmin.from('agent_steps').insert(rows)
  if (error) throw new Error(`autonomous_replan_steps_failed:${error.message}`)
  const meta:any=run.metadata_json||{}
  const revision=Math.max(1,Number(meta.plan_revision||1))+1
  const { data: revised, error: runError } = await supabaseAdmin.from('agent_runs').update({ metadata_json:{...meta,plan_revision:revision,state:'executing',last_replan_reason:safe(params.reason,500)},status:'running',completed_at:null,updated_at:new Date().toISOString() }).eq('id',params.runId).eq('telegram_id',telegramId).in('status',[...RECONCILABLE_RUN_STATUSES]).select('id')
  if(runError)throw new Error(`autonomous_replan_run_failed:${runError.message}`)
  if(!rowsUpdated(revised))throw new Error('autonomous_replan_superseded')
  await activity(telegramId,params.runId,'autonomous_plan_revised',`Gogo revised the plan and added ${rows.length} step${rows.length===1?'':'s'}.`,{reason:safe(params.reason,500),plan_revision:revision,added_steps:rows.map(row=>({tool:row.tool_name,title:row.title}))})
  return{added:rows.length,planRevision:revision}
}
