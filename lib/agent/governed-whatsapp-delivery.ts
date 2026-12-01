import { recordMeterEvent } from '@/lib/metering/record'
import { maskOutboundIdentifiers } from '@/lib/security/outbound-identifiers'
import { sanitizeMarkdownForWhatsApp } from '@/lib/whatsapp'
import { metaGraphBase, metaTemplatePayload, metaTextPayload } from '@/lib/channels/whatsapp-provider/meta'
import { isMetaMessageId, waProviderFor } from '@/lib/channels/whatsapp-provider/provider'
import { deliveryCallbackUrl, persistAcceptedChunk } from '@/lib/services/delivery-callback'
import { GovernedWhatsAppBlocked } from '@/lib/services/delivery-state'
import { bindGovernedForegroundOwner, currentGovernedRun, foregroundInTime, foregroundRuntime, withGovernedForeground } from './governed-run-context'
import { selectedModelOwner } from './governed-model-call'
import { openPersonalGovernedRuntimeForOwner } from './governed-runtime'
import { capabilityPermissionLevel } from './adaptive-autonomy'
import { evaluateAgentExecutionPolicy } from './policy'
import type { WhatsAppOperation } from './governed-connector-shapes'

export type WhatsAppPurpose = 'outcome' | 'watch' | 'reminder' | 'followup-template' | 'briefing-template' | 'background-outcome' | 'pulse-template' | 'reengage-template' | { reminderTemplate: 'plain' | 'buttons' }
type Env = Record<string, string | undefined>
type MessageRequest = { operation: WhatsAppOperation; url: string; headers: Record<string, string>; body: string }

function whatsappAddress(value: unknown): string | null {
  const digits = /^(?:whatsapp:)?\+?([1-9]\d{7,14})$/i.exec(String(value ?? '').trim())?.[1]
  return digits ? 'whatsapp:+' + digits : null
}

export function governedOutcomeMessage(to: string, text: string, token: string, env: Env = process.env, purpose: WhatsAppPurpose = 'outcome'): MessageRequest | null {
  const recipient = whatsappAddress(to)
  const body = sanitizeMarkdownForWhatsApp(maskOutboundIdentifiers(text)).trim()
  if (!recipient || !body || body.length > 1550 || !/^[a-f0-9-]{36}$/i.test(token)) return null
  const followup = purpose === 'followup-template'
  const briefing = purpose === 'briefing-template'
  const pulse = purpose === 'pulse-template'
  const reengage = purpose === 'reengage-template'
  const requiresTemplate = briefing || pulse || reengage || purpose === 'background-outcome'
  const reminderTemplate = typeof purpose === 'object' ? purpose.reminderTemplate : purpose === 'followup-template' ? 'plain' : null
  const reminder = purpose === 'reminder' || typeof purpose === 'object'
  const label = body.replace(/\s+/g, ' ').slice(0, 400)
  if (waProviderFor(recipient, env) === 'meta') {
    const phoneId = env.GOGO_META_WA_PHONE_ID?.trim()
    const credential = env.GOGO_META_WA_TOKEN?.trim()
    if (!phoneId || !/^\d{5,20}$/.test(phoneId) || !credential || !/^[^\s]{1,4096}$/.test(credential)) return null
    const template = pulse ? env.GOGO_META_TPL_PULSE?.trim()
      : reengage ? env.GOGO_META_TPL_REENGAGE?.trim()
      : briefing ? env.GOGO_META_TPL_DAILY_BRIEF?.trim()
      : reminderTemplate === 'buttons' ? (env.GOGO_META_TPL_REMINDER_BUTTONS?.trim() || 'gogo_reminder_buttons_v1')
      : reminderTemplate === 'plain' ? (env.GOGO_META_TPL_REMINDER?.trim() || 'gogo_reminder_v1')
        : (purpose === 'outcome' || purpose === 'background-outcome') ? env.GOGO_META_TPL_TASK_OUTCOME : undefined
    if (requiresTemplate && !template) return null
    const language = (pulse ? env.GOGO_META_TPL_PULSE_LANGUAGE : reengage ? env.GOGO_META_TPL_REENGAGE_LANGUAGE : briefing ? env.GOGO_META_TPL_DAILY_BRIEF_LANGUAGE : reminder || followup ? env.GOGO_META_TPL_LANG : env.GOGO_META_TPL_TASK_OUTCOME_LANGUAGE)?.trim() || 'en'
    if (template !== undefined && (!/^[a-z][a-z0-9_]{0,127}$/.test(template.trim()) || !/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(language))) return null
    const payload = metaTextPayload(recipient, body)
    payload.text.preview_url = false
    const message = template === undefined ? payload : metaTemplatePayload(recipient, template.trim(), {
      language, ...(reminderTemplate || briefing || pulse ? { bodyParams: [label] } : {}),
      ...(reminderTemplate === 'buttons' ? { quickReplyPayloads: ['done', 'snooze_10', 'move_8pm'] } : {}),
    })
    const operation = pulse ? 'whatsapp.meta.pulse.template' : reengage ? 'whatsapp.meta.reengage.template'
      : briefing ? 'whatsapp.meta.briefing.template' : followup ? 'whatsapp.meta.followup.template'
      : reminder ? (reminderTemplate ? 'whatsapp.meta.reminder.template' : 'whatsapp.meta.reminder.send')
      : purpose === 'watch' ? 'whatsapp.meta.watch.send' : template === undefined ? 'whatsapp.meta.outcome.send' : 'whatsapp.meta.outcome.template'
    return { operation, url: metaGraphBase(env) + '/' + phoneId + '/messages',
      headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' }, body: JSON.stringify(message) }
  }

  const templateSid = pulse ? env.GOGO_TWILIO_TPL_PULSE?.trim()
    : reengage ? env.GOGO_TWILIO_TPL_REENGAGE?.trim()
    : briefing ? env.GOGO_TWILIO_TPL_DAILY_BRIEF?.trim()
    : reminderTemplate === 'buttons' ? env.TWILIO_REMINDER_BUTTONS_CONTENT_SID?.trim()
    : reminderTemplate === 'plain' ? env.TWILIO_REMINDER_CONTENT_SID?.trim()
      : (purpose === 'outcome' || purpose === 'background-outcome') ? env.GOGO_TWILIO_TPL_TASK_OUTCOME?.trim() : undefined
  if ((reminderTemplate || requiresTemplate) && !templateSid) return null
  if (templateSid !== undefined && !/^HX[a-f0-9]{32}$/i.test(templateSid)) return null
  const from = whatsappAddress(env.TWILIO_WHATSAPP_NUMBER)
  const account = env.TWILIO_ACCOUNT_SID?.trim()
  const credential = env.TWILIO_AUTH_TOKEN?.trim()
  if (!from || !account || !/^AC[a-f0-9]{32}$/i.test(account) || !credential || !/^[^\s]{1,256}$/.test(credential)) return null
  try {
    const callback = new URL(deliveryCallbackUrl(env.TWILIO_STATUS_CALLBACK_URL?.trim() || '', token))
    if (callback.protocol !== 'https:' || callback.username || callback.password || callback.hash) return null
    const operation = pulse ? 'whatsapp.twilio.pulse.template' : reengage ? 'whatsapp.twilio.reengage.template'
      : briefing ? 'whatsapp.twilio.briefing.template' : followup ? 'whatsapp.twilio.followup.template'
      : reminder ? (reminderTemplate ? 'whatsapp.twilio.reminder.template' : 'whatsapp.twilio.reminder.send')
      : purpose === 'watch' ? 'whatsapp.twilio.watch.send' : templateSid ? 'whatsapp.twilio.outcome.template' : 'whatsapp.twilio.outcome.send'
    return { operation, url: 'https://api.twilio.com/2010-04-01/Accounts/' + account + '/Messages.json',
      headers: { Authorization: 'Basic ' + Buffer.from(account + ':' + credential).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: recipient, From: from, ...(templateSid ? { ContentSid: templateSid } : { Body: body }),
        ...(reminderTemplate || briefing || pulse ? { ContentVariables: JSON.stringify({ '1': label }) } : {}), StatusCallback: callback.href }).toString() }
  } catch { return null }
}

export function governedOutcomeMessageId(operation: WhatsAppOperation, response: unknown): string | null {
  if (!response || typeof response !== 'object') return null
  if (operation.startsWith('whatsapp.meta.')) {
    const messages = (response as { messages?: unknown }).messages
    if (!Array.isArray(messages) || messages.length !== 1) return null
    const id = messages[0]?.id
    return typeof id === 'string' && id.length <= 512 && isMetaMessageId(id) ? id : null
  }
  const id = (response as { sid?: unknown }).sid
  return typeof id === 'string' && /^(?:SM|MM)[a-f0-9]{32}$/i.test(id) ? id : null
}

export async function governedTaskOutcomeAllowed(owner: string): Promise<boolean> {
  const permissionLevel = await capabilityPermissionLevel(owner, 'tasks')
  return evaluateAgentExecutionPolicy({ capability: 'tasks', permissionLevel, mode: 'execute', risk: 'low', irreversible: false }).allowed
}

export { GovernedWhatsAppBlocked }

export async function sendGovernedOutcomeMessage(p: { owner: string; to: string; text: string; token: string; request: MessageRequest; purpose?: WhatsAppPurpose; authorize: () => Promise<boolean> }): Promise<string> {
  return withGovernedForeground(async () => {
    bindGovernedForegroundOwner(p.owner, true)
    const active = currentGovernedRun()
    const inTime = () => foregroundInTime(p.owner) && (!active || active.inTime())
    const authorized = async () => {
      const selected = selectedModelOwner(p.owner)
      if (!inTime() || selected.kind !== 'governed' || selected.owner !== p.owner) return false
      const reminder = p.purpose === 'reminder' || typeof p.purpose === 'object'
      if (!await (reminder ? capabilityPermissionLevel(p.owner, 'reminders').then(level =>
        evaluateAgentExecutionPolicy({ capability: 'reminders', permissionLevel: level, mode: 'execute', risk: 'low', irreversible: false }).allowed)
        : governedTaskOutcomeAllowed(p.owner)) || !await p.authorize()) return false
      return JSON.stringify(governedOutcomeMessage(p.to, p.text, p.token, process.env, p.purpose)) === JSON.stringify(p.request)
    }
    const runtime = active?.runtime ?? await foregroundRuntime(p.owner, () => openPersonalGovernedRuntimeForOwner(p.owner))
    if (!runtime || !await authorized()) throw new GovernedWhatsAppBlocked('governed_whatsapp_unavailable')
    const { operation, url, headers, body } = p.request
    const result = await runtime.boundedConnector(operation, url, 'POST', authorized, async () => {
      const response = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(8000) })
      if (!response.ok) throw Error('governed_whatsapp_provider_response')
      const id = governedOutcomeMessageId(operation, await response.json())
      if (!id) throw Error('governed_whatsapp_receipt_invalid')
      return id
    }, inTime)
    if (result.state === 'blocked') throw new GovernedWhatsAppBlocked('governed_whatsapp_blocked')
    if (result.state !== 'completed') throw Error('governed_whatsapp_' + result.state)
    void recordMeterEvent({
      vendor: operation.startsWith('whatsapp.meta.') ? 'meta' : 'twilio',
      category: 'whatsapp.outbound',
      metadata: { template: operation.endsWith('.template') },
    }, p.owner).catch(() => {})
    await persistAcceptedChunk(result.value, p.token, 1, 1)
    return result.value
  }, 15_000)
}
