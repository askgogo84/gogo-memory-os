import { createHash } from 'node:crypto'
import { compileKnowledge, searchKnowledge } from './compiler.mjs'
const digest = value => createHash('sha256').update(value).digest('hex')
export function projectWorkspace({scope,actor,now,reports,query}) {
  if (!Array.isArray(reports) || reports.length > 10) throw new Error('invalid source list')
  const principal = digest(actor), sources = [], candidates = [], links = new Map()
  let bounded = false
  for (const report of reports) {
    if (!report || !/^[a-f0-9-]{36}$/i.test(report.id) || !Array.isArray(report.sections)) throw new Error('invalid report')
    if (report.sections.length > 40) bounded = true
    for (const [i,section] of report.sections.slice(0,40).entries()) {
      // Defense in depth in addition to the canonical workspace share filter.
      if (!section || !(section.tool === 'web_search' || (section.tool === 'artifact' && section.edited === true))) continue
      if (typeof section.text !== 'string' || typeof section.title !== 'string') continue
      const text = section.text.slice(0,16000)
      if (text.length < section.text.length) bounded = true
      const id = report.id + ':' + i
      const revision = digest(JSON.stringify([section.title,section.text,section.tool,section.edited]))
      sources.push({id,scope,revision,state:'active',readers:[principal],text,observedAt:now,expiresAt:null})
      links.set(id,{artifactId:report.id,title:section.title.slice(0,180)})
      // Split into bounded literal paragraphs; no generated claims or model calls.
      const pattern = /[^\r\n]+/g
      for (const match of text.matchAll(pattern)) {
        if (candidates.length >= 4500) { bounded = true; break }
        const quote = match[0].slice(0,1800)
        if (!quote.trim()) continue
        if (match[0].length > quote.length) bounded = true
        const start = match.index
        candidates.push({scope,sourceId:id,revision,key:digest(id+':'+start),start,end:start+quote.length,quote})
      }
    }
  }
  const snapshot = compileKnowledge({scope,principal,now,sources,candidates})
  const pages = searchKnowledge(snapshot,query,12)
  return {asOf:now,bounded,mode:'shared_evidence_only',matches:pages.flatMap(page=>page.variants.flatMap(v=>v.evidence.map(e=>({...links.get(e.sourceId),revision:e.revision,start:e.start,end:e.end,quote:e.quote}))))}
}
