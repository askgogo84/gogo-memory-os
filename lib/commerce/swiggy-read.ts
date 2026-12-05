import type {CommerceMcpClient} from './mcp'
import type {CommerceQuote, QuoteScope} from './evidence'
import {verifiedCartMatches} from './evidence'

type Reader = Pick<CommerceMcpClient, 'readTool'>
export type RestaurantChoice = {id: string; name: string; distanceKm: number | null; deliveryMinutes: number | null}
export type FoodChoice = {id: string; restaurantId: string; name: string; needsCustomization: boolean; pricePaise: null}
export type GroceryChoice = {id: string; skuId: string; productId: string; name: string; variant: string; maxQuantity: number | null; pricePaise: number | null}
const text = (value: unknown, limit = 180) => typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : null
const positive = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
const identity = (value: unknown) => text(value, 512)

// Published schemas do not specify units for bare numeric price fields yet.
// Do not convert these to rupees or confuse menu prices with delivered quotes.
export async function readFoodRestaurants(client: Reader, addressId: string, query: string) {
  const data = await client.readTool('search_restaurants', {addressId, query})
  if (!Array.isArray(data?.restaurants)) throw new Error('commerce_catalogue_invalid')
  const choices: RestaurantChoice[] = []
  for (const row of data.restaurants.slice(0, 100)) {
    const id = identity(row?.id), name = text(row?.name)
    if (!id || !name || row.availabilityStatus !== 'OPEN' || choices.some(choice => choice.id === id)) continue
    choices.push({id, name, distanceKm: positive(row.distanceKm), deliveryMinutes: positive(row.deliveryTimeMinutes)})
  }
  return choices.slice(0, 8)
}

export async function readFoodMenu(client: Reader, addressId: string, query: string, restaurantId: string, vegetarian: boolean) {
  const data = await client.readTool('search_menu', {addressId, query, restaurantIdOfAddedItem: restaurantId, ...(vegetarian ? {vegFilter: 1} : {})})
  if (!Array.isArray(data?.items)) throw new Error('commerce_catalogue_invalid')
  const choices: FoodChoice[] = []
  for (const row of data.items.slice(0, 100)) {
    const id = identity(row?.menu_item_id), name = text(row?.name)
    if (!id || !name || row.restaurant_id !== restaurantId || row.inStock !== 1 || (vegetarian && row.isVeg !== true) || choices.some(choice => choice.id === id)) continue
    // A variant (size, portion) must be chosen before an item can go in a cart. Add-ons are extras: they block a plain
    // add only when a group demands at least one. 4 Dec production: every dosa was marked as needing choices because
    // optional add-ons counted; the first item's field layout is logged once per read to confirm the group shape.
    const groups = [...(Array.isArray(row.addons) ? row.addons : []), ...(Array.isArray(row.valid_addons) ? row.valid_addons : [])]
    const requiredAddon = groups.some((group: any) => Number(group?.minAddons ?? group?.min_addons ?? group?.minAddOns ?? 0) > 0)
    const variantUnknown = row.hasVariants !== false && row.hasVariants !== true && !Array.isArray(row.variations) && !Array.isArray(row.variantsV2)
    const needsCustomization = row.hasVariants === true || variantUnknown || !!row.variations?.length || !!row.variantsV2?.length || requiredAddon
    if (!choices.length) console.warn('FOOD_MENU_ITEM_SHAPE:', JSON.stringify({keys: Object.keys(row).sort().slice(0, 30), hasVariants: row.hasVariants ?? null, hasAddons: row.hasAddons ?? null,
      addonGroups: groups.length, addonKeys: groups[0] && typeof groups[0] === 'object' ? Object.keys(groups[0]).sort().slice(0, 12) : [], requiredAddon}))
    choices.push({id, restaurantId, name, needsCustomization, pricePaise: null})
  }
  return choices.slice(0, 10)
}

export async function readInstamartProducts(client: Reader, addressId: string, query: string) {
  const data = await client.readTool('search_products', {addressId, query})
  if (!Array.isArray(data?.products)) throw new Error('commerce_catalogue_invalid')
  const choices: GroceryChoice[] = []
  for (const product of data.products.slice(0, 100)) {
    if (product?.inStock !== true || product?.isAvail !== true || !Array.isArray(product.variations)) continue
    for (const row of product.variations.slice(0, 30)) {
      const id = identity(row?.spinId), skuId = identity(row?.skuId), productId = identity(product.productId)
      const name = text(row?.displayName), variant = text(row?.quantityDescription)
      if (!id || !skuId || !productId || !name || !variant || row.isInStockAndAvailable !== true || choices.some(choice => choice.id === id && choice.skuId === skuId)) continue
      // Listed price only when the provider states the currency ("₹54"); bare numbers stay unknown.
      // Swiggy documents price.offerPrice/mrp as bare numbers. Confirmed as rupees on production, 3 Dec: a 4 x 500 ml
      // pack returned offerPrice 140 with unitLevelPrice "7/100 ml" (2,000 ml x ₹7/100 ml = ₹140).
      const rupees = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1_000_000 ? Math.round(value * 100) : null
      const pricePaise = [row.price?.offerPrice, row.offerPrice, row.price?.mrp].map(explicitInrPaise).find(value => value !== null)
        ?? rupees(row.price?.offerPrice) ?? rupees(row.price?.mrp) ?? null
      choices.push({id, skuId, productId, name, variant, maxQuantity: Number.isSafeInteger(row.maxQuantity) && row.maxQuantity > 0 ? row.maxQuantity : null, pricePaise})
    }
  }
  return choices.slice(0, 20)
}

// Accept explicit INR strings only; plain numbers/ambiguous units stay unknown.
export function explicitInrPaise(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = value.trim().match(/^(?:₹|INR|Rs\.?)\s*(\d+(?:\.\d{1,2})?)$/i)
  if (!match) return null
  const [whole, fraction = ''] = match[1].split('.')
  const paise = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  return Number.isSafeInteger(paise) ? paise : null
}

// Existing-cart read only; comparison must not mutate a cart to obtain fees.
export async function readInstamartQuote(client: Reader, scope: QuoteScope & {addressId: string}, expected: CommerceQuote['items']): Promise<CommerceQuote> {
  const data = await client.readTool('get_cart', {})
  if (scope.service !== 'grocery' || data?.selectedAddressDetails?.id !== scope.addressId || !identity(data.cartId)
      || data.cartAbsent || data.addressWarning || data.cartWarning || data.unserviceableItems?.length || !Array.isArray(data.items)) throw new Error('commerce_cart_unverified')
  const payable = explicitInrPaise(data.billBreakdown?.toPay?.value)
  if (payable === null || explicitInrPaise(data.cartTotalAmount) !== payable) throw new Error('commerce_amount_unit_unverified')
  const items = data.items.map((row: any) => {
    if (!identity(row?.spinId) || !identity(row?.skuId) || !Number.isSafeInteger(row.quantity) || row.quantity <= 0 || row.isInStockAndAvailable !== true) throw new Error('commerce_cart_item_unverified')
    return {id: row.spinId, variantKey: row.skuId, quantity: row.quantity}
  })
  const quote: CommerceQuote = {owner: scope.owner, runId: scope.runId, basketKey: scope.basketKey, deliveryContextId: scope.deliveryContextId,
    provider: 'swiggy', service: 'grocery', addressId: scope.addressId, cartId: data.cartId, currency: 'INR', evidence: 'provider_cart', observedAt: Date.now(),
    available: true, items, itemPaise: null, deliveryPaise: null, otherFeesPaise: null, discountPaise: null,
    payablePaise: payable, payableIncludesDelivery: true, providerUrl: null}
  if (!verifiedCartMatches(quote, scope, expected)) throw new Error('commerce_cart_basket_mismatch')
  return quote
}

// Dineout (reads only). Display values (rating, cost for two, times) are shown exactly as Swiggy returns them
// (agreement 4(v)); ids are used exactly as returned. A paid deal is never offered as a free booking.
export type DineoutChoice = {id: string; name: string; locality: string; costForTwo: string | null; rating: string | null; distance: string | null}
export type DineoutSlot = {slotId: number; date: string; displayTime: string; reservationTime: number; free: boolean; paidFee: string | null
  /** "Lunch" / "Dinner", when Swiggy groups the time. */
  group?: string
  /** The free reservation Swiggy lists for this time: what `book_table` needs. Absent when only paid deals exist. */
  freeDeal?: {slotId: number; itemId: string; title: string}}

export async function readDineoutRestaurants(client: Reader, query: string, latitude: number, longitude: number) {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new Error('commerce_location_invalid')
  const data = await client.readTool('search_restaurants_dineout', {query: String(query).slice(0, 120), latitude, longitude, limit: 10})
  if (!Array.isArray(data?.restaurants)) throw new Error('commerce_catalogue_invalid')
  const choices: DineoutChoice[] = []
  for (const row of data.restaurants.slice(0, 30)) {
    const id = identity(row?.id), name = text(row?.name)
    if (!id || !name || choices.some(choice => choice.id === id)) continue
    choices.push({id, name, locality: text(row.locality) || '', costForTwo: text(row.costForTwo, 60),
      rating: text(row?.rating?.value, 8), distance: text(row.distance, 20)})
  }
  return choices.slice(0, 5)
}

function indiaDay(ms: number) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(new Date(ms)).map(p => [p.type, p.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

export async function readDineoutSlots(client: Reader, restaurantId: string, dateIso: string, latitude: number, longitude: number) {
  if (!identity(restaurantId) || !/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) throw new Error('commerce_slot_request_invalid')
  const raw = await client.readTool('get_available_slots', {restaurantId, date: dateIso, latitude, longitude}, {key: 'slots'})
  // 3 Dec production: every slot read failed the old strict check. The documented payload sits under `data`, and the
  // restaurant id may come back as a number or be omitted; a different restaurant's id is still refused.
  // Second production run: Swiggy answers a day with nothing bookable as {restaurantId, date, message} with no
  // slots array at all. That is a valid "no slots" answer for this restaurant, not a malformed reply.
  // "Found 301 available slot(s)" with no slots array is NOT an empty day: the first fix reported two fully bookable
  // restaurants as having no slots. Only a message that reports nothing found counts as empty.
  const noSlots = (body: any) => body && !('slots' in body) && typeof body.message === 'string' && body.restaurantId !== undefined && String(body.restaurantId) === restaurantId
    && /\b(?:no|0|zero)\s+(?:available\s+)?slots?\b|\bnot\s+available\b|\bfully\s+booked\b|\bclosed\b/i.test(body.message) && !/\bfound\s+[1-9]\d*\b/i.test(body.message)
  if (noSlots(raw) || noSlots(raw?.data)) {
    // Swiggy's own wording says why (closed, fully booked, date out of range). It is provider text about a venue, not user data.
    console.warn('DINEOUT_NO_SLOTS_MESSAGE:', JSON.stringify({message: String((raw?.message ?? raw?.data?.message) || '').slice(0, 160)}))
    return []
  }
  // Swiggy can report "Found 301 available slot(s)" while the times themselves arrive only as prose that this reader
  // cannot yet parse. Say that truthfully instead of failing or claiming there are none.
  // 4 Dec production (Toit, same evening): an empty structured part and the prose "No bookable slots for 2026-12-04."
  // That is a clear answer for the asked date, not a malformed reply.
  const prose = [raw?.providerText, raw?.data?.providerText].find((value: unknown): value is string => typeof value === 'string') || ''
  if (new RegExp('\\bno\\s+(?:bookable|available)\\s+slots?\\s+(?:for|on)\\s+' + dateIso + '\\b', 'i').test(prose)) return []
  const proseReported = Number(/\bfound\s+(\d{1,5})\s+(?:available\s+)?slot/i.exec(prose)?.[1])
  // 5 Dec production: the individual slots arrive in the result's `_meta` and are handed over as `slots`. Their layout
  // is not confirmed yet, so they are used only when they yield at least one time for the asked day; otherwise the
  // day's lunch and dinner windows from the prose listing are shown, exactly as before.
  if (Array.isArray(raw?.slots) && raw.slots.length) {
    try { const listed = structuredDineoutSlots(raw, restaurantId, dateIso); if (listed.length) return listed } catch { /* fall back to the prose listing */ }
  }
  const summary = [raw, raw?.data].find((body: any) => body && !('slots' in body) && typeof body.message === 'string' && String(body.restaurantId ?? '') === restaurantId)
  const reported = summary ? Number(/\bfound\s+(\d{1,5})\s+available\s+slot/i.exec(summary.message)?.[1]) : NaN
  if ((Number.isInteger(reported) && reported > 0) || (Number.isInteger(proseReported) && proseReported > 0)) {
    // 4 Dec production: the times arrive as prose, one line per day for the coming week:
    //   "2026-12-05: Lunch (12:00 PM–03:45 PM, 16 slots); Dinner (06:00 PM–10:45 PM, 20 slots)"
    // The count Swiggy reports covers all of those days, so only the asked day's line is used.
    const listing = [raw?.providerText, raw?.data?.providerText].find((value: unknown): value is string => typeof value === 'string') || ''
    const days = [...listing.matchAll(/^\s*(\d{4}-\d{2}-\d{2}):\s*(.+)$/gm)]
    const day = days.find(row => row[1] === dateIso)
    const sessions = day ? [...day[2].matchAll(/([\p{L}][\p{L} ]{1,24}?)\s*\(\s*(\d{1,2}:\d{2}\s*[AP]M)\s*[–-]\s*(\d{1,2}:\d{2}\s*[AP]M)\s*,\s*(\d{1,4})\s+slots?\s*\)/giu)]
      .map(row => ({name: row[1].trim(), from: row[2].replace(/\s+/g, ' '), to: row[3].replace(/\s+/g, ' '), count: Number(row[4])})).filter(row => row.count > 0).slice(0, 6) : []
    if (days.length && !day) return []
    throw Object.assign(new Error('commerce_slots_unlisted'), {reported: Number.isInteger(reported) && reported > 0 ? reported : proseReported, sessions, days: days.length})
  }
  return structuredDineoutSlots(raw, restaurantId, dateIso)
}

function structuredDineoutSlots(raw: any, restaurantId: string, dateIso: string): DineoutSlot[] {
  const data = Array.isArray(raw?.slots) ? raw : raw?.data
  if (!Array.isArray(data?.slots) || (data.restaurantId !== undefined && data.restaurantId !== null && String(data.restaurantId) !== restaurantId)) {
    console.warn('DINEOUT_SLOTS_SHAPE:', JSON.stringify({top: Object.keys(raw || {}).sort().slice(0, 12), inner: Object.keys(raw?.data || {}).sort().slice(0, 12), idType: typeof (data?.restaurantId ?? raw?.restaurantId)}))
    throw new Error('commerce_slots_invalid')
  }
  const slots: DineoutSlot[] = []
  const whole = (value: unknown) => typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : NaN
  for (const row of data.slots.slice(0, 400)) {
    const displayTime = text(row?.displayTime, 20)
    // Swiggy returns up to 7 days from `date`: keep only the day asked for, judged by the slot's own time in India.
    // The docs say "epoch" without a unit: values above 1e12 are milliseconds.
    // 5 Dec production: the time arrives as a string of seconds ("1796538600") with the day beside it as `dateStr`.
    const stamp = whole(row?.reservationTime)
    const ms = Number.isSafeInteger(stamp) && stamp > 0 ? (stamp > 1e12 ? stamp : stamp * 1000) : NaN
    const day = Number.isFinite(ms) ? indiaDay(ms) : ''
    if (day !== dateIso || (typeof row?.dateStr === 'string' && row.dateStr !== dateIso)) continue
    if (!displayTime) continue
    const deals = Array.isArray(row.deals) ? row.deals.filter((d: any) => d && d.soldOut !== true) : []
    // The same layout carries the slot id on each deal, not on the time itself, and has no inventory count: a time
    // Swiggy lists with at least one deal is one it is offering.
    const onDeals = !Number.isSafeInteger(row?.slotId)
    if (onDeals ? !deals.some((d: any) => Number.isSafeInteger(whole(d.slotId))) : !(Number.isSafeInteger(row?.availableInventory) && row.availableInventory > 0)) continue
    // The cheapest paid deal's fee, shown exactly as Swiggy formats it.
    const paid = deals.filter((d: any) => d.isFree === false && text(d.displayFee, 20))
      .sort((a: any, b: any) => (Number.isFinite(a.bookingPrice) ? a.bookingPrice : Infinity) - (Number.isFinite(b.bookingPrice) ? b.bookingPrice : Infinity))
    // Free only when Swiggy says so; anything unclear is treated as not free. A free deal must also cost nothing.
    const freeRow = deals.find((d: any) => d.isFree === true && !(Number(d.bookingPrice) > 0) && Number.isSafeInteger(whole(d.slotId)) && identity(d.itemId))
    const slotId = onDeals ? whole((freeRow || deals.find((d: any) => Number.isSafeInteger(whole(d.slotId)))).slotId) : row.slotId
    const group = text(row?.slotGroupName, 24)
    slots.push({slotId, date: day, displayTime, reservationTime: stamp, free: onDeals ? Boolean(freeRow) : row.isFree === true, paidFee: paid.length ? text(paid[0].displayFee, 20) : null,
      ...(group ? {group} : {}), ...(freeRow ? {freeDeal: {slotId: whole(freeRow.slotId), itemId: identity(freeRow.itemId) as string, title: text(freeRow.title, 80) || 'Free reservation'}} : {})})
  }
  return slots
}
