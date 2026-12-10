// Front door operation receipts (10 Dec, review on issue #1623, comment 7575471847).
//
// A save or start made by the front door (a reminder, a watch, a comparison) is claimed durably BEFORE it is
// dispatched, keyed by the authenticated owner + the original inbound message id + the operation's canonical identity.
// The claim is one atomic insert on the existing unique (surface, event_key) of agent_inbound_events, in its own
// surface namespace. It deliberately does NOT use claimInboundEvent: that helper reclaims failed and expired claims
// and resets result_json, which is right for "process this webhook once" and wrong for "this write happened".
//
// States kept in result_json.state:
//   dispatched  the handler was called and its outcome is not recorded: UNKNOWN. Never dispatched again.
//   verified    the handler confirmed it; result_json.receipt is its own confirmation text.
//   denied      the handler refused before writing anything (proven); result_json.receipt says why.
// A row is never reclaimed, never reset and never deleted by this module. Nothing else writes this surface.
import { createHash } from 'node:crypto'

export const FRONT_DOOR_OP_SURFACE = 'front_door_op'
export type OpState = 'dispatched' | 'verified' | 'denied'
export type OpClaim = { own: true; id: string } | { own: false; state: OpState; receipt: string }
export type OpStore = {
  claim(p: { owner: string; sid: string; op: string; kind: string }): Promise<OpClaim>
  settle(id: string, state: 'verified' | 'denied', receipt: string): Promise<void>
}

/** owner + inbound message + canonical operation. The operation text is hashed: the key holds no message content. */
export function frontDoorOpKey(owner: string, sid: string, op: string): string {
  const o = String(owner || '').trim(), s = String(sid || '').trim(), x = String(op || '').trim()
  if (!/^\d{1,20}$/.test(o) || !/^[A-Za-z0-9_-]{8,64}$/.test(s) || !x) throw new Error('front_door_op_key_invalid')
  return `${o}:${s}:${createHash('sha256').update(x).digest('hex').slice(0, 40)}`
}

const stateOf = (row: any): OpState => { const s = String(row?.result_json?.state || ''); return s === 'verified' || s === 'denied' ? s : 'dispatched' }

export const supabaseOpStore: OpStore = {
  async claim(p) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    const event_key = frontDoorOpKey(p.owner, p.sid, p.op)
    const { data, error } = await supabaseAdmin.from('agent_inbound_events').insert({
      surface: FRONT_DOOR_OP_SURFACE, event_key, telegram_id: String(p.owner), status: 'claimed', owner_token: null, lease_until: null,
      result_json: { state: 'dispatched', kind: String(p.kind).slice(0, 40), at: new Date().toISOString() },
    }).select('id').maybeSingle()
    if (!error && data?.id) return { own: true, id: String(data.id) }
    // Anything but "this key already exists" means nothing was claimed, so nothing may be dispatched.
    if (String((error as any)?.code || '') !== '23505') throw new Error('front_door_op_claim_failed')
    const { data: existing, error: readError } = await supabaseAdmin.from('agent_inbound_events').select('result_json')
      .eq('surface', FRONT_DOOR_OP_SURFACE).eq('event_key', event_key).eq('telegram_id', String(p.owner)).maybeSingle()
    // An unreadable or foreign row is treated as unknown: the safe reading, since it is never dispatched again.
    if (readError || !existing) return { own: false, state: 'dispatched', receipt: '' }
    return { own: false, state: stateOf(existing), receipt: String((existing as any).result_json?.receipt || '').slice(0, 1500) }
  },
  async settle(id, state, receipt) {
    const { supabaseAdmin } = await import('@/lib/supabase-admin')
    // Conditional: only a row still in "dispatched" moves, and only forward. A failed update leaves it unknown.
    const { error } = await supabaseAdmin.from('agent_inbound_events').update({
      status: state === 'verified' ? 'completed' : 'failed', updated_at: new Date().toISOString(),
      result_json: { state, receipt: String(receipt || '').slice(0, 1500), at: new Date().toISOString() },
    }).eq('id', id).eq('surface', FRONT_DOOR_OP_SURFACE).eq('status', 'claimed')
    if (error) throw new Error('front_door_op_settle_failed')
  },
}
