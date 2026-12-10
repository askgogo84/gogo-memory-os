// Chat-surface hotel rates for exact stay dates (owner decision 3 Dec 2026: a hotel inventory API, not CreditIQ).
// Search only. A miss of any kind returns null so the existing queued travel research still answers.
import type { AgentActor } from './actor'
import type { AgentSurface } from './orchestrator'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { formatLiveHotelReply, searchLiteApiHotels, shownHotelOffers } from '@/lib/integrations/liteapi-hotels'
import { creditIQHotelQuery } from './travel-research'

export async function tryRunLiveHotelResearch(params: { actor: AgentActor; surface: AgentSurface; text: string; defer?: boolean }) {
  // The stay parser predates this module and is provider-neutral despite its name.
  const query = creditIQHotelQuery(params.text)
  if (!query) return null
  const live = await searchLiteApiHotels(query)
  if (!live) return null
  const text = formatLiveHotelReply(live, { text: params.text, ...query })

  // The run record is an audit trail; failing to write it must not hide a verified answer.
  // It also holds the options exactly as shown, which BOOK <n> reads. A caller that may not show this reply (the
  // front door, 10 Dec review on issue #1623) passes defer and calls save() only for the reply it actually sends,
  // so a list the person never saw cannot replace the one they did.
  const save = async (): Promise<string | null> => {
    let runId: string | null = null
    try {
      const now = new Date().toISOString()
      const { data, error } = await supabaseAdmin.from('agent_runs').insert({
        telegram_id: String(params.actor.legacyTelegramId), type: 'travel_research', capability: 'travel', status: 'completed',
        title: `Live hotels · ${query.destination}`,
        summary: `Hotel inventory returned ${live.offers.length} priced option${live.offers.length === 1 ? '' : 's'}.`, progress: 100,
        why: 'Provider-returned hotel rates for the exact stay dates and occupancy.', source: params.surface,
        // 6 Dec: the options exactly as shown, so BOOK <n> prebooks the nth line (lib/agent/hotel-booking.ts).
        metadata_json: { plan_type: 'live_hotel_research', provider: 'liteapi', sandbox: live.sandbox, query, shown_at: now,
          shown: shownHotelOffers(live, params.text).shown.map((o, i) => ({ n: i + 1, offerId: o.offerId, hotelId: o.hotelId, hotel: o.hotel, room: o.room, board: o.board, total: o.total, currency: o.currency, refundable: o.refundable, cancelBy: o.cancelBy })) },
        started_at: now, updated_at: now, completed_at: now,
      }).select('id').single()
      if (error) console.warn('LIVE_HOTEL_RUN_SAVE_FAILED:', JSON.stringify({code: error.code || null, message: String(error.message || '').slice(0, 120)}))
      runId = data?.id ? String(data.id) : null
    } catch (err: any) { console.warn('LIVE_HOTEL_RUN_SAVE_FAILED:', JSON.stringify({message: String(err?.message || err).slice(0, 120)})) }
    return runId
  }
  if (params.defer) return { runId: null as string | null, status: 'completed' as const, capability: 'travel' as const, risk: 'low' as const, text, handledBy: 'live-hotels' as const, save }
  const runId = await save()
  return { runId, status: 'completed' as const, capability: 'travel' as const, risk: 'low' as const, text, handledBy: 'live-hotels' as const }
}
