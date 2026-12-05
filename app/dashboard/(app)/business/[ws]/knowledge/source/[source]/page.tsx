import Link from 'next/link'
import {notFound} from 'next/navigation'
import {getSession} from '@/lib/dashboard/session'
import {knowledgeWorkspaceEnabled} from '@/lib/living-knowledge/workspace'
import {readStoredKnowledge} from '@/lib/living-knowledge/store'
import {UUID_RE} from '@/lib/workspaces/access'
export const dynamic='force-dynamic'
export default async function KnowledgeSourcePage({params}:{params:Promise<{ws:string;source:string}>}){
  const {ws,source}=await params
  const session=await getSession()
  if(!session||!knowledgeWorkspaceEnabled(ws)||process.env.GOGO_LIVING_KNOWLEDGE_STORE!=='1'||!UUID_RE.test(source))notFound()
  const rows=await readStoredKnowledge(String(session.telegramId),ws).catch(()=>null)
  const row=rows?.find(r=>r.id===source)
  if(!row)notFound()
  return <main className="mx-auto max-w-3xl pb-10">
    <Link className="underline" href={'/dashboard/business/'+encodeURIComponent(ws)+'/knowledge'}>← Living Knowledge</Link>
    <h1 className="mt-4 text-2xl font-semibold">{row.title}</h1>
    <p className="mt-2 text-sm opacity-75">{row.kind} · current revision {row.revision} · access until {new Date(row.expires_at).toLocaleString()}</p>
    <p className="mt-2 text-sm opacity-75">This is the current source; older search excerpts may have been superseded.</p>
    <pre className="mt-5 whitespace-pre-wrap break-words font-sans">{row.body}</pre>
  </main>
}
