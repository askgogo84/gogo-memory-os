import {randomUUID} from 'node:crypto'
import {COMMERCE_PROVIDERS, type CommerceProvider} from './providers'

export class CommerceMcpError extends Error {
  constructor(public reason: 'reauth_required' | 'provider_unavailable' | 'invalid_response' | 'tool_not_allowed') { super(reason) }
}

// Read tools stay separate from the explicit, durable Instamart cart executor.
// No order, payment or general-purpose write method is exposed.
export type CommerceServer = 'food' | 'grocery' | 'dineout' | 'scenes'
const READ_TOOLS: Record<CommerceProvider, Partial<Record<CommerceServer, readonly string[]>>> = {
  swiggy: {
    food: ['get_addresses', 'search_restaurants', 'search_menu', 'get_restaurant_menu', 'get_food_cart'],
    grocery: ['get_addresses', 'search_products', 'get_cart', 'get_payment_options', 'get_orders'],
    // Dineout reads only. book_table, create_cart and payment tools are deliberately absent: a booking needs its own
    // durable, explicitly approved executor (like instamart-cart) before any write exists.
    dineout: ['search_restaurants_dineout', 'get_restaurant_details', 'get_available_slots', 'get_booking_status'],
    // Scenes (events) reads. The ticket cart, payment options and order tools are reachable only through the dedicated
    // methods below, used by lib/commerce/scenes-tickets.ts after the person picked a show and replied BOOK TICKETS.
    scenes: ['discover_events', 'get_events_collection', 'search_events', 'get_event_details', 'list_event_shows', 'get_event_booking_status'],
  },
  zepto: {}, // Populate only after the authenticated provider catalogue/schema is verified.
}
const PROTOCOL = '2025-06-18'

async function rpcResponse(response: Response, id: string): Promise<any> {
  if (!response.body) throw new CommerceMcpError('invalid_response')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const sse = response.headers.get('content-type')?.includes('text/event-stream')
  let buffer = '', size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > 2_000_000) throw new CommerceMcpError('invalid_response')
      buffer += decoder.decode(chunk.value, {stream: true})
      if (!sse) continue
      const events = buffer.split(/\r?\n\r?\n/)
      buffer = events.pop() || ''
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const message = JSON.parse(data)
        if (message.id === id) return message
      }
    }
    if (!sse) {
      const message = JSON.parse(buffer + decoder.decode())
      if (message.id === id) return message
    }
    throw new CommerceMcpError('invalid_response')
  } catch {
    throw new CommerceMcpError('invalid_response')
  } finally { await reader.cancel().catch(() => {}) }
}

export class CommerceMcpClient {
  private sessionId: string | null = null
  private version = PROTOCOL
  private initialized = false
  private endpoint: string
  constructor(private provider: CommerceProvider, private server: CommerceServer, private accessToken: string, private request: typeof fetch = fetch) {
    this.endpoint = (COMMERCE_PROVIDERS[provider].servers as Partial<Record<CommerceServer, string>>)[server] || ''
    if (!this.endpoint || !accessToken) throw new CommerceMcpError('provider_unavailable')
  }
  private async rpc(method: string, params: Record<string, unknown>, notification = false): Promise<any> {
    const id = randomUUID()
    let response: Response
    try {
      response = await this.request(this.endpoint, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25_000),
        headers: {'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${this.accessToken}`,
          ...(this.sessionId ? {'Mcp-Session-Id': this.sessionId} : {}), ...(method !== 'initialize' ? {'MCP-Protocol-Version': this.version} : {})},
        body: JSON.stringify({jsonrpc: '2.0', ...(notification ? {} : {id}), method, params})})
    } catch { throw new CommerceMcpError('provider_unavailable') }
    if (response.status === 401 || response.status === 419) throw new CommerceMcpError('reauth_required')
    if (!response.ok) throw new CommerceMcpError('provider_unavailable')
    if (notification) { await response.body?.cancel(); return null }
    if (method === 'initialize') this.sessionId = response.headers.get('mcp-session-id')
    const envelope = await rpcResponse(response, id)
    if (envelope.jsonrpc !== '2.0' || envelope.error || !('result' in envelope)) throw new CommerceMcpError('invalid_response')
    return envelope.result
  }
  async initialize() {
    if (this.initialized) return
    const result = await this.rpc('initialize', {protocolVersion: PROTOCOL, capabilities: {}, clientInfo: {name: 'AskGogo', version: '1.0.0'}})
    if (!['2024-11-05', '2025-03-26', PROTOCOL, '2025-11-25'].includes(result?.protocolVersion)) throw new CommerceMcpError('invalid_response')
    this.version = result.protocolVersion
    await this.rpc('notifications/initialized', {}, true)
    this.initialized = true
  }
  async listTools() {
    await this.initialize()
    const tools: any[] = []
    let cursor: string | undefined
    for (let page = 0; page < 5; page++) {
      const result = await this.rpc('tools/list', cursor ? {cursor} : {})
      if (!Array.isArray(result.tools)) throw new CommerceMcpError('invalid_response')
      tools.push(...result.tools)
      if (!result.nextCursor) return tools
      cursor = result.nextCursor
    }
    throw new CommerceMcpError('invalid_response')
  }
  // Only lib/commerce/instamart-cart.ts calls this after persisting an owned request.
  async updateInstamartCart(addressId: string, items: Array<{spinId: string; skuId: string; quantity: number}>) {
    if (this.provider !== 'swiggy' || this.server !== 'grocery') throw new CommerceMcpError('tool_not_allowed')
    if (!addressId || addressId.length > 512 || !items.length || items.length > 100 || items.some(item =>
      !item.spinId || item.spinId.length > 512 || !item.skuId || item.skuId.length > 512 || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 999)) throw new CommerceMcpError('invalid_response')
    await this.initialize()
    // Official update_cart replaces the whole basket; caller supplies preserved items too.
    const result = await this.rpc('tools/call', {name: 'update_cart', arguments: {selectedAddressId: addressId, items}})
    if (result.isError) throw new CommerceMcpError('provider_unavailable')
    // A transport success is not a verified cart. The executor must read get_cart next.
  }
  // The three calls below are used only by lib/commerce/instamart-order.ts. checkout is sent once, after the person saw
  // the live cart and replied PLACE ORDER; it is UPI only (the person pays in their own UPI app) and never carries
  // confirmDuplicate, so a failed or timed-out checkout can never be repeated from here.
  private orderData(result: any) {
    const structured = result?.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : null
    const data = structured?.data && typeof structured.data === 'object' ? structured.data : structured
    return {refused: result?.isError === true || structured?.success === false, data: (data || null) as Record<string, any> | null}
  }
  async placeInstamartOrder(args: {addressId: string; intentApp?: string; qr?: boolean}) {
    if (this.provider !== 'swiggy' || this.server !== 'grocery') throw new CommerceMcpError('tool_not_allowed')
    if (!args.addressId || args.addressId.length > 512 || (args.intentApp !== undefined && (!args.intentApp || args.intentApp.length > 180)) || (args.intentApp && args.qr)) throw new CommerceMcpError('invalid_response')
    await this.initialize()
    const result = await this.rpc('tools/call', {name: 'checkout', arguments: {addressId: args.addressId, paymentMethod: 'UPI', ...(args.intentApp ? {intentApp: args.intentApp} : {}), ...(args.qr ? {generateUPIQR: true} : {})}})
    const out = this.orderData(result)
    // Field names only, never values: the first live order shows what Swiggy actually returns.
    console.warn('INSTAMART_CHECKOUT_RESULT:', JSON.stringify({refused: out.refused, keys: out.data ? Object.keys(out.data).sort().slice(0, 24) : null}))
    return out
  }
  // Read-only. Kept off the generic food list on purpose, so only the order flow can ask how the person may pay.
  async readFoodPaymentOptions(addressId: string) {
    if (this.provider !== 'swiggy' || this.server !== 'food' || !addressId || addressId.length > 512) throw new CommerceMcpError('tool_not_allowed')
    await this.initialize()
    const out = this.orderData(await this.rpc('tools/call', {name: 'get_payment_options', arguments: {addressId}}))
    if (out.refused || !out.data) throw new CommerceMcpError('provider_unavailable')
    return out.data
  }
  // Food twin of placeInstamartOrder, used only by lib/commerce/food-order.ts. Same rules: one request, UPI only.
  async placeFoodOrder(args: {addressId: string; intentApp?: string; qr?: boolean}) {
    if (this.provider !== 'swiggy' || this.server !== 'food') throw new CommerceMcpError('tool_not_allowed')
    if (!args.addressId || args.addressId.length > 512 || (args.intentApp !== undefined && (!args.intentApp || args.intentApp.length > 180)) || (args.intentApp && args.qr)) throw new CommerceMcpError('invalid_response')
    await this.initialize()
    const result = await this.rpc('tools/call', {name: 'place_food_order', arguments: {addressId: args.addressId, paymentMethod: 'UPI', ...(args.intentApp ? {intentApp: args.intentApp} : {}), ...(args.qr ? {generateUPIQR: true} : {})}})
    const out = this.orderData(result)
    console.warn('FOOD_ORDER_RESULT:', JSON.stringify({refused: out.refused, keys: out.data ? Object.keys(out.data).sort().slice(0, 24) : null}))
    return out
  }
  // Food echoes addressId, cartId, lat and lng from its place-order reply (Swiggy docs); Instamart sends none of them.
  private echo(args: {addressId?: string; cartId?: string; lat?: number; lng?: number}) {
    if (this.server !== 'food') return {}
    return {...(args.addressId && args.addressId.length <= 512 ? {addressId: args.addressId} : {}), ...(args.cartId && args.cartId.length <= 512 ? {cartId: args.cartId} : {}),
      ...(Number.isFinite(args.lat) && Number.isFinite(args.lng) && Math.abs(args.lat!) <= 90 && Math.abs(args.lng!) <= 180 ? {lat: args.lat, lng: args.lng} : {})}
  }
  async checkPaymentStatus(args: {paasId: string; orderId?: string; addressId?: string; cartId?: string; lat?: number; lng?: number}) {
    if (this.provider !== 'swiggy' || (this.server !== 'grocery' && this.server !== 'food' && this.server !== 'scenes')) throw new CommerceMcpError('tool_not_allowed')
    if (!args.paasId || args.paasId.length > 256 || (args.orderId !== undefined && (!args.orderId || args.orderId.length > 256))) throw new CommerceMcpError('invalid_response')
    await this.initialize()
    return this.orderData(await this.rpc('tools/call', {name: 'check_payment_status', arguments: {paasId: args.paasId, ...(args.orderId ? {orderId: args.orderId} : {}), ...this.echo(args)}}))
  }
  async confirmPaidOrder(args: {orderId: string; paasId: string; transactionId?: string; addressId?: string; cartId?: string; lat?: number; lng?: number}) {
    if (this.provider !== 'swiggy' || (this.server !== 'grocery' && this.server !== 'food' && this.server !== 'scenes')) throw new CommerceMcpError('tool_not_allowed')
    if (!args.orderId || args.orderId.length > 256 || !args.paasId || args.paasId.length > 256 || (args.transactionId !== undefined && (!args.transactionId || args.transactionId.length > 256))) throw new CommerceMcpError('invalid_response')
    await this.initialize()
    return this.orderData(await this.rpc('tools/call', {name: 'confirm_order', arguments: {orderId: args.orderId, paasId: args.paasId, ...(args.transactionId && this.server !== 'food' ? {transactionId: args.transactionId} : {}), ...this.echo(args)}}))
  }
  // 6 Dec (owner: all use cases live). Event tickets, used only by lib/commerce/scenes-tickets.ts. The cart is created
  // after the person picked one show and ticket type; the order is sent once, after the summary and BOOK TICKETS; paid
  // tickets are UPI only (the person pays in their own UPI app). Field names are logged, never values.
  async createEventCart(args: {venueId: string; showId: number; ticketId: string; showTime: number; guestCount: number; latitude: number; longitude: number}) {
    if (this.provider !== 'swiggy' || this.server !== 'scenes') throw new CommerceMcpError('tool_not_allowed')
    if (!args.venueId || args.venueId.length > 256 || !args.ticketId || args.ticketId.length > 256 || !Number.isSafeInteger(args.showId) || !Number.isSafeInteger(args.showTime) || args.showTime * 1000 <= Date.now()
      || !Number.isSafeInteger(args.guestCount) || args.guestCount < 1 || args.guestCount > 20 || !Number.isFinite(args.latitude) || !Number.isFinite(args.longitude) || Math.abs(args.latitude) > 90 || Math.abs(args.longitude) > 180) throw new CommerceMcpError('invalid_response')
    await this.initialize()
    const out = this.orderData(await this.rpc('tools/call', {name: 'create_event_cart', arguments: {...args}}))
    console.warn('SCENES_CART_RESULT:', JSON.stringify({refused: out.refused, keys: out.data ? Object.keys(out.data).sort().slice(0, 16) : null, mode: typeof out.data?.checkoutMode === 'string' ? out.data.checkoutMode.slice(0, 20) : null}))
    return out
  }
  async readEventPaymentOptions(cartKey: string) {
    if (this.provider !== 'swiggy' || this.server !== 'scenes' || !cartKey || cartKey.length > 512) throw new CommerceMcpError('tool_not_allowed')
    await this.initialize()
    const out = this.orderData(await this.rpc('tools/call', {name: 'get_payment_options', arguments: {cartKey}}))
    if (out.refused || !out.data) throw new CommerceMcpError('provider_unavailable')
    return out.data
  }
  async placeEventOrder(args: {cartKey: string; free?: {venueId: string; showId: number; ticketId: string; showTime: number; guestCount: number; latitude: number; longitude: number}; intentApp?: string; qr?: boolean}) {
    if (this.provider !== 'swiggy' || this.server !== 'scenes') throw new CommerceMcpError('tool_not_allowed')
    if (!args.cartKey || args.cartKey.length > 512 || (args.free && (args.intentApp || args.qr)) || (!args.free && !args.intentApp && !args.qr) || (args.intentApp !== undefined && (!args.intentApp || args.intentApp.length > 180)) || (args.intentApp && args.qr)) throw new CommerceMcpError('invalid_response')
    await this.initialize()
    const call = args.free ? {cartKey: args.cartKey, paymentMethod: 'FREE', ...args.free} : {cartKey: args.cartKey, paymentMethod: 'UPI', ...(args.intentApp ? {intentApp: args.intentApp} : {}), ...(args.qr ? {generateUPIQR: true} : {})}
    const out = this.orderData(await this.rpc('tools/call', {name: 'place_event_order', arguments: call}))
    console.warn('SCENES_ORDER_RESULT:', JSON.stringify({refused: out.refused, keys: out.data ? Object.keys(out.data).sort().slice(0, 24) : null}))
    return out
  }
  // Only lib/commerce/swiggy-dineout-book.ts calls this, once, after the person saw the summary and replied BOOK TABLE.
  // Free reservations only: no payment method, cart key or UPI field is ever sent, so a paid deal cannot be bought here.
  async bookDineoutTable(args: {restaurantId: string; slotId: number; itemId: string; reservationTime: number; guestCount: number; latitude: number; longitude: number}) {
    if (this.provider !== 'swiggy' || this.server !== 'dineout') throw new CommerceMcpError('tool_not_allowed')
    if (!args.restaurantId || args.restaurantId.length > 512 || !args.itemId || args.itemId.length > 512 || !Number.isSafeInteger(args.slotId) || args.slotId < 0
      || !Number.isSafeInteger(args.reservationTime) || args.reservationTime <= 0 || !Number.isSafeInteger(args.guestCount) || args.guestCount < 1 || args.guestCount > 20
      || !Number.isFinite(args.latitude) || !Number.isFinite(args.longitude) || Math.abs(args.latitude) > 90 || Math.abs(args.longitude) > 180) throw new CommerceMcpError('invalid_response')
    await this.initialize()
    const result = await this.rpc('tools/call', {name: 'book_table', arguments: {restaurantId: args.restaurantId, slotId: args.slotId, itemId: args.itemId, reservationTime: args.reservationTime,
      guestCount: args.guestCount, latitude: args.latitude, longitude: args.longitude}})
    const structured = result?.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : null
    const data = structured?.data && typeof structured.data === 'object' ? structured.data : structured
    // Field names only, never values: the first live booking shows what Swiggy actually returns.
    console.warn('DINEOUT_BOOK_RESULT:', JSON.stringify({isError: result?.isError === true, success: structured?.success, keys: data ? Object.keys(data).sort().slice(0, 20) : null}))
    return {refused: result?.isError === true || structured?.success === false, data: data as Record<string, unknown> | null}
  }
  // Only lib/commerce/swiggy-food-cart.ts calls this, after the person picked an item from a list it offered.
  // update_food_cart sets the whole food cart (Swiggy docs: absolute state, safe to repeat with the same arguments);
  // the caller supplies any items it is keeping and must read get_food_cart afterwards. No order tool is reachable.
  async updateFoodCart(addressId: string, restaurant: {id: string; name: string}, cartItems: Array<{menu_item_id: string; quantity: number}>) {
    if (this.provider !== 'swiggy' || this.server !== 'food') throw new CommerceMcpError('tool_not_allowed')
    if (!addressId || addressId.length > 512 || !restaurant.id || restaurant.id.length > 512 || !restaurant.name || restaurant.name.length > 180
      || !cartItems.length || cartItems.length > 30 || cartItems.some(item => !item.menu_item_id || item.menu_item_id.length > 512
        || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 20)) throw new CommerceMcpError('invalid_response')
    await this.initialize()
    const result = await this.rpc('tools/call', {name: 'update_food_cart', arguments: {addressId, restaurantId: restaurant.id, restaurantName: restaurant.name, cartItems}})
    if (result.isError) throw new CommerceMcpError('provider_unavailable')
    // A transport success is not a verified cart: the caller reads get_food_cart next.
  }
  async readTool(name: string, args: Record<string, unknown>, expect?: {key: string}) {
    if (!(READ_TOOLS[this.provider][this.server] || []).includes(name)) throw new CommerceMcpError('tool_not_allowed')
    await this.initialize()
    const result = await this.rpc('tools/call', {name, arguments: args})
    if (result.isError) throw new CommerceMcpError('provider_unavailable')
    const structured = result.structuredContent
    // Production, 3 Dec: Dineout's slot tool put only a summary ("Found 301 available slot(s)") in structuredContent
    // and no slots array. When a caller names the field it needs and the structured part lacks it, read the text
    // part instead; a text part without the field changes nothing.
    if (expect && structured && typeof structured === 'object' && !(expect.key in structured) && !(structured.data && typeof structured.data === 'object' && expect.key in structured.data)) {
      // 5 Dec production (MCP_RESULT_LAYOUT): Dineout puts the slot list in the result's `_meta` (fields: slots, deals,
      // renderId, widgetFlags), not in structuredContent. When the field a caller named is an array there, it is handed
      // over with the summary; the first entry's field names are recorded once so the booking reader can be written.
      const meta = result?._meta && typeof result._meta === 'object' ? result._meta : null
      if (meta && Array.isArray(meta[expect.key])) {
        const first = meta[expect.key][0], deal = Array.isArray(meta.deals) ? meta.deals[0] : Array.isArray(first?.deals) ? first.deals[0] : null
        console.warn('MCP_META_FIELD:', JSON.stringify({tool: name, key: expect.key, count: meta[expect.key].length, entryKeys: first && typeof first === 'object' ? Object.keys(first).sort().slice(0, 24) : typeof first,
          dealsCount: Array.isArray(meta.deals) ? meta.deals.length : null, dealKeys: deal && typeof deal === 'object' ? Object.keys(deal).sort().slice(0, 24) : null,
          sample: first && typeof first === 'object' ? JSON.stringify(first).slice(0, 500) : null, dealSample: deal ? JSON.stringify(deal).slice(0, 400) : null}))
        const listing = result.content?.find((part: any) => part.type === 'text')?.text
        return {...structured, [expect.key]: meta[expect.key], ...(Array.isArray(meta.deals) ? {deals: meta.deals} : {}), ...(typeof listing === 'string' && listing.trim() ? {providerText: listing.slice(0, 20_000)} : {})}
      }
      const text = result.content?.find((part: any) => part.type === 'text')?.text
      let parsed: any = null
      try { parsed = JSON.parse(text) } catch { /* not JSON */ }
      const body = parsed && typeof parsed === 'object' ? (expect.key in parsed ? parsed : parsed.data && typeof parsed.data === 'object' && expect.key in parsed.data ? parsed.data : null) : null
      if (body) return body
      // The head of a non-JSON text part is recorded so its layout can be parsed: it is the provider's listing for a
      // venue or catalogue read (times, names), fetched by read-only tools only.
      // 4 Dec: booking a table needs each slot's slotId, itemId and reservationTime. Swiggy's docs put them in
      // structuredContent, but the live reply carries none there. This records where else they might be (result and
      // _meta field names, whether the text names them, and the end of the venue listing) so the reader can find them.
      console.warn('MCP_RESULT_LAYOUT:', JSON.stringify({tool: name, resultKeys: Object.keys(result || {}).sort().slice(0, 12), metaKeys: result?._meta && typeof result._meta === 'object' ? Object.keys(result._meta).sort().slice(0, 12) : null,
        structuredKeys: Object.keys(structured).sort().slice(0, 16), parts: Array.isArray(result.content) ? result.content.map((part: any) => String(part?.type) + ':' + String(part?.mimeType || part?.resource?.mimeType || '') + ':' + String(part?.text?.length ?? part?.resource?.text?.length ?? '')).slice(0, 6) : null,
        textNames: typeof text === 'string' ? {slotId: /slotId/i.test(text), itemId: /itemId/i.test(text), reservationTime: /reservationTime/i.test(text), displayTime: /displayTime/i.test(text)} : null,
        textTail: !parsed && typeof text === 'string' ? text.slice(-500) : undefined, textMiddle: !parsed && typeof text === 'string' && text.length > 2400 ? text.slice(1200, 1900) : undefined}))
      console.warn('MCP_EXPECTED_FIELD_MISSING:', JSON.stringify({tool: name, key: expect.key, textHead: !parsed && typeof text === 'string' ? text.slice(0, 600) : undefined, textChars: typeof text === 'string' ? text.length : 0, textJson: Boolean(parsed), textKeys: parsed && typeof parsed === 'object' ? Object.keys(parsed).sort().slice(0, 12) : [], parts: Array.isArray(result.content) ? result.content.map((part: any) => String(part?.type)).slice(0, 6) : []}))
      // The provider's own listing is handed to the caller, which knows the tool's layout and reads only what it asked for.
      if (!parsed && typeof text === 'string' && text.trim()) return {...structured, providerText: text.slice(0, 20_000)}
    }
    const hasStructuredData = structured && typeof structured === 'object' &&
      !Array.isArray(structured) && Object.keys(structured).length > 0
    if (hasStructuredData && !('success' in structured) && !('error' in structured)) {
      // Food and Instamart return the tool fields directly in structuredContent.
      // The tool's reader still validates its own address, catalogue or cart schema.
      return structured
    }
    let envelope = hasStructuredData ? structured : null
    if (!envelope) {
      const text = result.content?.find((part: any) => part.type === 'text')?.text
      try { envelope = JSON.parse(text) } catch { throw new CommerceMcpError('invalid_response') }
    }
    if (envelope?.success === false || envelope?.error != null) throw new CommerceMcpError('provider_unavailable')
    if (envelope?.success !== true || !envelope.data || typeof envelope.data !== 'object') {
      throw new CommerceMcpError('invalid_response')
    }
    return envelope.data
  }
}
