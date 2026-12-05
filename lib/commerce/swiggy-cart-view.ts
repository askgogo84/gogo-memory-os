// "What is in my Swiggy cart?" answered from Swiggy itself. Read-only: nothing here can add, clear or order.
// 5 Dec production: the question fell to general chat, which said it could not see the cart and that nothing had been
// added, minutes after AskGogo had added items. The cart is now read live and reported exactly as Swiggy returns it.
import {commerceEnabled, commerceOrigin} from './providers'
import {readCommerceConnection} from './connection-store'
import {CommerceMcpClient, CommerceMcpError} from './mcp'
import {readSwiggyAddressBook} from './addresses'
import {describeFoodCart, readFoodCartView} from './swiggy-food-cart'
import {explicitInrPaise} from './swiggy-read'
import {withSwiggyAttribution} from './swiggy-attribution'

export type CartViewResult = {text: string; handledBy: 'swiggy-cart-view'; status: 'completed' | 'blocked'; capability: 'commerce'; risk: 'low'; mutated: false}
const result = (text: string, status: CartViewResult['status'] = 'completed'): CartViewResult => ({text, status, handledBy: 'swiggy-cart-view', capability: 'commerce', risk: 'low', mutated: false})

/** Pure. Which cart the person is asking to see; null for anything that is not a plain "show me my cart" question. */
export function parseCartView(text: string): 'food' | 'grocery' | 'both' | null {
  const value = String(text || '').trim().replace(/\s+/g, ' ').replace(/[?.!]+$/, '')
  if (value.length > 90) return null
  const match = /^(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+)?(?:(?:can|could)\s+you\s+)?(?:what(?:'s|’s|\s+is|\s+do\s+i\s+have)(?:\s+there)?\s+in|what\s+have\s+i\s+got\s+in|show(?:\s+me)?|view|check|see|read|open)\s+(?:my|the)\s+((?:(?:swiggy|food|instamart|grocery|groceries)\s+){0,2})cart(?:\s+(?:on|in)\s+(swiggy|instamart))?(?:\s+(?:right\s+)?now)?(?:\s+please)?$/i.exec(value)
  if (!match) return null
  const named = (match[1] + ' ' + (match[2] || '')).toLowerCase()
  return /instamart|grocer/.test(named) ? 'grocery' : /food/.test(named) ? 'food' : 'both'
}

type Reader = {readTool: (tool: string, args: Record<string, unknown>, expect?: {key: string}) => Promise<any>}
type Deps = {enabled?: () => boolean; token?: (owner: string) => Promise<{accessToken: string} | null>; client?: (server: 'food' | 'grocery', token: string) => Reader}
const short = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 180 ? value.trim() : ''

async function foodPart(client: Reader): Promise<string> {
  const book = await readSwiggyAddressBook(client)
  const address = book.addresses.length === 1 ? book.addresses[0] : book.addresses.find(row => row.category === 'Home' || /^home$/i.test(row.label.trim()))
  if (!address) return book.addresses.length ? 'Food cart: your Swiggy account has more than one address and none is tagged Home, so I could not tell which cart to read.' : 'Food cart: your Swiggy account has no saved delivery address.'
  const cart = readFoodCartView(await client.readTool('get_food_cart', {addressId: address.id}))
  if (!cart) return 'Food cart: I could not read it from Swiggy just now.'
  if (!cart.items.length) return 'Food cart: empty.'
  return describeFoodCart(cart, 'Swiggy Food').replace(/^Your Swiggy cart — /, 'Food cart — ')
}

async function groceryPart(client: Reader): Promise<string> {
  const data = await client.readTool('get_cart', {})
  if (!data || typeof data !== 'object') return 'Instamart cart: I could not read it from Swiggy just now.'
  if (data.cartAbsent === true || (Array.isArray(data.items) && !data.items.length)) return 'Instamart cart: empty.'
  if (!Array.isArray(data.items) || data.items.length > 100) return 'Instamart cart: I could not read it from Swiggy just now.'
  const rows = data.items.slice(0, 30).map((row: any) => ({name: short(row?.itemName) || short(row?.name) || short(row?.displayName) || short(row?.productName), quantity: Number(row?.quantity), ok: row?.isInStockAndAvailable !== false}))
  // Field names only, once per read, so an unnamed item can be fixed from the log.
  if (rows.some((row: any) => !row.name)) console.warn('INSTAMART_CART_ITEM_SHAPE:', JSON.stringify(Object.keys(data.items[0] || {}).sort().slice(0, 30)))
  const lines = rows.map((row: any) => '• ' + (Number.isSafeInteger(row.quantity) && row.quantity > 0 ? row.quantity + ' × ' : '') + (row.name || 'an item Swiggy did not name') + (row.ok ? '' : ' (not available right now)'))
  const paise = explicitInrPaise(data.billBreakdown?.toPay?.value)
  const total = paise !== null && paise > 0 ? '\nCart total, as Swiggy shows it now: ₹' + (paise % 100 === 0 ? String(paise / 100) : (paise / 100).toFixed(2)) : ''
  const where = short(data.selectedAddressDetails?.annotation) || short(data.selectedAddressDetails?.category)
  return 'Instamart cart' + (where ? ' — delivering to ' + where : '') + '\n' + lines.join('\n') + (data.items.length > 30 ? '\n• and ' + (data.items.length - 30) + ' more' : '') + total
}

export async function trySwiggyCartView(params: {telegramId: number | string; text: string}, deps: Deps = {}): Promise<CartViewResult | null> {
  const which = parseCartView(params.text)
  const owner = String(params.telegramId || '')
  if (!which || !/^-?\d{1,16}$/.test(owner)) return null
  if (!(deps.enabled || (() => commerceEnabled('swiggy', owner)))()) return null
  const token = await (deps.token || ((o: string) => readCommerceConnection(o, 'swiggy')))(owner).catch(() => null)
  if (!token) return result('Connect your Swiggy account and I can read your cart: ' + commerceOrigin() + '/dashboard/commerce', 'blocked')
  const make = deps.client || ((server: 'food' | 'grocery', key: string) => new CommerceMcpClient('swiggy', server, key))
  const read = async (server: 'food' | 'grocery') => {
    try { return await (server === 'food' ? foodPart(make('food', token.accessToken)) : groceryPart(make('grocery', token.accessToken))) }
    catch (error) {
      if (error instanceof CommerceMcpError && error.reason === 'reauth_required') throw error
      console.warn('CART_VIEW_FAILED:', JSON.stringify({server, reason: error instanceof CommerceMcpError ? error.reason : error instanceof Error ? error.message.slice(0, 60) : 'unknown'}))
      return (server === 'food' ? 'Food cart' : 'Instamart cart') + ': I could not read it from Swiggy just now.'
    }
  }
  try {
    const parts = which === 'both' ? await Promise.all([read('food'), read('grocery')]) : [await read(which)]
    const any = parts.some(part => /\n•/.test(part))
    const tail = any ? '\n\nNothing is ordered. Review and pay in the Swiggy app' + (which === 'food' ? ' — Food tab → View Cart.' : ':\nhttps://www.swiggy.com/instamart') : ''
    return result(withSwiggyAttribution('Your Swiggy cart right now\n' + parts.join('\n\n') + tail, which === 'grocery' ? 'instamart' : 'food'))
  } catch {
    return result('Your Swiggy sign-in has expired. Reconnect here, then ask me again: ' + commerceOrigin() + '/dashboard/commerce', 'blocked')
  }
}
