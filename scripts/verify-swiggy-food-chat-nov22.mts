// 22 Nov: Swiggy Food in chat (read-only) from the approved mock. Off until Swiggy's written consent: returns null so
// the existing food search keeps these messages. Every Swiggy result carries "Powered by Swiggy".
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'; process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const f: any = await import('../lib/commerce/swiggy-food-chat')
const { CommerceMcpError } = await import('../lib/commerce/mcp')

// Parsing.
assert.deepEqual(f.parseSwiggyFoodAsk('Order chicken biryani from Meghana Foods on Swiggy'), { dish: 'chicken biryani', restaurant: 'Meghana Foods', vegetarian: false })
assert.deepEqual(f.parseSwiggyFoodAsk('find veg pizza on swiggy'), { dish: 'pizza', restaurant: null, vegetarian: true })
assert.deepEqual(f.parseSwiggyFoodAsk('search Swiggy for masala dosa'), { dish: 'masala dosa', restaurant: null, vegetarian: false })
assert.deepEqual(f.parseSwiggyFoodAsk('Find masala dosa on Swiggy. Show me the options. Do not order or pay.'), { dish: 'masala dosa', restaurant: null, vegetarian: false })
assert.deepEqual(f.parseSwiggyFoodAsk('Can you get me non-veg thali from Nagarjuna on Swiggy?'), { dish: 'non-veg thali', restaurant: 'Nagarjuna', vegetarian: false })
assert.deepEqual(f.parseSwiggyFoodAsk('order biryani from Meghana on Swiggy. Do not order or pay.'), { dish: 'biryani', restaurant: 'Meghana', vegetarian: false })
assert.deepEqual(f.parseSwiggyFoodAsk('order from Meghana Foods on Swiggy'), { dish: null, restaurant: 'Meghana Foods', vegetarian: false })
assert.deepEqual(f.parseSwiggyFoodAsk('get dinner from Truffles on swiggy'), { dish: null, restaurant: 'Truffles', vegetarian: false })
for (const t of ['order milk on Instamart', 'book a table at Toit on Swiggy Dineout', 'where is my Swiggy order', 'track my order on swiggy', 'refund for my swiggy order',
  'order food on swiggy', 'compare biryani on Swiggy and Zomato', 'I love swiggy', 'swiggy', 'order biryani from Meghana Foods',
  // Review (PR #1567): price and comparison asks belong to the comparison flow; other platforms never become a query.
  'find cheapest biryani on swiggy', 'find the price of biryani on swiggy', 'show me biryani prices on swiggy', 'find biryani on zomato vs on swiggy',
  'how much is biryani on swiggy', 'order groceries on swiggy', 'order medicines on swiggy', 'get me a cab on swiggy'])
  assert.equal(f.parseSwiggyFoodAsk(t), null, t)
console.log('✓ food asks are recognised; Instamart, Dineout, order status and vague asks are not')

const localFood = 'Find masala dosa on Swiggy near Rajajinagar, Bengaluru, PIN 560086. Show a few options and what prices and delivery fees you can verify. Do not change any cart, order, or pay.'
assert.deepEqual(f.parseSwiggyFoodAsk(localFood), {dish: 'masala dosa', restaurant: null, vegetarian: false, pin: '560086'})
const homeFood = 'Find masala dosa on Swiggy for my saved Home address. Show options. Do not order or pay.'
assert.deepEqual(f.parseSwiggyFoodAsk(homeFood), {dish: 'masala dosa', restaurant: null, vegetarian: false, home: true})
const liveHomeFood = 'Find three masala dosa options on Swiggy Food for my home address. Read only. Do not add anything to my cart, order, or pay.'
assert.deepEqual(f.parseSwiggyFoodAsk(liveHomeFood), {dish: 'masala dosa', restaurant: null, vegetarian: false, home: true, limit: 3})
assert.equal(f.parseSwiggyFoodAsk(liveHomeFood + ' Then order it.'), null)
// 3 Dec: the owner's account had no Home tag, so a saved address can be named by its own label.
const labelFood = 'Find three masala dosa options on Swiggy Food for my Mom Home New address. Read only. Do not add anything to my cart, order, or pay.'
assert.deepEqual(f.parseSwiggyFoodAsk(labelFood), {dish: 'masala dosa', restaurant: null, vegetarian: false, label: 'Mom Home New', limit: 3})
{
  const picked: unknown[] = []
  const reply = await f.trySwiggyFoodChat({telegramId: -3902574319362690, text: labelFood, explicitProvider: true}, {
    enabled: () => true, token: async () => ({accessToken: 'fixture'}),
    client: () => ({readTool: async (tool: string, args: any) => {
      if (tool === 'get_addresses') return {addresses: [{id: 'w', addressLine: 'Synthetic office', addressTag: 'Work'}, {id: 'm', addressLine: 'Synthetic house', addressTag: 'Mom Home New', addressCategory: 'other'}], pagination: {hasMore: false}}
      picked.push(args.addressId)
      return {restaurants: [{id: '1', name: 'Dosa place 1', availabilityStatus: 'OPEN'}]}
    }}),
  })
  assert.equal(reply.status, 'completed')
  assert.deepEqual(picked, ['m'])
  assert.match(reply.text, /delivering to your Mom Home New address/)
}
assert.equal(f.parseSwiggyFoodAsk(localFood + ' Then order it.'), null)

// Matching and address choice.
const R = (id: string, name: string) => ({ id, name, distanceKm: 2.34, deliveryMinutes: 31.6 })
assert.deepEqual(f.matchRestaurants([R('1', 'Meghana Foods Koramangala'), R('2', 'Meghana Biryani')], 'meghana foods').map((r: any) => r.id), ['1'])
assert.equal(f.matchRestaurants([R('1', 'Meghana Foods'), R('2', 'Meghana Biryani')], 'meghana').length, 2, 'several matches are shown, not picked')
assert.deepEqual(f.matchRestaurants([R('1', 'Truffles')], 'Meghana'), [], 'never a guess')
const A = (id: string, label: string) => ({ id, label, addressLine: 'x' })
assert.equal(f.pickAddress([A('a', 'Work'), A('b', 'Home')]).id, 'b'); assert.equal(f.pickAddress([A('a', 'Work')]).id, 'a'); assert.equal(f.pickAddress([]), null)

// Flow with a fake client: read-only tools only.
function fakeClient(calls: string[], over: Record<string, any> = {}) {
  return { readTool: async (name: string, args: any) => {
    calls.push(name)
    if (over[name] instanceof Error) throw over[name]
    if (name === 'get_addresses') return over.get_addresses ?? { addresses: [{ id: 'addr1', addressLine: '1 MG Road', addressTag: 'Home' }], pagination: { hasMore: false } }
    if (name === 'search_restaurants') return over.search_restaurants ?? { restaurants: [
      { id: 'r1', name: 'Meghana Foods', availabilityStatus: 'OPEN', distanceKm: 1.2, deliveryTimeMinutes: 28 },
      { id: 'r2', name: 'Closed Place', availabilityStatus: 'CLOSED' }] }
    if (name === 'search_menu') { assert.equal(args.restaurantIdOfAddedItem, 'r1'); return { items: [
      { menu_item_id: 'm1', name: 'Chicken Biryani', restaurant_id: 'r1', inStock: 1, hasVariants: true },
      { menu_item_id: 'm2', name: 'Out of stock', restaurant_id: 'r1', inStock: 0 }] } }
    throw new Error('unexpected tool ' + name)
  } }
}
const deps = (calls: string[], over = {}) => ({ enabled: () => true, token: async () => ({ accessToken: 't' }), client: () => fakeClient(calls, over) })
const OWNER = -3902574319362690
{
  const calls: string[] = []
  const response = await f.trySwiggyFoodChat({telegramId: OWNER, text: liveHomeFood, explicitProvider: true}, {
    enabled: () => true,
    token: async () => ({accessToken: 'fixture'}),
    client: () => ({
      readTool: async (tool: string, args: unknown) => {
        calls.push(tool)
        if (tool === 'get_addresses') return { addresses: [
          {id: 'work', addressLine: 'Synthetic office', addressTag: 'Work'},
          {id: 'home', addressLine: 'Synthetic home', addressTag: 'Residence', addressCategory: 'home'},
        ], pagination: {hasMore: false} }
        assert.equal(tool, 'search_restaurants')
        assert.deepEqual(args, {addressId: 'home', query: 'masala dosa'})
        return {restaurants: [1, 2, 3, 4].map(id => ({id: String(id), name: `Dosa place ${id}`, availabilityStatus: 'OPEN'}))}
      },
    }),
  })
  assert.equal(response.status, 'completed')
  assert.equal(response.mutated, false)
  assert.match(response.text, /3\. Dosa place 3/)
  assert.doesNotMatch(response.text, /Dosa place 4/)
  assert.deepEqual(calls, ['get_addresses', 'search_restaurants'])
}
{
  // 3 Dec live replay: an address book longer than one page, or with no single Home, must be read fully and explained.
  const book = (pages: any[][]) => (calls: string[]) => ({
    enabled: () => true, token: async () => ({accessToken: 'fixture'}),
    client: () => ({readTool: async (tool: string, args: any) => {
      calls.push(tool + (tool === 'get_addresses' ? ':' + args.page : ''))
      if (tool === 'get_addresses') return {addresses: pages[args.page - 1] ?? [], pagination: {hasMore: args.page < pages.length}}
      assert.deepEqual(args, {addressId: 'home', query: 'masala dosa'})
      return {restaurants: [{id: '1', name: 'Dosa place 1', availabilityStatus: 'OPEN'}]}
    }}),
  })
  const other = (n: number) => Array.from({length: n}, (_, i) => ({id: 'o' + i, addressLine: 'Synthetic other ' + i, addressCategory: 'other'}))
  let calls: string[] = []
  const paged = await f.trySwiggyFoodChat({telegramId: OWNER, text: liveHomeFood, explicitProvider: true}, book([other(10), [{id: 'home', addressLine: 'Synthetic home', addressCategory: 'home'}]])(calls))
  assert.equal(paged.status, 'completed')
  assert.deepEqual(calls, ['get_addresses:1', 'get_addresses:2', 'search_restaurants'])
  calls = []
  const twoHomes = await f.trySwiggyFoodChat({telegramId: OWNER, text: liveHomeFood, explicitProvider: true}, book([[{id: 'h1', addressLine: 'Synthetic home one', addressCategory: 'home'}, {id: 'h2', addressLine: 'Synthetic home two', addressCategory: 'home'}]])(calls))
  assert.equal(twoHomes.status, 'blocked')
  assert.match(twoHomes.text, /2 saved Swiggy addresses are labelled Home:[\s\S]*Synthetic home one[\s\S]*Synthetic home two[\s\S]*PIN/)
  assert.deepEqual(calls, ['get_addresses:1'])
  calls = []
  const noHome = await f.trySwiggyFoodChat({telegramId: OWNER, text: liveHomeFood, explicitProvider: true}, book([other(2)])(calls))
  assert.match(noHome.text, /None of your 2 saved Swiggy addresses is labelled Home\.[\s\S]*Nothing was added or ordered/)
  calls = []
  const endless = await f.trySwiggyFoodChat({telegramId: OWNER, text: liveHomeFood, explicitProvider: true}, book(Array.from({length: 9}, (_, p) => other(10).map(a => ({...a, id: p + a.id}))))(calls))
  assert.match(endless.text, /more saved addresses than I can check \(50 read\)/)
  assert.equal(calls.length, 5)
}
{
  assert.equal(await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'order biryani from Meghana Foods on Swiggy' }, { enabled: () => false }), null, 'off: existing food search keeps it')
  const disabled = await f.trySwiggyFoodChat({ telegramId: OWNER, text: homeFood, explicitProvider: true }, {
    enabled: () => false,
    token: async () => assert.fail('Disabled Swiggy must not read the token'),
  })
  assert.equal(disabled?.status, 'blocked')
  assert.match(disabled?.text || '', /Swiggy Food access is disabled/)
  const calls: string[] = []
  const r = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'order biryani from Meghana Foods on Swiggy' }, deps(calls))
  assert.match(r.text, /^Meghana Foods on Swiggy, delivering to your Home address:\nPowered by Swiggy\n1\. Chicken Biryani \(has choices to pick in the app\)/)
  assert.doesNotMatch(r.text, /Out of stock|₹/, 'no out-of-stock items and no invented prices')
  assert.match(r.text, /I can't add food to your cart or order it; open Swiggy to order: https:\/\/www\.swiggy\.com\//)
  assert.equal(r.mutated, false); assert.deepEqual(calls, ['get_addresses', 'search_restaurants', 'search_menu'])
}
{
  const calls: string[] = []
  const r = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'Find masala dosa on Swiggy. Show me the options. Do not order or pay.' }, deps(calls))
  assert.match(r.text, /^Open now on Swiggy for "masala dosa", delivering to your Home address:\nPowered by Swiggy\n1\. Meghana Foods · 28 min · 1\.2 km/, 'values as Swiggy returned them')
  assert.deepEqual(calls, ['get_addresses', 'search_restaurants'])
  assert.equal(r.mutated, false)
  assert.doesNotMatch(r.text, /Closed Place/)
  const miss = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'order biryani from Truffles on Swiggy' }, deps([]))
  assert.match(miss.text, /I couldn't find Truffles open on Swiggy/); assert.match(miss.text, /Powered by Swiggy/)
}
{
  const r = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'find biryani on swiggy' }, { enabled: () => true, token: async () => null })
  assert.match(r.text, /^Connect your Swiggy account first/); assert.equal(r.status, 'blocked')
  const expired = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'find biryani on swiggy' }, deps([], { search_restaurants: new CommerceMcpError('reauth_required') }))
  assert.match(expired.text, /Your Swiggy sign-in has expired/)
  const down = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'find biryani on swiggy' }, deps([], { search_restaurants: new Error('boom') }))
  assert.match(down.text, /didn't return a result I could verify.*Nothing was ordered/)
  const noAddr = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'find biryani on swiggy' }, deps([], { get_addresses: { addresses: [], pagination: { hasMore: false } } }))
  assert.match(noAddr.text, /no saved delivery address/)
}
{
  // Several matching restaurants: listed with attribution, none picked.
  const two = { search_restaurants: { restaurants: [{ id: 'r1', name: 'Meghana Foods', availabilityStatus: 'OPEN', distanceKm: 1.2, deliveryTimeMinutes: 28 }, { id: 'r9', name: 'Meghana Biryani', availabilityStatus: 'OPEN', distanceKm: 3.7, deliveryTimeMinutes: 41 }] } }
  const calls: string[] = []
  const r = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'order biryani from Meghana on Swiggy' }, deps(calls, two))
  assert.match(r.text, /^More than one open place on Swiggy matches "Meghana".*\nPowered by Swiggy\n1\. Meghana Foods · 28 min · 1\.2 km\n2\. Meghana Biryani · 41 min · 3\.7 km/s)
  assert.ok(!calls.includes('search_menu'), 'no menu read for a guess')
  const open = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'order from Meghana Foods on Swiggy' }, deps([]))
  assert.match(open.text, /^Meghana Foods is open on Swiggy, delivering to your Home address\.\nPowered by Swiggy/)
  const none = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'find biryani on swiggy' }, deps([], { search_restaurants: { restaurants: [] } }))
  assert.match(none.text, /^No open restaurant on Swiggy has "biryani".*\nPowered by Swiggy$/s)
}
{
  // The real default: with COMMERCE_SWIGGY_ENABLED unset, nothing is read, no token touched.
  delete process.env.COMMERCE_SWIGGY_ENABLED
  const r = await f.trySwiggyFoodChat({ telegramId: OWNER, text: 'find biryani on swiggy' }, { token: async () => { throw new Error('token must not be read') }, client: () => { throw new Error('no client') } })
  assert.equal(r, null)
}
console.log('✓ read-only search and menu with attribution, hand-off to the Swiggy app, honest failures')

{
  const calls: string[] = []
  const r = await f.trySwiggyFoodChat({telegramId: OWNER, text: localFood}, deps(calls))
  assert.equal(r.status, 'blocked')
  assert.match(r.text, /could not verify one saved Swiggy address for PIN 560086/)
  assert.deepEqual(calls, ['get_addresses'])
  calls.length = 0
  const matchingAddress = {id:'matching',addressLine:'Synthetic test address, 560086',addressTag:'Home'}
  const allowed = await f.trySwiggyFoodChat({telegramId:OWNER,text:localFood},deps(calls,{
    get_addresses:{addresses:[matchingAddress],pagination:{hasMore:false}},
  }))
  assert.equal(allowed.status,'completed')
  assert.match(allowed.text,/Open now on Swiggy for "masala dosa"/)
  assert.deepEqual(calls,['get_addresses','search_restaurants'])
}

{
  const calls: string[] = []
  const work = {id:'work',addressLine:'Synthetic office',addressTag:'Work'}
  const blocked = await f.trySwiggyFoodChat({telegramId:OWNER,text:homeFood},deps(calls,{
    get_addresses:{addresses:[work],pagination:{hasMore:false}},
  }))
  assert.equal(blocked.status,'blocked')
  assert.match(blocked.text,/labelled Home/)
  assert.deepEqual(calls,['get_addresses'])
  const found = await f.trySwiggyFoodChat({telegramId:OWNER,text:homeFood},deps([],{
    get_addresses:{addresses:[work,{id:'home',addressLine:'Synthetic delivery address',addressTag:'Home'}],pagination:{hasMore:false}},
  }))
  assert.equal(found.status,'completed')
  assert.match(found.text,/your Home address/i)
}

// The MCP client still refuses any food cart or order tool.
const mcp = readFileSync(new URL('../lib/commerce/mcp.ts', import.meta.url), 'utf8')
assert.match(mcp, /food: \['get_addresses', 'search_restaurants', 'search_menu', 'get_restaurant_menu', 'get_food_cart'\]/)
const mod = readFileSync(new URL('../lib/commerce/swiggy-food-chat.ts', import.meta.url), 'utf8')
assert.doesNotMatch(mod, /supabaseAdmin|update_food_cart|place_food_order|\.insert\(|\.update\(/, 'no writes, no cart or order tools')
// Literal discovery is offered before the broad model; rewritten text is still handled after Instamart.
for (const p of ['../app/api/dashboard/chat/route.ts', '../app/api/webhooks/whatsapp/route.ts']) {
  const r = readFileSync(new URL(p, import.meta.url), 'utf8')
  const named = r.indexOf('const namedSwiggyFood')
  const brain = r.indexOf('.runBrain(', named)
  const instamart = r.indexOf('tryInstamartChat(', brain)
  const rewritten = r.indexOf('await readNamedSwiggyFood(text)', instamart)
  assert.ok(named > 0 && brain > named && instamart > brain && rewritten > instamart, p + ': exact provider takes precedence')
  assert.match(r, /!\/\\bswiggy\\b\/i\.test\(request\) \|\| \/\\b\(\?:instamart\|dineout\)\\b\/i\.test\(request\)/, p + ': gate')
}
console.log('✓ no cart, order or database writes; both surfaces prioritize explicit Swiggy Food')

// 6 Dec WhatsApp: "Show me biryani options near me" searched the whole phrase; a bakery came first.
{
  const {parseSwiggyFoodAsk: parse} = await import('../lib/commerce/swiggy-food-chat')
  for (const [text, dish] of [['Show me biryani options near me on Swiggy', 'biryani'], ['Find biryani restaurants near me on Swiggy', 'biryani'], ['find pizza places nearby on Swiggy', 'pizza'], ['order veg biryani on Swiggy', 'biryani'], ['order chicken roll on Swiggy', 'chicken roll']] as const)
    assert.equal(parse(text)?.dish, dish, text)
  console.log('Dish words: "options near me" and similar are dropped')
}
