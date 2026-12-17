import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getSession } from '@/lib/dashboard/session'
import { requireWorkspaceRole } from '@/lib/workspaces/access'
import { knowledgeWorkspaceEnabled } from '@/lib/living-knowledge/workspace'
import KnowledgeSearch from './knowledge-search'
import SourceManager from './source-manager'
export const dynamic = 'force-dynamic'
export default async function KnowledgePage({params}:{params:Promise<{ws:string}>}) {
  const {ws} = await params
  const session = await getSession()
  if (!session || !knowledgeWorkspaceEnabled(ws)) notFound()
  try { await requireWorkspaceRole(String(session.telegramId),ws,'view') } catch { notFound() }
  return <main className="mx-auto max-w-3xl pb-10">
    <Link href={'/dashboard/business?ws='+encodeURIComponent(ws)} className="text-sm underline">← SecondBrain</Link>
    <h1 className="mt-4 text-3xl font-semibold">Living Knowledge</h1>
    <p className="mt-2 opacity-75">Search approved documents, meeting notes and explicitly shared reports. Private sections are excluded. This pilot returns evidence, not certified conclusions.</p>
    <KnowledgeSearch workspaceId={ws}/>
    {process.env.GOGO_LIVING_KNOWLEDGE_STORE==='1'&&<SourceManager key={ws} workspaceId={ws}/>}
  </main>
}
