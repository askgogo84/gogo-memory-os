import { supabaseAdmin } from '@/lib/supabase-admin'
import { sendWhatsApp } from '@/lib/whatsapp'
import type { AgentActor } from './actor'
import { executeApprovedBrowserCommand, resumePausedBrowserRun } from './browser-command'
import { evaluateAgentExecutionPolicy } from './policy'

// Approved secure-browser runs are executed by ONE shared function, reached two ways:
//  1. triggerApprovedBrowserRun(): right after the user approves on WhatsApp, the webhook
//     calls the internal route below, which runs the browser with its own 300s budget.
//     The webhook itself (60s) never runs the browser.
//  2. The autonomous-runs cron sweeps any approved run still sitting in 'queued'.
// Both go through runApprovedBrowserRun(), whose optimistic queued->running claim means
// a run executes at most once even when both paths race.

export type ApprovedBrowserRunOutcome = 'skipped' | 'completed' | 'blocked' | 'failed'

// Exact owner (P0.1): the owner id is looked up by its exact decimal string and the row must echo it exactly.
// AgentActor carries the legacy id as a JS number, so an id outside the safe-integer range cannot be represented
// and is refused rather than rounded onto another account.
export async function actorForTelegramId(telegramId: string | number): Promise<AgentActor | null> {
  if (typeof telegramId === 'number' && !Number.isSafeInteger(telegramId)) return null
  const owner = String(telegramId ?? '').trim()
  if (!/^-?(?:0|[1-9]\d{0,18})$/.test(owner)) return null
  const legacy = Number(owner)
  if (!Number.isSafeInteger(legacy) || String(legacy) !== owner) return null
  const { data, error } = await supabaseAdmin.from('users')
    .select('id,telegram_id,whatsapp_id,name')
    .eq('telegram_id', legacy).maybeSingle()
  if (error) { console.error('APPROVED_BROWSER_ACTOR_FAILED:', error.message); return null }
  if (!data?.id || !data?.telegram_id) return null
  if (String(data.telegram_id) !== owner) return null
  return {
    userId: String(data.id),
    legacyTelegramId: legacy,
    whatsappId: String(data.whatsapp_id || ''),
    name: String(data.name || 'Gogo'),
  }
}

/** The outcome line in the shared conversation, so the dashboard thread shows how an approved run ended. */
async function recordThreadOutcome(actor: AgentActor, text: string) {
  const { error } = await supabaseAdmin.from('conversations').insert({ telegram_id: actor.legacyTelegramId, role: 'assistant', content: String(text).slice(0, 4000) })
  if (error) console.error('APPROVED_BROWSER_THREAD_SAVE_FAILED:', error.message)
}

export async function notifyBrowser(actor: AgentActor, runId: string, meta: Record<string, unknown>, text: string) {
  if (!actor.whatsappId || !text) return
  if (meta.browser_governance_required === true || process.env.GOGO_HACHI_ENFORCEMENT === '1') {
    const owner = String(actor.legacyTelegramId)
    const { selectedModelOwner } = await import('./governed-model-call')
    const selected = selectedModelOwner(owner)
    if (selected.kind === 'governed') {
      await import('./browser-notice-delivery').then(m => m.deliverBrowserNotice(runId, owner))
        .catch(() => console.error('BROWSER_NOTICE_DELIVERY_FAILED'))
      return
    }
    if (selected.kind === 'invalid' || meta.browser_governance_required === true) return
  }
  await sendWhatsApp(actor.whatsappId, text)
}

/** Claim one queued, approved, execute-mode secure-browser run and execute it once. */
export async function runApprovedBrowserRun(runId: string): Promise<ApprovedBrowserRunOutcome> {
  const { data: run, error: runError } = await supabaseAdmin.from('agent_runs')
    .select('id,telegram_id,type,status,metadata_json')
    .eq('id', runId).maybeSingle()
  if (runError) { console.error('APPROVED_BROWSER_RUN_READ_FAILED:', runError.message); return 'skipped' }
  if (!run || run.type !== 'secure_browser' || run.status !== 'queued') return 'skipped'
  const meta: any = run.metadata_json || {}
  if (meta.plan_type !== 'secure_browser' || meta.mode !== 'execute') return 'skipped'

  const { data: approvedRow } = await supabaseAdmin.from('agent_approvals')
    .select('id')
    .eq('run_id', run.id)
    .eq('telegram_id', String(run.telegram_id))
    .eq('status', 'approved')
    .limit(1)
    .maybeSingle()
  if (!approvedRow?.id) return 'skipped'

  // Optimistic claim: only the request that flips queued->running proceeds.
  const { data: claimed } = await supabaseAdmin.from('agent_runs')
    .update({ status: 'running', updated_at: new Date().toISOString() })
    .eq('id', run.id)
    .eq('telegram_id', String(run.telegram_id))
    .eq('status', 'queued')
    .select('id')
    .maybeSingle()
  if (!claimed?.id) return 'skipped'

  const actor = await actorForTelegramId(String(run.telegram_id))
  if (!actor) {
    const at = new Date().toISOString()
    await supabaseAdmin.from('agent_runs').update({
      status: 'failed', error: 'approved_browser_actor_missing',
      summary: 'Gogo could not run this approved browser task because the user identity is unavailable.',
      completed_at: at, updated_at: at,
    }).eq('id', run.id).eq('telegram_id', String(run.telegram_id)).eq('status', 'running')
    return 'failed'
  }

  try {
    const result = await executeApprovedBrowserCommand({ actor, runId: String(run.id) })
    if (result?.text) {
      const outcome = result.status === 'completed'
        ? `✅ Done. ${result.text}`
        : result.status === 'paused'
          ? result.text
          : / account not created: /.test(String(result.text||"").split("\n")[0]) ? String(result.text) : `Gogo could not finish this task.\n\n${result.text}`
      await notifyBrowser(actor, runId, meta, outcome)
      // 26 Oct live: approved bookings and cart runs told only WhatsApp how they ended; the dashboard thread ("one
      // conversation, across here and WhatsApp") showed "Approved…" and then nothing. Record the outcome there too.
      await recordThreadOutcome(actor, outcome)
    }
    return result?.status === 'completed' ? 'completed' : 'blocked'
  } catch (err: any) {
    console.error('APPROVED_BROWSER_EXECUTION_FAILED:', run.id, err?.message || err)
    const at = new Date().toISOString()
    await supabaseAdmin.from('agent_runs').update({
      status: 'failed',
      error: String(err?.message || 'approved_browser_execution_failed').slice(0, 500),
      summary: 'Gogo could not finish the approved browser task.',
      completed_at: at, updated_at: at,
    }).eq('id', run.id).eq('telegram_id', String(run.telegram_id)).eq('status', 'running')
    const failure = 'Gogo could not finish the approved browser task. Nothing was repeated. Check the activity page before retrying.'
    await notifyBrowser(actor, runId, meta, failure).catch(() => {})
    await recordThreadOutcome(actor, failure).catch(() => {})
    return 'failed'
  }
}

/** Run a read queued by queueBrowserRead, once, and send the result on WhatsApp. */
export async function runBackgroundBrowserRead(runId: string): Promise<ApprovedBrowserRunOutcome> {
  const { data: claimed } = await supabaseAdmin.from('agent_runs')
    .update({ error: 'background_read_running', updated_at: new Date().toISOString() })
    .eq('id', runId).eq('type', 'secure_browser').eq('status', 'paused').eq('error', 'background_read_queued')
    .select('id,telegram_id,metadata_json').maybeSingle()
  if (!claimed?.id) return 'skipped'
  const meta: any = claimed.metadata_json || {}
  const suffix = String(meta.notify_suffix || '').trim()
  const actor = await actorForTelegramId(String(claimed.telegram_id))
  if (!actor) return 'failed'
  let host = 'the page'
  try { host = new URL(String(meta.url || '')).hostname.replace(/^www\./, '') } catch {}
  // Live slot check after a sports-venue search: read-only, the top venues in parallel.
  if (meta.slot_check && typeof meta.slot_check === 'object') {
    const { runLiveSlotCheck, liveSlotMessage } = await import('./live-slots')
    try {
      if (meta.browser_governance_required === true) {
        const { assertBrowserRunGovernance } = await import('./browser-command')
        await assertBrowserRunGovernance(meta, String(claimed.telegram_id))
      }
      const venues = await runLiveSlotCheck({ userId: actor.userId, runId, req: meta.slot_check })
      const text = liveSlotMessage(meta.slot_check, venues)
      const at = new Date().toISOString()
      await supabaseAdmin.from('agent_runs').update({ status: 'completed', error: null, summary: text.slice(0, 600), completed_at: at, updated_at: at, metadata_json: { ...meta, slot_results: venues } })
        .eq('id', runId).eq('telegram_id', String(claimed.telegram_id))
      await notifyBrowser(actor, runId, meta, text)
      return 'completed'
    } catch (err: any) {
      console.error('LIVE_SLOTS_FAILED:', runId, String(err?.message || '').slice(0, 160))
      const at = new Date().toISOString()
      await supabaseAdmin.from('agent_runs').update({ status: 'failed', error: 'live_slots_failed', completed_at: at, updated_at: at }).eq('id', runId).eq('telegram_id', String(claimed.telegram_id))
      await notifyBrowser(actor, runId, meta, `I couldn't check the live slots on ${host} just now. Reply *open option 1* and I'll open the venue list for you.`).catch(() => {})
      return 'failed'
    }
  }
  // Events: the deeper look at a venue's own site (lib/events/venue-browse.ts). Its own runner, never the general read:
  // the general read would send the browser's written answer, and an address is only ever taken from the page by code.
  if (meta.venue_browse === true || meta.venue_enquiry !== undefined) return runVenueBrowseForRun({ id: String(claimed.id), telegram_id: String(claimed.telegram_id), metadata_json: meta }, actor)
  try {
    const result = await resumePausedBrowserRun({ actor, runId })
    const body = result?.status === 'completed' || result?.status === 'paused' ? String(result.text || '') : `I couldn't finish that on ${host} from here. Nothing was bought, booked or submitted.`
    await notifyBrowser(actor, runId, meta, [body, suffix].filter(Boolean).join('\n\n'))
    return result?.status === 'completed' ? 'completed' : 'blocked'
  } catch (err: any) {
    console.error('BACKGROUND_READ_FAILED:', runId, String(err?.message || '').slice(0, 160))
    const at = new Date().toISOString()
    await supabaseAdmin.from('agent_runs').update({ status: 'failed', error: String(err?.message || 'background_read_failed').slice(0, 500), summary: 'Gogo could not open this page.', completed_at: at, updated_at: at })
      .eq('id', runId).eq('telegram_id', String(claimed.telegram_id)).in('status', ['paused', 'running'])
    await notifyBrowser(actor, runId, meta, [`I couldn't open ${host} from here just now.${meta.url ? ` You can look at it directly: ${meta.url}` : ''}`, suffix].filter(Boolean).join('\n\n')).catch(() => {})
    return 'failed'
  }
}

/** Finishes a claimed venue lookup run: one public browser read, the run closed, and one WhatsApp message (or none
 *  when the plan changed meanwhile). Shared by the internal route and the cron fallback. Never throws. */
export async function runVenueBrowseForRun(run: { id: string; telegram_id: string; metadata_json: any }, actor: AgentActor, budgetMs?: number): Promise<ApprovedBrowserRunOutcome> {
  const started = Date.now()
  let outcome: { found: string; text: string | null } = { found: 'unread', text: null }
  try {
    if (run.metadata_json?.browser_governance_required === true) {
      const { assertBrowserRunGovernance } = await import('./browser-command')
      await assertBrowserRunGovernance(run.metadata_json, run.telegram_id)
    }
    const { runVenueBrowse } = await import('@/lib/events/venue-browse')
    outcome = await runVenueBrowse(actor, run.metadata_json?.venue_enquiry, budgetMs ? { budgetMs } : {})
  } catch (err: any) { console.error('VENUE_BROWSE_RUN_FAILED:', run.id, String(err?.message || '').replace(/[^a-z0-9_: ]/gi, '').slice(0, 80)) }
  const at = new Date().toISOString(), drafted = outcome.found === 'email', failed = outcome.found === 'unread' || outcome.found === 'invalid'
  const { error } = await supabaseAdmin.from('agent_runs').update({
    status: failed ? 'failed' : 'completed', error: drafted ? null : `venue_browse_${outcome.found}`,
    summary: drafted ? 'Gogo found the venue’s booking address on its own site and drafted the enquiry. Nothing was sent.' : failed ? 'Gogo could not open the venue’s site.' : 'Gogo looked at the venue’s site and drafted nothing.',
    completed_at: at, updated_at: at,
  }).eq('id', run.id).eq('telegram_id', String(run.telegram_id)).eq('status', 'paused')
  if (error) console.error('VENUE_BROWSE_RUN_CLOSE_FAILED:', run.id, error.message)
  console.log('VENUE_BROWSE:', JSON.stringify({ found: outcome.found, ms: Date.now() - started }))
  if (outcome.text) await notifyBrowser(actor, run.id, run.metadata_json || {}, outcome.text).catch(() => {})
  return drafted ? 'completed' : failed ? 'failed' : 'blocked'
}

// Compatibility exports reject legacy queued code-bearing jobs without I/O.
export async function runBookingOtpResume(runId:string,otp:string):Promise<ApprovedBrowserRunOutcome>{void runId;void otp;throw new Error('human_auth_takeover_required')}
export async function runLoginCodeResume(runId:string,code:string):Promise<ApprovedBrowserRunOutcome>{void runId;void code;throw new Error('human_auth_takeover_required')}
export async function triggerLoginCodeResume(runId:string,code:string):Promise<'dispatched'|'failed'>{void runId;void code;throw new Error('human_auth_takeover_required')}
export async function triggerBookingOtpResume(runId:string,otp:string):Promise<'dispatched'|'failed'>{void runId;void otp;throw new Error('human_auth_takeover_required')}

function appBaseUrl() {
  return String(process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'https://app.askgogo.in').replace(/\/$/, '')
}

/**
 * Called from the WhatsApp webhook after an approval. It hands the run to the internal route,
 * which answers 202 at once and runs the browser in its own 300s budget. Awaiting this costs
 * well under a second, so the webhook never runs the browser. Every outcome is logged, so a
 * failed hand-off is visible in the logs. If the hand-off fails, the cron sweeper is the fallback.
 */
export async function triggerApprovedBrowserRun(runId: string): Promise<'dispatched' | 'not_approved' | 'failed'> {
  const { data: approvedRow, error: approvedError } = await supabaseAdmin.from('agent_approvals')
    .select('id').eq('run_id', runId).eq('status', 'approved').limit(1).maybeSingle()
  if (approvedError) { console.error('APPROVED_BROWSER_TRIGGER_READ_FAILED:', runId, approvedError.message); return 'failed' }
  if (!approvedRow?.id) { console.error('APPROVED_BROWSER_TRIGGER_NOT_APPROVED:', runId); return 'not_approved' }
  const secret = process.env.CRON_SECRET
  if (!secret) { console.error('APPROVED_BROWSER_TRIGGER_NO_SECRET; cron sweeper will run:', runId); return 'failed' }
  const url = `${appBaseUrl()}/api/agent/approved-browser`
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      body: JSON.stringify({ runId }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) { console.error('APPROVED_BROWSER_TRIGGER_REJECTED:', res.status, runId); return 'failed' }
    console.log('APPROVED_BROWSER_TRIGGERED:', runId, res.status)
    return 'dispatched'
  } catch (err: any) {
    console.error('APPROVED_BROWSER_TRIGGER_FAILED:', runId, url, err?.message || err)
    return 'failed'
  }
}

/** Start a new price comparison at once on the internal route (300s budget). Read-only store checks. */
export async function triggerComparisonRun(runId: string): Promise<'dispatched' | 'failed'> {
  // Policy gate: store checks are browser reads, allowed only while the person's browser permission allows reads.
  const { data: run } = await supabaseAdmin.from('agent_runs').select('telegram_id,type').eq('id', runId).maybeSingle()
  if (!run || run.type !== 'price_comparison') return 'failed'
  const { data: perm } = await supabaseAdmin.from('agent_permissions').select('level').eq('telegram_id', String(run.telegram_id)).eq('capability', 'browser').maybeSingle()
  const policy = evaluateAgentExecutionPolicy({ capability: 'browser', permissionLevel: (perm?.level as any) || 'ask', mode: 'read', risk: 'low', irreversible: false, approvalStatus: null })
  if (!policy.allowed) { console.error('COMPARISON_TRIGGER_POLICY_BLOCKED:', runId, policy.reason); return 'failed' }
  const secret = process.env.CRON_SECRET
  if (!secret) return 'failed'
  try {
    const res = await fetch(`${appBaseUrl()}/api/agent/approved-browser`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      body: JSON.stringify({ runId, comparison: true }), signal: AbortSignal.timeout(8_000),
    })
    return res.ok ? 'dispatched' : 'failed'
  } catch { return 'failed' }
}
