import { createHash } from 'node:crypto'
import {compileKnowledge,searchKnowledge} from './compiler.mjs'
const hash = s => createHash('sha256').update(s).digest('hex')
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function projectStoredSources({scope,actor,now,rows,query}) {
  if (!uuid.test(scope) || !Array.isArray(rows) || rows.length>21) throw new Error('invalid snapshot')
  const principal=hash(actor), sources=[], candidates=[], metadata=new Map()
  let bounded=rows.length>20
  for (const row of rows.slice(0,20)) {
    if (!row || !uuid.test(row.id) || !['meeting','document'].includes(row.kind) || typeof row.title!=='string'||typeof row.body!=='string'||!Number.isSafeInteger(row.revision)||row.revision<1) throw new Error('invalid source')
    const observedAt=Date.parse(row.updated_at),expiresAt=Date.parse(row.expires_at)
    if (!Number.isFinite(observedAt)||!Number.isFinite(expiresAt)||expiresAt<=now||observedAt>now) continue
    const revision=String(row.revision)
    sources.push({id:row.id,scope,revision,state:'active',readers:[principal],text:row.body,observedAt,expiresAt})
    metadata.set(row.id,{id:row.id,kind:row.kind,title:row.title,revision:row.revision,updatedAt:row.updated_at,expiresAt:row.expires_at})
    for (const match of row.body.matchAll(/[^\r\n]+/g)) {
      if (candidates.length>=4500) { bounded=true; break }
      const quote=match[0].slice(0,1800), start=match.index
      if (!quote.trim()) continue
      if (quote.length<match[0].length) bounded=true
      // Explicit field labels, e.g. "Escalation owner: Team A", group evidence for review.
      // Repeated labels are NOT certified equivalent across documents.
      const field=/^\s*([\p{L}][\p{L}\p{N} _-]{1,65}):\s+\S/u.exec(quote)
      const key=field?'field:'+hash(field[1].toLowerCase().trim().replace(/\s+/g,' ')):hash(row.id+':'+start)
      candidates.push({scope,sourceId:row.id,revision,key,start,end:start+quote.length,quote})
    }
  }
  const snapshot=compileKnowledge({scope,principal,now,sources,candidates})
  // searchKnowledge only matches evidence words/keys. Preserve all conflicting variants.
  const pages=searchKnowledge(snapshot,query,12)
  const matches=[]
  for(const page of pages)for(const v of page.variants)for(const e of v.evidence){
    if(matches.length>=40){bounded=true;break}
    const meta=metadata.get(e.sourceId)
    if(meta)matches.push({sourceId:e.sourceId,kind:meta.kind,title:meta.title,revision:meta.revision,quote:e.quote,start:e.start,end:e.end,reviewRequired:page.status==='review_required'})
  }
  return {asOf:now,bounded,matches,sources:[...metadata.values()]}
}
export function buildEvidenceGraph(matches) {
  // Relationship graph from visible returned excerpts, not inferred world facts.
  const nodes=new Map(), edges=new Map()
  for(const [i,m] of matches.slice(0,40).entries()){
    const source='source:'+ (m.sourceId?'stored:'+m.sourceId:'artifact:'+m.artifactId), evidence='evidence:'+i
    nodes.set(source,{id:source,label:m.title,kind:'source'})
    const f=/^\s*([\p{L}][\p{L}\p{N} _-]{1,65}):\s+\S/u.exec(m.quote)
    const label=f?f[1].trim():m.quote.slice(0,74)
    nodes.set(evidence,{id:evidence,label,kind:'evidence',matchIndex:i})
    edges.set(source+'>'+evidence,{from:source,to:evidence,label:'contains'})
    if(f){
      const topic='topic:'+hash(f[1].toLowerCase().trim().replace(/\s+/g,' '))
      nodes.set(topic,{id:topic,label:f[1].trim(),kind:'topic'})
      edges.set(evidence+'>'+topic,{from:evidence,to:topic,label:'mentions field'})
    }
  }
  return {nodes:[...nodes.values()],edges:[...edges.values()]}
}
