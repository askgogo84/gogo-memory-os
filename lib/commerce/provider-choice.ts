// 4 Dec (owner: "I should not be mentioning Swiggy every time. It should pick that as default... once we have Zomato
// also integrated, our system has to decide which we show").
//
// One place decides (a) whether a message with no provider named is a food order, a grocery order, a table booking or
// an events ask, and (b) which provider serves it. Today every kind goes to Swiggy. When a second provider is
// connected, the choice is made in chooseProvider() and nowhere else.
//
// Deliberately narrow: recurring bug class in this codebase is an early matcher hijacking messages meant for another
// feature. A message is claimed only when it opens with an ordering verb AND names a known kind of food or grocery
// item (or "from <restaurant>"). Everything else is left for the existing routes.
export type CommerceKind = 'food' | 'grocery'
export type ProviderId = 'swiggy'

const LEAD = String.raw`^(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+|pls\s+)?(?:(?:can|could|will)\s+you\s+)?(?:please\s+)?`
const FOOD_VERB = new RegExp(LEAD + String.raw`(?:order|get(?:\s+me)?|i(?:'d| would)\s+like(?:\s+to\s+(?:order|eat|have))?|i\s+want(?:\s+to\s+(?:order|eat|have))?|i(?:'m| am)\s+craving|find(?:\s+me)?|show(?:\s+me)?)\s+`, 'i')
const GROCERY_VERB = new RegExp(LEAD + String.raw`(?:order|buy|get(?:\s+me)?|add|i\s+need|i\s+want|find(?:\s+me)?)\s+`, 'i')
// Dishes and cuisines people order as a meal.
const FOOD_WORDS = /\b(?:biryanis?|pizzas?|burgers?|dosas?|idlis?|vadas?|pooris?|parathas?|rotis?|naans?|thalis?|meals?|noodles|momos?|sandwich(?:es)?|wraps?|rolls?|shawarmas?|kebabs?|tikkas?|paneer\s+\w+|butter\s+chicken|fried\s+rice|manchurian|pasta|tacos?|sushi|ramen|salads?|soups?|pav\s+bhaji|vada\s+pav|chaat|samosas?|pani\s+puri|ice\s*cream|desserts?|cakes?|pastr(?:y|ies)|brownies?|waffles?|shakes?|milkshakes?|juice|coffee|chai|tea|falooda|khichdi|pulao|curry|dal\s+\w+|chole\s+bhature|rajma|pongal|upma|omelette|fries|nuggets|wings|kfc|dominos|domino's|mcdonald'?s|subway|breakfast|lunch|dinner|snacks?)\b/i
// Things bought as groceries, never as a restaurant meal.
const GROCERY_WORDS = /\b(?:milk|curd|yogh?urt|butter|ghee|paneer|cheese|eggs?|bread|buns?|atta|flour|maida|rice|dal|pulses|sugar|salt|oil|onions?|tomato(?:es)?|potato(?:es)?|ginger|garlic|chill(?:i|ies)|coriander|vegetables?|veggies|fruits?|bananas?|apples?|oranges?|lemons?|mangoes|mango|grapes|spinach|carrots?|cucumbers?|biscuits?|chips|namkeen|maggi|noodle\s+packets?|oats|cornflakes|cereal|coffee\s+powder|tea\s+powder|tea\s+bags?|masala|spices?|ketchup|sauce|jam|honey|water\s+bottles?|soft\s+drinks?|coke|pepsi|soda|detergent|soap|shampoo|toothpaste|toothbrush|tissues?|toilet\s+paper|diapers?|sanitary\s+pads?|batter(?:y|ies)|dishwash|floor\s+cleaner|grocer(?:y|ies))\b/i
// Other features own these: reminders, lists, bookings, travel, research, other providers and anything already named.
const NOT_AN_ORDER = /\b(?:e-?mails?|mails?|inbox|gmail|messages?|whatsapp|files?|documents?|docs?|photos?|pdf|invoice|receipt|news|article|summar(?:y|ise|ize)|latest|search|google|website|link|contacts?|phone\s+number|address|jobs?|remind|reminder|list|note|remember|calendar|meetings?|flights?|hotels?|rooms?|stays?|resorts?|cabs?|rides?|taxi|trains?|bus(?:es)?|tickets?|book(?:ing)?|table|track|status|refund|cancel|compare|vs\.?|versus|cheap(?:er|est)?|prices?|cost|how\s+much|recipe|calories|nutrition|zomato|zepto|blinkit|bigbasket|amazon|flipkart|swiggy|instamart|dineout|scenes|medicines?|pharmacy)\b/i

/** Pure. What kind of order this is when no provider is named; null when it is not clearly one. */
export function classifyCommerceAsk(text: string): CommerceKind | null {
  const value = String(text || '').replace(/[’]/g, "'").replace(/\s+/g, ' ').trim()
  if (value.length < 6 || value.length > 160 || /[\n?]/.test(value.replace(/\?$/, '')) || NOT_AN_ORDER.test(value)) return null
  const fromRestaurant = /\s+from\s+[\p{L}\p{N}][\p{L}\p{N} '&.-]{1,50}$/iu.test(value.replace(/\s*[.!]+$/, ''))
  const grocery = GROCERY_WORDS.test(value), food = FOOD_WORDS.test(value)
  // "add ... to my cart" with a grocery item, or an ordering verb with only grocery words, is a grocery order.
  if (grocery && !fromRestaurant && GROCERY_VERB.test(value) && (!food || /\b(?:cart|basket|packets?|litres?|liters?|kg|grams?|ml|dozen)\b/i.test(value))) return 'grocery'
  // 5 Dec production: "Find the latest email from Vercel and summarise it" was taken as a food order, because any
  // "<verb> ... from <name>" counted. A dish word is now required, except for the one unambiguous shape
  // "order <something> from <restaurant>"; "find/get ... from <sender>" belongs to mail, files and search.
  const ORDER_ONLY = new RegExp(LEAD + String.raw`(?:order|i\s+want\s+to\s+order|i(?:'d| would)\s+like\s+to\s+order)\s+`, 'i')
  if (!/^.*\b(?:add)\b/i.test(value.slice(0, 12)) && ((FOOD_VERB.test(value) && food) || (ORDER_ONLY.test(value) && fromRestaurant))) return 'food'
  return null
}

/** The provider for a kind of order. One provider is connected today; a second one is decided here and only here. */
export function chooseProvider(_kind: CommerceKind, _context: {connected?: readonly ProviderId[]} = {}): ProviderId {
  return 'swiggy'
}

/** Pure. A grocery ask with no provider named, reworded into the sentence the Instamart flow already understands. */
export function groceryOrderSentence(text: string): string | null {
  const value = String(text || '').replace(/\s+/g, ' ').trim().replace(/\s*[.!?]+$/, '')
  const subject = value.replace(GROCERY_VERB, '').replace(/\s+(?:to|in|into)\s+(?:my\s+|the\s+)?(?:cart|basket)$/i, '').replace(/^(?:some|a|an|the|me)\s+/i, '').trim()
  return subject && subject.length <= 120 ? 'order ' + subject + ' on Instamart' : null
}

// 4 Dec (owner: "it's approved, I want all use cases live"): the same default for tables and events. Each returns the
// sentence the existing Dineout / Scenes reader already understands, or null when the message is not clearly that ask.
// Calendar events, reminders and anything already naming a provider are left alone.
const OTHER_OWNER = /\b(?:remind|reminder|calendar|meeting|schedule|invite|rsvp|my\s+events?|add\s+(?:an?\s+)?event|create\s+(?:an?\s+)?event|flight|hotel|train|cab|zomato|swiggy|dineout|scenes|bookmyshow|district)\b/i

// 6 Dec production: "Table for 2 at Toit Indiranagar tonight at 8pm" (no verb) went to the browser agent.
/** Pure. "book a table for 2 at Bologna Indiranagar tomorrow at 8 pm" → the same words ending "on Dineout". */
export function tableSentence(text: string): string | null {
  const value = String(text || '').replace(/\s+/g, ' ').trim().replace(/\s*[.!?]+$/, '')
  if (value.length < 12 || value.length > 200 || OTHER_OWNER.test(value)) return null
  if (!/^(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+|pls\s+)?(?:(?:can|could|will)\s+you\s+)?(?:(?:book|reserve|get|find|check|is\s+there|are\s+there|any)\b.{0,40}\btables?\b|(?:a\s+)?table\s+for\s+(?:\d{1,2}|two|three|four|five|six)\b)/i.test(value)) return null
  // A venue has to be named ("at X"); "book a table for dinner" alone is a recommendation ask, not a slot check.
  return /\btables?\b.*\b(?:at|in)\s+[\p{L}\p{N}]/iu.test(value) ? value + ' on Dineout' : null
}

const EVENT_KINDS = String.raw`(?:live\s+music(?:\s+(?:events?|shows?|nights?|gigs?))?|music\s+(?:events?|shows?|nights?)|stand-?up(?:\s+comedy)?(?:\s+shows?)?|comedy\s+(?:shows?|nights?)|concerts?|gigs?|dj\s+nights?|parties|party|karaoke(?:\s+nights?)?|open\s+mics?|workshops?|festivals?|events?|shows?)`
/** Pure. "any concerts in Bengaluru this weekend?" → "find concerts in Bengaluru on Swiggy Scenes". */
export function eventsSentence(text: string): string | null {
  const value = String(text || '').replace(/\s+/g, ' ').trim().replace(/\s*[.!?]+$/, '')
  if (value.length < 10 || value.length > 200 || OTHER_OWNER.test(value) || /\b(?:book|buy|tickets?|pay)\b/i.test(value)) return null
  const match = new RegExp(String.raw`^(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+)?(?:(?:can|could)\s+you\s+)?(?:find|show(?:\s+me)?|list|any|are\s+there(?:\s+any)?|what(?:'s|\s+is|\s+are)(?:\s+the)?|search\s+for)\s+(?:some\s+|good\s+|fun\s+|upcoming\s+)*(` + EVENT_KINDS + String.raw`)(?:\s+(?:happening|on|coming\s+up))?\s+(?:in|near|around)\s+(.{2,60})$`, 'i').exec(value)
  if (!match) return null
  const area = match[2].replace(/\s+(?:this|next|coming)\s+(?:weekend|week|month|friday|saturday|sunday)\b.*$/i, '').replace(/\s+(?:today|tonight|tomorrow|this\s+evening|on\s+(?:friday|saturday|sunday)|now)\b.*$/i, '').trim()
  return /^[\p{L}][\p{L}\p{M} ,.'-]{1,58}$/u.test(area) && !/\b(?:my|home|area|me)\b/i.test(area) ? 'find ' + match[1].toLowerCase() + ' in ' + area + ' on Swiggy Scenes' : null
}

/**
 * A request that names no provider is sent to Swiggy only for an account that has Swiggy switched on and connected.
 * Everyone else keeps the reply they got before (search, suggestions, a call plan): "order milk" must never turn into
 * "Swiggy access is disabled" for someone who never asked for Swiggy.
 */
export async function defaultProviderReady(owner: string | number): Promise<boolean> {
  const id = String(owner ?? '')
  if (!/^-?\d{1,16}$/.test(id)) return false
  try {
    const {commerceEnabled} = await import('./providers')
    if (!commerceEnabled('swiggy', id)) return false
    const {readCommerceConnection} = await import('./connection-store')
    return Boolean((await readCommerceConnection(id, 'swiggy'))?.accessToken)
  } catch { return false }
}
