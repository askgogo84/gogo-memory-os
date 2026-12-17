export type CommerceAddress = {id: string; label: string; addressLine: string; category?: 'Home' | 'Work' | 'Other'}

// Swiggy get_addresses schema. Do not return phone numbers or infer coordinates.
export function swiggyAddressPage(payload: unknown) {
  const data = payload as any
  if (!data || !Array.isArray(data.addresses) || typeof data.pagination?.hasMore !== 'boolean') throw new Error('commerce_address_response_invalid')
  const addresses: CommerceAddress[] = data.addresses.map((address: any) => {
    if (typeof address.id !== 'string' || !address.id || typeof address.addressLine !== 'string' || !address.addressLine) throw new Error('commerce_address_response_invalid')
    const providerCategory = typeof address.addressCategory === 'string' ? address.addressCategory.trim().toLowerCase() : ''
    const category = providerCategory === 'home' ? 'Home' : providerCategory === 'work' ? 'Work' : providerCategory === 'other' ? 'Other' : undefined
    return {
      id: address.id,
      label: String(address.addressTag || category || address.addressCategory || 'Saved address'),
      addressLine: address.addressLine,
      ...(category ? {category} : {}),
    }
  })
  return {addresses, hasMore: data.pagination.hasMore}
}

// A saved-address choice must see the whole address book: an account with more than one page of
// addresses previously failed every Home or PIN lookup. Reads are bounded; hasMore stays true past the bound.
export async function readSwiggyAddressBook(client: {readTool: (tool: string, args: Record<string, unknown>) => Promise<unknown>}, maxPages = 5) {
  const addresses: CommerceAddress[] = []
  const seen = new Set<string>()
  for (let page = 1; page <= maxPages; page++) {
    const result = swiggyAddressPage(await client.readTool('get_addresses', {page, pageSize: 10}))
    const fresh = result.addresses.filter(address => !seen.has(address.id))
    for (const address of fresh) { seen.add(address.id); addresses.push(address) }
    // A page that adds nothing means the provider ignored paging; stop rather than loop.
    if (!result.hasMore) return {addresses, hasMore: false}
    if (!fresh.length) return {addresses, hasMore: true}
  }
  return {addresses, hasMore: true}
}

export function chooseSavedAddress(addresses: CommerceAddress[], selection: string): CommerceAddress | null {
  const exact = addresses.filter(address => address.id === selection)
  if (exact.length === 1) return exact[0]
  const normalized = selection.trim().toLowerCase()
  const matches = addresses.filter(address => address.label.trim().toLowerCase() === normalized || address.category?.toLowerCase() === normalized)
  return matches.length === 1 ? matches[0] : null
}
