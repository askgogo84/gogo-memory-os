'use client'
import {useState} from 'react'
export type GraphData={nodes:{id:string;label:string;kind:string;matchIndex?:number}[];edges:{from:string;to:string;label:string}[]}
export default function EvidenceGraph({graph,matches}:{graph:GraphData;matches:{quote:string;citationPath:string}[]}){
  const [active,setActive]=useState<string|null>(null)
  if(!graph?.nodes?.length)return null
  const kinds=['source','evidence','topic']
  const groups=kinds.map(k=>graph.nodes.filter(n=>n.kind===k))
  const height=Math.max(180,...groups.map(g=>g.length*42+40))
  const positions=new Map<string,{x:number;y:number}>()
  groups.forEach((g,i)=>g.forEach((n,j)=>positions.set(n.id,{x:120+i*240,y:40+j*42})))
  const selected=graph.nodes.find(n=>n.id===active)
  const related=new Set([active,...graph.edges.filter(e=>e.from===active||e.to===active).flatMap(e=>[e.from,e.to])])
  const index=selected?.matchIndex
  return <section className="rounded-xl border p-3">
    <h2 className="font-semibold">Evidence relationships</h2><p className="text-sm opacity-70">Sources → excerpts → explicit field labels. Select a node to inspect its connections. Matching labels are not verified facts.</p>
    <div className="mt-2 max-h-96 overflow-auto">
      <svg role="group" aria-label="Interactive evidence graph" width="720" height={height} viewBox={'0 0 720 '+height}>
        {graph.edges.map(e=>{const a=positions.get(e.from),b=positions.get(e.to);return a&&b?<line key={e.from+'>'+e.to} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="currentColor" opacity={active?(related.has(e.from)&&related.has(e.to)?0.7:0.1):0.35}/>:null})}
        {graph.nodes.map(n=>{const p=positions.get(n.id);return p?<g key={n.id} role="button" aria-label={n.kind+': '+n.label} tabIndex={0} onClick={()=>setActive(active===n.id?null:n.id)} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();setActive(active===n.id?null:n.id)}}} opacity={!active||related.has(n.id)?1:0.3} className="cursor-pointer">
          <rect x={p.x-105} y={p.y-14} width="210" height="28" rx="8" fill={n.kind==='source'?'#c2410c':n.kind==='topic'?'#0f766e':'#475569'}/>
          <text x={p.x} y={p.y+4} textAnchor="middle" fontSize="11" fill="white">{n.label.length>31?n.label.slice(0,30)+'…':n.label}<title>{n.label}</title></text>
        </g>:null})}
      </svg>
    </div>
    {selected&&<div className="mt-2 rounded border p-3"><p className="font-medium">{selected.label}</p>{index!==undefined&&matches[index]&&<><p className="mt-1 whitespace-pre-wrap">{matches[index].quote}</p><a className="underline" href={matches[index].citationPath}>Open source</a></>}<button type="button" className="block mt-2 text-sm underline" onClick={()=>setActive(null)}>Reset selection</button></div>}
  </section>
}
