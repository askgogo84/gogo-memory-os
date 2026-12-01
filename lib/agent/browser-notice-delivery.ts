import { supabaseAdmin } from '@/lib/supabase-admin'
import { isSuppressed } from '@/lib/bot/handlers/reminder-optout'
import { deliverNotification } from '@/lib/services/notification-delivery'
import { deliveryRpc } from '@/lib/services/reminder-delivery'
import { selectedModelOwner } from './governed-model-call'
import { governedOutcomeMessage, sendGovernedOutcomeMessage } from './governed-whatsapp-delivery'

const purpose = 'background-outcome'
const notices = {
  secure_browser: 'Your browser task update is available in AskGogo.',
  train_research: 'Your train research update is available in AskGogo.',
  restaurant_reservation_research: 'Your reservation research update is available in AskGogo.',
}
const noticeTypes = Object.keys(notices)
const states = ['paused', 'waiting_approval', 'completed', 'failed']

export async function deliverBrowserNotice(runId: string, owner: string, expectedKey?: string) {
  const selection = selectedModelOwner(owner)
  if (selection.kind !== 'governed') return 'skipped'
  const [run, recipient] = await Promise.all([
    supabaseAdmin.from('agent_runs').select('id,telegram_id,type,status,updated_at')
      .eq('id', runId).eq('telegram_id', owner).in('type', noticeTypes).maybeSingle(),
    supabaseAdmin.from('users').select('telegram_id,whatsapp_id,access_status').eq('telegram_id', owner).maybeSingle(),
  ])
  const version = run.data?.updated_at
  const timestamp = Date.parse(version || '')
  const status = run.data?.status
  const type = run.data?.type as keyof typeof notices | undefined
  const phone = recipient.data?.whatsapp_id
  if (run.error || recipient.error || !type || !Object.hasOwn(notices,type) || !status || !states.includes(status) || !Number.isSafeInteger(timestamp) ||
      String(run.data?.telegram_id) !== owner || String(recipient.data?.telegram_id) !== owner ||
      recipient.data?.access_status !== 'active' || !phone) return 'skipped'
  const notice = notices[type]
  const key = 'browser_notice/' + runId + '/' + timestamp
  if (expectedKey && expectedKey !== key) return 'skipped'
  const deadline = Date.now() + 20_000
  let request: ReturnType<typeof governedOutcomeMessage> = null
  const ready = async () => {
    const [fresh, user] = await Promise.all([
      supabaseAdmin.from('agent_runs').select('telegram_id,status,updated_at')
        .eq('id', runId).eq('telegram_id', owner).eq('type', type).maybeSingle(),
      supabaseAdmin.from('users').select('telegram_id,whatsapp_id,access_status').eq('telegram_id', owner).maybeSingle(),
    ])
    if (fresh.error || user.error) throw new Error('browser_notice_readback_failed')
    return Date.now() < deadline && String(fresh.data?.telegram_id) === owner &&
      fresh.data?.status === status && fresh.data.updated_at === version &&
      String(user.data?.telegram_id) === owner && user.data?.access_status === 'active' &&
      user.data.whatsapp_id === phone && !await isSuppressed(owner, phone)
  }
  return deliverNotification({
    key, source: 'browser_notice', owner, channel: 'whatsapp', due: version, deadline, ready,
    prepare: async token => {
      request = governedOutcomeMessage(phone, notice, token, undefined, purpose)
      if (!request) throw new Error('browser_notice_template_unavailable')
    },
    begin: async token => await deliveryRpc('begin_browser_notice_delivery', {
      p_key: key, p_token: token, p_run: runId, p_status: status, p_updated_at: version,
    }) === true,
    send: async token => {
      if (!request) throw new Error('browser_notice_request_unavailable')
      return sendGovernedOutcomeMessage({ owner, to: phone, text: notice, token, request, purpose, authorize: ready })
    },
  })
}

export async function retryBrowserNotices(deadline: number) {
  const { data, error } = await supabaseAdmin.rpc('due_browser_notice_deliveries', { p_limit: 5 })
  if (error) throw new Error('browser_notice_queue_unavailable')
  for (const job of data || []) {
    if (Date.now() >= deadline) break
    await deliverBrowserNotice(job.run_id, job.owner_id, job.delivery_key)
  }
}
