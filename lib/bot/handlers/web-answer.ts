function cleanLine(text: string) {
  return (text || '').replace(/\s+/g, ' ').trim()
}

/** Keep a current petrol quote bound to one result's amount, city, unit and date. */
export function currentPetrolAnswer(question: string, context: string, now = new Date()): string | null {
  const place = question.match(/\bpetrol\s+(?:price|rate)\s+(?:today\s+)?(?:in|for)\s+([a-z][a-z -]{1,50}?)(?=\s+(?:today|now|with|as of|per)\b|[,.!?;]|$)/i)?.[1].trim()
  if (!place || !/\b(?:today|now|current)\b/i.test(question)) return null

  const city = /^(?:bangalore|bengaluru)$/i.test(place) ? '(?:bangalore|bengaluru)' : place.replace(/ +/g, '\\s+')
  const currentQuote = new RegExp(
    "\\btoday['’]s\\s+petrol\\s+(?:price|rate)\\s+(?:in|for)\\s+" + city +
    "\\s*[:=–-]?\\s*(?:is\\s+|stands\\s+at\\s+|at\\s+)?(?:₹|Rs\\.?|INR)\\s*(\\d{2,3}(?:\\.\\d{1,2})?)\\s*(?:per\\s+|/\\s*)(?:litres?|liters?|l)\\b",
    'gi',
  )
  const zone = { timeZone: 'Asia/Kolkata' }
  const dateLabel = new Intl.DateTimeFormat('en-IN', { ...zone, year: 'numeric', month: 'long', day: 'numeric' }).format(now)
  const [day, month, year] = dateLabel.split(' ')
  const isoDate = new Intl.DateTimeFormat('sv-SE', { ...zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  const monthName = '(?:' + month + '|' + month.slice(0, 3) + ')'
  const datePattern = new RegExp('\\b(?:' + isoDate + '|0?' + day + '\\s+' + monthName + '\\s*,?\\s*' + year +
    '|' + monthName + '\\s+0?' + day + '\\s*,?\\s*' + year + ')\\b', 'i')
  const readings = new Map<number, string>()

  for (const block of context.split(/\n\s*\n/)) {
    const [heading = '', excerpt = '', source = ''] = block.trim().split(/\r?\n/)
    // The result's publication date alone cannot establish the price date.
    if (!datePattern.test(heading.replace(/\(published[^)]*\)$/i, ''))) continue
    const values = new Set([...excerpt.matchAll(currentQuote)].map(match => Number(match[1])))
    if (values.size !== 1) continue
    const url = source.match(/^Source:\s+(https:\/\/\S+)$/i)?.[1]
    if (!url || /\/\/[^/]*@/.test(url)) continue
    const [value] = values
    if (!readings.has(value)) readings.set(value, url)
  }

  const sourced = [...readings].slice(0, 2).map(([price, url]) => '₹' + price.toFixed(2) + ' per litre — ' + url)
  if (!sourced.length) return "I couldn't verify a petrol price for " + place + ' dated ' + dateLabel + '.'
  return 'Petrol in ' + place + ' on ' + dateLabel + (sourced.length > 1 ? ' (sources differ)' : '') + '\n' + sourced.join('\n')
}

export function buildDirectWebAnswer(userQuestion: string, searchContext: string): string {
  const petrol = currentPetrolAnswer(userQuestion, searchContext)
  if (petrol) return petrol
  const context = cleanLine(searchContext)

  if (!context) {
    return `I couldn't fetch a live answer right now for: ${userQuestion}`
  }

  const chunks = searchContext
    .split(/\n\s*\n/)
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 3)

  if (!chunks.length) {
    return `I couldn't fetch a live answer right now for: ${userQuestion}`
  }

  const lines = chunks.map((chunk, i) => `*${i + 1}.* ${cleanLine(chunk)}`)
  return `Here's what I found for *${userQuestion}*:\n\n${lines.join('\n\n')}`
}
