import { isSuppressed } from '@/lib/bot/handlers/reminder-optout'
import { deliverNotification } from '@/lib/services/notification-delivery'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { governedOutcomeMessage, sendGovernedOutcomeMessage, type WhatsAppPurpose } from './governed-whatsapp-delivery'

// Proactive producers own their stable claim and recheck their source immediately before dispatch.
export async function deliverProactiveWhatsApp(input: {
  key: string
  owner: string
  phone: string
  text: string
  purpose: WhatsAppPurpose
  source?: 'watch_alert'
  ready: () => Promise<boolean>
  accepted?: (id: string) => Promise<void>
}) {
  const { key, owner, phone, text, purpose, accepted } = input
  const deadline = Date.now() + 20_000
  let request: ReturnType<typeof governedOutcomeMessage> = null
  const ready = async () => {
    if (Date.now() >= deadline) return false
    const { data, error } = await supabaseAdmin.from('users').select('telegram_id,whatsapp_id,access_status')
      .eq('telegram_id', owner).maybeSingle()
    if (error) throw new Error('proactive_whatsapp_owner_read_failed')
    return String(data?.telegram_id ?? '') === owner && data?.access_status === 'active' &&
      String(data.whatsapp_id || '').trim() === phone && !await isSuppressed(owner, phone) && await input.ready()
  }
  return deliverNotification({
    key, source: input.source ?? 'proactive_notice', owner, channel: 'whatsapp',
    due: new Date().toISOString(), deadline, ready, accepted,
    prepare: async token => {
      request = governedOutcomeMessage(phone, text, token, undefined, purpose)
      if (!request) throw new Error('proactive_whatsapp_template_unavailable')
    },
    send: async token => {
      if (!request) throw new Error('proactive_whatsapp_request_unavailable')
      return sendGovernedOutcomeMessage({ owner, to: phone, text, token, request, purpose, authorize: ready })
    },
  })
}
