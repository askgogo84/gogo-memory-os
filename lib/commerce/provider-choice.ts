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
const FOOD_VERB = new RegExp(LEAD + String.raw`(?:order|get(?:\s+me)?|i(?:'d| would)\s+like(?:\s+to\s+(?:order|eat|have))?|i\s+want(?:\s+to\s+(?:order|eat|have))?|i(?:'m| am)\s+craving|find(?:\s+me)?)\s+`, 'i')
const GROCERY_VERB = new RegExp(LEAD + String.raw`(?:order|buy|get(?:\s+me)?|add|i\s+need|i\s+want|find(?:\s+me)?)\s+`, 'i')
// Dishes and cuisines people order as a meal.
const FOOD_WORDS = /\b(?:biryanis?|pizzas?|burgers?|dosas?|idlis?|vadas?|pooris?|parathas?|rotis?|naans?|thalis?|meals?|noodles|momos?|sandwich(?:es)?|wraps?|rolls?|shawarmas?|kebabs?|tikkas?|paneer\s+\w+|butter\s+chicken|fried\s+rice|manchurian|pasta|tacos?|sushi|ramen|salads?|soups?|pav\s+bhaji|vada\s+pav|chaat|samosas?|pani\s+puri|ice\s*cream|desserts?|cakes?|pastr(?:y|ies)|brownies?|waffles?|shakes?|milkshakes?|juice|coffee|chai|tea|falooda|khichdi|pulao|curry|dal\s+\w+|chole\s+bhature|rajma|pongal|upma|omelette|fries|nuggets|wings|kfc|dominos|domino's|mcdonald'?s|subway|breakfast|lunch|dinner|snacks?)\b/i
// Things bought as groceries, never as a restaurant meal.
const GROCERY_WORDS = /\b(?:milk|curd|yogh?urt|butter|ghee|paneer|cheese|eggs?|bread|buns?|atta|flour|maida|rice|dal|pulses|sugar|salt|oil|onions?|tomato(?:es)?|potato(?:es)?|ginger|garlic|chill(?:i|ies)|coriander|vegetables?|veggies|fruits?|bananas?|apples?|oranges?|lemons?|mangoes|mango|grapes|spinach|carrots?|cucumbers?|biscuits?|chips|namkeen|maggi|noodle\s+packets?|oats|cornflakes|cereal|coffee\s+powder|tea\s+powder|tea\s+bags?|masala|spices?|ketchup|sauce|jam|honey|water\s+bottles?|soft\s+drinks?|coke|pepsi|soda|detergent|soap|shampoo|toothpaste|toothbrush|tissues?|toilet\s+paper|diapers?|sanitary\s+pads?|batter(?:y|ies)|dishwash|floor\s+cleaner|grocer(?:y|ies))\b/i
// Other features own these: reminders, lists, bookings, travel, research, other providers and anything already named.
const NOT_AN_ORDER = /\b(?:remind|reminder|list|note|remember|calendar|meeting|flight|hotel|cab|ride|taxi|train|bus|ticket|book(?:ing)?|table|track|status|refund|cancel|compare|vs\.?|versus|cheap(?:er|est)?|prices?|cost|how\s+much|recipe|calories|nutrition|zomato|zepto|blinkit|bigbasket|amazon|flipkart|swiggy|instamart|dineout|scenes|medicines?|pharmacy)\b/i

/** Pure. What kind of order this is when no provider is named; null when it is not clearly one. */
export function classifyCommerceAsk(text: string): CommerceKind | null {
  const value = String(text || '').replace(/[’]/g, "'").replace(/\s+/g, ' ').trim()
  if (value.length < 6 || value.length > 160 || /[\n?]/.test(value.replace(/\?$/, '')) || NOT_AN_ORDER.test(value)) return null
  const fromRestaurant = /\s+from\s+[\p{L}\p{N}][\p{L}\p{N} '&.-]{1,50}$/iu.test(value.replace(/\s*[.!]+$/, ''))
  const grocery = GROCERY_WORDS.test(value), food = FOOD_WORDS.test(value)
  // "add ... to my cart" with a grocery item, or an ordering verb with only grocery words, is a grocery order.
  if (grocery && !fromRestaurant && GROCERY_VERB.test(value) && (!food || /\b(?:cart|basket|packets?|litres?|liters?|kg|grams?|ml|dozen)\b/i.test(value))) return 'grocery'
  if (FOOD_VERB.test(value) && (food || fromRestaurant) && !/^.*\b(?:add)\b/i.test(value.slice(0, 12))) return 'food'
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
