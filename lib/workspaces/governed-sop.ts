import { supabaseAdmin } from '@/lib/supabase-admin'
import { requireWorkspaceRole, WorkspaceError } from './access'
import type { WorkspaceAnswer } from './ask'
import type { WorkspaceRole } from './rules'

type SopCommand =
  | { action: 'propose'; slug: string; date: string; source: string; content: string }
  | { action: 'publish' | 'review' | 'revoke'; id: string }
  | { action: 'read'; slug: string; date: string | null }

const slug = '[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?'
const date = '[0-9]{4}-[0-9]{2}-[0-9]{2}'
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
const propose = new RegExp('^propose sop (' + slug + ') effective (' + date + ') source ([^|\\r\\n]{1,160})\\s*\\|\\s*([\\s\\S]{1,2000})$')
const read = new RegExp('^show sop (' + slug + ')(?: as of (' + date + '))?$')

function validDate(value: string): boolean {
  const day = new Date(value + 'T00:00:00Z')
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value && value >= '2000-01-01'
}

export function workspaceSopCommand(text: string): SopCommand | null {
  const question = text.trim()
  const draft = propose.exec(question)
  if (draft && validDate(draft[2]) && draft[3].trim() && draft[4].trim() &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(draft[3] + draft[4])) {
    return { action: 'propose', slug: draft[1], date: draft[2], source: draft[3].trim(), content: draft[4].trim() }
  }
  const lookup = read.exec(question)
  if (lookup && (!lookup[2] || validDate(lookup[2]))) return { action: 'read', slug: lookup[1], date: lookup[2] ?? null }
  const review = new RegExp('^(review|publish|revoke) sop (' + uuid + ')$').exec(question)
  return review ? { action: review[1] as 'publish' | 'review' | 'revoke', id: review[2] } : null
}

export function canUseWorkspaceSop(role: WorkspaceRole, action: SopCommand['action']): boolean {
  if (action === 'read') return true
  if (action === 'propose') return role !== 'viewer'
  return role === 'owner' || role === 'admin'
}

export async function governedWorkspaceSop(owner: string, id: string, command: SopCommand): Promise<WorkspaceAnswer> {
  const requireRole = async () => {
    const access = await requireWorkspaceRole(owner, id, 'view')
    if (!canUseWorkspaceSop(access.role, command.action)) {
      throw new WorkspaceError('workspace_forbidden')
    }
  }
  await requireRole()
  const result = await supabaseAdmin.rpc('gogo_workspace_sop_action', {
    p_scope: id, p_actor: owner, p_action: command.action,
    p_slug: 'slug' in command ? command.slug : null,
    p_date: 'date' in command ? command.date : null,
    p_id: 'id' in command ? command.id : null,
    p_source: command.action === 'propose' ? command.source : null,
    p_content: command.action === 'propose' ? command.content : null,
  })
  if (result.error) throw new WorkspaceError('workspace_unavailable')
  await requireRole()
  const row = result.data
  const department = typeof row?.department === 'string' ? ' · department ' + row.department : ''
  let answer = 'The SOP is unavailable for this workspace, date, or role.'
  if (row?.state === 'proposed') {
    answer = 'SOP proposal ' + row.id + ' is waiting for a different owner or admin. Use “review sop ' + row.id + '” to inspect the pasted content and source.'
  } else if (row?.state === 'revoked') {
    answer = 'SOP revision ' + row.id + ' is revoked. Its content is unavailable in workspace lookup.'
  } else if (row?.state === 'published') {
    answer = 'Published ' + row.slug + ' with effect from ' + row.effective + department + '.'
  } else if (row?.state === 'read' || row?.state === 'review') {
    answer = [row.slug + ' · effective ' + row.effective + department, 'Proposer-supplied source: ' + row.source, '', row.content,
      ...(row.state === 'review' ? ['', 'To approve this exact version, use “publish sop ' + row.id + '”.'] : [])].join('\n')
  }
  return { answer, source: { label: 'Workspace SOP records', checkedAt: new Date().toISOString(), firstRecordAt: null, lastRecordAt: null } }
}
