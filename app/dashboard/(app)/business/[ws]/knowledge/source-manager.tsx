'use client'
import {useEffect,useState} from 'react'
type Source={id:string;kind:'document'|'meeting';title:string;revision:number;expires_at:string}
export default function SourceManager({workspaceId}:{workspaceId:string}){
  const [items,setItems]=useState<Source[]>([]),[canPublish,setCanPublish]=useState(false),[ready,setReady]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(false)
  const [title,setTitle]=useState(''),[body,setBody]=useState(''),[kind,setKind]=useState<'document'|'meeting'>('document'),[approved,setApproved]=useState(false),[edit,setEdit]=useState<Source|null>(null)
  const endpoint='/api/living-knowledge/workspace/'+encodeURIComponent(workspaceId)+'/sources'
  async function refresh(){
    const r=await fetch(endpoint,{cache:'no-store'});if(!r.ok){setReady(false);return}
    const d=await r.json();setItems(d.sources);setCanPublish(d.canPublish===true);setReady(true)
  }
  useEffect(()=>{refresh().catch(()=>setReady(false))},[endpoint])
  async function write(data:object){
    setBusy(true);setError('')
    try{
      const r=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
      if(!r.ok)throw new Error(r.status===409?'Source changed. Refresh before replacing it.':'Unable to change the source.')
      await refresh();setTitle('');setBody('');setApproved(false);setEdit(null)
    }catch(e){setError(e instanceof Error?e.message:'Unable to publish source.')}
    finally{setBusy(false)}
  }
  if(!ready)return null
  return <section className="mt-8 space-y-4 rounded-xl border p-4">
    <h2 className="text-xl font-semibold">Approved knowledge sources</h2>
    <p className="text-sm opacity-75">Shared with all current workspace members. Sources become searchable immediately after publishing; access expires after 30 days. Publish only reviewed text you are authorised to share.</p>
    {canPublish&&<form className="space-y-3" onSubmit={e=>{e.preventDefault();if(approved)void write({operation:'put',id:edit?.id,expectedRevision:edit?.revision||0,kind,title,body,approvedForWorkspace:approved})}}>
      <select aria-label="Source type" className="rounded border bg-transparent p-2" value={kind} onChange={e=>{setKind(e.target.value as 'document'|'meeting');setApproved(false)}}><option value="document">Document / SOP</option><option value="meeting">Approved meeting notes</option></select>
      <input className="block w-full rounded border bg-transparent p-3" placeholder="Title" aria-label="Title" value={title} maxLength={180} required onChange={e=>{setTitle(e.target.value);setApproved(false)}}/>
      <input type="file" accept=".txt,.md,text/plain,text/markdown" aria-label="Import text document" onChange={async e=>{const f=e.target.files?.[0];if(!f)return;if(f.size>64000){setError('Text file is too large.');return}const t=await f.text();if(t.length>16000){setError('Maximum 16,000 characters.');return}setBody(t);setTitle(f.name.slice(0,180));setApproved(false)}}/>
      <textarea className="block min-h-40 w-full rounded border bg-transparent p-3" aria-label="Reviewed source text" value={body} maxLength={16000} required onChange={e=>{setBody(e.target.value);setApproved(false)}} placeholder="Paste reviewed document or Gogo Meet notes"/>
      <label className="flex gap-2 text-sm"><input type="checkbox" checked={approved} onChange={e=>setApproved(e.target.checked)}/>I have permission to publish this exact content to all workspace members, including permission to share any meeting notes.</label>
      <button disabled={!approved||busy} className="rounded-lg bg-orange-600 px-4 py-2 text-white disabled:opacity-50">{edit?'Replace approved source':'Publish approved source'}</button>
      {edit&&<button type="button" className="ml-3 underline" onClick={()=>{setEdit(null);setTitle('');setBody('');setApproved(false)}}>Cancel replacement</button>}
    </form>}
    {error&&<p role="alert">{error}</p>}
    <div className="space-y-2">{items.map(s=><article key={s.id} className="rounded-lg border p-3">
      <p className="font-medium">{s.title}</p><p className="text-sm opacity-70">{s.kind} · revision {s.revision} · access until {new Date(s.expires_at).toLocaleDateString()}</p>
      {canPublish&&<div className="mt-2 flex gap-4"><button type="button" disabled={busy} className="underline" onClick={()=>{setEdit(s);setKind(s.kind);setTitle(s.title);setBody('');setApproved(false)}}>Replace text</button><button type="button" disabled={busy} className="underline" onClick={()=>{if(window.confirm('Delete this shared source and its searchable content?'))void write({operation:'delete',id:s.id,expectedRevision:s.revision})}}>Delete</button></div>}
    </article>)}</div>
  </section>
}
