// "Forget X" removes X from the memory store, but the conversation that the brain rereads still contains it.
// 3 Dec production: after "Forgotten", "What is my Cobalt Kite QA marker?" was answered from earlier turns.
// This removes a forgotten fact from every turn up to and including the forget confirmation. Turns after it are
// untouched, so a fact the user saves again later is remembered normally.
type Turn = { role: 'user' | 'assistant'; content: string }
const MARK = '[removed at your request]'
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The value half of "my marker is 7Q41Z" / "wifi password: abc" — the part that must not survive. */
function valueOf(fact: string): string | null {
  const parts = fact.split(/\s+(?:is|are|was|were)\s+|\s*[:=]\s*/i)
  const value = parts.length > 1 ? parts[parts.length - 1].trim().replace(/[.!]+$/, '') : ''
  return value.length >= 3 && value.length <= 120 ? value : null
}

export function redactForgottenTurns<T extends Turn>(turns: T[]): T[] {
  const out = turns.map(turn => ({ ...turn }))
  for (let index = 0; index < out.length; index++) {
    const turn = out[index]
    if (turn.role !== 'assistant') continue
    // "Clear my memory" wipes every saved note, so nothing said before it may be read back either.
    if (/^\s*🧠\s*\*?Memory cleared\*?/u.test(turn.content)) { for (let earlier = 0; earlier < index; earlier++) out[earlier].content = MARK; continue }
    if (!/^\s*🧠\s*\*?Forgotten\*?/u.test(turn.content)) continue
    // 5 Dec production: the brain flattens each turn to one line before this runs, so the confirmation arrives as
    // "🧠 *Forgotten* • fact • fact". Facts are therefore split on the bullet itself, not on line breaks.
    const facts = turn.content.split('•').slice(1).map(part => part.replace(/\s+/g, ' ').trim()).filter(fact => fact.length >= 3 && fact.length <= 300 && !/^and \d+ more$|^All dated versions of this preference$/i.test(fact))
    const needles = [...new Set(facts.flatMap(fact => [fact, valueOf(fact)]).filter((needle): needle is string => Boolean(needle)))].sort((a, b) => b.length - a.length)
    if (!needles.length) continue
    const pattern = new RegExp(needles.map(escape).join('|'), 'giu')
    for (let earlier = 0; earlier < index; earlier++) out[earlier].content = out[earlier].content.replace(pattern, MARK)
    out[index].content = '🧠 Forgotten. The details were removed at your request and are no longer known.'
  }
  return out
}

/** The facts (and their values) the person asked to forget in these turns, for scrubbing context built from older chat. */
export function forgottenNeedles(turns: Turn[]): string[] {
  const found: string[] = []
  for (const turn of turns) {
    if (turn.role !== 'assistant' || !/^\s*🧠\s*\*?Forgotten\*?/u.test(turn.content)) continue
    for (const part of turn.content.split('•').slice(1)) {
      const fact = part.replace(/\s+/g, ' ').trim()
      if (fact.length < 3 || fact.length > 300 || /^and \d+ more$|^All dated versions of this preference$/i.test(fact)) continue
      found.push(fact); const value = valueOf(fact); if (value) found.push(value)
    }
  }
  return [...new Set(found)].sort((a, b) => b.length - a.length)
}

/** Removes forgotten facts from any other context lines (a rolling summary can still hold what the turns no longer do). */
export function scrubForgotten(lines: string[], needles: string[]): string[] {
  if (!needles.length) return lines
  const pattern = new RegExp(needles.map(escape).join('|'), 'giu')
  return lines.map(line => line.replace(pattern, MARK))
}
