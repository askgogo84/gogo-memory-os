import { searchWebResults } from '@/lib/web-search'

export function parseBookingListingResearch(text: string) {
  const query = text.trim().replace(/\s+(?:research only|read only|do not (?:book|reserve|buy|order|pay)\b).*$/is, '').trim()
  if (!/^(?:please\s+)?(?:find|search for|look up|browse|show(?: me)?|what(?:'s| is| are))\b/i.test(query)) return null
  if (/\b(?:and(?:\s+then)?|then|to)\s+(?:please\s+)?(?:book|reserve|buy|order|pay|cancel)\b/i.test(query)) return null
  if (/\bmy\s+(?:bookings?|orders?|reservations?|tickets?|payments?|account|delivery address)\b/i.test(query)) return null
  if (!/\b(?:restaurant|restaurants|dining|menus?|events?|comedy|stand-up|shows?|movies?|cinemas?|courts?|salons?|listings?)\b/i.test(query)) return null

  const provider = /\b(?:on|via|from)\s+(district|zomato)\b/i.exec(query)?.[1].toLowerCase()
  if (!provider) return null
  const domain = provider === 'district' ? 'district.in' : 'zomato.com'
  const label = provider === 'district' ? 'District' : 'Zomato'
  return { query, domain, label }
}

export async function searchBookingListings({ query, domain, label }: NonNullable<ReturnType<typeof parseBookingListingResearch>>, search = searchWebResults): Promise<string> {
  try {
    const results = await search(`site:${domain} ${query.slice(0, 400)}`, {
      includeDomains: [domain], pageTextOnly: true, timeoutMs: 5000,
    })
    const listings = new Map<string, string>()
    for (const result of results) {
      let url: URL
      try { url = new URL(result.url) } catch { continue }
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        (url.hostname !== domain && !url.hostname.endsWith('.' + domain))) continue
      if (url.pathname === '/' || listings.size >= 5) continue
      const title = result.title.replace(/[\s\u0000-\u001f]+/g, ' ').trim().slice(0, 180)
      if (title) listings.set(url.href, title)
    }
    if (!listings.size) return `I couldn't find public ${label} listings for that search. Try including the city, venue or event name.`
    const links = Array.from(listings, ([url, title]) => `• ${title}\n${url}`)
    return `Public ${label} listings\n\n${links.join('\n\n')}\n\nOpen a listing to confirm its date, availability and price.`
  } catch {
    return `I couldn't search public ${label} listings right now. Please try again shortly.`
  }
}
