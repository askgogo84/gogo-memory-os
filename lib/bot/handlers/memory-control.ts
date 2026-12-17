import { supabaseAdmin } from '@/lib/supabase-admin'
import { embedText } from '@/lib/services/embeddings'
import { isSecretShapedMemory } from '@/lib/bot/memory-redaction'
import { getSharedMemories } from '@/lib/bot/handlers/shared-memory'

function cleanMemoryContent(content: string) {
  return (content || '')
    .replace(/^ASKGOGO_USAGE:[^:]+:[^:]+:/, '')
    .replace(/User asked to be notified for AskGogo founder pricing \/ paid plan launch\./gi, '')
    .trim()
}

function looksLikeJson(content: string) {
  const trimmed = (content || '').trim()
  return trimmed.startsWith('{') || trimmed.startsWith('[')
}

function isInternalMemory(content: string) {
  const lower = (content || '').toLowerCase().trim()
  return (
    !lower ||
    looksLikeJson(content) ||
    lower.startsWith('askgogo_usage:') ||
    lower.startsWith('askgogo_meeting_notes_created:') ||
    lower.includes('"type":"followup_state"') ||
    lower.includes('followup_state') ||
    lower.includes('meeting_action_items') ||
    lower.includes('reminder_ampm') ||
    lower.includes('founder pricing / paid plan launch') ||
    lower.includes('calendar_conflict') ||
    lower.includes('day_plan') ||
    lower.includes('user completed task') ||
    lower.includes('completed task') ||
    /^task\s+\d+\s+completed/.test(lower) ||
    /^done\s+\d+/.test(lower)
  )
}

export function savedPersonalNotesQuery(text: string): string | null {
  const original = text.trim()
  if (!/^(?:what did i save about|what have i saved about|show (?:my )?notes about|find (?:my note|notes) about|search (?:my )?memory for)\s+/i.test(original)) return null
  return extractSearchQuery(original) || null
}

function isMemorySearchCommand(text: string) {
  const lower = (text || '').toLowerCase().trim()

  return (
    lower.startsWith('what did i save about ') ||
    lower.startsWith('what have i saved about ') ||
    lower.startsWith('show notes about ') ||
    lower.startsWith('show my notes about ') ||
    lower.startsWith('find my note about ') ||
    lower.startsWith('find notes about ') ||
    lower.startsWith('search memory for ') ||
    lower.startsWith('search my memory for ') ||
    lower.startsWith('what do you know about ') && lower !== 'what do you know about me'
  )
}

export function isMemoryMutationCommand(text: string) {
  const lower = (text || '').toLowerCase().trim()
  return lower === 'memory on' || lower === 'memory off' ||
    lower === 'turn memory on' || lower === 'turn memory off' ||
    lower === 'clear my memory' || lower.startsWith('forget ') ||
    lower.startsWith('delete memory') || lower.startsWith('remove memory')
}

export function isMemoryControlCommand(text: string) {
  const lower = (text || '').toLowerCase().trim()

  return (
    /^search my living knowledge:\s*\S.{0,255}$/i.test(text.trim()) ||
    lower === 'memory' ||
    lower === 'my memory' ||
    lower === 'memories' ||
    lower === 'show memory' ||
    lower === 'show my memory' ||
    lower === 'what do you know about me' ||
    lower === 'what do you remember' ||
    lower === 'what do you remember about me' ||
    lower === 'what you remember about me' ||
    isMemorySearchCommand(text) ||
    isMemoryMutationCommand(text) ||
    /^(?:export|download|send me|give me)\s+(?:all\s+)?(?:my\s+)?(?:memory|memories|everything you (?:know|remember)(?: about me)?|my data)\s*[.!]?$/i.test(lower)
  )
}

async function getUserMemories(telegramId: number) {
  const { data } = await supabaseAdmin
    .from('memories')
    .select('id, content, created_at')
    .eq('telegram_id', telegramId)
    .order('created_at', { ascending: false })
    .limit(50)

  return (data || [])
    .filter((m: any) => m.content && !isInternalMemory(m.content))
    .map((m: any) => ({ ...m, content: cleanMemoryContent(m.content) }))
    .filter((m: any) => m.content && !isInternalMemory(m.content))
}

async function getMemoryTwinProfile(telegramId: number) {
  const [{ data: profile }, { data: insights }, { data: consent }] = await Promise.all([
    supabaseAdmin
      .from('user_memory_profile')
      .select('*')
      .eq('telegram_id', telegramId)
      .maybeSingle(),
    supabaseAdmin
      .from('user_insights')
      .select('*')
      .eq('telegram_id', telegramId)
      .eq('status', 'active')
      .order('confidence', { ascending: false })
      .limit(5),
    supabaseAdmin
      .from('user_consent_settings')
      .select('*')
      .eq('telegram_id', telegramId)
      .maybeSingle(),
  ])

  return { profile, insights: insights || [], consent }
}

async function setMemoryEnabled(telegramId: number, enabled: boolean) {
  const { error } = await supabaseAdmin
    .from('user_consent_settings')
    .upsert(
      {
        telegram_id: telegramId,
        memory_enabled: enabled,
        proactive_suggestions_enabled: enabled,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'telegram_id' }
    )

  if (error) {
    console.error('[memory-control] failed to update consent:', error.message)
    return false
  }

  return true
}

function extractForgetQuery(text: string) {
  return (text || '')
    .replace(/^(forget|delete memory|remove memory)(?:\s+|$)/i, '')
    .replace(/^that\s+(?=\S)/i, '')
    .replace(/\babout\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '')
}

function extractSearchQuery(text: string) {
  return (text || '')
    .replace(/^what did i save about\s+/i, '')
    .replace(/^what have i saved about\s+/i, '')
    .replace(/^show my notes about\s+/i, '')
    .replace(/^show notes about\s+/i, '')
    .replace(/^find my note about\s+/i, '')
    .replace(/^find notes about\s+/i, '')
    .replace(/^search my memory for\s+/i, '')
    .replace(/^search memory for\s+/i, '')
    .replace(/^what do you know about\s+/i, '')
    .replace(/\?+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function matchesMemory(content: string, query: string) {
  const c = content.toLowerCase()
  const q = query.toLowerCase().trim()
  if (!q) return false
  if (c.includes(q)) return true
  const tokens = q.split(/\s+/).filter((t) => t.length >= 3)
  return tokens.length > 0 && tokens.every((t) => c.includes(t))
}

function normalizeMemoryItems(items: any[] | null | undefined) {
  const map = new Map<string, { value: string; count: number }>()

  for (const item of items || []) {
    const rawValue = item?.value || item?.name || item?.label
    if (!rawValue) continue

    const value = String(rawValue).trim()
    if (!value || value.toLowerCase() === 'undefined' || value.toLowerCase() === 'null') continue

    const key = value.toLowerCase()
    const old = map.get(key)
    map.set(key, {
      value,
      count: (old?.count || 0) + Number(item?.count || 1),
    })
  }

  return Array.from(map.values()).sort((a, b) => b.count - a.count)
}

function formatTopJsonItems(items: any[] | null | undefined, options?: { hideGeneral?: boolean }, fallback = 'Nothing learned yet') {
  let normalized = normalizeMemoryItems(items)
  if (options?.hideGeneral && normalized.some((item) => item.value.toLowerCase() !== 'general')) {
    normalized = normalized.filter((item) => item.value.toLowerCase() !== 'general')
  }

  if (!normalized.length) return fallback

  return normalized
    .slice(0, 5)
    .map((item) => `${item.value}${item.count ? ` ×${item.count}` : ''}`)
    .join(', ')
}

function buildTwinSummary(profile: any, insights: any[], consent: any) {
  if (!profile && !insights.length) return ''

  const memoryStatus = consent?.memory_enabled === false ? 'Off' : 'On'
  const lines = [
    `\n\n🧬 *AskGogo Memory*`,
    `Status: ${memoryStatus}`,
  ]

  if (profile?.timezone) lines.push(`Timezone: ${profile.timezone}`)
  if (profile?.frequent_contacts?.length) lines.push(`Important people/entities: ${formatTopJsonItems(profile.frequent_contacts)}`)
  if (profile?.frequent_tasks?.length) lines.push(`Common task types: ${formatTopJsonItems(profile.frequent_tasks, { hideGeneral: true })}`)
  if (profile?.common_times?.length) lines.push(`Common reminder times: ${formatTopJsonItems(profile.common_times)}`)

  if (insights.length) {
    lines.push(`Useful patterns:`)
    insights.slice(0, 3).forEach((item: any) => lines.push(`• ${item.insight}`))
  }

  return lines.join('\n')
}

function eventTextFromPayload(event: any) {
  const payload = event?.event_payload || {}
  return String(payload.text || payload.message || payload.entity || '').trim()
}

function formatDate(value: string) {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(value))
  } catch {
    return ''
  }
}

async function buildMemorySearchReply(telegramId: number, text: string) {
  const query = extractSearchQuery(text)
  if (!query) {
    return `Tell me what to search for.\n\nExamples:\n• what did I save about Claude\n• show notes about Dr Gautami\n• search memory for payment`
  }

  const [memories, remindersResult, eventsResult, twin] = await Promise.all([
    getUserMemories(telegramId),
    supabaseAdmin
      .from('reminders')
      .select('message, remind_at, created_at, sent')
      .eq('telegram_id', telegramId)
      .order('created_at', { ascending: false })
      .limit(100),
    supabaseAdmin
      .from('user_behavior_events')
      .select('event_type, event_payload, created_at')
      .eq('telegram_id', telegramId)
      .order('created_at', { ascending: false })
      .limit(100),
    getMemoryTwinProfile(telegramId),
  ])

  // A user can search for credentials or identifiers already in their own notes.
  // Keep owner-bound lexical reads local, but never send secret-shaped query text
  // to the external embedding provider (directly OR through Shared Memory).
  const allowSemanticQuery = !isSecretShapedMemory(query)

  // Phase 1A: semantic pass — find saved notes by meaning, not just keywords.
  // Falls back to keyword-only if embeddings are unavailable or query is secret-shaped.
  let semanticContents: string[] = []
  if (allowSemanticQuery) {
    try {
      const queryEmbedding = await embedText(query)
      const { data: sem } = await supabaseAdmin.rpc('match_memories', {
        p_telegram_id: telegramId,
        p_query: queryEmbedding,
        p_k: 5,
      })
      semanticContents = ((sem || []) as any[])
        .filter((r) => (r.score ?? 0) >= 0.12) // lenient floor; RPC already returns top-k by similarity
        .map((r) => cleanMemoryContent(String(r.content || '')))
        .filter((c) => c && !isInternalMemory(c))
    } catch (err: any) {
      console.error('[memory-search] semantic pass failed, keyword only:', err?.message)
    }
  }

  const keywordContents = memories
    .filter((m: any) => matchesMemory(m.content, query))
    .map((m: any) => m.content)

  const mergedContents: string[] = []
  const seenContent = new Set<string>()
  for (const c of [...semanticContents, ...keywordContents]) {
    const key = (c || '').toLowerCase().trim()
    if (!key || seenContent.has(key)) continue
    seenContent.add(key)
    mergedContents.push(c)
    if (mergedContents.length >= 5) break
  }
  const memoryMatches = mergedContents.map((c: string) => `• ${c}`)

  const reminderMatches = (remindersResult.data || [])
    .filter((r: any) => matchesMemory(String(r.message || ''), query))
    .slice(0, 5)
    .map((r: any) => {
      const when = r.remind_at ? ` — ${formatDate(r.remind_at)}` : ''
      return `• ${r.message}${when}`
    })

  const eventMatches = (eventsResult.data || [])
    .filter((e: any) => matchesMemory(eventTextFromPayload(e), query))
    .slice(0, 5)
    .map((e: any) => {
      const content = eventTextFromPayload(e)
      const type = String(e.event_type || '').replace(/_/g, ' ')
      return `• ${content} (${type})`
    })

  const profile = twin.profile
  const entityMatches = normalizeMemoryItems(profile?.frequent_contacts || [])
    .filter((item) => matchesMemory(item.value, query))
    .slice(0, 5)
    .map((item) => `• ${item.value}${item.count ? ` ×${item.count}` : ''}`)

  const sections: string[] = []

  if (memoryMatches.length) sections.push(`*Saved notes*\n${memoryMatches.join('\n')}`)
  if (entityMatches.length) sections.push(`*Important people/entities*\n${entityMatches.join('\n')}`)
  if (reminderMatches.length) sections.push(`*Reminders*\n${reminderMatches.join('\n')}`)
  if (eventMatches.length) sections.push(`*Recent activity*\n${eventMatches.join('\n')}`)

  const sharedHits = allowSemanticQuery ? await getSharedMemories(telegramId, query, 3) : []
  if (sharedHits.length) {
    sections.push(`📂 *Shared with you*\n${sharedHits.map((s: any) => `• ${s.content} (${s.topic})`).join('\n')}`)
  }

  if (!sections.length) {
    return `I couldn’t find anything about *${query}* yet.\n\nTry saving it like:\nRemember that ${query} is important\n\nOr ask:\n• my memory\n• show notes about Claude`
  }

  return `🔎 *Memory search: ${query}*\n\n${sections.join('\n\n')}\n\nYou can say:\n• my memory\n• forget ${query}`
}

// User-visible forgetting must not scan only the 50 newest rows. Never mistake a
// truncated or failed owner-scoped read for evidence that an old fact is gone.
const FORGET_SCAN_PAGE_SIZE = 200
const FORGET_SCAN_MAX_PAGES = 100

async function personalMemoryRows(telegramId: number, query?: string) {
  const rows: { id: string | number; content: string }[] = []
  for (let page = 0; page < FORGET_SCAN_MAX_PAGES; page++) {
    const from = page * FORGET_SCAN_PAGE_SIZE
    const { data, error } = await supabaseAdmin.from('memories')
      .select('id,content').eq('telegram_id', telegramId)
      .order('id', { ascending: true }).range(from, from + FORGET_SCAN_PAGE_SIZE - 1)
    if (error || !Array.isArray(data)) throw new Error('personal_memory_scan_failed')
    for (const row of data) {
      const content = String(row.content || '')
      const cleaned = cleanMemoryContent(content)
      if (!content || isInternalMemory(content) || !cleaned || isInternalMemory(cleaned)) continue
      if (query && !matchesMemory(cleaned, query)) continue
      rows.push({ id: row.id, content: cleaned })
    }
    if (data.length < FORGET_SCAN_PAGE_SIZE) return rows
  }
  throw new Error('personal_memory_scan_incomplete')
}

// Explicit saved-note lookups use the same owner-bound rows as forget. Earlier
// chat turns and derived records cannot bring a deleted note back into this view.
export async function readSavedPersonalNotes(telegramId: number, query: string) {
  try {
    const notes = (await personalMemoryRows(telegramId, query)).slice(0, 5)
    return notes.length
      ? ['Saved notes', ...notes.map(note => '• ' + note.content)].join('\n')
      : 'I couldn’t find a saved note matching that request.'
  } catch {
    return 'I couldn’t verify your saved notes right now. Try again in a moment.'
  }
}

// Delete only explicitly selected rows for the authenticated owner. Require DB
// confirmation and a second owner-scoped scan before reporting "forgotten".
async function forgetPersonalRows(telegramId: number, query?: string) {
  const rows = await personalMemoryRows(telegramId, query)
  for (let from = 0; from < rows.length; from += FORGET_SCAN_PAGE_SIZE) {
    const ids = rows.slice(from, from + FORGET_SCAN_PAGE_SIZE).map(r => r.id)
    const { data: deleted, error: deleteError } = await supabaseAdmin.from('memories')
      .delete().eq('telegram_id', telegramId).in('id', ids).select('id')
    if (deleteError || !Array.isArray(deleted) || deleted.length !== ids.length)
      throw new Error('personal_memory_delete_unverified')

    // The normal unindexMemory helper deliberately swallows storage errors. A
    // "forget" acknowledgement needs a checked write, not a best-effort one.
    const { error: indexError } = await supabaseAdmin.from('memory_embeddings')
      .update({ deleted_at: new Date().toISOString() })
      .eq('source_table', 'memories').in('source_id', ids.map(String))
    if (indexError) throw new Error('personal_memory_unindex_failed')
    const { data: liveIndexes, error: indexReadError } = await supabaseAdmin.from('memory_embeddings')
      .select('source_id').eq('source_table', 'memories').in('source_id', ids.map(String))
      .is('deleted_at', null).limit(1)
    if (indexReadError || !Array.isArray(liveIndexes) || liveIndexes.length)
      throw new Error('personal_memory_unindex_unverified')
  }
  if ((await personalMemoryRows(telegramId, query)).length)
    throw new Error('personal_memory_delete_incomplete')
  return rows
}

export async function buildMemoryControlReply(telegramId: number, text: string) {
  const lower = (text || '').toLowerCase().trim()
  if (/^search my living knowledge:\s*\S.{0,255}$/i.test(text.trim())) {
    const {personalKnowledgeQuery,readPersonalKnowledge}=await import('@/lib/living-knowledge/personal')
    const query=personalKnowledgeQuery(text)
    return query?readPersonalKnowledge(telegramId,query):'Provide a short search query.'
  }

  if (isMemorySearchCommand(text)) {
    return buildMemorySearchReply(telegramId, text)
  }

  if (/^(?:export|download|send me|give me)\s+(?:all\s+)?(?:my\s+)?(?:memory|memories|everything you (?:know|remember)(?: about me)?|my data)\s*[.!]?$/i.test(lower)) {
    // Export: the file comes from the dashboard (signed in as this owner), never as a WhatsApp attachment.
    const { exportMemory } = await import('@/lib/agent/memory-export')
    const x = await exportMemory(String(telegramId))
    const base = process.env.NEXT_PUBLIC_APP_URL || 'https://app.askgogo.in'
    const parts = Object.entries(x.counts).map(([k, n]) => `${n} ${k.replace('user_', '').replace(/_/g, ' ')}`).join(', ')
    return `🧠 *Your memory export*\n\n${x.facts.length} items${parts ? ` (${parts})` : ''}.\n\nDownload (sign in as you):\n${base}/api/dashboard/memory/export?format=md\n\nJSON with provenance: ${base}/api/dashboard/memory/export\n\nSay "forget <what it says>" to remove one item.`
  }

  if (lower === 'memory off' || lower === 'turn memory off') {
    const ok = await setMemoryEnabled(telegramId, false)
    return ok
      ? `🧠 *Memory turned off*\n\nI’ll stop learning new personal patterns from your messages. Existing saved reminders and notes are not affected.\n\nYou can turn it back on anytime by saying: *memory on*`
      : `I could not turn memory off right now. Please try again.`
  }

  if (lower === 'memory on' || lower === 'turn memory on') {
    const ok = await setMemoryEnabled(telegramId, true)
    return ok
      ? `🧠 *Memory turned on*\n\nAskGogo will learn useful patterns like your common reminder times, frequent task types, and important contacts.\n\nSay *my memory* anytime to review it.`
      : `I could not turn memory on right now. Please try again.`
  }

  if (lower === 'clear my memory' || lower === 'forget everything') {
    try {
      await forgetPersonalRows(telegramId)
      if (typeof supabaseAdmin.rpc === 'function') {
        const { forgetDatedPreferences } = await import('@/lib/agent/dated-preferences')
        await forgetDatedPreferences(telegramId)
      }
      const results = await Promise.all([
        supabaseAdmin.from('user_insights').update({ status: 'deleted' }).eq('telegram_id', telegramId),
        supabaseAdmin.from('user_memory_profile')
          .update({ common_times: [], frequent_contacts: [], frequent_tasks: [], preferences: {}, last_updated: new Date().toISOString() })
          .eq('telegram_id', telegramId),
      ])
      if (results.some(result => result.error)) throw new Error('personal_memory_profile_reset_failed')
      // Same Brain 3.0: the semantic graph forgets too (retracted, not deleted); flag-gated, never blocks the clear.
      try { const sem = await import('@/lib/semantic/repo'); const repo = typeof sem?.semanticRepoFor === 'function' ? await sem.semanticRepoFor({ legacyTelegramId: Number(telegramId) }) : null; if (repo) await repo.forgetEverything() } catch (e: any) { console.error('SEMANTIC_FORGET_FAILED:', String(e?.message || e).slice(0, 120)) }
      return `🧠 *Memory cleared*\n\nI deleted saved personal notes and reset your Memory Twin patterns. Usage/system logs and structured state were not touched.`
    } catch (err: any) {
      console.error('MEMORY_CLEAR_NOT_VERIFIED', err?.message)
      return `I couldn't verify that all your saved personal notes and Memory Twin patterns were cleared. Some may remain. Please try again later.`
    }
  }

  if (lower.startsWith('forget ') || lower.startsWith('delete memory') || lower.startsWith('remove memory')) {
    const query = extractForgetQuery(text)
    // An empty or unparseable target must NEVER become a global forget.
    if (!query || /^(?:it|this|that)$/i.test(query)) return `Tell me which saved memory to forget, e.g. *forget my old address*. I haven't deleted anything.`
    try {
      const matched = await forgetPersonalRows(telegramId, query)
      if (typeof supabaseAdmin.rpc === 'function') {
        const { forgetDatedPreferences } = await import('@/lib/agent/dated-preferences')
        const forgotten = await forgetDatedPreferences(telegramId, query.replace(/^my\s+/i, ''))
        if (forgotten) matched.push({ id: '', content: 'All dated versions of this preference' })
      }
      if (!matched.length) {
        return `I couldn’t find a saved memory matching *${query || 'that'}*.\n\nTry:\n• my memory\n• forget my office address\n• clear my memory`
      }
      // The earlier turns that stated these notes are cleaned too, so no reply path can read them back.
      try { const { scrubStoredTurns } = await import('@/lib/agent/forgotten-turns'); await scrubStoredTurns(supabaseAdmin as any, telegramId, matched.map((m: any) => String(m.content || ''))) } catch (err: any) { console.error('FORGET_TURN_SCRUB_FAILED', err?.message) }
      return (
        `🧠 *Forgotten*\n\n` +
        matched.slice(0, 3).map((m: any) => `• ${m.content}`).join('\n') +
        (matched.length > 3 ? `\n• and ${matched.length - 3} more` : '')
      )
    } catch (err: any) {
      console.error('MEMORY_FORGET_NOT_VERIFIED', err?.message)
      return `I couldn't verify that all matching saved notes were forgotten. Some may remain. Please try again later.`
    }
  }

  const [memories, twin] = await Promise.all([
    getUserMemories(telegramId),
    getMemoryTwinProfile(telegramId),
  ])

  const twinSummary = buildTwinSummary(twin.profile, twin.insights, twin.consent)

  if (!memories.length && !twinSummary) {
    return `🧠 *Memory*\n\nI don’t have any saved personal memories yet.\n\nTry saying:\nRemember that my office is in Indiranagar\nRemember that I prefer morning meetings`
  }

  const savedMemoryBlock = memories.length
    ? `🧠 *Saved memories*\n\n${memories.slice(0, 10).map((m: any, idx: number) => `${idx + 1}. ${m.content}`).join('\n')}`
    : `🧠 *Saved memories*\n\nNo manually saved memories yet.`

  return (
    savedMemoryBlock +
    twinSummary +
    `\n\nYou can say:\n• memory off\n• memory on\n• show notes about Claude\n• clear my memory`
  )
}
