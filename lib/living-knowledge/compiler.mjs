// Original implementation; no upstream code. Pure evidence projection, not an authorization service.
function validId(x){return typeof x==="string"&&/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(x)}
function validTime(x){return typeof x==="number"&&Number.isSafeInteger(x)&&x>=0}
export function compileKnowledge({scope,principal,now,sources,candidates}){
  if(!validId(scope)||!validId(principal)||!validTime(now)||!Array.isArray(sources)||!Array.isArray(candidates)||sources.length>1000||candidates.length>5000)throw new Error("invalid knowledge snapshot");
  const visible=new Map(),seen=new Set();
  for(const s of sources){
    if(!s||s.scope!==scope)continue;
    if(!validId(s.id)||seen.has(s.id))throw new Error("ambiguous source snapshot");
    seen.add(s.id);
    // Input must be the latest authoritative source snapshot, not a client-supplied ACL.
    if(!validId(s.revision)||s.state!=="active"||!Array.isArray(s.readers)||!s.readers.includes(principal)||typeof s.text!=="string"||s.text.length>1000000||!validTime(s.observedAt)||s.observedAt>now||!(s.expiresAt===null||(validTime(s.expiresAt)&&s.expiresAt>now)))continue;
    visible.set(s.id,s);
  }
  const groups=new Map();let rejected=0;
  for(const c of candidates){
    if(!c||c.scope!==scope){rejected++;continue}
    const s=visible.get(c.sourceId);
    if(!s||c.revision!==s.revision||!validId(c.key)||!Number.isSafeInteger(c.start)||!Number.isSafeInteger(c.end)||c.start<0||c.end<=c.start||c.end>s.text.length||c.end-c.start>2000||typeof c.quote!=="string"||!c.quote.trim()||s.text.slice(c.start,c.end)!==c.quote){rejected++;continue}
    // Only verbatim evidence survives. A proposed key is an unverified grouping label.
    const value=c.quote.trim().replace(/\s+/g," ");
    let group=groups.get(c.key);if(!group){group=new Map();groups.set(c.key,group)}
    let refs=group.get(value);if(!refs){refs=new Map();group.set(value,refs)}
    const ref={sourceId:s.id,revision:s.revision,start:c.start,end:c.end,observedAt:s.observedAt,quote:c.quote};
    refs.set(JSON.stringify([s.id,s.revision,c.start,c.end]),ref);
  }
  const pages=[...groups].sort(([a],[b])=>a.localeCompare(b)).map(([key,values])=>({key,status:values.size>1?"review_required":"evidence_only",variants:[...values].sort(([a],[b])=>a.localeCompare(b)).map(([value,refs])=>({value,evidence:[...refs.values()].sort((a,b)=>a.sourceId.localeCompare(b.sourceId)||a.start-b.start)}))}));
  return {scope,asOf:now,pages,rejected};
}
export function searchKnowledge(snapshot,query,limit=10){
  if(typeof query!=="string"||!query.trim()||query.length>256||!Number.isSafeInteger(limit)||limit<1||limit>50)throw new Error("invalid query");
  const terms=query.toLowerCase().trim().split(/\s+/);
  return snapshot.pages.map(page=>({page,score:terms.filter(t=>[page.key,...page.variants.map(v=>v.value)].join(" ").toLowerCase().includes(t)).length})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score||a.page.key.localeCompare(b.page.key)).slice(0,limit).map(x=>x.page);
}
