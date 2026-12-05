'use client'

import { useEffect, useState } from 'react'
import { type CrmCase, type CrmCommand, type CrmSnapshot } from '@/lib/workspace-crm/contracts'
import type { WorkspaceRole } from '@/lib/workspaces/rules'

const labels: Record<CrmCommand, string> = {
  seed: 'Load sample cases',
  opt_in: 'Record sample opt-in',
  opt_out: 'Record opt-out',
  review: 'Move to review',
  close: 'Close case',
  escalate: 'Escalate to an admin',
  resolve_escalation: 'Resolve escalation',
  propose_text: 'Request text approval',
  propose_template: 'Request template approval',
  approve: 'Approve reply',
  reject: 'Reject reply',
  simulate_send: 'Simulate send',
  simulate_delivered: 'Simulate delivery',
  simulate_read: 'Simulate read receipt',
}
const messages: Record<string, string> = {
  forbidden: 'This action requires an eligible workspace role and a separate approver.',
  policy_denied: 'The consent, approval, escalation or time-window check blocked this action.',
  stale_case: 'Someone updated this case. Review the latest state before trying again.',
  invalid_transition: 'That action is no longer available. The case has been refreshed.',
  already_seeded: 'This workspace already has a pilot. Sample cases expire after 30 days.',
  not_found: 'The case is unavailable or the pilot has expired.',
}
const formatState = (value: string) => value.replaceAll('_', ' ')
const buttonClass = 'rounded-md border border-[#427d74] px-3 py-2 text-sm text-[#b7eae0] hover:bg-[#153832] disabled:opacity-50'

type View = { role: WorkspaceRole; snapshot: CrmSnapshot | null }

function actionsFor(item: CrmCase, admin: boolean): CrmCommand[] {
  const commands: CrmCommand[] = [item.consent === 'opted_in' ? 'opt_out' : 'opt_in']
  if (item.stage === 'new') commands.push('review')
  if (item.stage === 'in_review') commands.push('close')
  if (!item.escalated && item.stage !== 'closed') commands.push('escalate')
  if (item.escalated && admin) commands.push('resolve_escalation')
  if (item.consent === 'opted_in' && !item.escalated && item.stage === 'in_review') {
    if ((item.approval === 'none' || item.approval === 'rejected') && item.delivery === 'none') {
      if (Date.parse(item.inbound_at) + 86_400_000 > Date.now()) commands.push('propose_text')
      commands.push('propose_template')
    }
    if (item.approval === 'approved' && item.delivery === 'none' && item.requested_by_you) commands.push('simulate_send')
  }
  if (admin && !item.requested_by_you && item.delivery === 'none') {
    if (item.approval === 'pending') commands.push('approve', 'reject')
    if (item.approval === 'approved') commands.push('reject')
  }
  if (item.delivery === 'simulated_accepted') commands.push('simulate_delivered')
  if (item.delivery === 'simulated_delivered') commands.push('simulate_read')
  return commands
}

async function loadView(url: string, signal?: AbortSignal): Promise<View> {
  const response = await fetch(url, { signal, cache: 'no-store' })
  if (!response.ok) throw new Error('crm_load_failed')
  return response.json()
}

export function WorkspaceCrm({ workspaceId }: { workspaceId: string }) {
  const url = `/api/workspace-crm/${workspaceId}`
  const [view, setView] = useState<View | null>(null)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void loadView(url, controller.signal).then(setView, () => {
      if (!controller.signal.aborted) setError('Couldn’t load sample cases.')
    })
    return () => controller.abort()
  }, [url])

  async function run(command: CrmCommand, caseId: string, revision: number) {
    setBusy(true)
    setError('')
    setReceipt('')
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command, caseId, revision }),
      })
      const result = await response.json()
      if (response.ok) setReceipt(`Audit receipt ${result.receipt}`)
      else setError(messages[result.error] ?? 'Couldn’t run the action.')
      setView(await loadView(url))
    } catch {
      setError('Couldn’t verify the latest case state. Refresh before retrying.')
    } finally {
      setBusy(false)
    }
  }

  const admin = view?.role === 'owner' || view?.role === 'admin'
  return (
    <section aria-label="Sample inbox" className="space-y-4">
      {error && <p role="alert" className="text-[#f1bc80]">{error}</p>}
      {receipt && <p role="status" className="text-[#b7eae0]">{receipt}</p>}
      {!view && !error && <p role="status">Loading sample cases…</p>}
      {view && !view.snapshot && (admin
        ? <button type="button" className={buttonClass} disabled={busy} onClick={() => void run('seed', '', 0)}>{labels.seed}</button>
        : <p>Ask a workspace admin to load the sample cases.</p>)}
      {view?.snapshot && <p className="text-sm text-[#bebeb8]">Pilot access ends {new Date(view.snapshot.expiresAt).toLocaleDateString()}.</p>}
      {view?.snapshot?.cases.map(item => (
        <article className="space-y-4 rounded-xl border border-[#313836] bg-[#121716] p-5" key={item.id}>
          <div>
            <h2 className="text-lg font-semibold">{item.contact}</h2>
            <p className="mt-1 text-[#d0d4d2]">{item.inbound}</p>
          </div>
          <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-5">
            <div><dt className="text-[#aebbb7]">Consent</dt><dd>{formatState(item.consent)}</dd></div>
            <div><dt className="text-[#aebbb7]">Pipeline</dt><dd>{formatState(item.stage)}</dd></div>
            <div><dt className="text-[#aebbb7]">Escalation</dt><dd>{item.escalated ? 'Needs admin' : 'None'}</dd></div>
            <div><dt className="text-[#aebbb7]">Approval</dt><dd>{item.approval}</dd></div>
            <div><dt className="text-[#aebbb7]">Delivery</dt><dd>{formatState(item.delivery)}</dd></div>
          </dl>
          {item.reply_body && <p className="text-sm text-[#d0d4d2]">Proposed reply · {item.reply_body}</p>}
          {view?.role !== 'viewer' && <div className="flex flex-wrap gap-2">
            {actionsFor(item, admin).map(command => <button
              key={command} type="button" className={buttonClass} disabled={busy}
              onClick={() => void run(command, item.id, item.revision)}
            >{labels[command]}</button>)}
          </div>}
        </article>
      ))}
    </section>
  )
}
