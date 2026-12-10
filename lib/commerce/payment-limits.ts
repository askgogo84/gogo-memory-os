// Payment limits (8 Dec 2026): how much Gogo may PREPARE for payment. The person still approves and pays each one
// themselves; this only decides whether Gogo goes as far as creating the order and showing a payment link.
//
// Checked before the order is sent in every chat payment flow: food, Instamart, event tickets, hotels.
// Stored in public.payment_limits: amounts and switches only, never a card number, UPI ID or bank detail.
//
// Fail rules, stated once:
//  - no row for the person, or the table is not there yet: no limits are set, payments run as before.
//  - limits exist but cannot be read, or spending cannot be added up: stop and say so. Never guess.
//  - a limit is never raised from chat. It changes only on the vault page, by the signed-in person.
import {supabaseAdmin} from '@/lib/supabase-admin'

export type PaymentKind = 'food' | 'grocery' | 'tickets' | 'hotels'
export type PaymentLimits = {perPaymentPaise: number; perDayPaise: number; perMonthPaise: number; allowed: Record<PaymentKind, boolean>; updatedAt: string | null}
export type LimitRead = {state: 'unset' | 'set' | 'unavailable'; limits: PaymentLimits | null}
export type LimitCheck = {ok: true} | {ok: false; reason: 'kind_off' | 'per_payment' | 'per_day' | 'per_month' | 'unavailable' | 'currency'; text: string}

export const PAYMENT_KIND_LABEL: Record<PaymentKind, string> = {food: 'Food orders', grocery: 'Groceries', tickets: 'Event tickets', hotels: 'Hotels'}
export const LIMIT_MIN_PAISE = 100_00, LIMIT_MAX_PAISE = 20_00_000_00
/** Shown on the vault page before anything is saved. Not enforced until the person saves. */
export const SUGGESTED_LIMITS: PaymentLimits = {perPaymentPaise: 1500_00, perDayPaise: 3000_00, perMonthPaise: 15000_00, allowed: {food: true, grocery: true, tickets: true, hotels: true}, updatedAt: null}
export const LIMITS_PAGE = 'https://app.askgogo.in/dashboard/you/vault/payments'

const rupees = (paise: number) => '₹' + Math.round(paise / 100).toLocaleString('en-IN')
const RUN_TYPES = ['food_order', 'grocery_order', 'event_tickets', 'hotel_booking'] as const

/** Pure. Whole rupees between ₹100 and ₹20,00,000; day ≥ one payment; month ≥ day. */
export function validateLimits(input: any): {ok: true; limits: PaymentLimits} | {ok: false; error: string} {
  const paise = (v: unknown) => { const n = Number(v); return Number.isSafeInteger(n) && n % 100 === 0 && n >= LIMIT_MIN_PAISE && n <= LIMIT_MAX_PAISE ? n : null }
  const perPaymentPaise = paise(input?.perPaymentPaise), perDayPaise = paise(input?.perDayPaise), perMonthPaise = paise(input?.perMonthPaise)
  if (perPaymentPaise === null || perDayPaise === null || perMonthPaise === null) return {ok: false, error: 'Each limit must be a whole rupee amount between ₹100 and ₹20,00,000.'}
  if (perDayPaise < perPaymentPaise) return {ok: false, error: 'The daily limit cannot be lower than the limit for one payment.'}
  if (perMonthPaise < perDayPaise) return {ok: false, error: 'The monthly limit cannot be lower than the daily limit.'}
  const a = input?.allowed || {}
  const allowed = {food: a.food === true, grocery: a.grocery === true, tickets: a.tickets === true, hotels: a.hotels === true}
  return {ok: true, limits: {perPaymentPaise, perDayPaise, perMonthPaise, allowed, updatedAt: null}}
}

/** Pure. What a finished run paid, in paise; null when the run is not a completed INR payment. */
export function paidPaise(type: string, status: string, metadata: any): number | null {
  const m = metadata || {}
  const whole = (n: unknown) => Number.isFinite(Number(n)) && Number(n) > 0 ? Math.round(Number(n)) : null
  if (type === 'hotel_booking') {
    const b = m.hotel_booking
    return b?.stage === 'booked' && b?.currency === 'INR' ? whole(Number(b.price) * 100) : null
  }
  if (status !== 'completed') return null
  if (type === 'food_order') return m.order_offer?.stage === 'placed' ? whole(Number(m.order_offer.toPay) * 100) : null
  if (type === 'grocery_order') return m.order_offer?.stage === 'placed' ? whole(m.order_offer.payablePaise) : null
  if (type === 'event_tickets') return m.ticket_offer?.stage === 'placed' ? whole(Number(m.ticket_offer.toPay || 0) * 100) : null
  return null
}

/** Pure. Start of today and of this month in India time, as UTC instants. */
export function istWindows(nowMs: number): {dayStart: string; monthStart: string} {
  const ist = new Date(nowMs + 330 * 60_000)
  const day = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 330 * 60_000
  const month = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 330 * 60_000
  return {dayStart: new Date(day).toISOString(), monthStart: new Date(month).toISOString()}
}

/** Pure. The decision itself. */
export function limitDecision(limits: PaymentLimits, kind: PaymentKind, amountPaise: number, spentDayPaise: number, spentMonthPaise: number): LimitCheck {
  const foot = '\nNothing was ordered or paid. You can change your limits here:\n' + LIMITS_PAGE
  if (!limits.allowed[kind]) return {ok: false, reason: 'kind_off', text: `${PAYMENT_KIND_LABEL[kind]} are switched off in your payment settings, so I stopped here.` + foot}
  if (amountPaise > limits.perPaymentPaise) return {ok: false, reason: 'per_payment', text: `This is ${rupees(amountPaise)}, which is above your limit of ${rupees(limits.perPaymentPaise)} for one payment, so I stopped here.` + foot}
  if (spentDayPaise + amountPaise > limits.perDayPaise) return {ok: false, reason: 'per_day', text: `This ${rupees(amountPaise)} would take today's total to ${rupees(spentDayPaise + amountPaise)}, above your daily limit of ${rupees(limits.perDayPaise)}, so I stopped here.` + foot}
  if (spentMonthPaise + amountPaise > limits.perMonthPaise) return {ok: false, reason: 'per_month', text: `This ${rupees(amountPaise)} would take this month's total to ${rupees(spentMonthPaise + amountPaise)}, above your monthly limit of ${rupees(limits.perMonthPaise)}, so I stopped here.` + foot}
  return {ok: true}
}

const missingTable = (error: any) => ['42P01', 'PGRST205', 'PGRST204'].includes(String(error?.code || '')) || /payment_limits/.test(String(error?.message || '')) && /does not exist|could not find|schema cache/i.test(String(error?.message || ''))

export async function readPaymentLimits(owner: string): Promise<LimitRead> {
  try {
    const {data, error} = await supabaseAdmin.from('payment_limits').select('per_payment_paise,per_day_paise,per_month_paise,allow_food,allow_grocery,allow_tickets,allow_hotels,updated_at').eq('telegram_id', owner).maybeSingle()
    if (error) {
      if (missingTable(error)) return {state: 'unset', limits: null}
      console.warn('PAYMENT_LIMITS_READ_FAILED:', JSON.stringify({code: String(error.code || '')}))
      return {state: 'unavailable', limits: null}
    }
    if (!data) return {state: 'unset', limits: null}
    return {state: 'set', limits: {perPaymentPaise: Number(data.per_payment_paise), perDayPaise: Number(data.per_day_paise), perMonthPaise: Number(data.per_month_paise),
      allowed: {food: data.allow_food === true, grocery: data.allow_grocery === true, tickets: data.allow_tickets === true, hotels: data.allow_hotels === true}, updatedAt: data.updated_at ? String(data.updated_at) : null}}
  } catch (error) {
    console.warn('PAYMENT_LIMITS_READ_FAILED:', JSON.stringify({reason: error instanceof Error ? error.name : 'unknown'}))
    return {state: 'unavailable', limits: null}
  }
}

export async function savePaymentLimits(owner: string, input: any): Promise<{ok: true; limits: PaymentLimits} | {ok: false; error: string; setup?: boolean}> {
  const checked = validateLimits(input)
  if (!checked.ok) return checked
  const l = checked.limits, now = new Date().toISOString()
  const {error} = await supabaseAdmin.from('payment_limits').upsert({telegram_id: owner, per_payment_paise: l.perPaymentPaise, per_day_paise: l.perDayPaise, per_month_paise: l.perMonthPaise,
    allow_food: l.allowed.food, allow_grocery: l.allowed.grocery, allow_tickets: l.allowed.tickets, allow_hotels: l.allowed.hotels, updated_at: now}, {onConflict: 'telegram_id'})
  if (error) {
    console.warn('PAYMENT_LIMITS_SAVE_FAILED:', JSON.stringify({code: String(error.code || '')}))
    return missingTable(error) ? {ok: false, error: 'Payment limits are not switched on for this account yet.', setup: true} : {ok: false, error: 'Could not save your limits. Nothing changed.'}
  }
  return {ok: true, limits: {...l, updatedAt: now}}
}

/** Completed payments since the start of today and of this month (India time). null when it cannot be added up. */
export async function spentSoFar(owner: string, nowMs = Date.now()): Promise<{dayPaise: number; monthPaise: number} | null> {
  const {dayStart, monthStart} = istWindows(nowMs)
  try {
    const {data, error} = await supabaseAdmin.from('agent_runs').select('type,status,updated_at,metadata_json').eq('telegram_id', owner).in('type', [...RUN_TYPES]).gte('updated_at', monthStart).limit(500)
    if (error) return null
    let dayPaise = 0, monthPaise = 0
    for (const row of data || []) {
      const paid = paidPaise(String(row.type), String(row.status), row.metadata_json)
      if (!paid) continue
      monthPaise += paid
      if (String(row.updated_at) >= dayStart) dayPaise += paid
    }
    return {dayPaise, monthPaise}
  } catch { return null }
}

type CheckDeps = {read?: typeof readPaymentLimits; spent?: typeof spentSoFar; now?: () => number}
export async function checkPaymentLimit(input: {owner: string; kind: PaymentKind; amountPaise: number; currency?: string}, deps: CheckDeps = {}): Promise<LimitCheck> {
  const read = await (deps.read || readPaymentLimits)(input.owner)
  if (read.state === 'unset') return {ok: true}
  const stop = (text: string): LimitCheck => ({ok: false, reason: 'unavailable', text: text + '\nNothing was ordered or paid.'})
  if (read.state === 'unavailable' || !read.limits) return stop('I could not read your payment limits just now, so I stopped here. Please try again in a minute.')
  if (input.currency && input.currency !== 'INR') return {ok: false, reason: 'currency', text: `This is priced in ${input.currency}, and your payment limits are in rupees, so I cannot check it against them. I stopped here.\nNothing was booked or paid.`}
  if (!Number.isSafeInteger(input.amountPaise) || input.amountPaise < 0) return stop('I could not work out the amount to check against your payment limits, so I stopped here.')
  if (!read.limits.allowed[input.kind]) return limitDecision(read.limits, input.kind, input.amountPaise, 0, 0)
  const spent = await (deps.spent || spentSoFar)(input.owner, (deps.now || Date.now)())
  if (!spent) return stop('I could not add up what you have already spent against your limits, so I stopped here. Please try again in a minute.')
  const verdict = limitDecision(read.limits, input.kind, input.amountPaise, spent.dayPaise, spent.monthPaise)
  if (verdict.ok === false) console.log('PAYMENT_LIMIT_STOP:', JSON.stringify({kind: input.kind, reason: verdict.reason}))
  return verdict
}
