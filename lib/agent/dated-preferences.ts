import { isSecretShapedMemory } from '@/lib/bot/memory-redaction'
import { exactSessionOwnerId } from '@/lib/dashboard/owner-identity'
import { supabaseAdmin } from '@/lib/supabase-admin'

type Surface = 'dashboard' | 'whatsapp'

function subjectKey(subject: string): string {
  return subject.trim().replace(/\s+/g, ' ').toLowerCase()
}

function preferenceDate(text: string, now: Date, timezone: string): string | null {
  if (text.toLowerCase() === 'last month') {
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: 'numeric' })
      .formatToParts(now)
    const year = Number(local.find(part => part.type === 'year')?.value)
    const month = Number(local.find(part => part.type === 'month')?.value)
    return new Date(Date.UTC(year, month - 1, 0)).toISOString().slice(0, 10)
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || text.startsWith('0000')) return null
  const date = new Date(text + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : null
}

async function datedPreference(owner: string, action: string, subject: string | null, date: string | null, value: string | null, surface: Surface | null) {
  return supabaseAdmin.rpc('gogo_dated_preference', {
    p_owner: owner, p_action: action, p_subject: subject, p_on: date, p_value: value, p_source: surface,
  })
}

export async function forgetDatedPreferences(rawOwner: string | number, subject?: string): Promise<number> {
  const owner = exactSessionOwnerId(rawOwner)
  if (!owner) throw new Error('dated_memory_owner_unavailable')
  const result = await datedPreference(owner, subject === undefined ? 'clear' : 'forget', subject === undefined ? null : subjectKey(subject), null, null, null)
  // Previous schema versions have no dated rows to erase.
  if (result.error?.code === 'PGRST202') return 0
  if (result.error || result.data?.state !== 'forgotten') throw new Error('dated_memory_forget_unverified')
  return Number(result.data.count)
}

export async function handleDatedPreference(rawOwner: string | number, text: string, surface: Surface, timezone = 'Asia/Kolkata', now = new Date()): Promise<string> {
  const usage = 'Use “remember dated preference meeting time effective 2026-11-01 = mornings”, “show dated preference meeting time as of last month”, or “forget dated preference meeting time”.'
  const owner = exactSessionOwnerId(rawOwner)
  if (!owner) return 'I couldn’t verify the owner of this dated preference.'
  const save = /^remember (?:my )?dated preference (.+?) effective (\d{4}-\d{2}-\d{2})\s*=\s*(.+)$/i.exec(text)
  const read = /^show (?:my )?dated preference (.+?) as of (\d{4}-\d{2}-\d{2}|last month)[?]?$/i.exec(text)
  const forget = /^forget (?:my )?dated preference (.+)$/i.exec(text)
  const match = save || read || forget
  if (!match) return usage
  const subject = subjectKey(match[1])
  const value = save?.[3].trim() ?? null
  if (!subject || subject.length > 80 || (value !== null && (!value || value.length > 400))) return usage
  if (save && isSecretShapedMemory(subject + ' ' + value)) return 'Use the Vault for credentials and sensitive identifiers.'
  try {
    const date = forget ? null : preferenceDate(match[2], now, timezone)
    if (!forget && !date) return 'Enter a valid effective date in YYYY-MM-DD format.'
    const { data, error } = await datedPreference(owner, save ? 'save' : read ? 'read' : 'forget', subject, date, value, surface)
    if (error) return 'Dated preferences are unavailable right now.'
    switch (data?.state) {
      case 'saved': return `Saved your dated preference for ${subject}, effective ${date}.`
      case 'found': return `As of ${date}, your preference for ${subject} was ${data.value}. Effective ${data.effectiveOn}. Saved from ${data.source} on ${String(data.recordedAt).slice(0,10)} (UTC).`
      case 'missing': return `I found no dated preference for ${subject} as of ${date}.`
      case 'conflict': return 'A different version already exists on that date. Use a new effective date, or forget that preference to remove its history.'
      case 'forgotten': return data.count ? `Removed all dated versions of your preference for ${subject}.` : `I found no dated preference for ${subject}.`
      case 'disabled': return 'Memory is off. Say “memory on” to use dated preferences.'
      default: return 'Dated preferences are unavailable right now.'
    }
  } catch {
    return 'Dated preferences are unavailable right now.'
  }
}
