// Free table reservation from chat, through Swiggy Dineout. The only place that can call book_table.
// Order of events, each one required: times shown → the person picks a time → a summary → the person replies
// BOOK TABLE → one booking request. The request is marked as sent before it goes out and is never sent twice: when
// Swiggy's answer is unclear the person is told to check the Swiggy app, and nothing is retried.
// Paid deals are never booked here (no payment field exists on the call); they stay in the Swiggy app.
import {supabaseAdmin} from '@/lib/supabase-admin'
import {commerceEnabled, commerceOrigin} from './providers'
import {readCommerceConnection} from './connection-store'
import {CommerceMcpClient, CommerceMcpError} from './mcp'
import {withSwiggyAttribution} from './swiggy-attribution'
import type {DineoutSlot} from './swiggy-read'

export type TableOffer = {
  stage: 'times' | 'confirm' | 'sent' | 'booked' | 'unknown'
  offeredAt: string
  restaurant: {id: string; name: string}
  date: string
  guests: number
  latitude: number
  longitude: number
  slots: Array<{displayTime: string; reservationTime: number; slotId: number; itemId: string}>
  chosen?: {displayTime: string; reservationTime: number; slotId: number; itemId: string}
  orderId?: string
}
export type TableBookResult = {text: string; handledBy: 'swiggy-dineout-book'; status: 'paused' | 'completed' | 'blocked' | 'outcome_unknown'; runId: string | null; capability: 'commerce'; risk: 'low' | 'medium'; mutated: boolean}
export const TABLE_TTL_MS = 20 * 60_000
export const TABLE_TIME_NOTE = 'To book one from here, reply with the time, for example:'
export const TABLE_CONFIRM_NOTE = 'Reply BOOK TABLE to confirm'
const CANCEL_HELP = 'To cancel later, use the Swiggy app (Dineout → Bookings) or call 080-67466729. It cannot be cancelled from chat.'
const result = (text: string, status: TableBookResult['status'], mutated = false, runId: string | null = null): TableBookResult =>
  ({text, handledBy: 'swiggy-dineout-book', status, runId, capability: 'commerce', risk: mutated ? 'medium' : 'low', mutated})
const minutesOf = (displayTime: string) => { const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(displayTime.trim()); return m ? (Number(m[1]) % 12 + (/pm/i.test(m[3]) ? 12 : 0)) * 60 + Number(m[2]) : NaN }
const dayLabel = (iso: string) => { const d = new Date(iso + 'T00:00:00Z'); return Number.isNaN(d.getTime()) ? iso : new Intl.DateTimeFormat('en-IN', {timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short'}).format(d) }

/** Pure. "8 pm", "book 8:00 PM", "8.30pm" → minutes after midnight; "BOOK TABLE" → 'confirm'; otherwise null. */
export function parseTableReply(text: string): number | 'confirm' | null {
  const value = String(text || '').trim().replace(/\s+/g, ' ').replace(/[.!]+$/, '')
  if (/^book (?:the )?table$/i.test(value)) return 'confirm'
  const m = /^(?:(?:book|reserve)\s+(?:(?:it|the table|a table)\s+)?(?:(?:for|at)\s+)?)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)$/i.exec(value)
  if (!m) return null
  const hour = Number(m[1]), minute = m[2] ? Number(m[2]) : 0
  return hour >= 1 && hour <= 12 && minute < 60 ? (hour % 12 + (/pm/i.test(m[3]) ? 12 : 0)) * 60 + minute : null
}

/** Pure. The free times of the day in the form the booking needs. Paid-only times are left out. */
export function bookableSlots(slots: DineoutSlot[]): TableOffer['slots'] {
  return slots.filter(slot => slot.free && slot.freeDeal && Number.isSafeInteger(slot.reservationTime) && Number.isFinite(minutesOf(slot.displayTime)))
    .slice(0, 80).map(slot => ({displayTime: slot.displayTime, reservationTime: slot.reservationTime, slotId: slot.freeDeal!.slotId, itemId: slot.freeDeal!.itemId}))
}

type Held = {id: string; updatedAt: string; offer: TableOffer; lastAssistant: string}
type BookClient = Pick<CommerceMcpClient, 'bookDineoutTable'>
type Deps = {
  now?: () => number
  enabled?: () => boolean
  token?: (owner: string) => Promise<{accessToken: string} | null>
  client?: (token: string) => BookClient
  latest?: (owner: string) => Promise<Held | null>
  /** Compare-and-swap on the run row: false when someone else changed it first. */
  move?: (owner: string, held: Held, offer: TableOffer, status: 'paused' | 'running' | 'completed' | 'outcome_unknown', summary: string) => Promise<boolean>
}

/** Keeps the day's free times so a later "8 pm" can be booked. Returns the run id, or null when it could not be kept. */
export async function saveTableOffer(owner: string, offer: TableOffer, surface: string): Promise<string | null> {
  try {
    const now = new Date().toISOString()
    const {data, error} = await supabaseAdmin.from('agent_runs').insert({telegram_id: owner, type: 'table_booking', capability: 'browser', status: 'paused',
      title: 'Table: ' + offer.restaurant.name, progress: 0, source: surface, started_at: now, updated_at: now,
      summary: 'Times shown for ' + offer.restaurant.name + ' on ' + offer.date + '. Nothing is booked.',
      metadata_json: {plan_type: 'table_booking', service: 'dineout', commerce: {provider: 'swiggy'}, table_offer: offer}}).select('id').single()
    if (error || !data?.id) throw new Error('table_offer_insert_failed')
    return String(data.id)
  } catch (error) {
    console.warn('TABLE_OFFER_SAVE_FAILED:', JSON.stringify({reason: error instanceof Error ? error.message.slice(0, 60) : 'unknown'}))
    return null
  }
}

async function latestTableOffer(owner: string): Promise<Held | null> {
  const {data, error} = await supabaseAdmin.from('agent_runs').select('id,status,updated_at,metadata_json').eq('telegram_id', owner).eq('type', 'table_booking')
    .order('updated_at', {ascending: false}).limit(1).maybeSingle()
  const offer = (data?.metadata_json as any)?.table_offer as TableOffer | undefined
  if (error || !data?.id || data.status !== 'paused' || !offer) return null
  const {data: last} = await supabaseAdmin.from('conversations').select('content').eq('telegram_id', owner).eq('role', 'assistant')
    .order('created_at', {ascending: false}).limit(1).maybeSingle()
  return {id: String(data.id), updatedAt: String(data.updated_at), offer, lastAssistant: String(last?.content || '')}
}

async function moveTableOffer(owner: string, held: Held, offer: TableOffer, status: 'paused' | 'running' | 'completed' | 'outcome_unknown', summary: string): Promise<boolean> {
  const now = new Date().toISOString()
  const {data, error} = await supabaseAdmin.from('agent_runs').update({status, progress: status === 'completed' ? 100 : status === 'running' ? 50 : 0, summary: summary.slice(0, 500), updated_at: now,
    ...(status === 'completed' || status === 'outcome_unknown' ? {completed_at: now} : {}),
    metadata_json: {plan_type: 'table_booking', service: 'dineout', commerce: {provider: 'swiggy'}, table_offer: offer}})
    .eq('id', held.id).eq('telegram_id', owner).eq('type', 'table_booking').eq('updated_at', held.updatedAt).select('id,updated_at').maybeSingle()
  if (error || !data?.id) return false
  held.updatedAt = String(data.updated_at)
  return true
}

export function tableSummaryText(offer: TableOffer): string {
  const slot = offer.chosen!
  return 'Ready to book — nothing is booked yet\n' + offer.restaurant.name + '\n' + dayLabel(offer.date) + ' · ' + slot.displayTime + ' · ' + offer.guests + ' guest' + (offer.guests === 1 ? '' : 's')
    + '\nFree reservation through Swiggy Dineout. No payment.\n' + CANCEL_HELP + '\n\n' + TABLE_CONFIRM_NOTE + ', or send another time.'
}

/** A time or BOOK TABLE answered against the table times Gogo showed last. Null when it is not that. */
export async function tryTableBookingReply(params: {telegramId: number | string; text: string; surface?: string}, deps: Deps = {}): Promise<TableBookResult | null> {
  const reply = parseTableReply(params.text)
  const owner = String(params.telegramId || '')
  if (reply === null || !/^-?\d{1,16}$/.test(owner)) return null
  const held = await (deps.latest || latestTableOffer)(owner).catch(() => null)
  if (!held) return null
  const {offer} = held
  // Bind only while the times or the summary are the last thing Gogo said, and still fresh.
  if (offer.stage !== 'times' && offer.stage !== 'confirm') return null
  if (!held.lastAssistant.includes(offer.stage === 'times' ? TABLE_TIME_NOTE : TABLE_CONFIRM_NOTE)) return null
  const now = (deps.now || Date.now)()
  const age = now - Date.parse(offer.offeredAt)
  if (!Number.isFinite(age) || age < 0 || age > TABLE_TTL_MS) return null
  const move = deps.move || moveTableOffer

  if (reply !== 'confirm') {
    const slot = offer.slots.find(row => minutesOf(row.displayTime) === reply)
    if (!slot) {
      const near = offer.slots.map(row => ({row, gap: Math.abs(minutesOf(row.displayTime) - reply)})).sort((a, b) => a.gap - b.gap).slice(0, 4).map(x => x.row.displayTime)
      return result(withSwiggyAttribution(offer.restaurant.name + ' has no free reservation at that time on ' + dayLabel(offer.date) + '.' + (near.length ? '\nClosest free times: ' + near.join(', ') + '.\nReply with one of those. Nothing is booked.' : '\nNothing is booked.'), 'dineout'), 'paused', false, held.id)
    }
    const next: TableOffer = {...offer, stage: 'confirm', offeredAt: new Date(now).toISOString(), chosen: slot}
    if (!await move(owner, held, next, 'paused', 'Waiting for BOOK TABLE: ' + offer.restaurant.name + ', ' + offer.date + ' ' + slot.displayTime + '. Nothing is booked.')) return result('I could not hold that time just now, so nothing is booked. Ask for the table again.', 'blocked', false, held.id)
    return result(withSwiggyAttribution(tableSummaryText(next), 'dineout'), 'paused', false, held.id)
  }

  if (offer.stage !== 'confirm' || !offer.chosen) return result('Pick a time first, for example 8:00 PM. Nothing is booked.', 'paused', false, held.id)
  if (!(deps.enabled || (() => commerceEnabled('swiggy', owner)))()) return result('Swiggy cannot be used from AskGogo right now, so nothing was booked.', 'blocked', false, held.id)
  const token = await (deps.token || ((o: string) => readCommerceConnection(o, 'swiggy')))(owner).catch(() => null)
  if (!token) return result('Your Swiggy sign-in has expired, so nothing was booked. Reconnect here, then ask for the table again: ' + commerceOrigin() + '/dashboard/commerce', 'blocked', false, held.id)
  const slot = offer.chosen
  const what = offer.restaurant.name + ' · ' + dayLabel(offer.date) + ' · ' + slot.displayTime + ' · ' + offer.guests + ' guest' + (offer.guests === 1 ? '' : 's')
  // Marked as sent before the request leaves. A second BOOK TABLE (or a retry of this request) finds the row
  // changed and stops here, so one confirmation can never produce two bookings.
  if (!await move(owner, held, {...offer, stage: 'sent'}, 'running', 'Booking request sent to Swiggy: ' + what)) return result('That booking was already being handled, so I did not send it again. Check Dineout → Bookings in the Swiggy app.', 'blocked', false, held.id)
  const unsure = 'I sent the booking to Swiggy but did not get a clear confirmation back.\n' + what + '\nCheck Dineout → Bookings in the Swiggy app before trying again. I have not retried.'
  try {
    const client = (deps.client || ((key: string) => new CommerceMcpClient('swiggy', 'dineout', key)))(token.accessToken)
    const sent = await client.bookDineoutTable({restaurantId: offer.restaurant.id, slotId: slot.slotId, itemId: slot.itemId, reservationTime: slot.reservationTime, guestCount: offer.guests, latitude: offer.latitude, longitude: offer.longitude})
    const data = sent.data || {}
    const orderId = typeof data.orderId === 'string' && data.orderId.trim() && data.orderId.length <= 120 ? data.orderId.trim() : ''
    const status = typeof data.status === 'string' && data.status.length <= 40 ? data.status : ''
    if (!sent.refused && orderId && !/pending_payment|fail|cancel|reject/i.test(status)) {
      await move(owner, held, {...offer, stage: 'booked', orderId}, 'completed', 'Booked: ' + what + '. Swiggy booking ' + orderId)
      return result(withSwiggyAttribution('Table booked ✅\n' + what + '\nSwiggy booking ID: ' + orderId + (status ? '\nStatus, as Swiggy reports it: ' + status : '') + '\nFree reservation, nothing was paid.\n' + CANCEL_HELP, 'dineout'), 'completed', true, held.id)
    }
    if (sent.refused && !orderId) {
      await move(owner, held, {...offer, stage: 'unknown'}, 'outcome_unknown', 'Swiggy returned an error for: ' + what)
      return result(withSwiggyAttribution('Swiggy returned an error for this booking, so I have no confirmation.\n' + what + '\nCheck Dineout → Bookings in the Swiggy app. If it is not there, ask me for the table again. I have not retried.', 'dineout'), 'outcome_unknown', false, held.id)
    }
    await move(owner, held, {...offer, stage: 'unknown', ...(orderId ? {orderId} : {})}, 'outcome_unknown', 'Unclear answer from Swiggy for: ' + what)
    return result(withSwiggyAttribution(unsure + (orderId ? '\nSwiggy reference: ' + orderId : ''), 'dineout'), 'outcome_unknown', false, held.id)
  } catch (error) {
    console.warn('TABLE_BOOK_FAILED:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.name : 'unknown'}))
    await move(owner, held, {...offer, stage: 'unknown'}, 'outcome_unknown', 'No clear answer from Swiggy for: ' + what).catch(() => false)
    return result(withSwiggyAttribution(unsure, 'dineout'), 'outcome_unknown', false, held.id)
  }
}
