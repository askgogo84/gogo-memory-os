// Placing a Swiggy Food order from chat. The only place that can call Swiggy's place_food_order.
// Same order of events as lib/commerce/instamart-order.ts, each one required: the live cart is shown → the person
// replies PLACE ORDER → the cart is read again and must be unchanged → one order request (UPI) → Swiggy's payment
// link is sent → the person pays in their own UPI app → PAID → the payment is checked and the order confirmed.
// The request is marked as sent before it leaves and never repeated. A pending payment is never called an order.
import {checkPaymentLimit, type LimitCheck, type PaymentKind} from '@/lib/commerce/payment-limits'
import {supabaseAdmin} from '@/lib/supabase-admin'
import {commerceEnabled, commerceOrigin} from './providers'
import {readCommerceConnection} from './connection-store'
import {CommerceMcpClient, CommerceMcpError} from './mcp'
import {readSwiggyAddressBook} from './addresses'
import {readFoodCartView} from './swiggy-food-cart'
import {upiChoice} from './instamart-order'
import {commerceHandoffUrl} from './evidence'
import {withSwiggyAttribution} from './swiggy-attribution'

export type FoodOrderOffer = {
  stage: 'confirm' | 'sent' | 'pending_payment' | 'confirming' | 'placed' | 'failed' | 'unknown'
  offeredAt: string
  address: {id: string; label: string}
  restaurant: {id: string; name: string}
  toPay: number
  basket: string
  lines: string[]
  orderId?: string
  paasId?: string
  transactionId?: string
  cartId?: string
  lat?: number
  lng?: number
}
export type FoodOrderResult = {text: string; handledBy: 'food-order'; status: 'paused' | 'completed' | 'blocked' | 'outcome_unknown'; runId: string | null; capability: 'commerce'; risk: 'low' | 'high'; mutated: boolean}
export const FOOD_ORDER_CONFIRM_TTL_MS = 10 * 60_000
export const FOOD_ORDER_PAY_TTL_MS = 30 * 60_000
export const FOOD_ORDER_CONFIRM_NOTE = 'Reply PLACE ORDER to confirm'
export const FOOD_ORDER_PAID_NOTE = 'After paying, reply PAID'
const HEAD = 'Swiggy Food, delivering'
const CARE = 'To cancel or change an order, call Swiggy customer care on 080-67466729.'
const result = (text: string, status: FoodOrderResult['status'], mutated = false, runId: string | null = null): FoodOrderResult =>
  ({text, handledBy: 'food-order', status, runId, capability: 'commerce', risk: mutated ? 'high' : 'low', mutated})
const short = (value: unknown, limit = 180) => typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : ''

/** Pure. `start` is 'named' when food or Swiggy is named; a bare "place the order" follows a food cart message only. */
export function parseFoodOrderReply(text: string): {kind: 'start'; named: boolean} | {kind: 'confirm'} | {kind: 'paid'} | null {
  const value = String(text || '').trim().replace(/\s+/g, ' ').replace(/[.!]+$/, '')
  if (value.length > 80) return null
  if (/^place order$/i.test(value)) return {kind: 'confirm'}
  if (/^(?:paid|i(?:'ve| have)? paid|payment (?:is )?done|done paying|i have made the payment|check (?:my |the )?payment)$/i.test(value)) return {kind: 'paid'}
  if (/^(?:please\s+)?(?:place|confirm|check\s*out|order|buy)\s+(?:my|the)\s+(?:(?:swiggy\s+)?food|swiggy)\s+(?:cart|order)$/i.test(value)) return {kind: 'start', named: true}
  if (/^(?:please\s+)?(?:place\s+(?:the|my|this)\s+order|check\s*out(?:\s+(?:the|my)\s+cart)?|order\s+(?:it|this|these|them))(?:\s+now)?$/i.test(value)) return {kind: 'start', named: false}
  return null
}

type OrderClient = Pick<CommerceMcpClient, 'readTool' | 'readFoodPaymentOptions' | 'placeFoodOrder' | 'checkPaymentStatus' | 'confirmPaidOrder'>
type Held = {id: string; updatedAt: string; offer: FoodOrderOffer}
type Status = 'paused' | 'running' | 'completed' | 'failed' | 'outcome_unknown'
type Deps = {
  /** Payment limits check (8 Dec). Injected in tests; the real one reads the person's saved limits. */
  limit?: (input: {owner: string; kind: PaymentKind; amountPaise: number}) => Promise<LimitCheck>
  now?: () => number
  enabled?: () => boolean
  token?: (owner: string) => Promise<{accessToken: string} | null>
  client?: (token: string) => OrderClient
  lastAssistant?: (owner: string) => Promise<string>
  latest?: (owner: string) => Promise<Held | null>
  create?: (owner: string, offer: FoodOrderOffer, surface: string) => Promise<string | null>
  move?: (owner: string, held: Held, offer: FoodOrderOffer, status: Status, summary: string) => Promise<boolean>
}
const meta = (offer: FoodOrderOffer) => ({plan_type: 'food_order', service: 'food', commerce: {provider: 'swiggy'}, order_offer: offer})

async function lastAssistantText(owner: string): Promise<string> {
  const {data} = await supabaseAdmin.from('conversations').select('content').eq('telegram_id', owner).eq('role', 'assistant').order('created_at', {ascending: false}).limit(1).maybeSingle()
  return String(data?.content || '')
}
async function latestOrder(owner: string): Promise<Held | null> {
  const {data, error} = await supabaseAdmin.from('agent_runs').select('id,status,updated_at,metadata_json').eq('telegram_id', owner).eq('type', 'food_order').order('updated_at', {ascending: false}).limit(1).maybeSingle()
  const offer = (data?.metadata_json as any)?.order_offer as FoodOrderOffer | undefined
  // A paid order whose confirmation was claimed ("confirming") stays findable while it is running, so a second PAID
  // is answered from a read-only status check instead of falling through to general chat.
  return error || !data?.id || !offer || !(data.status === 'paused' || (data.status === 'running' && offer.stage === 'confirming')) ? null : {id: String(data.id), updatedAt: String(data.updated_at), offer}
}
async function createOrder(owner: string, offer: FoodOrderOffer, surface: string): Promise<string | null> {
  const now = new Date().toISOString()
  const {data, error} = await supabaseAdmin.from('agent_runs').insert({telegram_id: owner, type: 'food_order', capability: 'browser', status: 'paused', title: 'Food order · ' + offer.restaurant.name, progress: 0,
    source: surface, started_at: now, updated_at: now, summary: 'Waiting for PLACE ORDER. Nothing is ordered.', metadata_json: meta(offer)}).select('id').single()
  return error || !data?.id ? null : String(data.id)
}
async function moveOrder(owner: string, held: Held, offer: FoodOrderOffer, status: Status, summary: string): Promise<boolean> {
  const now = new Date().toISOString()
  const {data, error} = await supabaseAdmin.from('agent_runs').update({status, progress: status === 'completed' ? 100 : offer.stage === 'pending_payment' ? 60 : status === 'running' ? 40 : 0, summary: summary.slice(0, 500), updated_at: now,
    ...(status === 'completed' || status === 'failed' || status === 'outcome_unknown' ? {completed_at: now} : {}), metadata_json: meta(offer)})
    .eq('id', held.id).eq('telegram_id', owner).eq('type', 'food_order').eq('updated_at', held.updatedAt).select('id,updated_at').maybeSingle()
  if (error || !data?.id) return false
  held.updatedAt = String(data.updated_at)
  return true
}

/** The live food cart at the person's Home address, as Swiggy reports it. Throws a short reason when it cannot be used. */
async function readCart(client: OrderClient) {
  const book = await readSwiggyAddressBook(client)
  const address = book.addresses.length === 1 ? book.addresses[0] : book.addresses.find(row => row.category === 'Home' || /^home$/i.test(row.label.trim()))
  if (!address) throw new Error('no_home_address')
  const cart = readFoodCartView(await client.readTool('get_food_cart', {addressId: address.id}))
  if (!cart) throw new Error('cart_unreadable')
  if (!cart.items.length) throw new Error('cart_empty')
  if (!cart.restaurant.id || !cart.restaurant.name || cart.toPay === null || cart.toPay <= 0) throw new Error('cart_total_unreadable')
  const basket = cart.restaurant.id + '|' + cart.items.map(item => item.id + 'x' + item.quantity + (item.customised ? 'c' : '')).sort().join(',')
  return {address: {id: address.id, label: address.label}, restaurant: {id: cart.restaurant.id, name: cart.restaurant.name}, toPay: cart.toPay, basket: basket.slice(0, 4000), lines: cart.items.map(item => item.quantity + ' × ' + item.name)}
}
const CART_PROBLEM: Record<string, string> = {
  no_home_address: 'Your Swiggy account has more than one address and none is tagged Home, so I could not tell where this goes.',
  cart_empty: 'Your Swiggy food cart is empty. Ask me for something first, for example: order masala dosa',
  cart_unreadable: 'I could not read your food cart from Swiggy just now.',
  cart_total_unreadable: 'I could not read the amount to pay from Swiggy just now.',
}

export function foodOrderSummaryText(offer: FoodOrderOffer): string {
  return 'Ready to order — nothing is ordered yet\n' + HEAD + ' to your ' + offer.address.label + ' address\n' + offer.restaurant.name + '\n' + offer.lines.map(line => '• ' + line).join('\n')
    + '\nTo pay, as Swiggy shows it now: ₹' + offer.toPay + ' (delivery and taxes included)\nPayment: UPI. You pay in your own UPI app; I never see your UPI ID or PIN.\n' + CARE + '\n\n' + FOOD_ORDER_CONFIRM_NOTE + '.'
}

export async function tryFoodOrder(params: {telegramId: number | string; text: string; surface?: string}, deps: Deps = {}): Promise<FoodOrderResult | null> {
  const ask = parseFoodOrderReply(params.text)
  const owner = String(params.telegramId || '')
  if (!ask || !/^-?\d{1,16}$/.test(owner)) return null
  const now = (deps.now || Date.now)()
  const said = await (deps.lastAssistant || lastAssistantText)(owner).catch(() => '')
  const held = ask.kind === 'start' ? null : await (deps.latest || latestOrder)(owner).catch(() => null)
  // Each reply binds only to the message it answers. A message that also shows an Instamart cart is left to that flow.
  if (ask.kind === 'start' && !ask.named && (!/Food cart —|Your Swiggy cart —/.test(said) || /Instamart cart/i.test(said))) return null
  if (ask.kind === 'confirm' && (!held || held.offer.stage !== 'confirm' || !said.includes(FOOD_ORDER_CONFIRM_NOTE) || !said.includes(HEAD) || now - Date.parse(held.offer.offeredAt) > FOOD_ORDER_CONFIRM_TTL_MS)) return null
  if (ask.kind === 'paid' && (!held || (held.offer.stage !== 'pending_payment' && held.offer.stage !== 'confirming') || now - Date.parse(held.offer.offeredAt) > FOOD_ORDER_PAY_TTL_MS)) return null
  if (!(deps.enabled || (() => commerceEnabled('swiggy', owner)))()) return ask.kind === 'start' && !ask.named ? null : result('Swiggy cannot be used from AskGogo right now, so nothing was ordered.', 'blocked', false, held?.id || null)
  const reconnect = 'Your Swiggy sign-in has expired, so nothing was ordered. Reconnect here, then ask me again: ' + commerceOrigin() + '/dashboard/commerce'
  const token = await (deps.token || ((o: string) => readCommerceConnection(o, 'swiggy')))(owner).catch(() => null)
  if (!token) return result(reconnect, 'blocked', false, held?.id || null)
  const client = (deps.client || ((key: string) => new CommerceMcpClient('swiggy', 'food', key)))(token.accessToken)
  const move = deps.move || moveOrder

  if (ask.kind === 'start') {
    try {
      const offer: FoodOrderOffer = {stage: 'confirm', offeredAt: new Date(now).toISOString(), ...(await readCart(client))}
      const runId = await (deps.create || createOrder)(owner, offer, params.surface || 'chat').catch(() => null)
      if (!runId) return result('I could not prepare the order just now, so nothing was ordered. Try again in a moment.', 'blocked')
      return result(withSwiggyAttribution(foodOrderSummaryText(offer), 'food'), 'paused', false, runId)
    } catch (error) {
      if (error instanceof CommerceMcpError && error.reason === 'reauth_required') return result(reconnect, 'blocked')
      const why = error instanceof Error ? CART_PROBLEM[error.message] : undefined
      if (!why) console.warn('FOOD_ORDER_READ_FAILED:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.message.slice(0, 60) : 'unknown'}))
      return result(withSwiggyAttribution((why || 'I could not read your food cart from Swiggy just now.') + '\nNothing was ordered.', 'food'), 'blocked')
    }
  }

  const offer = held!.offer
  if (ask.kind === 'confirm') {
    let cart: Awaited<ReturnType<typeof readCart>>
    try { cart = await readCart(client) } catch { return result(withSwiggyAttribution('I could not re-check your cart with Swiggy just now, so nothing was ordered. Ask me to place the order again.', 'food'), 'blocked', false, held!.id) }
    if (cart.basket !== offer.basket || cart.toPay !== offer.toPay || cart.address.id !== offer.address.id) {
      await move(owner, held!, {...offer, stage: 'failed'}, 'failed', 'The cart changed after the summary. Nothing was ordered.').catch(() => false)
      return result(withSwiggyAttribution('Your cart changed since I showed it (items, total or address), so nothing was ordered.\nAsk me to place the order again and I will show the new total.', 'food'), 'blocked', false, held!.id)
    }
    let pay: {intentApp?: string; qr?: boolean} | null = null
    try { pay = upiChoice(await client.readFoodPaymentOptions(offer.address.id), 'place_food_order', Math.round(offer.toPay * 100)) } catch { pay = null }
    if (!pay) return result(withSwiggyAttribution('Swiggy is not offering UPI for this cart right now, so nothing was ordered. Place it in the Swiggy app — Food tab → View Cart.', 'food'), 'blocked', false, held!.id)
    // 8 Dec: the person's payment limits are checked before anything is sent to Swiggy. Over a limit, or limits
    // that cannot be read, stops here with nothing ordered.
    const cap = await (deps.limit || checkPaymentLimit)({owner, kind: 'food', amountPaise: Math.round(offer.toPay * 100)})
    if (cap.ok === false) return result(withSwiggyAttribution(cap.text, 'food'), 'blocked', false, held!.id)
    if (!await move(owner, held!, {...offer, stage: 'sent'}, 'running', 'Order request sent to Swiggy: ' + offer.restaurant.name + ', ₹' + offer.toPay)) return result('That order was already being handled, so I did not send it again. Check Orders in the Swiggy app.', 'blocked', false, held!.id)
    const unsure = 'I sent the order to Swiggy but did not get a clear answer back.\nCheck Orders in the Swiggy app before trying again. I have not retried, and I have not asked you to pay.'
    try {
      const sent = await client.placeFoodOrder({addressId: offer.address.id, ...pay})
      const data = sent.data || {}
      const orderId = short(data.orderId, 256), paasId = short(data.paasId, 256), transactionId = short(data.transactionId, 256), cartId = short(data.cartId, 512)
      const link = commerceHandoffUrl('swiggy', short(data.bridgeUrl, 2000) || null)
      if (!sent.refused && orderId && paasId && link && data.status === 'PENDING_PAYMENT') {
        const next: FoodOrderOffer = {...offer, stage: 'pending_payment', offeredAt: new Date((deps.now || Date.now)()).toISOString(), orderId, paasId, ...(transactionId ? {transactionId} : {}), ...(cartId ? {cartId} : {}),
          ...(Number.isFinite(data.lat) && Number.isFinite(data.lng) ? {lat: Number(data.lat), lng: Number(data.lng)} : {})}
        // 5 Dec review: the payment link is shown only once the pending order is saved; without that, PAID could
        // never find it. Swiggy has the order either way, so the person is pointed to the app, with its ID.
        if (!await move(owner, held!, next, 'paused', 'Waiting for payment of ₹' + offer.toPay + '. Swiggy order ' + orderId).catch(() => false)) {
          console.warn('FOOD_ORDER_PENDING_SAVE_FAILED:', JSON.stringify({run: held!.id}))
          return result(withSwiggyAttribution('Swiggy created the order, but I could not save it on my side, so I cannot confirm the payment for you here.\nSwiggy order ID: ' + orderId + '\nFinish or cancel it in the Swiggy app — Orders in the Swiggy app. I have not retried.', 'food'), 'outcome_unknown', false, held!.id)
        }
        return result(withSwiggyAttribution('Order created — waiting for your payment of ₹' + offer.toPay + '\n' + offer.restaurant.name + '\nSwiggy order ID: ' + orderId + '\nIt is placed only after you pay. ' + FOOD_ORDER_PAID_NOTE + ' and I will confirm it with Swiggy.\n\nPay with UPI here:\n' + link, 'food'), 'paused', true, held!.id)
      }
      if (sent.refused && !orderId) {
        await move(owner, held!, {...offer, stage: 'failed'}, 'failed', 'Swiggy did not accept the order request.')
        return result(withSwiggyAttribution('Swiggy did not accept the order, so I have no order to show and you were not asked to pay.\nCheck Orders in the Swiggy app. If nothing is there, ask me to place the order again. I have not retried.', 'food'), 'outcome_unknown', false, held!.id)
      }
      await move(owner, held!, {...offer, stage: 'unknown', ...(orderId ? {orderId} : {})}, 'outcome_unknown', 'Unclear answer from Swiggy to the order request.')
      return result(withSwiggyAttribution(unsure + (orderId ? '\nSwiggy reference: ' + orderId : ''), 'food'), 'outcome_unknown', false, held!.id)
    } catch (error) {
      console.warn('FOOD_ORDER_SEND_FAILED:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.name : 'unknown'}))
      await move(owner, held!, {...offer, stage: 'unknown'}, 'outcome_unknown', 'No clear answer from Swiggy to the order request.').catch(() => false)
      return result(withSwiggyAttribution(unsure, 'food'), 'outcome_unknown', false, held!.id)
    }
  }

  const ref = 'Swiggy order ID: ' + offer.orderId
  const echo = {...(offer.cartId ? {cartId: offer.cartId} : {}), addressId: offer.address.id, ...(offer.lat !== undefined && offer.lng !== undefined ? {lat: offer.lat, lng: offer.lng} : {})}
  try {
    const seen = await client.checkPaymentStatus({paasId: offer.paasId!, orderId: offer.orderId, ...echo})
    const data = seen.data || {}
    if (seen.refused || typeof data.terminal !== 'boolean') return result(withSwiggyAttribution('I could not check the payment with Swiggy just now. ' + ref + '\nReply PAID again in a minute, or look in Orders in the Swiggy app.', 'food'), 'paused', false, held!.id)
    if (!data.terminal) return result(withSwiggyAttribution('Swiggy has not seen the payment yet. ' + ref + '\nIf you have paid, reply PAID again in a minute. If not, use the payment link above.', 'food'), 'paused', false, held!.id)
    if (data.isTerminalFailure === true || data.isTerminalSuccess !== true) {
      await move(owner, held!, {...offer, stage: 'failed'}, 'failed', 'Payment did not go through. No order was placed.')
      return result(withSwiggyAttribution('Swiggy reports the payment did not go through, so the order was not placed.' + (short(data.status, 40) ? '\nStatus, as Swiggy reports it: ' + short(data.status, 40) : '') + '\nIf money left your account, Swiggy refunds it; for help call Swiggy customer care on 080-67466729.\nAsk me to place the order again to retry.', 'food'), 'blocked', false, held!.id)
    }
    let placed = data.confirmed === true
    let status = short(data.orderStatus, 60)
    // 5 Dec review: confirm_order is a second write after the payment. It is sent at most once per claim:
    //  - "confirming" already set (another PAID is on it, or an earlier answer never arrived): read-only from here.
    //  - otherwise the claim is saved first (compare-and-set); losing that race means someone else is confirming.
    //  - no clear answer after sending: the claim stays, and later PAID replies only read the status above.
    if (!placed && offer.stage === 'confirming')
      return result(withSwiggyAttribution('Your payment went through. I have already asked Swiggy to confirm this order and have no clear answer yet, so I am not asking twice. ' + ref + '\nCheck Orders in the Swiggy app. Reply PAID in a few minutes and I will read the status again.', 'food'), 'outcome_unknown', false, held!.id)
    if (!placed) {
      const claimed: FoodOrderOffer = {...offer, stage: 'confirming'}
      if (!await move(owner, held!, claimed, 'running', 'Confirming the paid order with Swiggy. Swiggy order ' + offer.orderId).catch(() => false))
        return result(withSwiggyAttribution('This order is already being confirmed with Swiggy, so I did not ask twice. ' + ref + '\nReply PAID in a minute for the result.', 'food'), 'paused', false, held!.id)
      let done: Awaited<ReturnType<OrderClient['confirmPaidOrder']>>
      try {
        done = await client.confirmPaidOrder({orderId: offer.orderId!, paasId: offer.paasId!, ...(offer.transactionId ? {transactionId: offer.transactionId} : {}), ...echo})
      } catch (error) {
        console.warn('FOOD_ORDER_CONFIRM_UNCLEAR:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.name : 'unknown'}))
        // Paused, still "confirming": the next PAID finds it and only reads.
        await move(owner, held!, claimed, 'paused', 'No clear answer from Swiggy to the order confirmation. Not retried.').catch(() => false)
        return result(withSwiggyAttribution('Your payment went through, but I did not get a clear answer from Swiggy when confirming the order. I have not retried. ' + ref + '\nCheck Orders in the Swiggy app. Reply PAID in a few minutes and I will read the status again.', 'food'), 'outcome_unknown', false, held!.id)
      }
      placed = !done.refused && done.data?.result === 'success'
      status = short(done.data?.orderStatus, 60) || status
      if (!placed) {
        // A clear "not yet" from Swiggy: the claim is released, so a later PAID may ask once more.
        await move(owner, held!, {...offer, stage: 'pending_payment'}, 'paused', 'Payment received. Swiggy has not confirmed the order yet. Swiggy order ' + offer.orderId).catch(() => false)
        return result(withSwiggyAttribution('Your payment went through, and Swiggy is still confirming the order. ' + ref + '\nReply PAID again in a minute. If it stays like this, check Orders in the Swiggy app.', 'food'), 'paused', false, held!.id)
      }
    }
    // Swiggy has confirmed the order; that is what the person is told. A failed save of the receipt is logged, never
    // turned into a second request.
    if (!await move(owner, held!, {...offer, stage: 'placed'}, 'completed', 'Order placed. Swiggy order ' + offer.orderId).catch(() => false))
      console.warn('FOOD_ORDER_RECEIPT_SAVE_FAILED:', JSON.stringify({run: held!.id}))
    return result(withSwiggyAttribution('Order placed ✅\n' + offer.restaurant.name + '\n' + offer.lines.map(line => '• ' + line).join('\n') + '\nPaid: ₹' + offer.toPay + '\n' + ref + (status ? '\nStatus, as Swiggy reports it: ' + status : '') + '\n' + CARE + '\nTrack it in the Swiggy app, under Orders.', 'food'), 'completed', true, held!.id)
  } catch (error) {
    console.warn('FOOD_ORDER_PAYMENT_CHECK_FAILED:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.name : 'unknown'}))
    return result(withSwiggyAttribution('I could not check the payment with Swiggy just now. ' + ref + '\nReply PAID again in a minute, or look in Orders in the Swiggy app.', 'food'), 'paused', false, held!.id)
  }
}
