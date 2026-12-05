import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getSession } from '@/lib/dashboard/session'
import { requireWorkspaceRole, WorkspaceError } from '@/lib/workspaces/access'
import { workspaceCrmEnabled } from '@/lib/workspace-crm/store'
import { WorkspaceCrm } from './workspace-crm'

export default async function CrmPage({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params
  if (!workspaceCrmEnabled(ws)) notFound()
  const session = await getSession()
  if (!session) notFound()
  try {
    await requireWorkspaceRole(session.telegramId, ws, 'view')
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === 'workspace_forbidden') notFound()
    throw error
  }
  return (
    <div className="mx-auto max-w-5xl space-y-5 pb-10 text-[#f2efea]">
      <Link className="text-[#77d2c4] underline" href={`/dashboard/business?ws=${ws}`}>Back to workspace</Link>
      <header>
        <h1 className="final-dark-title text-3xl">Workspace CRM pilot</h1>
        <p className="mt-2 text-[#a8a8a4]">Rehearse contact consent, case review and delivery with fictional records. All delivery receipts are simulated.</p>
        <p className="mt-2 text-sm text-[#a8a8a4]">In the workspace, ask “Summarise sample CRM” for a read-only status report.</p>
      </header>
      <WorkspaceCrm workspaceId={ws} />
    </div>
  )
}
