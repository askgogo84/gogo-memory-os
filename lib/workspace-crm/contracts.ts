export const crmCommands = [
  'seed', 'opt_in', 'opt_out', 'review', 'close', 'escalate', 'resolve_escalation',
  'propose_text', 'propose_template', 'approve', 'reject', 'simulate_send',
  'simulate_delivered', 'simulate_read',
] as const
export type CrmCommand = typeof crmCommands[number]

export type CrmCase = {
  id: string
  contact: string
  inbound: string
  inbound_at: string
  consent: 'unknown' | 'opted_in' | 'opted_out'
  stage: 'new' | 'in_review' | 'closed'
  escalated: boolean
  approval: 'none' | 'pending' | 'approved' | 'rejected'
  requested_at: string | null
  reply_kind: 'text' | 'template' | null
  reply_body: string | null
  revision: number
  requested_by_you: boolean
  delivery: 'none' | 'simulated_accepted' | 'simulated_delivered' | 'simulated_read'
}

export type CrmSnapshot = { expiresAt: string; cases: CrmCase[] }
export type CrmReceipt = { receipt: string; mode: 'synthetic' }
