'use client'
import { useEffect, useRef, useState } from 'react'
type Match = {artifactId:string;title:string;quote:string;revision:string;start:number;end:number}
type Result = {asOf:number;bounded:boolean;matches:Match[]}
export default function KnowledgeSearch({workspaceId}:{workspaceId:string}) {
  const [query,setQuery] = useState('')
  const [result,setResult] = useState<Result|null>(null)
  const [error,setError] = useState('')
  const [busy,setBusy] = useState(false)
  const pending = useRef<AbortController|null>(null)
  useEffect(()=>()=>pending.current?.abort(),[])
  async function search(e:React.FormEvent) {
    e.preventDefault()
    pending.current?.abort()
    const ctrl = new AbortController()
    pending.current = ctrl
    setBusy(true);setResult(null);setError('')
    try {
      const res = await fetch('/api/living-knowledge/workspace/'+encodeURIComponent(workspaceId),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query}),cache:'no-store',signal:ctrl.signal})
      if (!res.ok) throw new Error('Knowledge unavailable or access changed.')
      const data = await res.json()
      if (!ctrl.signal.aborted) setResult(data)
    } catch (err) { if (!ctrl.signal.aborted) setError('Unable to read current shared knowledge. Please try again.') }
    finally { if (!ctrl.signal.aborted) setBusy(false) }
  }
  return <section className="mt-6 space-y-4">
    <form onSubmit={search} className="flex flex-wrap gap-2">
      <input aria-label="Search shared knowledge" value={query} onChange={e=>{pending.current?.abort();setBusy(false);setResult(null);setError('');setQuery(e.target.value)}} maxLength={256} required className="min-w-0 flex-1 rounded-xl border bg-transparent p-3" placeholder="Search SOPs, decisions, policies…"/>
      <button disabled={busy||!query.trim()} className="rounded-xl bg-orange-600 px-5 py-3 text-white disabled:opacity-50">{busy?'Searching…':'Search'}</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {result && <div aria-live="polite" className="space-y-3">
      <p className="text-sm opacity-70">Checked {new Date(result.asOf).toLocaleString()}. {result.bounded?'Bounded search; additional sources or text may exist.':'Up to 12 matching excerpts.'}</p>
      {!result.matches.length && <p>No matching shared evidence found. This does not establish that the information does not exist.</p>}
      {result.matches.map((m,i)=><article key={m.artifactId+':'+m.revision+':'+m.start+':'+i} className="rounded-xl border p-4">
        <h2 className="font-semibold">{m.title}</h2><p className="mt-2 whitespace-pre-wrap break-words">{m.quote}</p>
        <a className="mt-3 inline-block text-sm underline" href={'/dashboard/business/'+encodeURIComponent(workspaceId)+'/shared/'+encodeURIComponent(m.artifactId)}>Open shared source</a>
      </article>)}
    </div>}
  </section>
}
