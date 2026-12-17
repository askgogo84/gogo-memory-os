// Placing an Instamart order from chat. The only place that can call Swiggy's checkout.
// Order of events, each one required:
//   1. the person asks to place the order → the live cart, total and address are read from Swiggy and shown;
//   2. the person replies PLACE ORDER → the cart is read again and must be unchanged → one checkout request (UPI);
//   3. Swiggy returns a payment page → that link is sent; the person pays in their own UPI app;
//   4. the person replies PAID → the payment is checked with Swiggy and, once it succeeded, the order is confirmed.
// AskGogo never handles a UPI ID, PIN, card or balance. The checkout request is marked as sent before it leaves and is
// never repeated: an unclear answer is reported as such, with where to look in the Swiggy app.
import {checkPaymentLimit, type LimitCheck, type PaymentKind} from '@/lib/commerce/payment-limits'
import {createHash} from 'node:crypto'
import {supabaseAdmin} from '@/lib/supabase-admin'
import {commerceEnabled, commerceOrigin} from './providers'
import {readCommerceConnection} from './connection-store'
import {CommerceMcpClient, CommerceMcpError} from './mcp'
import {readSwiggyAddressBook} from './addresses'
import {cartAtAddress} from './instamart-cart'
import {explicitInrPaise} from './swiggy-read'
import {commerceHandoffUrl} from './evidence'
import {withSwiggyAttribution} from './swiggy-attribution'

export type OrderOffer = {
  stage: 'confirm' | 'sent' | 'pending_payment' | 'confirming' | 'placed' | 'failed' | 'unknown'
  offeredAt: string
  address: {id: string; label: string}
  cartId: string
  payablePaise: number
  basket: string
  lines: string[]
  orderId?: string
  paasId?: string
  transactionId?: string
  payBy?: string
}
export type OrderResult = {text: string; handledBy: 'instamart-order'; status: 'paused' | 'completed' | 'blocked' | 'outcome_unknown'; runId: string | null; capability: 'commerce'; risk: 'low' | 'high'; mutated: boolean}
export const ORDER_CONFIRM_TTL_MS = 10 * 60_000
export const ORDER_PAY_TTL_MS = 30 * 60_000
export const ORDER_CONFIRM_NOTE = 'Reply PLACE ORDER to confirm'
export const ORDER_PAID_NOTE = 'After paying, reply PAID'
const CARE = 'To cancel or change an order, call Swiggy customer care on 080-67466729.'
const result = (text: string, status: OrderResult['status'], mutated = false, runId: string | null = null): OrderResult =>
  ({text, handledBy: 'instamart-order', status, runId, capability: 'commerce', risk: mutated ? 'high' : 'low', mutated})
const rupees = (paise: number) => '₹' + (paise % 100 === 0 ? String(paise / 100) : (paise / 100).toFixed(2))
const short = (value: unknown, limit = 180) => typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : ''

/** Pure. What the message asks of the order flow, if anything. `start` is 'named' when Instamart or groceries are named. */
export function parseOrderReply(text: string): {kind: 'start'; named: boolean} | {kind: 'confirm'} | {kind: 'paid'} | null {
  const value = String(text || '').trim().replace(/\s+/g, ' ').replace(/[.!]+$/, '')
  if (value.length > 80) return null
  if (/^place order$/i.test(value)) return {kind: 'confirm'}
  if (/^(?:paid|i(?:'ve| have)? paid|payment (?:is )?done|done paying|i have made the payment|check (?:my |the )?payment)$/i.test(value)) return {kind: 'paid'}
  if (/^(?:please\s+)?(?:place|confirm|check\s*out|order|buy)\s+(?:my|the)\s+(?:instamart|grocery|groceries)\s+(?:cart|order)$/i.test(value)
    || /^(?:please\s+)?(?:place|check\s*out)\s+(?:my|the|an?)\s+(?:order|cart)\s+(?:on|from|in)\s+instamart$/i.test(value)) return {kind: 'start', named: true}
  if (/^(?:please\s+)?(?:place\s+(?:the|my|this)\s+order|check\s*out(?:\s+(?:the|my)\s+cart)?|order\s+(?:it|this|these|them))(?:\s+now)?$/i.test(value)) return {kind: 'start', named: false}
  return null
}

type OrderClient = Pick<CommerceMcpClient, 'readTool' | 'placeInstamartOrder' | 'checkPaymentStatus' | 'confirmPaidOrder'>
type Held = {id: string; updatedAt: string; offer: OrderOffer}
type Deps = {
  /** Payment limits check (8 Dec). Injected in tests; the real one reads the person's saved limits. */
  limit?: (input: {owner: string; kind: PaymentKind; amountPaise: number}) => Promise<LimitCheck>
  now?: () => number
  enabled?: () => boolean
  token?: (owner: string) => Promise<{accessToken: string} | null>
  client?: (token: string) => OrderClient
  lastAssistant?: (owner: string) => Promise<string>
  latest?: (owner: string) => Promise<Held | null>
  create?: (owner: string, offer: OrderOffer, surface: string) => Promise<string | null>
  move?: (owner: string, held: Held, offer: OrderOffer, status: 'paused' | 'running' | 'completed' | 'failed' | 'outcome_unknown', summary: string) => Promise<boolean>
}
const meta = (offer: OrderOffer) => ({plan_type: 'grocery_order', service: 'grocery', commerce: {provider: 'swiggy'}, order_offer: offer})

async function lastAssistantText(owner: string): Promise<string> {
  const {data} = await supabaseAdmin.from('conversations').select('content').eq('telegram_id', owner).eq('role', 'assistant').order('created_at', {ascending: false}).limit(1).maybeSingle()
  return String(data?.content || '')
}
async function latestOrder(owner: string): Promise<Held | null> {
  const {data, error} = await supabaseAdmin.from('agent_runs').select('id,status,updated_at,metadata_json').eq('telegram_id', owner).eq('type', 'grocery_order').order('updated_at', {ascending: false}).limit(1).maybeSingle()
  const offer = (data?.metadata_json as any)?.order_offer as OrderOffer | undefined
  // A paid order whose confirmation was claimed ("confirming") stays findable while it is running, so a second PAID
  // is answered from a read-only status check instead of falling through to general chat.
  return error || !data?.id || !offer || !(data.status === 'paused' || (data.status === 'running' && offer.stage === 'confirming')) ? null : {id: String(data.id), updatedAt: String(data.updated_at), offer}
}
async function createOrder(owner: string, offer: OrderOffer, surface: string): Promise<string | null> {
  const now = new Date().toISOString()
  const {data, error} = await supabaseAdmin.from('agent_runs').insert({telegram_id: owner, type: 'grocery_order', capability: 'browser', status: 'paused', title: 'Instamart order · ' + rupees(offer.payablePaise), progress: 0,
    source: surface, started_at: now, updated_at: now, summary: 'Waiting for PLACE ORDER. Nothing is ordered.', metadata_json: meta(offer)}).select('id').single()
  return error || !data?.id ? null : String(data.id)
}
async function moveOrder(owner: string, held: Held, offer: OrderOffer, status: 'paused' | 'running' | 'completed' | 'failed' | 'outcome_unknown', summary: string): Promise<boolean> {
  const now = new Date().toISOString()
  const {data, error} = await supabaseAdmin.from('agent_runs').update({status, progress: status === 'completed' ? 100 : offer.stage === 'pending_payment' ? 60 : status === 'running' ? 40 : 0, summary: summary.slice(0, 500), updated_at: now,
    ...(status === 'completed' || status === 'failed' || status === 'outcome_unknown' ? {completed_at: now} : {}), metadata_json: meta(offer)})
    .eq('id', held.id).eq('telegram_id', owner).eq('type', 'grocery_order').eq('updated_at', held.updatedAt).select('id,updated_at').maybeSingle()
  if (error || !data?.id) return false
  held.updatedAt = String(data.updated_at)
  return true
}

/** The live cart at the person's Home address, exactly as Swiggy reports it. Throws a short reason when it cannot be used. */
async function readCart(client: OrderClient) {
  const book = await readSwiggyAddressBook(client)
  const address = book.addresses.length === 1 ? book.addresses[0] : book.addresses.find(row => row.category === 'Home' || /^home$/i.test(row.label.trim()))
  if (!address) throw new Error('no_home_address')
  const data = await client.readTool('get_cart', {})
  if (!data || typeof data !== 'object' || data.cartAbsent === true || !Array.isArray(data.items) || !data.items.length) throw new Error('cart_empty')
  if (data.items.length > 60 || data.addressWarning || data.cartWarning || data.unserviceableItems?.length) throw new Error('cart_needs_attention')
  if (!cartAtAddress(data, {id: address.id, label: address.label, addressLine: address.addressLine} as any)) throw new Error('cart_other_address')
  const cartId = short(data.cartId, 256), payablePaise = explicitInrPaise(data.billBreakdown?.toPay?.value)
  if (!cartId || payablePaise === null || payablePaise <= 0) throw new Error('cart_total_unreadable')
  const rows = data.items.map((row: any) => ({spin: short(row?.spinId, 256), sku: short(row?.skuId, 256), quantity: Number(row?.quantity), name: short(row?.itemName) || short(row?.name) || short(row?.displayName) || short(row?.productName), ok: row?.isInStockAndAvailable === true}))
  if (rows.some((row: any) => !row.spin || !Number.isSafeInteger(row.quantity) || row.quantity < 1 || !row.name)) throw new Error('cart_item_unreadable')
  if (rows.some((row: any) => !row.ok)) throw new Error('cart_item_unavailable')
  const basket = createHash('sha256').update(JSON.stringify(rows.map((row: any) => [row.spin, row.sku, row.quantity]).sort())).digest('hex').slice(0, 32)
  return {address: {id: address.id, label: address.label}, cartId, payablePaise, basket, lines: rows.map((row: any) => row.quantity + ' × ' + row.name) as string[]}
}
const CART_PROBLEM: Record<string, string> = {
  no_home_address: 'Your Swiggy account has more than one address and none is tagged Home, so I could not tell where this goes.',
  cart_empty: 'Your Instamart cart is empty. Ask me to add something first, for example: order milk',
  cart_needs_attention: 'Swiggy shows a warning on this cart (an item or the address needs attention). Open the cart in the Swiggy app to fix it.',
  cart_other_address: 'This cart is set to a different address from your Home address, so I did not go further. Check the address in the Swiggy app.',
  cart_total_unreadable: 'I could not read the cart total from Swiggy just now.',
  cart_item_unreadable: 'I could not read every item in the cart from Swiggy just now.',
  cart_item_unavailable: 'An item in the cart is not available right now. Remove or replace it in the Swiggy app, then ask me again.',
}

/** How the person can pay by UPI, read from Swiggy's payment options in whichever layout it arrives.
 *  5 Dec, first real order: the options sit under `data`, and a method may carry no `kind`, so both the flat
 *  list and the mobile / desktop groups are read. Field names (never values) are logged when nothing usable is found. */
export function upiChoice(raw: any, expectTool: string, payablePaise: number): {intentApp?: string; qr?: boolean} | null {
  const options = raw?.data && typeof raw.data === 'object' && !Array.isArray(raw.data) && (raw.data.allMethods || raw.data.platforms || raw.data.placeOrderToolName) ? raw.data : raw
  const text = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 180 ? value.trim() : ''
  const live = (list: unknown) => (Array.isArray(list) ? list.slice(0, 40) : []).filter((method: any) => method && method.enabled !== false && text(method.id))
  const all = live(options?.allMethods), desktop = live(options?.platforms?.desktop?.methods), mobile = live(options?.platforms?.mobile?.methods)
  const qr = all.find((method: any) => method.kind === 'qr') || desktop[0]
  const intent = all.find((method: any) => method.kind === 'intent') || mobile[0]
  const amount = options?.paymentAmount == null ? null : explicitInrPaise(options.paymentAmount)
  const toolOk = options?.placeOrderToolName == null || options.placeOrderToolName === expectTool
  const amountOk = amount === null || amount === payablePaise
  const choice = toolOk && amountOk ? (qr ? {qr: true} : intent ? {intentApp: text(intent.id)} : null) : null
  if (!choice) console.warn('UPI_OPTIONS_UNUSABLE:', JSON.stringify({tool: expectTool, top: raw && typeof raw === 'object' ? Object.keys(raw).sort().slice(0, 16) : typeof raw, inner: options && typeof options === 'object' ? Object.keys(options).sort().slice(0, 16) : null,
    all: all.length, desktop: desktop.length, mobile: mobile.length, kinds: [...new Set(all.map((method: any) => String(method.kind)))].slice(0, 6), toolName: text(options?.placeOrderToolName) || null, toolOk, amountOk, amountGiven: options?.paymentAmount != null}))
  return choice
}

export function orderSummaryText(offer: OrderOffer): string {
  return 'Ready to order — nothing is ordered yet\nInstamart, delivering to your ' + offer.address.label + ' address\n' + offer.lines.map(line => '• ' + line).join('\n')
    + '\nTo pay, as Swiggy shows it now: ' + rupees(offer.payablePaise) + ' (delivery and fees included)\nPayment: UPI. You pay in your own UPI app; I never see your UPI ID or PIN.\n' + CARE + '\n\n' + ORDER_CONFIRM_NOTE + '.'
}

export async function tryInstamartOrder(params: {telegramId: number | string; text: string; surface?: string}, deps: Deps = {}): Promise<OrderResult | null> {
  const ask = parseOrderReply(params.text)
  const owner = String(params.telegramId || '')
  if (!ask || !/^-?\d{1,16}$/.test(owner)) return null
  const now = (deps.now || Date.now)()
  const said = await (deps.lastAssistant || lastAssistantText)(owner).catch(() => '')
  const held = ask.kind === 'start' ? null : await (deps.latest || latestOrder)(owner).catch(() => null)
  // Each reply binds only to the message it answers.
  if (ask.kind === 'start' && !ask.named && !/Instamart cart/i.test(said)) return null
  if (ask.kind === 'confirm' && (!held || held.offer.stage !== 'confirm' || !said.includes(ORDER_CONFIRM_NOTE) || !said.includes('Instamart, delivering') || now - Date.parse(held.offer.offeredAt) > ORDER_CONFIRM_TTL_MS)) return null
  if (ask.kind === 'paid' && (!held || (held.offer.stage !== 'pending_payment' && held.offer.stage !== 'confirming') || now - Date.parse(held.offer.offeredAt) > ORDER_PAY_TTL_MS)) return null
  if (!(deps.enabled || (() => commerceEnabled('swiggy', owner)))()) return ask.kind === 'start' && !ask.named ? null : result('Swiggy cannot be used from AskGogo right now, so nothing was ordered.', 'blocked', false, held?.id || null)
  const token = await (deps.token || ((o: string) => readCommerceConnection(o, 'swiggy')))(owner).catch(() => null)
  if (!token) return result('Your Swiggy sign-in has expired, so nothing was ordered. Reconnect here, then ask me again: ' + commerceOrigin() + '/dashboard/commerce', 'blocked', false, held?.id || null)
  const client = (deps.client || ((key: string) => new CommerceMcpClient('swiggy', 'grocery', key)))(token.accessToken)
  const move = deps.move || moveOrder

  if (ask.kind === 'start') {
    try {
      const cart = await readCart(client)
      const offer: OrderOffer = {stage: 'confirm', offeredAt: new Date(now).toISOString(), ...cart}
      const runId = await (deps.create || createOrder)(owner, offer, params.surface || 'chat').catch(() => null)
      if (!runId) return result('I could not prepare the order just now, so nothing was ordered. Try again in a moment.', 'blocked')
      return result(withSwiggyAttribution(orderSummaryText(offer), 'instamart'), 'paused', false, runId)
    } catch (error) {
      if (error instanceof CommerceMcpError && error.reason === 'reauth_required') return result('Your Swiggy sign-in has expired, so nothing was ordered. Reconnect here, then ask me again: ' + commerceOrigin() + '/dashboard/commerce', 'blocked')
      const why = error instanceof Error ? CART_PROBLEM[error.message] : undefined
      if (!why) console.warn('INSTAMART_ORDER_READ_FAILED:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.message.slice(0, 60) : 'unknown'}))
      return result(withSwiggyAttribution((why || 'I could not read your Instamart cart from Swiggy just now.') + '\nNothing was ordered.', 'instamart'), 'blocked')
    }
  }

  const offer = held!.offer
  if (ask.kind === 'confirm') {
    // The cart must still be exactly what the summary showed.
    let cart: Awaited<ReturnType<typeof readCart>>
    try { cart = await readCart(client) } catch { return result(withSwiggyAttribution('I could not re-check your cart with Swiggy just now, so nothing was ordered. Ask me to place the order again.', 'instamart'), 'blocked', false, held!.id) }
    if (cart.cartId !== offer.cartId || cart.basket !== offer.basket || cart.payablePaise !== offer.payablePaise || cart.address.id !== offer.address.id) {
      await move(owner, held!, {...offer, stage: 'failed'}, 'failed', 'The cart changed after the summary. Nothing was ordered.').catch(() => false)
      return result(withSwiggyAttribution('Your cart changed since I showed it (items, total or address), so nothing was ordered.\nAsk me to place the order again and I will show the new total.', 'instamart'), 'blocked', false, held!.id)
    }
    // How the person will pay: Swiggy's payment page with a QR when it offers one, otherwise the first UPI app it lists.
    let pay: {intentApp?: string; qr?: boolean} | null = null
    try { pay = upiChoice(await client.readTool('get_payment_options', {}), 'checkout', offer.payablePaise) } catch { pay = null }
    if (!pay) return result(withSwiggyAttribution('Swiggy is not offering UPI for this cart right now, so nothing was ordered. Place it in the Swiggy app:\nhttps://www.swiggy.com/instamart', 'instamart'), 'blocked', false, held!.id)
    // Marked as sent before the request leaves: a second PLACE ORDER finds the row changed and stops.
    // 8 Dec: the person's payment limits are checked before anything is sent to Swiggy. Over a limit, or limits
    // that cannot be read, stops here with nothing ordered.
    const cap = await (deps.limit || checkPaymentLimit)({owner, kind: 'grocery', amountPaise: offer.payablePaise})
    if (cap.ok === false) return result(withSwiggyAttribution(cap.text, 'instamart'), 'blocked', false, held!.id)
    if (!await move(owner, held!, {...offer, stage: 'sent'}, 'running', 'Order request sent to Swiggy for ' + rupees(offer.payablePaise))) return result('That order was already being handled, so I did not send it again. Check Orders in the Swiggy app.', 'blocked', false, held!.id)
    const unsure = 'I sent the order to Swiggy but did not get a clear answer back.\nCheck Instamart → Orders in the Swiggy app before trying again. I have not retried, and I have not asked you to pay.'
    try {
      const sent = await client.placeInstamartOrder({addressId: offer.address.id, ...pay})
      const data = sent.data || {}
      const orderId = short(data.orderId, 256), paasId = short(data.paasId, 256), transactionId = short(data.transactionId, 256)
      const link = commerceHandoffUrl('swiggy', short(data.bridgeUrl, 2000) || null)
      if (!sent.refused && orderId && paasId && link && data.status === 'PENDING_PAYMENT') {
        const next: OrderOffer = {...offer, stage: 'pending_payment', offeredAt: new Date((deps.now || Date.now)()).toISOString(), orderId, paasId, ...(transactionId ? {transactionId} : {})}
        // Back to "paused" so the PAID reply can find it.
        // 5 Dec review: the payment link is shown only once the pending order is saved; without that, PAID could
        // never find it. Swiggy has the order either way, so the person is pointed to the app, with its ID.
        if (!await move(owner, held!, next, 'paused', 'Waiting for payment of ' + rupees(offer.payablePaise) + '. Swiggy order ' + orderId).catch(() => false)) {
          console.warn('INSTAMART_ORDER_PENDING_SAVE_FAILED:', JSON.stringify({run: held!.id}))
          return result(withSwiggyAttribution('Swiggy created the order, but I could not save it on my side, so I cannot confirm the payment for you here.\nSwiggy order ID: ' + orderId + '\nFinish or cancel it in the Swiggy app — Instamart → Orders in the Swiggy app. I have not retried.', 'instamart'), 'outcome_unknown', false, held!.id)
        }
        return result(withSwiggyAttribution('Order created — waiting for your payment of ' + rupees(offer.payablePaise) + '\nSwiggy order ID: ' + orderId + '\nIt is placed only after you pay. ' + ORDER_PAID_NOTE + ' and I will confirm it with Swiggy.\n\nPay with UPI here:\n' + link, 'instamart'), 'paused', true, held!.id)
      }
      if (sent.refused && !orderId) {
        await move(owner, held!, {...offer, stage: 'failed'}, 'failed', 'Swiggy did not accept the order request.')
        return result(withSwiggyAttribution('Swiggy did not accept the order, so I have no order to show and you were not asked to pay.\nCheck Instamart → Orders in the Swiggy app. If nothing is there, ask me to place the order again. I have not retried.', 'instamart'), 'outcome_unknown', false, held!.id)
      }
      await move(owner, held!, {...offer, stage: 'unknown', ...(orderId ? {orderId} : {})}, 'outcome_unknown', 'Unclear answer from Swiggy to the order request.')
      return result(withSwiggyAttribution(unsure + (orderId ? '\nSwiggy reference: ' + orderId : ''), 'instamart'), 'outcome_unknown', false, held!.id)
    } catch (error) {
      console.warn('INSTAMART_ORDER_SEND_FAILED:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.name : 'unknown'}))
      await move(owner, held!, {...offer, stage: 'unknown'}, 'outcome_unknown', 'No clear answer from Swiggy to the order request.').catch(() => false)
      return result(withSwiggyAttribution(unsure, 'instamart'), 'outcome_unknown', false, held!.id)
    }
  }

  // PAID: ask Swiggy, never assume.
  const ref = 'Swiggy order ID: ' + offer.orderId
  try {
    const seen = await client.checkPaymentStatus({paasId: offer.paasId!, orderId: offer.orderId})
    const data = seen.data || {}
    if (seen.refused || typeof data.terminal !== 'boolean') return result(withSwiggyAttribution('I could not check the payment with Swiggy just now. ' + ref + '\nReply PAID again in a minute, or look in Instamart → Orders in the Swiggy app.', 'instamart'), 'paused', false, held!.id)
    if (!data.terminal) return result(withSwiggyAttribution('Swiggy has not seen the payment yet. ' + ref + '\nIf you have paid, reply PAID again in a minute. If not, use the payment link above.', 'instamart'), 'paused', false, held!.id)
    if (data.isTerminalFailure === true || data.isTerminalSuccess !== true) {
      await move(owner, held!, {...offer, stage: 'failed'}, 'failed', 'Payment did not go through. No order was placed.')
      return result(withSwiggyAttribution('Swiggy reports the payment did not go through, so the order was not placed.' + (short(data.status, 40) ? '\nStatus, as Swiggy reports it: ' + short(data.status, 40) : '') + '\nIf money left your account, Swiggy refunds it; ' + CARE.replace('To cancel or change an order, call', 'for help call') + '\nAsk me to place the order again to retry.', 'instamart'), 'blocked', false, held!.id)
    }
    let placed = data.confirmed === true
    let status = short(data.orderStatus, 60)
    // 5 Dec review: confirm_order is a second write after the payment. It is sent at most once per claim:
    //  - "confirming" already set (another PAID is on it, or an earlier answer never arrived): read-only from here.
    //  - otherwise the claim is saved first (compare-and-set); losing that race means someone else is confirming.
    //  - no clear answer after sending: the claim stays, and later PAID replies only read the status above.
    if (!placed && offer.stage === 'confirming')
      return result(withSwiggyAttribution('Your payment went through. I have already asked Swiggy to confirm this order and have no clear answer yet, so I am not asking twice. ' + ref + '\nCheck Instamart → Orders in the Swiggy app. Reply PAID in a few minutes and I will read the status again.', 'instamart'), 'outcome_unknown', false, held!.id)
    if (!placed) {
      const claimed: OrderOffer = {...offer, stage: 'confirming'}
      if (!await move(owner, held!, claimed, 'running', 'Confirming the paid order with Swiggy. Swiggy order ' + offer.orderId).catch(() => false))
        return result(withSwiggyAttribution('This order is already being confirmed with Swiggy, so I did not ask twice. ' + ref + '\nReply PAID in a minute for the result.', 'instamart'), 'paused', false, held!.id)
      let done: Awaited<ReturnType<OrderClient['confirmPaidOrder']>>
      try {
        done = await client.confirmPaidOrder({orderId: offer.orderId!, paasId: offer.paasId!, ...(offer.transactionId ? {transactionId: offer.transactionId} : {})})
      } catch (error) {
        console.warn('INSTAMART_ORDER_CONFIRM_UNCLEAR:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.name : 'unknown'}))
        // Paused, still "confirming": the next PAID finds it and only reads.
        await move(owner, held!, claimed, 'paused', 'No clear answer from Swiggy to the order confirmation. Not retried.').catch(() => false)
        return result(withSwiggyAttribution('Your payment went through, but I did not get a clear answer from Swiggy when confirming the order. I have not retried. ' + ref + '\nCheck Instamart → Orders in the Swiggy app. Reply PAID in a few minutes and I will read the status again.', 'instamart'), 'outcome_unknown', false, held!.id)
      }
      placed = !done.refused && done.data?.result === 'success'
      status = short(done.data?.orderStatus, 60) || status
      if (!placed) {
        // A clear "not yet" from Swiggy: the claim is released, so a later PAID may ask once more.
        await move(owner, held!, {...offer, stage: 'pending_payment'}, 'paused', 'Payment received. Swiggy has not confirmed the order yet. Swiggy order ' + offer.orderId).catch(() => false)
        return result(withSwiggyAttribution('Your payment went through, and Swiggy is still confirming the order. ' + ref + '\nReply PAID again in a minute. If it stays like this, check Instamart → Orders in the Swiggy app.', 'instamart'), 'paused', false, held!.id)
      }
    }
    // Swiggy has confirmed the order; that is what the person is told. A failed save of the receipt is logged, never
    // turned into a second request.
    if (!await move(owner, held!, {...offer, stage: 'placed'}, 'completed', 'Order placed. Swiggy order ' + offer.orderId).catch(() => false))
      console.warn('INSTAMART_ORDER_RECEIPT_SAVE_FAILED:', JSON.stringify({run: held!.id}))
    return result(withSwiggyAttribution('Order placed ✅\n' + offer.lines.map(line => '• ' + line).join('\n') + '\nPaid: ' + rupees(offer.payablePaise) + '\n' + ref + (status ? '\nStatus, as Swiggy reports it: ' + status : '') + '\n' + CARE + '\n\nTrack it in the Swiggy app:\nhttps://www.swiggy.com/instamart', 'instamart'), 'completed', true, held!.id)
  } catch (error) {
    console.warn('INSTAMART_ORDER_PAYMENT_CHECK_FAILED:', JSON.stringify({reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.name : 'unknown'}))
    return result(withSwiggyAttribution('I could not check the payment with Swiggy just now. ' + ref + '\nReply PAID again in a minute, or look in Instamart → Orders in the Swiggy app.', 'instamart'), 'paused', false, held!.id)
  }
}
