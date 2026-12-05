import { supabaseAdmin } from '@/lib/supabase-admin'
import { UUID_RE } from '@/lib/workspaces/rules'
import type { CrmCommand, CrmReceipt, CrmSnapshot } from './contracts'

export function workspaceCrmEnabled(workspace: string) {
  return UUID_RE.test(workspace) &&
    (process.env.WORKSPACE_CRM_PILOT_IDS ?? '').split(',').some(id => id.trim() === workspace)
}

export async function readWorkspaceCrm(workspace: string, actor: string): Promise<CrmSnapshot | null> {
  if (!workspaceCrmEnabled(workspace)) return null
  const { data, error } = await supabaseAdmin.rpc('workspace_crm_read', { p_workspace: workspace, p_actor: actor })
  if (error) throw new Error('crm_read_unavailable')
  return data as CrmSnapshot | null
}

export async function runWorkspaceCrm(workspace: string, actor: string, command: CrmCommand, caseId: string, revision: number) {
  if (!workspaceCrmEnabled(workspace)) return { error: 'not_found' }
  const { data, error } = await supabaseAdmin.rpc('workspace_crm_command', {
    p_workspace: workspace, p_actor: actor, p_case: caseId, p_command: command, p_revision: revision,
  })
  if (error) throw new Error('crm_write_unavailable')
  return data as CrmReceipt | { error: string }
}
