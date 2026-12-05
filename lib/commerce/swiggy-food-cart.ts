// 4 Dec (owner: "it should add it to the cart and give the link to place the order"): Swiggy Food cart from chat.
// The person asks for a dish, picks a restaurant and an item from numbered lists, and the item is put in their own
// Swiggy food cart. AskGogo stops there: the reply gives the cart as Swiggy reports it and a link to place the order
// in Swiggy. No order, coupon or payment tool is reachable from here (lib/commerce/mcp.ts).
//
// Swiggy's rule: one restaurant per food cart, and update_food_cart sets the whole cart. So an existing cart from
// another restaurant is never cleared without the person saying REPLACE, and a cart holding customised items is
// never rewritten (their choices cannot be sent back safely).
import {supabaseAdmin} from '@/lib/supabase-admin'
import {commerceEnabled, commerceOrigin} from './providers'
import {readCommerceConnection} from './connection-store'
import {CommerceMcpClient, CommerceMcpError} from './mcp'
import {readFoodMenu, type FoodChoice, type RestaurantChoice} from './swiggy-read'
import {commerceHandoffUrl} from './evidence'
import {withSwiggyAttribution} from './swiggy-attribution'

export type FoodCartResult = {text: string; handledBy: 'swiggy-food-cart'; status: 'completed' | 'paused' | 'blocked' | 'outcome_unknown'; runId: string | null; capability: 'commerce'; risk: 'low'; mutated: boolean}
export type FoodOffer = {
  stage: 'restaurants' | 'items' | 'replace'
  offeredAt: string
  address: {id: string; label: string}
  dish: string | null
  vegetarian: boolean
  restaurants?: Array<{id: string; name: string}>
  restaurant?: {id: string; name: string}
  items?: Array<{id: string; name: string; needsCustomization: boolean}>
  /** Set at the replace stage: the item waiting for the person's REPLACE. */
  pending?: {id: string; name: string}
}
export type FoodCartView = {restaurant: {id: string | null; name: string | null}; items: Array<{id: string; name: string; quantity: number; customised: boolean}>; toPay: number | null; itemTotal: number | null}
type CartClient = Pick<CommerceMcpClient, 'readTool' | 'updateFoodCart'>

export const FOOD_PICK_TTL_MS = 15 * 60_000
export const RESTAURANT_PICK_NOTE = 'to see what it has. Nothing is added yet.'
export const ITEM_PICK_NOTE = 'to add it to your Swiggy cart. Nothing is ordered until you place it in Swiggy.'
export const REPLACE_NOTE = 'Reply REPLACE to clear that cart and add'
const result = (text: string, status: FoodCartResult['status'], mutated = false, runId: string | null = null): FoodCartResult =>
  ({text, handledBy: 'swiggy-food-cart', status, runId, capability: 'commerce', risk: 'low', mutated})
const str = (value: unknown, limit = 512) => typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : null
const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
// 4 Dec, owner's phone: swiggy.com/checkout opened the browser and showed Swiggy's "We'll be back shortly" page, not the
// cart. Swiggy has not published a link that opens the app's cart, so none is sent: the reply says where the cart is in
// the app. FOOD_CART_LINK (an https swiggy.com link) can be set once Swiggy confirms one.
const orderLink = () => { const url = commerceHandoffUrl('swiggy', process.env.FOOD_CART_LINK || null); return url ? ': ' + url : ' — in the Swiggy app, Food tab → View Cart.' }
const numbers = (count: number) => count === 1 ? '1' : count === 2 ? '1 or 2' : '1–' + count

/** Pure. "1", "2nd", "option 3", "the first one", "add 2". Longer numbers (PINs, amounts, codes) never match. */
export function parseFoodPick(text: string): number | 'replace' | null {
  const value = String(text || '').trim()
  if (/^replace(?:\s+(?:it|cart|my cart|the cart))?[.!]?$/i.test(value)) return 'replace'
  const digit = value.match(/^(?:(?:add|pick|choose|select|take|order)\s+)?(?:the\s+)?(?:(?:option|number|no\.?|item)\s*)?#?\s*([1-5])(?:st|nd|rd|th)?(?:\s+one)?(?:\s+please)?\s*[.!]?$/i)
  if (digit) return Number(digit[1])
  const word = value.match(/^(?:(?:add|pick|choose|select|take|order)\s+)?(?:the\s+)?(first|second|third|fourth|fifth)(?:\s+(?:one|option|item))?(?:\s+please)?\s*[.!]?$/i)
  return word ? ['first', 'second', 'third', 'fourth', 'fifth'].indexOf(word[1].toLowerCase()) + 1 : null
}

/** Pure. Swiggy's get_food_cart reply as the few fields this flow relies on; null when it is not a cart at all. */
export function readFoodCartView(raw: any): FoodCartView | null {
  const outer = raw && typeof raw === 'object' ? raw : null
  if (!outer) return null
  const body = outer.data && typeof outer.data === 'object' ? (outer.data.data && typeof outer.data.data === 'object' ? outer.data.data : outer.data) : outer
  const rows = Array.isArray(body.items) ? body.items : []
  const items: FoodCartView['items'] = []
  for (const row of rows.slice(0, 60)) {
    const id = str(row?.menu_item_id), name = str(row?.name, 180), quantity = Number(row?.quantity)
    if (!id || !name || !Number.isSafeInteger(quantity) || quantity < 1) return null
    items.push({id, name, quantity, customised: Boolean(row?.variants?.length || row?.variantsV2?.length || row?.addons?.length)})
  }
  // An empty cart may come back with no items array at all; anything else without one is not a cart reply.
  // 4 Dec production: an empty cart came back without any of the cart fields. Swiggy's schema makes only the echoed
  // `addressId` required (the cart itself is optional), so that echo, or wording that says the cart is empty, is an
  // empty cart. Anything else without cart fields is not a cart reply, and its field names are logged to read it.
  const says = [outer.message, outer.statusMessage, body.message, body.result, outer.data?.message].find((value: unknown): value is string => typeof value === 'string') || ''
  const emptyCart = 'addressId' in outer || (outer.data && typeof outer.data === 'object' && 'addressId' in outer.data) || /\b(?:cart\s+is\s+empty|empty\s+cart|no\s+items?\s+in\s+(?:your\s+|the\s+)?cart)\b/i.test(says)
  if (!Array.isArray(body.items) && !('item_count' in body) && !('restaurant' in body) && !('pricing' in body) && !('cart_id' in body) && !('result' in body) && !emptyCart) {
    console.warn('FOOD_CART_SHAPE:', JSON.stringify({top: Object.keys(outer).sort().slice(0, 14), inner: outer.data && typeof outer.data === 'object' ? Object.keys(outer.data).sort().slice(0, 14) : [], says: says.slice(0, 120)}))
    return null
  }
  return {restaurant: {id: str(body.restaurant?.id), name: str(body.restaurant?.name, 180)}, items, toPay: amount(body.pricing?.to_pay), itemTotal: amount(body.pricing?.item_total)}
}

/** Pure. The cart as Swiggy reports it. Swiggy's figures are shown as returned, never rounded or summed here. */
export function describeFoodCart(cart: FoodCartView, fallbackRestaurant: string): string {
  const lines = cart.items.map(item => '• ' + item.quantity + ' × ' + item.name)
  return 'Your Swiggy cart — ' + (cart.restaurant.name || fallbackRestaurant) + '\n' + lines.join('\n')
    + (cart.toPay !== null ? '\nTo pay, as Swiggy shows it now: ₹' + cart.toPay + ' (delivery and taxes included; it can change at checkout)' : '\nSwiggy shows the amount to pay at checkout.')
}

type Deps = {
  enabled?: () => boolean
  token?: (owner: string) => Promise<{accessToken: string} | null>
  client?: (accessToken: string) => CartClient
  latest?: (owner: string) => Promise<{id: string; offer: FoodOffer; lastAssistant: string} | null>
  save?: (owner: string, runId: string | null, offer: FoodOffer | null, summary: string, surface: string) => Promise<string | null>
  now?: () => number
}

/** Stores the list just offered so a bare "2" can be bound to it. Returns the task id, or null when it could not be kept. */
export async function saveFoodOffer(owner: string, runId: string | null, offer: FoodOffer | null, summary: string, surface: string): Promise<string | null> {
  const now = new Date().toISOString()
  try {
    if (runId) {
      const {error} = await supabaseAdmin.from('agent_runs').update({status: offer ? 'paused' : 'completed', progress: offer ? 0 : 100, summary: summary.slice(0, 500), updated_at: now,
        ...(offer ? {} : {completed_at: now}), metadata_json: {plan_type: 'food_cart', service: 'food', commerce: {provider: 'swiggy'}, food_offer: offer}}).eq('id', runId).eq('telegram_id', owner)
      if (error) throw new Error('food_offer_update_failed')
      return runId
    }
    if (!offer) return null
    const {data, error} = await supabaseAdmin.from('agent_runs').insert({telegram_id: owner, type: 'food_cart', capability: 'browser', status: 'paused',
      title: 'Swiggy Food: ' + (offer.dish || offer.restaurant?.name || 'order'), progress: 0, source: surface, started_at: now, updated_at: now, summary: summary.slice(0, 500),
      metadata_json: {plan_type: 'food_cart', service: 'food', commerce: {provider: 'swiggy'}, food_offer: offer}}).select('id').single()
    if (error || !data?.id) throw new Error('food_offer_insert_failed')
    return String(data.id)
  } catch (error) {
    console.warn('FOOD_OFFER_SAVE_FAILED:', JSON.stringify({reason: error instanceof Error ? error.message.slice(0, 60) : 'unknown', update: Boolean(runId)}))
    return null
  }
}

async function latestFoodOffer(owner: string) {
  const {data, error} = await supabaseAdmin.from('agent_runs').select('id,status,metadata_json').eq('telegram_id', owner).eq('type', 'food_cart')
    .order('updated_at', {ascending: false}).limit(1).maybeSingle()
  const offer = (data?.metadata_json as any)?.food_offer as FoodOffer | undefined
  if (error || !data?.id || data.status !== 'paused' || !offer) return null
  const {data: last} = await supabaseAdmin.from('conversations').select('content').eq('telegram_id', owner).eq('role', 'assistant')
    .order('created_at', {ascending: false}).limit(1).maybeSingle()
  return {id: String(data.id), offer, lastAssistant: String(last?.content || '')}
}

export const restaurantOfferText = (dish: string, where: string, restaurants: RestaurantChoice[]) =>
  'Open now on Swiggy for "' + dish + '", ' + where + ':\n' + restaurants.map((r, i) => (i + 1) + '. ' + r.name + (r.deliveryMinutes !== null ? ' · ' + r.deliveryMinutes + ' min' : '') + (r.distanceKm !== null ? ' · ' + r.distanceKm + ' km' : '')).join('\n')
  + '\n\nReply ' + numbers(restaurants.length) + ' ' + RESTAURANT_PICK_NOTE
export const itemOfferText = (restaurant: string, where: string, items: Array<{name: string; needsCustomization: boolean}>) =>
  restaurant + ' on Swiggy, ' + where + ':\n' + items.map((f, i) => (i + 1) + '. ' + f.name + (f.needsCustomization ? ' (has choices to pick in Swiggy)' : '')).join('\n')
  + '\n\nReply ' + numbers(items.length) + ' ' + ITEM_PICK_NOTE

/** A bare pick ("2", "the first one", "REPLACE") answered against the food list Gogo offered last. Null when it is not one. */
export async function tryFoodCartPick(params: {telegramId: number | string; text: string; surface?: string}, deps: Deps = {}): Promise<FoodCartResult | null> {
  const pick = parseFoodPick(params.text)
  const owner = String(params.telegramId || '')
  if (pick === null || !/^-?\d{1,16}$/.test(owner)) return null
  const held = await (deps.latest || latestFoodOffer)(owner).catch(() => null)
  if (!held) return null
  const {offer} = held
  // Bind only while this exact list is the last thing Gogo said, and it is still fresh.
  const marker = offer.stage === 'restaurants' ? RESTAURANT_PICK_NOTE : offer.stage === 'items' ? ITEM_PICK_NOTE : REPLACE_NOTE
  if (!held.lastAssistant.includes(marker)) return null
  const age = (deps.now || Date.now)() - Date.parse(offer.offeredAt)
  if (!Number.isFinite(age) || age < 0 || age > FOOD_PICK_TTL_MS) return null
  if ((pick === 'replace') !== (offer.stage === 'replace')) return offer.stage === 'replace' ? result('Reply REPLACE to clear your current Swiggy cart and add ' + (offer.pending?.name || 'this item') + ', or ask for something else. Nothing was changed.', 'paused', false, held.id) : null
  const save = deps.save || saveFoodOffer
  const surface = params.surface || 'chat'
  if (!(deps.enabled || (() => commerceEnabled('swiggy', owner)))()) return result('Swiggy cannot be used from AskGogo right now, so I did not add anything.', 'blocked', false, held.id)
  const token = await (deps.token || ((o: string) => readCommerceConnection(o, 'swiggy')))(owner).catch(() => null)
  if (!token) return result('Your Swiggy sign-in has expired, so I did not add anything. Reconnect here, then ask me again: ' + commerceOrigin() + '/dashboard/commerce', 'blocked', false, held.id)
  const client = (deps.client || ((t: string) => new CommerceMcpClient('swiggy', 'food', t)))(token.accessToken)
  const where = 'delivering to your ' + offer.address.label + ' address'
  try {
    if (offer.stage === 'restaurants') {
      const chosen = offer.restaurants?.[(pick as number) - 1]
      if (!chosen) return result('That list has ' + (offer.restaurants?.length || 0) + ' places. Reply with one of those numbers. Nothing was added.', 'paused', false, held.id)
      const items = (await readFoodMenu(client, offer.address.id, offer.dish || '', chosen.id, offer.vegetarian)).slice(0, 5)
      if (!items.length) return result(withSwiggyAttribution(chosen.name + ' has no ' + (offer.vegetarian ? 'vegetarian ' : '') + 'match for "' + offer.dish + '" in stock right now. Reply with another number from the list, or ask for a different dish. Nothing was added.', 'food'), 'paused', false, held.id)
      const next: FoodOffer = {stage: 'items', offeredAt: new Date((deps.now || Date.now)()).toISOString(), address: offer.address, dish: offer.dish, vegetarian: offer.vegetarian, restaurant: chosen,
        items: items.map((f: FoodChoice) => ({id: f.id, name: f.name, needsCustomization: f.needsCustomization}))}
      const text = withSwiggyAttribution(itemOfferText(chosen.name, where, next.items!), 'food')
      if (!await save(owner, held.id, next, 'Pick an item from ' + chosen.name + '. Nothing has been added.', surface)) return result(withSwiggyAttribution(chosen.name + ' on Swiggy, ' + where + ':\n' + next.items!.map((f, i) => (i + 1) + '. ' + f.name).join('\n') + '\n\nI could not keep this list to add from, so open Swiggy to order' + orderLink(), 'food'), 'completed', false, held.id)
      return result(text, 'paused', false, held.id)
    }
    const restaurant = offer.restaurant
    const item = offer.stage === 'replace' ? offer.pending : offer.items?.[(pick as number) - 1]
    if (!restaurant || !item) return result('That list has ' + (offer.items?.length || 0) + ' items. Reply with one of those numbers. Nothing was added.', 'paused', false, held.id)
    if (offer.stage === 'items' && offer.items?.find(row => row.id === item.id)?.needsCustomization) {
      return result(withSwiggyAttribution(item.name + ' has choices (size or add-ons) that have to be picked in Swiggy, so I did not add it. Open ' + restaurant.name + ' in Swiggy to choose them in the Swiggy app.' + '\nOr reply with another number from the list.', 'food'), 'paused', false, held.id)
    }
    const before = readFoodCartView(await client.readTool('get_food_cart', {addressId: offer.address.id, restaurantName: restaurant.name}))
    if (!before) return result(withSwiggyAttribution('I could not read your current Swiggy cart, so I did not change it. Open Swiggy to add ' + item.name + orderLink(), 'food'), 'blocked', false, held.id)
    const otherPlace = before.items.length > 0 && before.restaurant.id !== null && before.restaurant.id !== restaurant.id
    if (otherPlace && offer.stage !== 'replace') {
      const waiting: FoodOffer = {...offer, stage: 'replace', offeredAt: new Date((deps.now || Date.now)()).toISOString(), pending: item}
      const text = withSwiggyAttribution('Your Swiggy cart already has ' + before.items.length + ' item' + (before.items.length === 1 ? '' : 's') + ' from ' + (before.restaurant.name || 'another restaurant') + ':\n' + before.items.slice(0, 6).map(row => '• ' + row.quantity + ' × ' + row.name).join('\n')
        + '\n\nSwiggy keeps one restaurant per cart. ' + REPLACE_NOTE + ' ' + item.name + ' from ' + restaurant.name + '. Nothing was changed.', 'food')
      if (!await save(owner, held.id, waiting, 'Waiting for REPLACE before clearing the current Swiggy cart.', surface)) return result(withSwiggyAttribution('Your Swiggy cart already has items from ' + (before.restaurant.name || 'another restaurant') + ', so I did not change it. Open Swiggy to review it' + orderLink(), 'food'), 'blocked', false, held.id)
      return result(text, 'paused', false, held.id)
    }
    const keeping = otherPlace ? [] : before.items
    if (keeping.some(row => row.customised)) return result(withSwiggyAttribution('Your Swiggy cart has items with their own choices (size or add-ons), and changing the cart from here would lose those choices. I did not change it. Open Swiggy to add ' + item.name + orderLink(), 'food'), 'blocked', false, held.id)
    const already = keeping.find(row => row.id === item.id)?.quantity || 0
    const cartItems = [...keeping.filter(row => row.id !== item.id).map(row => ({menu_item_id: row.id, quantity: row.quantity})), {menu_item_id: item.id, quantity: already + 1}]
    await client.updateFoodCart(offer.address.id, restaurant, cartItems)
    const after = readFoodCartView(await client.readTool('get_food_cart', {addressId: offer.address.id, restaurantName: restaurant.name}).catch(() => null))
    const added = after?.items.find(row => row.id === item.id)
    if (!after || !added || added.quantity < already + 1) {
      await save(owner, held.id, null, 'Asked Swiggy to add ' + item.name + ' but could not confirm the cart afterwards.', surface)
      console.warn('FOOD_CART_UNCONFIRMED:', JSON.stringify({readable: Boolean(after), items: after?.items.length ?? null}))
      return result(withSwiggyAttribution('I asked Swiggy to add ' + item.name + ' but could not confirm your cart afterwards. I will not try again on my own. Check your cart in Swiggy' + orderLink() + '\nNo order was placed.', 'food'), 'outcome_unknown', true, held.id)
    }
    await save(owner, held.id, null, 'Added ' + item.name + ' from ' + restaurant.name + ' to the Swiggy cart. No order placed.', surface)
    return result(withSwiggyAttribution('Added ' + item.name + ' to your Swiggy cart.\n\n' + describeFoodCart(after, restaurant.name) + '\n\nReview and place the order in Swiggy' + orderLink() + '\nNo order has been placed and nothing has been paid.', 'food'), 'completed', true, held.id)
  } catch (error) {
    if (error instanceof CommerceMcpError && error.reason === 'reauth_required') return result('Your Swiggy sign-in has expired, so I did not add anything. Reconnect here, then ask me again: ' + commerceOrigin() + '/dashboard/commerce', 'blocked', false, held.id)
    console.warn('FOOD_CART_FAILED:', JSON.stringify({stage: offer.stage, reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error && /^commerce_[a-z_]+$/.test(error.message) ? error.message : 'unknown'}))
    return result(withSwiggyAttribution('Swiggy did not return a result I could verify, so I did not confirm any change to your cart. Check your cart in Swiggy' + orderLink() + '\nNo order was placed.', 'food'), 'blocked', false, held.id)
  }
}
