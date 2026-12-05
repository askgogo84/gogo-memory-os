import { supabaseAdmin } from '@/lib/supabase-admin'
import { workspaceIntelligence } from '@/lib/workspaces/access'
import { UUID_RE } from '@/lib/workspaces/rules'
import { proposals, type Analysis, type Batch, type Profile } from './contracts'
import { synthesize } from './research'

function checked<T>({ data, error }: { data: T; error: { code?: string } | null }): T {
  if (error) {
    console.error('INTELLIGENCE_STORAGE_FAILED', error.code)
    throw new Error('intelligence storage unavailable')
  }
  return data
}

export async function processBatch(batch: Batch, retryAnalysis = false) {
  const time = new Date()
  const day = time.toISOString().slice(0, 10)
  if (retryAnalysis) {
    const retry = checked(await supabaseAdmin.from('intelligence_runs')
      .update({ status: 'running', analysis_retry_at: time.toISOString() })
      .eq('day', day).eq('status', 'evidence_only').is('analysis_retry_at', null).select('batch').maybeSingle())
    if (!retry) {
      const existing = checked(await supabaseAdmin.from('intelligence_runs').select('status,batch').eq('day', day).maybeSingle())
      return { day, records: existing?.batch.evidence.length ?? 0, status: String(existing?.status ?? 'no_batch') }
    }
    return finishRun(day, retry.batch as Batch)
  }
  const claim = checked(await supabaseAdmin.from('intelligence_runs')
    .upsert({ day, batch, status: 'running' }, { onConflict: 'day', ignoreDuplicates: true }).select('day').maybeSingle())
  if (!claim) {
    const existing = checked(await supabaseAdmin.from('intelligence_runs').select('status,created_at,analysis_retry_at,batch').eq('day', day).single())
    const records: number = existing.batch.evidence.length
    if (existing.status === 'running' && time.getTime() - Date.parse(existing.analysis_retry_at ?? existing.created_at) > 180_000) {
      const finalized = checked(await supabaseAdmin.rpc('intelligence_complete', { p_day: day, p_status: 'evidence_only', p_analysis: null }))
      if (finalized) return { day, records, status: 'evidence_only' }
    }
    return { day, records, status: existing.status as string }
  }
  return finishRun(day, batch)
}

async function finishRun(day: string, batch: Batch) {
  let analysis: Analysis | null = null
  try { analysis = await synthesize(batch.evidence) } catch { console.error('INTELLIGENCE_ANALYSIS_FAILED') }
  const status = analysis ? 'ready' : 'evidence_only'
  const finalized = checked(await supabaseAdmin.rpc('intelligence_complete', { p_day: day, p_status: status, p_analysis: analysis }))
  if (!finalized) throw new Error('intelligence run could not be finalized')
  return { day, records: batch.evidence.length, status }
}

export function latestIntelligence() {
  return supabaseAdmin.from('intelligence_runs').select('day,batch,status').in('status', ['ready', 'evidence_only'])
    .gte('completed_at', new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString())
    .order('day', { ascending: false }).limit(1).maybeSingle().then(result => checked(result) as
      { day: string; batch: Batch; status: string } | null)
}

export async function sameBrainIntelligence(text: string, telegramId: number): Promise<string | null> {
  const match = /^(?:show\s+)?8mynd intelligence(?:\s+(product|growth|research|hachi))?[?.!]*$/i.exec(text)
  if (!match || process.env.INTELLIGENCE_ENABLED !== '1' || !Number.isSafeInteger(telegramId)) return null
  const workspace = process.env.INTELLIGENCE_FOUNDER_WORKSPACE
  if (!workspace || !UUID_RE.test(workspace)) return '8mynd Intelligence is unavailable here.'
  const requested = match[1]?.toLowerCase() || 'product'
  const result = await workspaceIntelligence(workspace, String(telegramId), requested === 'hachi' ? 'product' : requested as Profile)
  if (!result) return 'No 8mynd Intelligence report is available to this account.'
  if (requested === 'hachi') {
    const handoff = proposals(result.report.evidence, 'hachi').slice(0, 5)
    return [`Hachi proposal inbox · ${result.day}`,
      ...handoff.map(item => `• ${item.title}\n${item.source_url}\n${item.next_step}`),
      handoff.length ? 'Proposals only. Any follow-up requires approval.' : 'No verified proposals are available for review.'].join('\n\n')
  }
  const evidence = result.report.evidence.slice(0, 5).map(row => `• ${row.title} (${row.status.replaceAll('_', ' ')})\n${row.url}`)
  return [`8mynd Intelligence · ${result.profile} · ${result.day}`, ...evidence,
    'Evidence and research proposals for review. Approval is required for any follow-up action.'].join('\n\n')
}
