import { selectedModelOwner } from '@/lib/agent/governed-model-call'
import { bindGovernedForegroundOwner, currentGovernedRun, foregroundInTime, foregroundRuntime, withGovernedForeground } from '@/lib/agent/governed-run-context'
import { openPersonalGovernedRuntimeForOwner } from '@/lib/agent/governed-runtime'
import { COMMERCE_PROVIDERS } from './providers'

const endpoint = COMMERCE_PROVIDERS.swiggy.servers.grocery
type ReviewKind = 'cart' | 'order'
const empty = (value: unknown): boolean => !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0

export function checkoutReviewRequest(input: RequestInfo | URL, init: RequestInit | undefined, token: string, kind: ReviewKind = 'cart'): boolean {
  if (input !== endpoint || init?.method !== 'POST' || init.redirect !== 'error' ||
    typeof init.body !== 'string' || init.body.length > 1600) return false
  try {
    if (new Headers(init.headers).get('authorization') !== 'Bearer ' + token) return false
    const payload = JSON.parse(init.body)
    if (payload?.jsonrpc !== '2.0' || Object.keys(payload).some(key => !['jsonrpc', 'id', 'method', 'params'].includes(key))) return false
    if (payload.method === 'notifications/initialized') return !('id' in payload) && empty(payload.params)
    if (typeof payload.id !== 'string' || !/^[a-f0-9-]{36}$/.test(payload.id)) return false
    if (payload.method === 'initialize') {
      return payload.params?.protocolVersion === '2025-06-18' && empty(payload.params.capabilities) &&
        payload.params.clientInfo?.name === 'AskGogo' && payload.params.clientInfo.version === '1.0.0'
    }
    if (payload.method !== 'tools/call' || !payload.params || Object.keys(payload.params).length !== 2) return false
    const args = payload.params?.arguments
    if (kind === 'order') {
      return payload.params?.name === 'get_orders' && !!args && Object.keys(args).length === 1 && args.count === 20
    }
    return ['get_cart', 'get_payment_options'].includes(payload.params?.name) && empty(args)
  } catch { return false }
}

export async function withCheckoutReview<T>(owner: string, token: string, authorize: () => Promise<boolean>, work: (request: typeof fetch) => Promise<T>, kind: ReviewKind = 'cart'): Promise<T> {
  const initial = selectedModelOwner(owner)
  if (initial.kind === 'invalid') throw Error('checkout_review_unavailable')
  return withGovernedForeground(async () => {
    bindGovernedForegroundOwner(owner, initial.kind === 'governed')
    const active = currentGovernedRun()
    const inTime = () => foregroundInTime(owner) && (!active || active.inTime())
    const authorized = async () => {
      return inTime() && selectedModelOwner(owner).kind === initial.kind && await authorize() &&
        inTime() && selectedModelOwner(owner).kind === initial.kind
    }
    const runtime = initial.kind === 'governed' ? active?.runtime ?? await foregroundRuntime(owner, () => openPersonalGovernedRuntimeForOwner(owner)) : null
    if (initial.kind === 'governed' && !runtime) throw Error('checkout_review_unavailable')
    return work(async (input, init) => {
      if (!checkoutReviewRequest(input, init, token, kind) || !await authorized()) throw Error('checkout_review_request_denied')
      if (!runtime) return fetch(input, init)
      const result = await runtime.boundedConnector(kind === 'order' ? 'swiggy.instamart.order.read' : 'swiggy.instamart.checkout.read', endpoint, 'POST', authorized, () => fetch(input, init), inTime)
      if (result.state !== 'completed') throw Error('checkout_review_unavailable')
      return result.value
    })
  }, 25_000)
}
