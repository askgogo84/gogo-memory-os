import {commerceEnabled, commerceOrigin} from './providers'
import {readCommerceConnection} from './connection-store'
import {CommerceMcpClient, CommerceMcpError} from './mcp'
import {readSwiggyAddressBook, type CommerceAddress} from './addresses'
import {readFoodMenu, readFoodRestaurants, type FoodChoice, type RestaurantChoice} from './swiggy-read'
import {commerceHandoffUrl} from './evidence'
import {withSwiggyAttribution} from './swiggy-attribution'
import {itemOfferText, restaurantOfferText, saveFoodOffer, type FoodOffer} from './swiggy-food-cart'

// 22 Nov (owner: "continue with Swiggy MCP"): Swiggy Food in chat through the user's own Swiggy MCP connection,
// from the approved mock. Read-only: restaurant search and menu items, then a hand-off to the Swiggy app. The MCP
// client allows no food cart or order tool (lib/commerce/mcp.ts). The only write is the token refresh inside
// readCommerceConnection, the same as Instamart.
// While COMMERCE_SWIGGY_ENABLED is off (until Swiggy's written consent under clause 2.1), it returns null so the
// existing food search keeps handling these messages exactly as before.

export type SwiggyFoodChatResult = {text: string; handledBy: 'swiggy-food-chat'; status: 'completed' | 'blocked'; runId: null; capability: 'commerce'; risk: 'low'; mutated: false}
export type FoodAsk = {dish: string | null; restaurant: string | null; vegetarian: boolean; pin?: string; home?: true; label?: string; limit?: number}

const SWIGGY_APP = 'https://www.swiggy.com'
const NOT_FOOD = /\b(?:instamart|dineout|genie|minis|status|refund|refunds|invoice|bill|receipt|account|offers?|coupons?|track|tracking|delivered|cancel|order\s+history|my\s+orders?|grocer(?:y|ies)|medicines?|pharmacy|cab|ride|taxi)\b/i
// Review (PR #1567): a price or comparison ask belongs to the comparison flow (which applies the Swiggy policy), and
// another platform's name never becomes a Swiggy search query.
const NOT_OURS = /\b(?:compar\w*|vs\.?|versus|cheap(?:er|est)?|prices?|priced|cost|costs|how\s+much|zomato|zepto|blinkit|magicpin|eatsure|bigbasket|dunzo)\b/i
const DISCOVERY_CLAUSE = /^(?:read[ -]only|show(?:\s+me)?\s+(?:a few |the )?options(?:\s+and what prices and delivery fees you can verify)?|(?:do not|don't)\s+(?:(?:change any cart|add anything to (?:my|the) cart),\s*)?(?:order(?:,?\s+or\s+pay)?|pay))[.!?]*$/i
const OPTION_COUNTS: Record<string, number> = {one: 1, two: 2, three: 3, four: 4, five: 5}
const cleanPart = (v: string | undefined) => {
  const s = String(v || '').replace(/^(?:(?:some|a|an|the|me|us)\s+)+/i, '').replace(/\s+(?:please|pls)$/i, '').replace(/\s+/g, ' ').trim()
  return s && s.length <= 80 && /[a-z]/i.test(s) ? s : null
}

/** Pure. "order biryani from Meghana Foods on Swiggy", "find pizza on Swiggy", "search Swiggy for dosa". */
export function parseSwiggyFoodAsk(text: string): FoodAsk | null {
  const normalized = String(text || '').replace(/[’]/g, "'").replace(/\s+/g, ' ').trim()
  const original = normalized
    // Same trailer as the Instamart parser: a closing "do not order / pay" note only restates the rule here.
    .replace(/(?:[.!,;]\s*|\s+)(?:(?:and\s+)?(?:please\s+)?(?:do\s+not|don'?t|never)\s+(?:order|pay|check\s*out|checkout|buy|purchase|place\s+(?:the\s+|an?\s+)?order)(?:\s+(?:or|and|,)?\s*(?:order|pay|check\s*out|checkout|buy|purchase|place\s+(?:the\s+|an?\s+)?order))*(?:\s+(?:anything|it))?\s*[.!]*\s*)+$/i, '').trim()
    .replace(/[.!?;]\s*(?:please\s+)?(?:show(?:\s+me)?|list|give\s+me)\s+(?:the\s+)?options[.!?]*$/i, '').trim()
  // An explicit Swiggy Food discovery can ask which prices are verifiable.
  // Keep standalone price/comparison requests with the existing comparison policy.
  const [request, ...clauses] = normalized.split(/(?<=[.!?;])\s+/)
  const discovery = /^(?:please\s+)?(?:find|search|look\s+for|show\s+me)\s+/i.test(request)
    && clauses.every(clause => DISCOVERY_CLAUSE.test(clause.trim()))
  const location = discovery
    ? request.match(/\s+swiggy(?:\s+food)?\s+(?:near|in|for)\s+([a-z][a-z ,'-]{0,75}?)\bpin(?:\s+code)?\s+(\d{6})[.!?]*$/i)
    : null
  const home = discovery
    ? request.match(/\s+swiggy(?:\s+food)?\s+(?:for|at|to)\s+my\s+(?:saved\s+)?home(?:\s+address)?[.!?]*$/i)
    : null
  // Any other saved address can be named by its own Swiggy label: "... on Swiggy for my Mom Home New address".
  const labelled = discovery && !home
    ? request.match(/\s+swiggy(?:\s+food)?\s+(?:for|at|to)\s+my\s+(?:saved\s+)?([\p{L}\p{N}][\p{L}\p{N} '’-]{0,38}?)\s+address[.!?]*$/iu)
    : null
  const address = location || home || labelled
  const value = address ? request.slice(0, address.index) + ' Swiggy'
    : discovery ? request : original
  if (value.length < 8 || value.length > 200 || NOT_FOOD.test(value) || NOT_OURS.test(value)) return null
  const lead = String.raw`^(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+|pls\s+)?(?:(?:can|could|will)\s+you\s+)?(?:please\s+)?`
  const on = String.raw`\s+(?:on|from|via|through|using|in)\s+swiggy(?:\s+food)?(?:\s+(?:please|pls))?\s*[.!?]*$`
  // "order from Meghana Foods on Swiggy": a restaurant with no dish.
  const fromOnly = value.match(new RegExp(lead + String.raw`(?:order|get|find|show\s+me)\s+(?:something\s+|food\s+)?from\s+(.{2,60}?)` + on, 'i'))
  if (fromOnly) { const restaurant = cleanPart(fromOnly[1]); return restaurant ? {dish: null, restaurant, vegetarian: false} : null }
  const m = value.match(new RegExp(lead + String.raw`(?:order|get|find|search(?:\s+for)?|show\s+me|look\s+(?:for|up))\s+(.{2,80}?)(?:\s+from\s+(.{2,60}?))?` + on, 'i'))
    || value.match(new RegExp(lead + String.raw`search\s+swiggy(?:\s+food)?\s+for\s+(.{2,80}?)(?:\s+from\s+(.{2,60}?))?\s*[.!?]*$`, 'i'))
  if (!m) return null
  const vegetarian = /\b(?:veg|vegetarian|pure\s+veg)\b/i.test(value) && !/\bnon[\s-]?veg\b/i.test(value)
  const counted = discovery
    ? m[1]?.match(/^(one|two|three|four|five|[1-5])\s+(.+?)\s+options?$/i)
    : null
  const limit = counted ? OPTION_COUNTS[counted[1].toLowerCase()] ?? Number(counted[1]) : undefined
  // 6 Dec WhatsApp: "Show me biryani options near me" searched the whole phrase and listed a bakery first. Delivery is
  // always to the saved address, so "near me" and words like options/places/restaurants are not part of the dish.
  const dishText = (counted?.[2] ?? m[1])?.replace(/\s+(?:near\s+(?:me|here|my\s+(?:place|home|house))|around\s+(?:me|here)|nearby|close\s+by)$/i, '')
    .replace(/\s+(?:options?|places?|restaurants?|joints?|spots?|outlets?|shops?)$/i, '').trim()
  const dish = cleanPart(vegetarian ? dishText?.replace(/\b(?:pure\s+)?(?:veg|vegetarian)\b/ig, '').replace(/\s+/g, ' ').trim() : dishText)
  const restaurant = cleanPart(m[2])
  if (!dish && !restaurant) return null
  if (dish && /^(?:food|something|anything|dinner|lunch|breakfast)$/i.test(dish)) return restaurant ? {dish: null, restaurant, vegetarian} : null
  return {dish, restaurant, vegetarian, ...(location ? {pin: location[2]} : {}), ...(home ? {home: true as const} : {}), ...(labelled ? {label: labelled[1].trim()} : {}), ...(limit ? {limit} : {})}
}

const result = (text: string, status: SwiggyFoodChatResult['status']): SwiggyFoodChatResult =>
  ({text, handledBy: 'swiggy-food-chat', status, runId: null, capability: 'commerce', risk: 'low', mutated: false})
const connectLink = () => commerceOrigin() + '/dashboard/commerce'
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 1)

/** Pure. Restaurants whose name contains every typed word. Several matches are shown, never silently picked. */
export function matchRestaurants(choices: RestaurantChoice[], typed: string): RestaurantChoice[] {
  const want = words(typed)
  if (!want.length) return []
  return choices.filter(c => { const have = new Set(words(c.name)); return want.every(w => have.has(w)) })
}

/** Pure. The address used: the only one, else the one tagged Home, else the first; always named in the reply. */
export function pickAddress(addresses: CommerceAddress[]): CommerceAddress | null {
  if (!addresses.length) return null
  return addresses.length === 1 ? addresses[0] : addresses.find(a => /^home$/i.test(a.label.trim())) || addresses[0]
}

// Review (PR #1567): Swiggy's numbers are shown as returned (agreement 4(v)), never rounded.
const restaurantLine = (r: RestaurantChoice, i: number) =>
  `${i + 1}. ${r.name}${r.deliveryMinutes !== null ? ` · ${r.deliveryMinutes} min` : ''}${r.distanceKm !== null ? ` · ${r.distanceKm} km` : ''}`
const itemLine = (f: FoodChoice, i: number) => `${i + 1}. ${f.name}${f.needsCustomization ? ' (has choices to pick in the app)' : ''}`

export function foodHandoff(): string {
  const url = commerceHandoffUrl('swiggy', SWIGGY_APP)
  return `Prices, delivery fees and the total are shown in the Swiggy app. I can't add food to your cart or order it; open Swiggy to order${url ? ': ' + url : '.'}`
}

export async function trySwiggyFoodChat(params: {telegramId: number | string; text: string; explicitProvider?: boolean; defaultProvider?: boolean; surface?: string}, deps: {
  enabled?: () => boolean; token?: (owner: string) => Promise<{accessToken: string} | null>; client?: (accessToken: string) => Pick<CommerceMcpClient, 'readTool'>
  /** Keeps the list just shown so a bare "2" can add from it. Not used when a test injects its own client. */
  saveOffer?: (owner: string, offer: FoodOffer, summary: string, surface: string) => Promise<string | null>
} = {}): Promise<SwiggyFoodChatResult | null> {
  // 4 Dec (owner: "I should not be mentioning Swiggy every time"): when the provider chooser sends a food order here,
  // the request is read exactly as if it had ended "on Swiggy".
  const asked = params.defaultProvider && !/\bswiggy\b/i.test(params.text) ? params.text.trim().replace(/\s*[.!?]+$/, '') + ' on Swiggy' : params.text
  const ask = parseSwiggyFoodAsk(asked)
  const saveOffer = deps.saveOffer || (deps.client ? null : (owner: string, offer: FoodOffer, summary: string, surface: string) => saveFoodOffer(owner, null, offer, summary, surface))
  if (!ask) return null
  if (!(deps.enabled || (() => commerceEnabled('swiggy', params.telegramId)))()) {
    return params.explicitProvider
      ? result('Swiggy Food access is disabled for this AskGogo account. I did not check menus or change your cart.', 'blocked')
      : null
  }
  const owner = String(params.telegramId || '')
  if (!/^-?\d{1,16}$/.test(owner)) return null
  const subject = ask.dish || ask.restaurant || 'that'
  const token = await (deps.token || ((o: string) => readCommerceConnection(o, 'swiggy')))(owner).catch(() => null)
  if (!token) return result('Connect your Swiggy account first, then ask me again: ' + connectLink(), 'blocked')
  try {
    const client = (deps.client || ((t: string) => new CommerceMcpClient('swiggy', 'food', t)))(token.accessToken)
    const page = await readSwiggyAddressBook(client)
    const matching = ask.pin
      ? page.addresses.filter(address => address.addressLine.match(/\b\d{6}\b/g)?.includes(ask.pin!))
      : ask.home ? page.addresses.filter(address => address.category === 'Home' || /^home$/i.test(address.label.trim()))
      : ask.label ? page.addresses.filter(address => address.label.trim().toLowerCase() === ask.label!.toLowerCase()) : page.addresses
    if ((ask.pin || ask.home || ask.label) && (page.hasMore || matching.length !== 1)) {
      const requestedAddress = ask.pin ? 'for PIN ' + ask.pin : 'labelled ' + (ask.label || 'Home')
      // Say which check failed so the owner can fix it or ask by PIN; show only labels and saved lines they already own.
      const brief = (address: CommerceAddress) => `• ${address.label}: ${address.addressLine.replace(/\s+/g, ' ').trim().slice(0, 70)}`
      const reason = page.hasMore
        ? `Your Swiggy account has more saved addresses than I can check (${page.addresses.length} read), so I could not confirm a single address ${requestedAddress}.`
        : matching.length > 1
          ? `${matching.length} saved Swiggy addresses are ${requestedAddress}:\n${matching.slice(0, 5).map(brief).join('\n')}`
          : `None of your ${page.addresses.length} saved Swiggy addresses is ${requestedAddress}.` + (page.addresses.length ? `\nSaved: ${[...new Set(page.addresses.map(address => address.label))].slice(0, 8).join(', ')}` : '')
      const next = matching.length > 1
        ? 'Ask again with the PIN, for example "Find ' + subject + ' on Swiggy near <area>, <city>, PIN <6-digit PIN>".'
        : (ask.home || ask.label) && page.addresses.length
        ? 'Ask again naming a saved address, for example "Find ' + subject + ' on Swiggy for my ' + page.addresses[0].label + ' address", or tag one address Home in Swiggy.'
        : ask.home ? 'Add a Home address in Swiggy, then ask again.'
        : 'Choose the delivery address in Swiggy before checking its listings or fees.'
      return result(withSwiggyAttribution(
        'I could not verify one saved Swiggy address ' + requestedAddress + '. ' + reason + '\n' + next + ' Nothing was added or ordered.\n\n' + foodHandoff(),
        'food',
      ), 'blocked')
    }
    const address = pickAddress(matching)
    if (!address) return result('Your Swiggy account has no saved delivery address. Add one in the Swiggy app, then ask me again. Nothing was ordered.', 'blocked')
    const where = `delivering to your ${ask.home ? 'Home' : address.label} address`
    const limit = ask.limit ?? 5
    if (ask.restaurant) {
      const restaurants = await readFoodRestaurants(client, address.id, ask.restaurant)
      const hits = matchRestaurants(restaurants, ask.restaurant)
      if (hits.length > 1) return result(withSwiggyAttribution(`More than one open place on Swiggy matches "${ask.restaurant}", ${where}:\n${hits.slice(0, limit).map(restaurantLine).join('\n')}\n\nSay the full name, for example "order ${ask.dish || 'food'} from ${hits[0].name} on Swiggy".`, 'food'), 'completed')
      const hit = hits[0]
      if (!hit) {
        const near = restaurants.slice(0, 3)
        return result(withSwiggyAttribution(`I couldn't find ${ask.restaurant} open on Swiggy ${where} right now.` + (near.length ? `\nOpen places that matched:\n${near.map(restaurantLine).join('\n')}` : '') + `\n\n${foodHandoff()}`, 'food'), 'completed')
      }
      if (!ask.dish) return result(withSwiggyAttribution(`${hit.name} is open on Swiggy, ${where}.\n\n${foodHandoff()}`, 'food'), 'completed')
      const items = (await readFoodMenu(client, address.id, ask.dish, hit.id, ask.vegetarian)).slice(0, limit)
      if (!items.length) return result(withSwiggyAttribution(`${hit.name} has no ${ask.vegetarian ? 'vegetarian ' : ''}match for "${ask.dish}" in stock right now (${where}).\n\n${foodHandoff()}`, 'food'), 'completed')
      if (saveOffer) {
        const offer: FoodOffer = {stage: 'items', offeredAt: new Date().toISOString(), address: {id: address.id, label: ask.home ? 'Home' : address.label}, dish: ask.dish, vegetarian: ask.vegetarian,
          restaurant: {id: hit.id, name: hit.name}, items: items.slice(0, 5).map(item => ({id: item.id, name: item.name, needsCustomization: item.needsCustomization}))}
        if (await saveOffer(owner, offer, 'Pick an item from ' + hit.name + '. Nothing has been added.', params.surface || 'chat'))
          return result(withSwiggyAttribution(itemOfferText(hit.name, where, offer.items!), 'food'), 'completed')
      }
      return result(withSwiggyAttribution(`${hit.name} on Swiggy, ${where}:\n${items.map(itemLine).join('\n')}\n\n${foodHandoff()}`, 'food'), 'completed')
    }
    const restaurants = (await readFoodRestaurants(client, address.id, subject)).slice(0, limit)
    if (!restaurants.length) return result(withSwiggyAttribution(`No open restaurant on Swiggy has "${subject}" ${where} right now. Try another dish or name.`, 'food'), 'completed')
    if (saveOffer && ask.dish) {
      const offer: FoodOffer = {stage: 'restaurants', offeredAt: new Date().toISOString(), address: {id: address.id, label: ask.home ? 'Home' : address.label}, dish: ask.dish, vegetarian: ask.vegetarian,
        restaurants: restaurants.slice(0, 5).map(row => ({id: row.id, name: row.name}))}
      if (await saveOffer(owner, offer, 'Pick a restaurant for ' + ask.dish + '. Nothing has been added.', params.surface || 'chat'))
        return result(withSwiggyAttribution(restaurantOfferText(subject, where, restaurants.slice(0, 5)), 'food'), 'completed')
    }
    return result(withSwiggyAttribution(`Open now on Swiggy for "${subject}", ${where}:\n${restaurants.map(restaurantLine).join('\n')}\n\nSay "order ${subject} from <restaurant> on Swiggy" to see its menu items.\n${foodHandoff()}`, 'food'), 'completed')
  } catch (error) {
    if (error instanceof CommerceMcpError && error.reason === 'reauth_required') return result('Your Swiggy sign-in has expired. Reconnect here, then ask me again: ' + connectLink(), 'blocked')
    return result(`Swiggy didn't return a result I could verify for "${subject}" (the service may be busy, or your address may be outside its area). Nothing was ordered. Try again in a minute.`, 'blocked')
  }
}
