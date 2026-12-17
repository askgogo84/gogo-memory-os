import { createHmac, randomBytes, randomInt } from 'crypto'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { sendWhatsAppAuthOtp } from '@/lib/whatsapp'

const OTP_TTL_MS = 5 * 60 * 1000
const OTP_MAX_ATTEMPTS = 5
const OTP_ISSUE_LIMIT_PER_HOUR = 5
const OTP_RESEND_COOLDOWN_MS = 30 * 1000

function normalizePhone(input: string): string | null {
  const raw = String(input || '').trim()
  if (!raw) return null
  const digits = raw.replace(/\D/g, '')
  if (digits.length < 10 || digits.length > 15) return null
  const e164 = raw.startsWith('+') ? `+${digits}` : digits.length === 10 ? `+91${digits}` : `+${digits}`
  return `whatsapp:${e164}`
}

function phoneLookupCandidates(whatsappId: string): string[] {
  const e164 = whatsappId.replace(/^whatsapp:/, '')
  const digits = e164.replace(/\D/g, '')
  return Array.from(new Set([whatsappId, e164, digits]))
}

function otpPepper(): string | null {
  return (process.env.DASHBOARD_OTP_PEPPER || '').trim() || null
}

function hashOtp(challengeId: string, otp: string): string | null {
  const pepper = otpPepper()
  if (!pepper) return null
  return createHmac('sha256', pepper).update(`${challengeId}:${otp}`).digest('hex')
}

function makeOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

function makeChallengeId(): string {
  return randomBytes(18).toString('base64url')
}

export type OtpIssueResult =
  | { ok: true; challengeId: string; retryAfterSeconds: number }
  | { ok: false; reason: 'invalid' | 'throttled' | 'misconfigured' | 'error'; retryAfterSeconds?: number }

export async function issueDashboardOtp(phoneInput: string, requestIpHash?: string | null): Promise<OtpIssueResult> {
  const whatsappId = normalizePhone(phoneInput)
  if (!whatsappId) return { ok: false, reason: 'invalid' }
  if (!otpPepper()) {
    console.error('DASHBOARD_OTP_PEPPER_MISSING')
    return { ok: false, reason: 'misconfigured' }
  }

  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const { data: recent, error: recentError } = await supabaseAdmin
    .from('dashboard_otp_challenges')
    .select('created_at')
    .eq('whatsapp_id', whatsappId)
    .gte('created_at', oneHourAgo)
    .order('created_at', { ascending: false })
    .limit(OTP_ISSUE_LIMIT_PER_HOUR)

  if (recentError) {
    console.error('DASHBOARD_OTP_RATE_READ_FAILED:', recentError)
    return { ok: false, reason: 'error' }
  }

  if ((recent || []).length >= OTP_ISSUE_LIMIT_PER_HOUR) {
    return { ok: false, reason: 'throttled', retryAfterSeconds: 3600 }
  }

  const latestAt = recent?.[0]?.created_at ? new Date(recent[0].created_at).getTime() : 0
  const cooldownLeft = OTP_RESEND_COOLDOWN_MS - (Date.now() - latestAt)
  if (latestAt && cooldownLeft > 0) {
    return { ok: false, reason: 'throttled', retryAfterSeconds: Math.ceil(cooldownLeft / 1000) }
  }

  // Existing users were historically stored in more than one WhatsApp format
  // (for example `whatsapp:+91...` and `+91...`). Resolve across those formats
  // and prefer the row that is actually linked to a dashboard telegram_id.
  const { data: matchedUsers, error: userError } = await supabaseAdmin
    .from('users')
    .select('*')
    .in('whatsapp_id', phoneLookupCandidates(whatsappId))
    .limit(10)

  if (userError) {
    console.error('DASHBOARD_OTP_USER_LOOKUP_FAILED:', userError)
    return { ok: false, reason: 'error' }
  }

  const user = (matchedUsers || []).find((row: any) => row?.telegram_id != null) || matchedUsers?.[0] || null

  const challengeId = makeChallengeId()
  const otp = makeOtp()
  const otpHash = hashOtp(challengeId, otp)
  if (!otpHash) return { ok: false, reason: 'misconfigured' }

  const { error: insertError } = await supabaseAdmin
    .from('dashboard_otp_challenges')
    .insert({
      challenge_id: challengeId,
      whatsapp_id: whatsappId,
      telegram_id: user?.telegram_id != null ? String(user.telegram_id) : null,
      otp_hash: otpHash,
      expires_at: new Date(Date.now() + OTP_TTL_MS).toISOString(),
      request_ip_hash: requestIpHash || null,
    })

  if (insertError) {
    console.error('DASHBOARD_OTP_INSERT_FAILED:', insertError)
    return { ok: false, reason: 'error' }
  }

  // Unknown numbers get no message, but the caller receives the same generic
  // success shape so the login form cannot be used for account enumeration.
  if (user?.telegram_id != null && (user as any)?.access_status !== 'blocked') {
    try {
      await sendWhatsAppAuthOtp(whatsappId, otp)
    } catch (error) {
      console.error('DASHBOARD_OTP_SEND_FAILED:', error)
      return { ok: false, reason: 'error' }
    }
  }

  return { ok: true, challengeId, retryAfterSeconds: 30 }
}

export type OtpVerifyResult =
  | { ok: true; telegramId: string }
  | { ok: false; reason: 'invalid' | 'expired' | 'locked' | 'misconfigured' | 'error' }

export async function verifyDashboardOtp(challengeIdInput: string, otpInput: string): Promise<OtpVerifyResult> {
  const challengeId = String(challengeIdInput || '').trim()
  const otp = String(otpInput || '').replace(/\D/g, '').slice(0, 6)
  if (!challengeId || otp.length !== 6) return { ok: false, reason: 'invalid' }

  const expectedHash = hashOtp(challengeId, otp)
  if (!expectedHash) return { ok: false, reason: 'misconfigured' }

  const { data, error } = await supabaseAdmin
    .from('dashboard_otp_challenges')
    .select('challenge_id, telegram_id, otp_hash, expires_at, consumed_at, attempts')
    .eq('challenge_id', challengeId)
    .maybeSingle()

  if (error) {
    console.error('DASHBOARD_OTP_VERIFY_READ_FAILED:', error)
    return { ok: false, reason: 'error' }
  }
  if (!data || data.consumed_at) return { ok: false, reason: 'invalid' }
  if (new Date(data.expires_at).getTime() <= Date.now()) return { ok: false, reason: 'expired' }
  if ((data.attempts ?? 0) >= OTP_MAX_ATTEMPTS) return { ok: false, reason: 'locked' }

  if (data.otp_hash !== expectedHash || !data.telegram_id) {
    const nextAttempts = (data.attempts ?? 0) + 1
    const { error: attemptError } = await supabaseAdmin
      .from('dashboard_otp_challenges')
      .update({ attempts: nextAttempts })
      .eq('challenge_id', challengeId)
      .is('consumed_at', null)
    if (attemptError) console.error('DASHBOARD_OTP_ATTEMPT_UPDATE_FAILED:', attemptError)
    return { ok: false, reason: nextAttempts >= OTP_MAX_ATTEMPTS ? 'locked' : 'invalid' }
  }

  const { data: consumed, error: consumeError } = await supabaseAdmin
    .from('dashboard_otp_challenges')
    .update({ consumed_at: new Date().toISOString() })
    .eq('challenge_id', challengeId)
    .is('consumed_at', null)
    .select('telegram_id')
    .maybeSingle()

  if (consumeError) {
    console.error('DASHBOARD_OTP_CONSUME_FAILED:', consumeError)
    return { ok: false, reason: 'error' }
  }
  if (!consumed?.telegram_id) return { ok: false, reason: 'invalid' }
  return { ok: true, telegramId: String(consumed.telegram_id) }
}

// Email code (18 Dec 2026): a way in that does not depend on WhatsApp.
//
// WhatsApp is closing to general-purpose assistants (Instinct lost access in India in December). Until now the only
// code-based login went through WhatsApp, so losing the number would also lock people out of the app. The same
// 6-digit challenge (same table, same expiry, same attempt limit, same verify route) can now be delivered to the
// email address the person gave AskGogo from their own WhatsApp chat, or the Gmail address they connected.
//   - Exactly one account must hold that address; two accounts sharing it get no code.
//   - The reply to the browser is identical whether or not the address is known.
//   - The address itself is not stored on the challenge: only a keyed hash, used for the hourly limit.
export function normalizeLoginEmail(input: string): string | null {
  const email = String(input || '').trim().toLowerCase()
  if (email.length > 254 || !/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) return null
  return email
}

export function loginEmailKey(email: string): string | null {
  const pepper = otpPepper()
  if (!pepper) return null
  return 'email:' + createHmac('sha256', pepper).update(`login-email:${email}`).digest('hex').slice(0, 40)
}

export function loginCodeEmail(otp: string): { subject: string; text: string; html: string } {
  const subject = `${otp} is your AskGogo login code`
  const text = `Your AskGogo login code is ${otp}.\n\nIt works once and expires in 5 minutes. If you did not ask for it, ignore this email: nobody can sign in without the code.`
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:440px;margin:0 auto;padding:24px;color:#3e2312"><p style="font-size:16px;margin:0 0 12px">Your AskGogo login code</p><p style="font-size:34px;font-weight:700;letter-spacing:6px;margin:0 0 16px">${otp}</p><p style="font-size:14px;line-height:20px;color:#6b4a34;margin:0">It works once and expires in 5 minutes. If you did not ask for it, ignore this email: nobody can sign in without the code.</p></div>`
  return { subject, text, html }
}

export async function issueDashboardEmailOtp(emailInput: string, requestIpHash?: string | null): Promise<OtpIssueResult> {
  const email = normalizeLoginEmail(emailInput)
  if (!email) return { ok: false, reason: 'invalid' }
  const key = loginEmailKey(email)
  if (!key) {
    console.error('DASHBOARD_OTP_PEPPER_MISSING')
    return { ok: false, reason: 'misconfigured' }
  }

  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const { data: recent, error: recentError } = await supabaseAdmin
    .from('dashboard_otp_challenges')
    .select('created_at')
    .eq('whatsapp_id', key)
    .gte('created_at', oneHourAgo)
    .order('created_at', { ascending: false })
    .limit(OTP_ISSUE_LIMIT_PER_HOUR)
  if (recentError) {
    console.error('DASHBOARD_EMAIL_OTP_RATE_READ_FAILED:', recentError.message)
    return { ok: false, reason: 'error' }
  }
  if ((recent || []).length >= OTP_ISSUE_LIMIT_PER_HOUR) return { ok: false, reason: 'throttled', retryAfterSeconds: 3600 }
  const latestAt = recent?.[0]?.created_at ? new Date(recent[0].created_at).getTime() : 0
  const cooldownLeft = OTP_RESEND_COOLDOWN_MS - (Date.now() - latestAt)
  if (latestAt && cooldownLeft > 0) return { ok: false, reason: 'throttled', retryAfterSeconds: Math.ceil(cooldownLeft / 1000) }

  // The address is matched whole. "_" and "%" are wildcards to ilike, so they are escaped.
  const exact = email.replace(/[\\%_]/g, (c) => '\\' + c)
  const [byEmail, byGmail] = await Promise.all([
    supabaseAdmin.from('users').select('telegram_id, access_status, email').ilike('email', exact).limit(3),
    supabaseAdmin.from('users').select('telegram_id, access_status, gmail_email').eq('gmail_connected', true).ilike('gmail_email', exact).limit(3),
  ])
  if (byEmail.error && byGmail.error) {
    console.error('DASHBOARD_EMAIL_OTP_USER_LOOKUP_FAILED:', byEmail.error.message)
    return { ok: false, reason: 'error' }
  }
  const owners = new Map<string, any>()
  // Whatever the pattern matched, only a row whose own address equals the typed one counts.
  const same = (v: unknown) => String(v || '').trim().toLowerCase() === email
  for (const row of [...(byEmail.data || []), ...(byGmail.data || [])] as any[]) if (row?.telegram_id != null && (same(row.email) || same(row.gmail_email))) owners.set(String(row.telegram_id), row)
  const user = owners.size === 1 ? [...owners.values()][0] : null

  const challengeId = makeChallengeId()
  const otp = makeOtp()
  const otpHash = hashOtp(challengeId, otp)
  if (!otpHash) return { ok: false, reason: 'misconfigured' }
  const { error: insertError } = await supabaseAdmin.from('dashboard_otp_challenges').insert({
    challenge_id: challengeId,
    whatsapp_id: key,
    telegram_id: user ? String(user.telegram_id) : null,
    otp_hash: otpHash,
    expires_at: new Date(Date.now() + OTP_TTL_MS).toISOString(),
    request_ip_hash: requestIpHash || null,
  })
  if (insertError) {
    console.error('DASHBOARD_EMAIL_OTP_INSERT_FAILED:', insertError.message)
    return { ok: false, reason: 'error' }
  }

  // Unknown or shared addresses get no email, and the caller sees the same success shape.
  if (user && user.access_status !== 'blocked') {
    const { sendAskGogoEmail } = await import('@/lib/email/resend')
    const sent = await sendAskGogoEmail({ to: email, ...loginCodeEmail(otp), idempotencyKey: `login-${challengeId}` })
    if (sent.ok === false) {
      console.error('DASHBOARD_EMAIL_OTP_SEND_FAILED:', String(sent.error).slice(0, 120))
      return { ok: false, reason: 'error' }
    }
  }
  return { ok: true, challengeId, retryAfterSeconds: 30 }
}
