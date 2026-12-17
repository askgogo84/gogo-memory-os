import { supabaseAdmin } from '@/lib/supabase-admin'
import { exactSessionOwnerId } from '@/lib/dashboard/owner-identity'
import { capabilityPermissionLevel } from './adaptive-autonomy'
import { browserSandboxNameFor } from './secure-browser-bootstrap'
import { selectedModelOwner } from './governed-model-call'
import { openPersonalGovernedRuntimeForOwner, type GovernedRuntime } from './governed-runtime'
import { bindGovernedForegroundOwner, currentGovernedForeground, currentGovernedRun, foregroundInTime, foregroundRuntime, withGovernedForeground } from './governed-run-context'

export type ManagedBrowserOperation =
  | 'browserbase.control.read'
  | 'browserbase.context.create'
  | 'browserbase.session.standard'
  | 'browserbase.session.extended'

export type ManagedBrowserBudget = {
  request: <T>(operation: ManagedBrowserOperation, url: string, method: 'GET' | 'POST', execute: () => Promise<T>) => Promise<T>
  authorize: () => Promise<boolean>
}

const providerId = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const controlResource = new RegExp('^/v1/(?:contexts/'+providerId+'|sessions/'+providerId+'(?:/debug)?)$', 'i')

function allowedProviderRequest(operation: ManagedBrowserOperation, raw: string, method: string): boolean {
  let url: URL
  try { url = new URL(raw) } catch { return false }
  if (url.origin !== 'https://api.browserbase.com' || url.username || url.password || url.hash) return false
  if (method === 'POST' && !url.search) {
    return operation === 'browserbase.context.create'
      ? url.pathname === '/v1/contexts'
      : ['browserbase.session.standard', 'browserbase.session.extended'].includes(operation) && url.pathname === '/v1/sessions'
  }
  if (method !== 'GET' || operation !== 'browserbase.control.read') return false
  if (!url.search) return controlResource.test(url.pathname)
  return url.pathname === '/v1/sessions' && [...url.searchParams].length === 2 &&
    ['RUNNING', 'PENDING'].includes(url.searchParams.get('status') || '') &&
    /^user_metadata\['owner'\]:'[0-9a-f]{64}'$/.test(url.searchParams.get('q') || '')
}

export function managedBrowserBudget(runtime: GovernedRuntime, authorize: () => Promise<boolean>, inTime: () => boolean): ManagedBrowserBudget {
  return {
    authorize,
    async request(operation, url, method, execute) {
      if (!allowedProviderRequest(operation, url, method)) throw new Error('managed_browser_budget_blocked')
      const result = await runtime.boundedConnector(operation, url, method, authorize, execute, inTime)
      if (result.state === 'completed') return result.value
      throw new Error(result.state === 'blocked' ? 'managed_browser_budget_blocked' : 'managed_browser_budget_outcome_unknown')
    },
  }
}

const isolationSuffix = new RegExp(
  '^:(?:commerce(?::(?:amazon|flipkart|croma|reliance|swiggy|zomato))?|(?:account|booking):'+providerId+')$', 'i',
)

export function managedBrowserOwner(raw: string | undefined) {
  if (typeof raw !== 'string') return null
  const delimiter = raw.indexOf(':')
  const identity = delimiter < 0 ? raw : raw.slice(0, delimiter)
  const suffix = delimiter < 0 ? '' : raw.slice(delimiter)
  if (suffix && !isolationSuffix.test(suffix)) return null
  const telegramId = exactSessionOwnerId(identity)
  const userId = new RegExp('^'+providerId+'$', 'i').test(identity) ? identity : null
  return telegramId || userId ? { telegramId, userId, suffix } : null
}

// Check known policy blocks before allocating a sandbox. The connector still
// reserves the actual operation tariff against current run and monthly usage.
export async function assertManagedBrowserAllowance(owner: string): Promise<void> {
  const selection = selectedModelOwner(owner)
  if (selection.kind !== 'governed' || selection.owner !== owner) throw new Error('managed_browser_budget_blocked')
  const { data, error } = await supabaseAdmin.from('gogo_governed_policies')
    .select('enabled,valid_until,run_seconds,run_tool_calls,month_tool_calls,run_cost_micros,month_cost_micros')
    .eq('scope_kind', 'personal').eq('scope_id', owner).maybeSingle()
  if (error || data?.enabled !== true || !(Date.parse(data.valid_until) > Date.now()) ||
    ![data.run_seconds, data.run_tool_calls, data.month_tool_calls, data.run_cost_micros, data.month_cost_micros]
      .every(limit => Number.isSafeInteger(Number(limit)) && Number(limit) > 0)) {
    throw new Error('managed_browser_budget_blocked')
  }
}

export async function withManagedBrowserBudget<T>(
  rawOwner: string | undefined, sandboxName: string, work: (budget?: ManagedBrowserBudget) => Promise<T>,
): Promise<T> {
  if (process.env.GOGO_HACHI_ENFORCEMENT !== '1' && !currentGovernedRun() && !currentGovernedForeground()?.governanceRequired) {
    return work()
  }
  const identity = managedBrowserOwner(rawOwner)
  if (!identity) throw new Error('managed_browser_owner_unverified')
  const { telegramId, userId, suffix } = identity

  const readOwner = () => {
    const q = supabaseAdmin.from('users').select('id,telegram_id::text,access_status')
    return (userId ? q.eq('id', userId) : q.eq('telegram_id', telegramId!)).maybeSingle()
  }
  const record = await readOwner()
  const owner = record.data?.telegram_id
  const actorId = record.data?.id
  if (record.error || typeof owner !== 'string' || exactSessionOwnerId(owner) !== owner || typeof actorId !== 'string' ||
    (userId ? userId !== actorId : telegramId !== owner) ||
    ![browserSandboxNameFor(owner + suffix), browserSandboxNameFor(actorId + suffix)].includes(sandboxName)) {
    throw new Error('managed_browser_owner_unverified')
  }
  const selected = selectedModelOwner(owner)
  if (selected.kind === 'legacy') return work()
  if (selected.kind !== 'governed' || selected.owner !== owner || record.data?.access_status !== 'active') {
    throw new Error('managed_browser_owner_unverified')
  }

  const run = async () => {
    const active = currentGovernedRun()
    if (!active) bindGovernedForegroundOwner(owner, true)
    const deadline = Date.now() + 60_000
    const inTime = () => Date.now() < deadline && (active ? active.inTime() : foregroundInTime(owner))
    const authorize = async () => {
      if (!inTime() || selectedModelOwner(owner).kind !== 'governed' || (active && !await active.authorize())) return false
      const latest = await readOwner()
      if (latest.error || latest.data?.id !== actorId || latest.data.telegram_id !== owner || latest.data.access_status !== 'active') return false
      const level = await capabilityPermissionLevel(owner, 'browser')
      return ['read', 'draft', 'ask', 'auto'].includes(level) && inTime()
    }
    if (!await authorize()) throw new Error('managed_browser_budget_blocked')
    const runtime = active?.runtime ?? await foregroundRuntime(owner, () => openPersonalGovernedRuntimeForOwner(owner))
    if (!runtime) throw new Error('managed_browser_budget_blocked')
    return work(managedBrowserBudget(runtime, authorize, inTime))
  }
  return currentGovernedRun() ? run() : withGovernedForeground(run)
}
