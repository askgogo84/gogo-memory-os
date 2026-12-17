// Channel links (15 Dec 2026): the same AskGogo account from another messaging app.
//
// WhatsApp is closing to general-purpose assistants, so a person must be able to carry on in Telegram with the
// same memory, reminders and connected accounts. A Telegram chat id is NOT proof of who someone is in AskGogo:
// the person proves it by asking for a link from a place where they are already known (WhatsApp or the signed-in
// web app) and opening it in Telegram within 15 minutes. The code works once and only its hash is stored.
//
// Until a chat is linked it is its own, separate Telegram account, exactly as before. One more rule closes an old
// gap: a chat id that happens to equal the stored owner number of a WhatsApp account is never given that account.
import { createHash, randomBytes } from 'node:crypto'

export type LinkChannel = 'telegram'
export const LINK_CODE_MINUTES = 15
const ID = /^-?[1-9][0-9]{0,19}$/
const CODE = /^[A-Za-z0-9_-]{20,64}$/

export type LinkStore = {
  saveCode(row: { hash: string; channel: LinkChannel; owner: string; expiresAt: string }): Promise<void>
  /** Marks the code used and returns its owner, or null when it is unknown, expired or already used. */
  takeCode(hash: string, channel: LinkChannel, nowIso: string): Promise<string | null>
  /** 'ok' when this chat is now linked, 'exists' when the chat already had a link (read it to see whose). */
  addLink(channel: LinkChannel, externalId: string, owner: string): Promise<'ok' | 'exists'>
  readLink(channel: LinkChannel, externalId: string): Promise<string | null>
  dropLinks(channel: LinkChannel, owner: string): Promise<number>
  /** The chats linked to this owner, oldest first. */
  ownerChats(channel: LinkChannel, owner: string): Promise<string[]>
  /** The users row whose owner number equals this value, if any. */
  userRow(ownerId: string): Promise<{ platform: string | null; whatsapp_id: string | null } | null>
}

export const supabaseLinkStore: LinkStore = {
  async saveCode(row) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const { error } = await supabaseAdmin.from('channel_link_codes').insert({ code_hash: row.hash, channel: row.channel, owner_id: row.owner, expires_at: row.expiresAt })
    if (error) throw new Error('channel_link_code_save_failed')
  },
  async takeCode(hash, channel, nowIso) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const { data, error } = await supabaseAdmin.from('channel_link_codes').update({ used_at: nowIso })
      .eq('code_hash', hash).eq('channel', channel).is('used_at', null).gt('expires_at', nowIso).select('owner_id').maybeSingle()
    if (error) throw new Error('channel_link_code_read_failed')
    return data?.owner_id ? String(data.owner_id) : null
  },
  async addLink(channel, externalId, owner) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const { error } = await supabaseAdmin.from('channel_links').insert({ channel, external_id: externalId, owner_id: owner })
    if (!error) return 'ok'
    if (error.code === '23505') return 'exists'
    throw new Error('channel_link_save_failed')
  },
  async readLink(channel, externalId) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const { data, error } = await supabaseAdmin.from('channel_links').select('owner_id').eq('channel', channel).eq('external_id', externalId).maybeSingle()
    if (error) throw new Error('channel_link_read_failed')
    return data?.owner_id ? String(data.owner_id) : null
  },
  async dropLinks(channel, owner) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const { data, error } = await supabaseAdmin.from('channel_links').delete().eq('channel', channel).eq('owner_id', owner).select('id')
    if (error) throw new Error('channel_link_delete_failed')
    return (data || []).length
  },
  async ownerChats(channel, owner) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const { data, error } = await supabaseAdmin.from('channel_links').select('external_id').eq('channel', channel).eq('owner_id', owner).order('created_at', { ascending: true }).limit(5)
    if (error) throw new Error('channel_link_read_failed')
    return (data || []).map((r: any) => String(r.external_id))
  },
  async userRow(ownerId) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const { data, error } = await supabaseAdmin.from('users').select('platform, whatsapp_id').eq('telegram_id', ownerId).maybeSingle()
    if (error) throw new Error('channel_link_user_read_failed')
    return data ? { platform: data.platform ?? null, whatsapp_id: data.whatsapp_id ?? null } : null
  },
}

const sha = (code: string) => createHash('sha256').update(code, 'utf8').digest('hex')

/** The bot's public @name, without the @. Empty when Telegram is not switched on. */
export function telegramBotName(env: Record<string, string | undefined> = process.env): string {
  const name = String(env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, '')
  return /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(name) ? name : ''
}

/** What the person typed, in WhatsApp or the web app: 'link' / 'unlink' / null. Whole-message matches only. */
export function telegramLinkAsk(text: string): 'link' | 'unlink' | null {
  const t = String(text || '').trim().toLowerCase().replace(/[.!?]+$/g, '').replace(/\s+/g, ' ')
  if (t.length > 60) return null
  if (/^(?:please )?(?:unlink|disconnect|remove|stop) (?:my )?telegram(?: please)?$/.test(t)) return 'unlink'
  if (/^(?:please )?(?:link|connect|add|set ?up|use|open|start) (?:my |me (?:to|on) )?telegram(?: please)?$/.test(t)) return 'link'
  if (/^(?:please )?(?:move|switch|shift|take) (?:me |my account |my chat )?(?:to|onto|over to) telegram(?: please)?$/.test(t)) return 'link'
  if (/^telegram link$/.test(t)) return 'link'
  return null
}

/** Makes a one-time link for this owner. Returns null when Telegram is not switched on or the owner is not exact. */
export async function issueTelegramLink(owner: string | number, deps: { store?: LinkStore; env?: Record<string, string | undefined>; now?: number; random?: () => Buffer } = {}): Promise<string | null> {
  const bot = telegramBotName(deps.env), id = String(owner)
  if (!bot || !ID.test(id)) return null
  const code = (deps.random ? deps.random() : randomBytes(24)).toString('base64url')
  const now = deps.now ?? Date.now()
  await (deps.store || supabaseLinkStore).saveCode({ hash: sha(code), channel: 'telegram', owner: id, expiresAt: new Date(now + LINK_CODE_MINUTES * 60_000).toISOString() })
  return `https://t.me/${bot}?start=${code}`
}

export function telegramLinkReply(url: string): string {
  return `Open this in Telegram to carry on there with the same memory, reminders and connected accounts:\n\n${url}\n\nThe link works once and expires in ${LINK_CODE_MINUTES} minutes. Don't forward it: whoever opens it gets your AskGogo chat. To undo it later, say "unlink telegram".`
}
export const TELEGRAM_UNLINKED = 'Done. Telegram is no longer linked to your AskGogo account.'
export const TELEGRAM_NOT_LINKED = 'No Telegram chat is linked to your AskGogo account.'

/** Removes every Telegram chat linked to this owner. */
export async function unlinkTelegram(owner: string | number, deps: { store?: LinkStore } = {}): Promise<string> {
  const id = String(owner)
  if (!ID.test(id)) return TELEGRAM_NOT_LINKED
  return (await (deps.store || supabaseLinkStore).dropLinks('telegram', id)) > 0 ? TELEGRAM_UNLINKED : TELEGRAM_NOT_LINKED
}

/** The code in "/start <code>", or null. A bare "/start" is not a link attempt. */
export function telegramStartCode(text: string): string | null {
  const m = String(text || '').trim().match(/^\/start(?:@[A-Za-z0-9_]+)?\s+(\S+)$/)
  return m && CODE.test(m[1]) ? m[1] : null
}

export const TELEGRAM_LINKED = 'Linked. This chat is now your AskGogo: same memory, reminders and connected accounts. Say hi to carry on.'
export const TELEGRAM_LINK_STALE = 'That link has expired or was already used. Ask for a fresh one: say "link telegram" in your AskGogo chat or in the app, then open the new link here.'
export const TELEGRAM_LINK_OTHER = 'This Telegram chat is already linked to a different AskGogo account. Say "unlink telegram" in that account first.'
export const TELEGRAM_LINK_NEEDED = 'To use AskGogo here, link this chat to your account first: say "link telegram" in your AskGogo chat or in the app, then open the link it gives you.'

/** Redeems "/start <code>" for this chat. The code is spent even if the link then fails: it never works twice. */
export async function redeemTelegramLink(code: string, chatId: string, deps: { store?: LinkStore; now?: number } = {}): Promise<{ ok: boolean; text: string }> {
  const store = deps.store || supabaseLinkStore
  if (!CODE.test(code) || !ID.test(chatId)) return { ok: false, text: TELEGRAM_LINK_STALE }
  const owner = await store.takeCode(sha(code), 'telegram', new Date(deps.now ?? Date.now()).toISOString())
  if (!owner || !ID.test(owner)) return { ok: false, text: TELEGRAM_LINK_STALE }
  if ((await store.addLink('telegram', chatId, owner)) === 'exists') {
    const current = await store.readLink('telegram', chatId)
    if (current !== owner) return { ok: false, text: TELEGRAM_LINK_OTHER }
  }
  return { ok: true, text: TELEGRAM_LINKED }
}

/**
 * Whose account a Telegram chat speaks for.
 *   linked  the chat was linked to an AskGogo owner: use that owner.
 *   own     no link, and the chat id is free or already a Telegram-only account: the chat is its own account.
 *   blocked no link, but the chat id equals the owner number of an account that belongs to a WhatsApp number.
 *           That is a coincidence of numbers, never proof of identity, so the chat gets nothing until it is linked.
 * A failed read throws: the caller must not fall back to guessing.
 */
export async function telegramOwnerFor(chatId: string, deps: { store?: LinkStore } = {}): Promise<{ kind: 'linked' | 'own'; id: string } | { kind: 'blocked' }> {
  const store = deps.store || supabaseLinkStore
  if (!ID.test(chatId)) throw new Error('telegram_owner_identity_invalid')
  const linked = await store.readLink('telegram', chatId)
  if (linked) { if (!ID.test(linked)) throw new Error('telegram_owner_identity_invalid'); return { kind: 'linked', id: linked } }
  const row = await store.userRow(chatId)
  if (row && (row.whatsapp_id || (row.platform && row.platform !== 'telegram'))) return { kind: 'blocked' }
  return { kind: 'own', id: chatId }
}
