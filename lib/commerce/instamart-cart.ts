import {createHash, randomUUID} from 'node:crypto'
import {supabaseAdmin} from '@/lib/supabase-admin'
import type {CommerceTask} from './task'
import type {CommerceMcpClient} from './mcp'
import {readInstamartProducts, explicitInrPaise} from './swiggy-read'
import {swiggyAddressPage} from './addresses'

type Item = {spinId: string; skuId: string; quantity: number}
type Client = Pick<CommerceMcpClient, 'readTool' | 'updateInstamartCart'>
type Selection = {spinId: string; skuId: string; quantity: number}
const key = (item: Item) => JSON.stringify([item.spinId, item.skuId])
const canonical = (items: Item[]) => JSON.stringify(items.map(item => [item.spinId, item.skuId, item.quantity]).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
const tokenBinding = (token: string) => createHash('sha256').update(token).digest('hex')
const id = (value: any) => typeof value === 'string' && value.length > 0 && value.length <= 512

// 4 Dec production: the milk was in the cart (1 item, in stock) but the read-back was refused because
// `selectedAddressDetails.id` did not equal the address id as a string. The id is compared as text, and the cart's own
// `selectedAddress` field is accepted as the same statement. A cart that names a different address is still refused.
const cartAddress = (data: any): string[] => [data?.selectedAddressDetails?.id, data?.selectedAddress, data?.selectedAddress?.id]
  .filter(value => typeof value === 'string' || typeof value === 'number').map(value => String(value))
// Second live run: the two ids are different kinds of id for the same address (8 characters in the cart, 32 from
// get_addresses), so they can never be equal. The cart is then accepted only when its own address details agree with
// the saved address on BOTH its tag (Home, Work, ...) and its written address. Anything less stays unconfirmed.
type SavedAddress = {id: string; label?: string; addressLine?: string}
const norm = (value: unknown) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
export function addressChecks(data: any, saved: SavedAddress) {
  const details = data?.selectedAddressDetails && typeof data.selectedAddressDetails === 'object' ? data.selectedAddressDetails : {}
  const tags = [norm(details.annotation), norm(details.category)].filter(Boolean)
  const line = norm(saved.addressLine), cartLine = norm(details.address), flat = norm(details.flatNo), area = norm(details.area)
  return {
    id: cartAddress(data).includes(saved.id),
    tag: Boolean(saved.label) && tags.includes(norm(saved.label)),
    line: line.length >= 8 && cartLine.length >= 8 && (line.includes(cartLine) || cartLine.includes(line)),
    flatAndArea: line.length >= 8 && flat.length >= 2 && area.length >= 3 && (' ' + line + ' ').includes(' ' + flat + ' ') && line.includes(area),
  }
}
export const cartAtAddress = (data: any, saved: SavedAddress) => { const c = addressChecks(data, saved); return c.id || (c.tag && (c.line || c.flatAndArea)) }

function cartItems(data: any, saved: SavedAddress, allowEmpty: boolean): Item[] {
  if (!data || data.addressWarning || data.cartWarning || data.unserviceableItems?.length || !Array.isArray(data.items) || data.items.length > 100) throw Error('cart_unverified')
  if (allowEmpty && data.cartAbsent === true && data.items.length === 0 && (!cartAddress(data).length || cartAtAddress(data, saved))) return []
  if (data.cartAbsent || !id(data.cartId) || !cartAtAddress(data, saved)) throw Error('cart_address_unverified')
  const items: Item[] = data.items.map((item: any) => {
    if (!id(item?.spinId) || !id(item?.skuId) || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 999 || item.isInStockAndAvailable !== true) throw Error('cart_item_unverified')
    return {spinId: item.spinId, skuId: item.skuId, quantity: item.quantity}
  })
  if (new Set(items.map(key)).size !== items.length) throw Error('cart_item_unverified')
  return items
}

async function transition(owner: string, task: CommerceTask, metadata: Record<string, any>, summary: string, status: 'paused' | 'outcome_unknown') {
  const {data, error} = await supabaseAdmin.from('agent_runs').update({status, metadata_json: metadata, summary, updated_at: new Date().toISOString()})
    .eq('id', task.id).eq('telegram_id', owner).eq('type', 'grocery_comparison').eq('status', task.status).eq('updated_at', task.updated_at)
    .select('id,type,status,updated_at,summary,metadata_json').maybeSingle()
  if (error || !data) throw Error('commerce_task_changed')
  return data as CommerceTask
}

// Reconciliation is read-only. Neither retries nor a repeated browser click can add again.
export async function reconcileInstamartCart(owner: string, task: CommerceTask, token: string, client: Client): Promise<CommerceTask> {
  const operation = task.metadata_json.commerce?.cartOperation
  if (task.type !== 'grocery_comparison' || task.metadata_json.state !== 'cart_outcome_unknown' || task.status !== 'outcome_unknown' || !operation || operation.tokenBinding !== tokenBinding(token)) throw Error('cart_account_or_operation_changed')
  const data = await client.readTool('get_cart', {})
  // The ids are compared first. Only when they differ is the saved address read again (its tag and written address) to
  // compare with the cart's own details, so the usual path makes no extra call.
  const chosen = task.metadata_json.commerce?.address
  let saved: SavedAddress = {id: operation.addressId, label: chosen?.label}
  let listed = false
  if (data && !cartAddress(data).includes(operation.addressId) && cartAddress(data).length) {
    const found = await client.readTool('get_addresses', {page: chosen?.page || 1, pageSize: 10}).then(swiggyAddressPage).then(page => page.addresses.find(item => item.id === operation.addressId)).catch(() => undefined)
    listed = Boolean(found)
    saved = {id: operation.addressId, label: found?.label || chosen?.label, addressLine: found?.addressLine}
  }
  let items: Item[]
  try {
    items = cartItems(data, saved, false)
    if (canonical(items) !== canonical(operation.expected)) throw Error('cart_outcome_unverified')
  } catch (error) {
    // Field names, counts and flags only, never cart contents: enough to see which check the reply failed.
    const seen: any = data
    console.warn('INSTAMART_CART_READBACK:', JSON.stringify({reason: error instanceof Error ? error.message.slice(0, 40) : 'unknown', expected: operation.expected?.length ?? null,
      keys: seen && typeof seen === 'object' ? Object.keys(seen).sort().slice(0, 16) : null, items: Array.isArray(seen?.items) ? seen.items.length : null,
      itemKeys: seen?.items?.[0] && typeof seen.items[0] === 'object' ? Object.keys(seen.items[0]).sort().slice(0, 16) : null, cartAbsent: seen?.cartAbsent ?? null, cartIdType: typeof seen?.cartId,
      addressChecks: addressChecks(seen, saved), addressListed: listed, addressKeys: seen?.selectedAddressDetails && typeof seen.selectedAddressDetails === 'object' ? Object.keys(seen.selectedAddressDetails).sort().slice(0, 8) : null,
      warnings: [Boolean(seen?.addressWarning), Boolean(seen?.cartWarning), Boolean(seen?.unserviceableItems?.length)], stock: Array.isArray(seen?.items) ? seen.items.slice(0, 3).map((row: any) => row?.isInStockAndAvailable ?? null) : null,
      quantities: Array.isArray(seen?.items) ? seen.items.slice(0, 5).map((row: any) => typeof row?.quantity === 'number' ? row.quantity : typeof row?.quantity) : null}))
    throw error
  }
  const payable = explicitInrPaise(data.billBreakdown?.toPay?.value)
  const total = payable !== null && explicitInrPaise(data.cartTotalAmount) === payable ? payable : null
  const checkedAt = new Date().toISOString()
  const summary = 'Instamart cart contents verified: ' + operation.name + ' — ' + operation.variant + ', added quantity ' + operation.quantity + '. Existing items were included in the verified basket. '
    + (total === null ? 'Payable total and delivery fee details remain unverified. ' : 'Provider payable total for the whole cart: ₹' + (total / 100).toFixed(2) + '. Separate fee details are not verified. ')
    + 'Checked: ' + checkedAt + '. No order was placed. A provider cart link was not supplied; opening the correct cart on your phone is still unverified.'
  return transition(owner, task, {...task.metadata_json, state: 'cart_contents_verified', commerce: {...task.metadata_json.commerce, blocker: null,
    cartOperation: {...operation, verifiedAt: checkedAt}, cartReceipt: {cartId: data.cartId, addressId: operation.addressId, items, payablePaise: total, checkedAt, providerUrl: null, phoneVerified: false}}}, summary, 'paused')
}

export async function prepareInstamartCart(owner: string, task: CommerceTask, token: string, client: Client, selection: Selection): Promise<CommerceTask> {
  const commerce = task.metadata_json.commerce
  if (task.type !== 'grocery_comparison' || task.status !== 'paused' || task.metadata_json.state !== 'waiting_item_selection' || commerce?.provider !== 'swiggy' || commerce.cartOperation) throw Error('cart_readback_required')
  const address = commerce.address
  if (address?.source !== 'provider_saved_address' || !id(address.id)) throw Error('select_saved_address')
  if (!id(selection.spinId) || !id(selection.skuId) || !Number.isSafeInteger(selection.quantity) || selection.quantity < 1 || selection.quantity > 99) throw Error('invalid_selection')
  const age = Date.now() - Date.parse(commerce.catalogue?.observedAt || '')
  const offered = commerce.catalogue?.products?.find((item: any) => item.id === selection.spinId && item.skuId === selection.skuId)
  if (!offered || !Number.isFinite(age) || age < 0 || age > 300000) throw Error('refresh_products')
  const page = swiggyAddressPage(await client.readTool('get_addresses', {page: address.page || 1, pageSize: 10}))
  if (!page.addresses.some(item => item.id === address.id)) throw Error('reselect_saved_address')
  const products = await readInstamartProducts(client, address.id, task.metadata_json.subject)
  const current = products.find(item => item.id === selection.spinId && item.skuId === selection.skuId && item.productId === offered.productId && item.variant === offered.variant)
  if (!current) throw Error('item_no_longer_available')
  const baseline = await client.readTool('get_cart', {})
  const listedAddress = page.addresses.find(item => item.id === address.id)
  const expected = cartItems(baseline, {id: address.id, label: listedAddress?.label || address.label, addressLine: listedAddress?.addressLine}, true)
  const existing = expected.find(item => item.spinId === selection.spinId && item.skuId === selection.skuId)
  const quantity = (existing?.quantity || 0) + selection.quantity
  if (quantity > 999 || (current.maxQuantity !== null && quantity > current.maxQuantity)) throw Error('quantity_unavailable')
  if (existing) existing.quantity = quantity
  else expected.push({spinId: selection.spinId, skuId: selection.skuId, quantity})
  if (expected.length > 100) throw Error('cart_too_large')
  const operation = {id: randomUUID(), requestedAt: new Date().toISOString(), tokenBinding: tokenBinding(token), addressId: address.id,
    name: current.name, variant: current.variant, quantity: selection.quantity, expected}
  // Persist BEFORE the outbound write. If this fails, no provider mutation is attempted.
  const claimed = await transition(owner, task, {...task.metadata_json, state: 'cart_outcome_unknown', commerce: {...commerce, cartOperation: operation}},
    'An Instamart cart change was requested. Its outcome is unverified. Check the cart before trying another addition; no order was placed.', 'outcome_unknown')
  // 4 Dec production: "order milk" then "1" ended at "could not confirm your cart" with no trace of why. Internal
  // reason codes and field names only are recorded (never cart contents), so the unread shape can be handled.
  const reason = (error: unknown) => error instanceof Error ? ((error as any).reason || error.message || error.name).toString().slice(0, 60) : 'unknown'
  let writeFailure: string | null = null
  try { await client.updateInstamartCart(address.id, expected) } catch (error) { writeFailure = reason(error) /* It may have applied: only read back, never retry the write. */ }
  try { return await reconcileInstamartCart(owner, claimed, token, client) } catch (error) { console.warn('INSTAMART_CART_UNCONFIRMED:', JSON.stringify({write: writeFailure, read: reason(error)})); return claimed }
}

type CheckoutChoice = 'Cash on delivery' | 'Swiggy Money' | 'UPI app' | 'UPI QR'

export async function readInstamartCheckoutReview(task: CommerceTask, token: string, client: Pick<Client, 'readTool'>) {
  const {commerce, state} = task.metadata_json
  const receipt = commerce?.cartReceipt
  if (task.type !== 'grocery_comparison' || task.status !== 'paused' || state !== 'cart_contents_verified' ||
    commerce?.provider !== 'swiggy' || commerce.cartOperation?.tokenBinding !== tokenBinding(token) ||
    !id(receipt?.cartId) || !id(receipt?.addressId) || !Array.isArray(receipt.items) || !receipt.items.length ||
    receipt.items.length > 100 || !Number.isSafeInteger(receipt.payablePaise) || receipt.payablePaise <= 0) throw Error('checkout_cart_unverified')
  const assertCart = async () => {
    const data = await client.readTool('get_cart', {})
    const items = cartItems(data, {id: receipt.addressId, label: commerce?.address?.label}, false)
    const payable = explicitInrPaise(data.billBreakdown?.toPay?.value)
    if (data.cartId !== receipt.cartId || canonical(items) !== canonical(receipt.items) || payable !== receipt.payablePaise ||
      explicitInrPaise(data.cartTotalAmount) !== payable) throw Error('checkout_cart_changed')
  }

  await assertCart()
  const options = await client.readTool('get_payment_options', {})
  if (options?.placeOrderToolName !== 'checkout' || !Array.isArray(options.allMethods) || options.allMethods.length > 40 ||
    (options.paymentAmount != null && explicitInrPaise(options.paymentAmount) !== receipt.payablePaise)) throw Error('checkout_methods_unverified')
  await assertCart()
  const offered = (id: unknown, kind?: 'intent' | 'qr') => typeof id === 'string' && id.length > 0 && id.length <= 180 &&
    options.allMethods.some((method: any) => method?.id === id && method.enabled !== false && (!kind || method.kind === kind))
  const group = (platform: any, kind: 'intent' | 'qr') => Array.isArray(platform?.methods) && platform.methods.length <= 40 &&
    platform.methods.some((method: any) => method?.kind === kind && method.enabled !== false && offered(method.id, kind))
  const choices: CheckoutChoice[] = []
  if (options.cod?.available === true && offered(options.cod.id)) choices.push('Cash on delivery')
  if (options.swiggyMoney?.available === true && offered(options.swiggyMoney.id)) choices.push('Swiggy Money')
  if (group(options.platforms?.mobile, 'intent')) choices.push('UPI app')
  if (group(options.platforms?.desktop, 'qr')) choices.push('UPI QR')
  if (!choices.length) throw Error('checkout_methods_unverified')
  return {payablePaise: receipt.payablePaise as number, choices}
}


export async function readInstamartOrderReceipt(orderId: string, client: Pick<Client, 'readTool'>) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(orderId)) throw Error('invalid_order_id')
  const payload = await client.readTool('get_orders', { count: 20 })
  if (!Array.isArray(payload?.orders) || payload.orders.length > 20) throw Error('order_history_unverified')
  const matches = payload.orders.filter((row: any) => row?.orderId === orderId)
  if (matches.length !== 1) return null
  const providerStatus = (value: unknown) =>
    typeof value === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9 _-]{0,47}$/.test(value) ? value : null
  const orderStatus = providerStatus(matches[0].currentStatus) || providerStatus(matches[0].status)
  if (!orderStatus) return null
  return { orderStatus, paymentStatus: providerStatus(matches[0].paymentStatus), refundStatus: providerStatus(matches[0].refundStatus) }
}
