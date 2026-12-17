// When WhatsApp is no longer available to AskGogo (18 Dec 2026).
//
// Meta removed general-purpose assistants from WhatsApp in India in December; AskGogo still works there today. If the
// number is cut, the owner sets GOGO_WHATSAPP_OFF=1 and every message AskGogo would have sent on WhatsApp to a person
// who linked Telegram goes to that Telegram chat instead: reminders, alerts, briefings and replies.
//
//   - Off by default: without the setting this module does nothing and is not even loaded.
//   - Only a person who linked Telegram themselves is moved. Everyone else is still tried on WhatsApp, so a wrong
//     switch cannot silence people who have nowhere else to be reached.
//   - The text has already been through the outbound identifier mask before it gets here.
//   - Login codes are never moved: a code goes only where the person asked for it.
export type OffDeps = {
  env?: Record<string, string | undefined>
  ownerFor?: (whatsappAddress: string) => Promise<string | null>
  chatsFor?: (owner: string) => Promise<string[]>
  send?: (chatId: number, text: string) => Promise<any>
  push?: (owner: string, message: { body: string }) => Promise<number>
}

export function whatsAppIsOff(env: Record<string, string | undefined> = process.env): boolean {
  return env.GOGO_WHATSAPP_OFF === '1'
}

function candidates(address: string): string[] {
  const e164 = String(address || '').trim().replace(/^whatsapp:/, '')
  const digits = e164.replace(/\D/g, '')
  if (digits.length < 10 || digits.length > 15) return []
  return Array.from(new Set([`whatsapp:+${digits}`, `+${digits}`, digits, `whatsapp:${e164}`, e164]))
}

async function defaultOwnerFor(address: string): Promise<string | null> {
  const list = candidates(address)
  if (!list.length) return null
  const { supabaseAdmin } = await import('@/lib/supabase-admin')
  const { data, error } = await supabaseAdmin.from('users').select('telegram_id').in('whatsapp_id', list).limit(5)
  if (error) throw new Error('whatsapp_off_owner_read_failed')
  const owners = new Set((data || []).filter((r: any) => r?.telegram_id != null).map((r: any) => String(r.telegram_id)))
  // One number, one account. Anything else is not safe to redirect.
  return owners.size === 1 ? [...owners][0] : null
}

/**
 * Sends `text` to the person's linked Telegram chat instead of WhatsApp and returns a receipt in the shape callers
 * read from a WhatsApp send ({ sid, status }); or returns null when this message should go to WhatsApp as usual.
 * A failed look-up returns null (try WhatsApp). A failed Telegram send throws: the message was not delivered.
 */
export async function sendInsteadOfWhatsApp(toNumber: string, text: string, deps: OffDeps = {}): Promise<{ sid: string; status: string; channel: 'telegram' | 'push' } | null> {
  if (!whatsAppIsOff(deps.env)) return null
  const body = String(text || '').trim()
  if (!body) return null
  let chat: string | undefined, owner: string | null = null
  try {
    owner = await (deps.ownerFor || defaultOwnerFor)(toNumber)
    if (!owner) return null
    const chats = deps.chatsFor ? await deps.chatsFor(owner) : await import('./links').then(m => m.supabaseLinkStore.ownerChats('telegram', owner))
    chat = chats.find(c => /^-?[1-9][0-9]{0,19}$/.test(c))
  } catch (err: any) {
    console.error('WHATSAPP_OFF_LOOKUP_FAILED:', String(err?.message || err).slice(0, 80))
    return null
  }
  if (!chat || !String((deps.env || process.env).TELEGRAM_BOT_TOKEN || '').trim()) {
    // No Telegram: ring the installed app instead, if this person switched notifications on there.
    try {
      const reached = owner ? await (deps.push || (await import('@/lib/push/web-push')).notifyOwner)(owner, { body }) : 0
      if (reached > 0) return { sid: `push:${Date.now()}`, status: 'sent', channel: 'push' }
    } catch (err: any) {
      console.error('WHATSAPP_OFF_PUSH_FAILED:', String(err?.message || err).slice(0, 80))
    }
    return null
  }
  const send = deps.send || (await import('./telegram')).sendTelegramMessage
  let last: any = null
  // Telegram holds 4,096 characters a message.
  for (let i = 0; i < body.length; i += 3900) last = await send(Number(chat), body.slice(i, i + 3900))
  console.log('WHATSAPP_OFF_SENT_TELEGRAM:', JSON.stringify({ parts: Math.ceil(body.length / 3900) }))
  return { sid: `tg:${last?.result?.message_id ?? Date.now()}`, status: 'sent', channel: 'telegram' }
}
