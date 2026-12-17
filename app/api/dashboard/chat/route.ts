import { tryRunWorkspaceDriveContext } from '@/lib/agent/workspace-drive-context'
import { isPlainInfoQuestion, isPersonalDataReadQuestion } from '@/lib/agent/plain-question'
import { tryPriceComparison } from '@/lib/commerce/price-comparison'
import {runCompoundShoppingFriendRequests} from '@/lib/bot/compound-shopping-friend'
import {detectFriendReminder, getPendingFriend, isFriendReminderFollowupCandidate} from '@/lib/bot/handlers/friend-reminders'
import {namesRetailerPriceRead} from '@/lib/commerce/comparison-model'
import {tryRunContentWorkflow} from '@/lib/agent/content-workflow-entry'
import { tryMeetingShareFollowup } from '@/lib/agent/meeting-share-followup'
import { tryCreateGoldRateWatchFromCommand } from '@/lib/agent/gold-watch'
import { tryCreateInboxTriageWatchFromCommand, tryCreateWebWatchFromCommand, tryUpdateWebWatchFromCommand, tryGetWatcherStatusFromCommand, tryRunPriceWatchClarification, tryStopWatcherFromCommand, parsePriceWatchCommand, parseWebWatchCommand } from '@/lib/agent/watch-command'
import { tryTypedTimeRouting } from '@/lib/agent/typed-time-routing'
import { tryFoodComparison } from '@/lib/agent/food-comparison'
import { recordDecisionLearning } from '@/lib/agent/decision-learning'
import { isSameBrainIntrospection, trySameBrainIntrospection } from '@/lib/agent/brain-introspection'
import { memoryEnabledFor } from '@/lib/memory/canary'
import { randomUUID } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { buildReferenceFxReply } from '@/lib/bot/handlers/reference-fx'
import { getSession } from '@/lib/dashboard/session'
import { meterAs } from '@/lib/metering/core'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { routeFeatureIntent } from '@/lib/feature-intents'
import { processIncomingMessage } from '@/lib/bot/process-message'
import { isDecisionRecallQuery } from '@/lib/agent/recall-query'
import { isConnectionCapabilityQuery, tryGetAutonomyStatus } from '@/lib/agent/autonomy-status'
import { parseTaskStatusQuery, tryGetTaskStatus } from '@/lib/agent/task-status'
import { tryGetScheduledList } from '@/lib/agent/scheduled-list'
import { isLinkVaultSaveRequest, isLinkVaultQuery } from '@/lib/services/link-vault'
import { redactSecretShapedText } from '@/lib/bot/memory-redaction'
import { detectDashboardDayIntent, getDashboardDayReply } from '@/lib/dashboard/day-chat'
import { isPublicTravelResearchRequest, isTravelResearchDetailsReply, tryRunTravelResearch, shouldPreferSpecialistTravel } from '@/lib/agent/travel-research'
import { hardenTravelResearchResult } from '@/lib/agent/travel-research-sanitize'
import { tryRunGeneralPlan } from '@/lib/agent/general-planner'
import { tryAccountSiteAnswer } from '@/lib/agent/account-site-gate'
import { otpReply } from '@/lib/agent/provider-booking'
import { isStandaloneWorkspaceMeetingPrep, tryPrepareWorkspaceMeetingPlan } from '@/lib/agent/workspace-meeting-plan'
import { resolveAgentActor } from '@/lib/agent/actor'
import { tryResolvePendingQuestion } from '@/lib/bot/pending-question-resolver'
import { tryFlightBooking } from '@/lib/agent/flight-booking'
import { observeShadowBrainTurn } from '@/lib/agent/shadow-brain'
import { tryUnderstandFirst } from '@/lib/agent/understand-first'
import { tryProductDiscovery } from '@/lib/agent/product-discovery'
import { isGroundedReminderCommand, jevClarificationReply } from '@/lib/agent/jev-router'
import { parseApproxLocation } from '@/lib/dashboard/approx-location'
import { recordShadowRouterOutcome } from '@/lib/agent/shadow-router-outcome'
import { detectReadOnlyScheduleRequest, readTomorrowSchedule } from '@/lib/agent/read-only-schedule'
import { tryRunAppointmentResearch } from '@/lib/agent/appointment-research'
import { tryRunAppointmentFollowup } from '@/lib/agent/appointment-followup'
import { queueRestaurantReservationResearch } from '@/lib/agent/restaurant-reservation'
import { tryRunBrowserCommand, tryRunBrowserMetadataRead } from '@/lib/agent/browser-command'
import { tryRunTrainResearch } from '@/lib/agent/train-research'
import { handleInboxReplyRead, handleOpenLoopQuery, isOpenLoopQuery } from '@/lib/agent/open-loops'
import { tryRunExpiryReminderPlan } from '@/lib/agent/compound-planner'
import { tryCancelRunFromChat } from '@/lib/agent/run-cancel'
import { isTicketRetrievalAsk, buildTicketRetrievalReply } from '@/lib/services/asset-memory'

// Request timing: mark(label) after each awaited step; a step slower than TIMING_THRESHOLD_MS (250)
// logs one TIMING line. Inlined (not imported) so test harnesses with strict dependency maps load it.
function startTrace(surface: string) {
  const threshold = Number((typeof process !== 'undefined' && process.env?.TIMING_THRESHOLD_MS) || 120)
  const started = Date.now(); let last = started
  return { mark(step: string) { const now = Date.now(), ms = now - last; last = now; if (ms >= threshold) console.log('TIMING:', JSON.stringify({ surface, step, ms, total: now - started })) } }
}


export const dynamic = 'force-dynamic'

// Round 6 (#7): redaction can land inside a link's address ("…/[sensitive detail withheld].cms"); such a link is
// broken, so keep its words and drop the address. Inlined so strict route harnesses keep their dependency maps.
function safeReplyText(raw: string): string {
  const text = redactSecretShapedText(raw)
  if (!/detail withheld\]/i.test(text)) return text
  const marker = /\[(?:sensitive |authentication )?detail withheld\]/i
  return text
    .replace(/\[([^\]]*?)\]\(([^)]*)\)/g, (m, label, href) => (!marker.test(href) && !marker.test(label) ? m : marker.test(label) ? '' : label))
    .replace(/(?:https?:\/\/|www\.)\S*?\[(?:sensitive |authentication )?detail withheld\]\S*/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
}

// "What are my reminders?" / "show my reminders for tomorrow": a read of saved reminders, no change asked.
// Inlined on top of isGroundedReminderCommand so route harnesses with strict dependency maps load it unchanged.
function isReminderReadOnlyAsk(text: string): boolean {
  const t = String(text || '').trim()
  return t.length <= 120 && isGroundedReminderCommand(t) && /\breminders?\b/i.test(t)
    && !/\b(?:set|create|add|make|schedule|remind me|cancel|delete|remove|stop|skip|snooze|move|reschedule|change|update|edit)\b/i.test(t)
}

function sameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get('origin')
  if (!origin) return false
  try { return new URL(origin).host === req.nextUrl.host } catch { return false }
}

function cleanHistory(role: string, raw: string): string | null {
  const text = String(raw || '').trim()
  if (!text) return null
  if (/^\[(?:image_media|pending_[a-z_]+\]|completed_skin_check|button:|dashboard link sent)/i.test(text)) return null
  if (role === 'user' && /^\[(?:asset|asset pdf|image|image note|food photo|image ticket|pdf|pdf document|meeting audio|typed meeting notes)\]/i.test(text)) {
    const trailing = text.replace(/^\[[^\]]+\]\s*/i, '').trim()
    return trailing || 'Shared something with Gogo'
  }
  return safeReplyText(text)
}

async function resolveDashboardUser(telegramId: string) {
  // A session owner is a signed Postgres BIGINT, not a JS number or a parseable prefix.
  // Keeping the exact decimal text avoids aliasing adjacent 64-bit owners before this
  // service-role users lookup. Fail closed on malformed/out-of-range session values.
  if (typeof telegramId !== 'string' || telegramId.length > 20 || !/^-?[1-9]\d*$/.test(telegramId)) return null
  const owner = BigInt(telegramId)
  if (owner < BigInt('-9223372036854775808') || owner > BigInt('9223372036854775807')) return null
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('telegram_id, whatsapp_id, name')
    .eq('telegram_id', telegramId)
    .maybeSingle()
  if (error || !data) return null
  // Supabase may return BIGINT columns as strings, or safe numbers on older
  // drivers. Never trust an already-rounded unsafe number or a mismatched row.
  const storedOwner = data.telegram_id
  if ((typeof storedOwner !== 'string' &&
      (typeof storedOwner !== 'number' || !Number.isSafeInteger(storedOwner))) ||
      String(storedOwner) !== telegramId) return null
  return data
}

async function saveConversation(telegramId: number | string, userText: string, assistantText: string) {
  const { error } = await supabaseAdmin.from('conversations').insert([
    { telegram_id: telegramId, role: 'user', content: userText },
    { telegram_id: telegramId, role: 'assistant', content: assistantText },
  ])
  if (error) console.error('DASHBOARD_CHAT_CONVERSATION_SAVE_FAILED:', error.message)
}

export async function GET(req?: NextRequest) {
  const session = await getSession()
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const user = await resolveDashboardUser(session.telegramId)
  if (!user) return NextResponse.json({ error: 'user_not_found' }, { status: 404 })

  // Duet parity step 4: channels. ?thread=<id> shows that channel; no param shows the one ongoing thread (everything
  // not in a channel, WhatsApp included). Before the thread_id migration the plain view still works.
  const search = req?.url ? new URL(req.url).searchParams : null
  const audioId = search?.get('audio')
  if (audioId) {
    const { signSavedVoiceReply } = await import('@/lib/services/voice-reply')
    const signedUrl = await signSavedVoiceReply(String(user.telegram_id), audioId).catch(() => null)
    if (!signedUrl) return NextResponse.json({ error: 'audio_not_found' }, { status: 404 })
    return NextResponse.redirect(signedUrl, { headers: { 'Cache-Control': 'private, no-store' } })
  }
  const threadParam = search?.get('thread') || ''
  let threadId: string | null = null
  if (threadParam) {
    const ctx = await import('@/lib/agent/thread-context').catch(() => null)
    const thread = await ctx?.resolveThreadForUser(String(user.telegram_id), threadParam).catch(() => null)
    if (!thread) return NextResponse.json({ error: 'channel_not_found' }, { status: 404 })
    threadId = thread.id
  }
  const historyQuery = (scoped: boolean) => {
    let q: any = supabaseAdmin
      .from('conversations')
      .select(scoped ? 'role, content, created_at, thread_id' : 'role, content, created_at')
      .eq('telegram_id', user.telegram_id)
      .in('role', ['user', 'assistant'])
    if (scoped && threadId) q = q.eq('thread_id', threadId)
    return q.order('created_at', { ascending: false })
      // Reverse below displays each tied batch as user then assistant.
      .order('role', { ascending: true })
      .limit(threadId || !scoped ? 50 : 120)
  }
  // Main view: rows outside channels (filtered here, so it also works before the thread_id column exists).
  let { data, error } = await historyQuery(true)
  if (error && threadId) return NextResponse.json({ messages: [], name: user.name || 'Gogo', channelsNotReady: true })
  if (error) ({ data, error } = await historyQuery(false))
  if (!error && !threadId) data = (data || []).filter((row: any) => !row?.thread_id).slice(0, 50)

  if (error) return NextResponse.json({ error: 'history_failed' }, { status: 500 })
  const messages = (data || [])
    .reverse()
    .map((row: any) => {
      const raw = String(row.content || '')
      const audio = row.role === 'assistant' ? /\n\n\[gogo-audio:([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\]$/i.exec(raw) : null
      return {
        role: row.role,
        content: cleanHistory(row.role, audio ? raw.slice(0, audio.index) : raw),
        createdAt: row.created_at,
        ...(audio ? { mediaUrl: '/api/dashboard/chat?audio=' + audio[1], mediaType: 'audio/mpeg' } : {}),
      }
    })
    .filter((row: any) => row.content)

  // v2 (9 Nov): today's saved topic brief rides along with the main thread, for the brief card with topic chips.
  let brief: unknown = null
  if (!threadId && (globalThis as any).process?.env?.VERCEL_ENV) {
    try { const w = await import('@/lib/briefing/daily-brief-writer'); brief = typeof w?.readTodaysBrief === 'function' ? await w.readTodaysBrief(String(user.telegram_id)) : null } catch { brief = null }
  }
  // G8 (9 Nov): what Gogo already knows about the person's setup, for the empty-chat card. Main thread only.
  let setup: unknown = null
  if (!threadId && (globalThis as any).process?.env?.VERCEL_ENV) {
    try { const sk = await import('@/lib/dashboard/setup-known'); setup = typeof sk?.loadSetupKnown === 'function' ? await sk.loadSetupKnown(String(user.telegram_id)) : null } catch { setup = null }
  }
  return NextResponse.json({ messages, name: user.name || 'Gogo', brief, setup })
}

async function makeDocWasLastReply(telegramId:number|string){
  // "make slide 3 shorter" edits the deck or sheet only when Gogo's latest message was that Make reply.
  try{
    const {data}=await supabaseAdmin.from('conversations').select('role,content').eq('telegram_id',telegramId).order('created_at',{ascending:false}).limit(3)
    return /^📊 (?:Your (?:deck|sheet) is ready|Updated|Not updated)/.test(String((data||[]).find((r:any)=>r.role==='assistant')?.content||''))
  }catch{return false}
}

async function callPlanWasLastReply(telegramId:number|string){
  // A bare "yes" goes to the call module only when Gogo's latest message is a call plan (21 Oct live: "Yes" fell
  // through to chat, which claimed it was calling). Read here so other "yes" replies never load the module.
  try{
    const {data}=await supabaseAdmin.from('conversations').select('role,content').eq('telegram_id',telegramId).order('created_at',{ascending:false}).limit(3)
    return String((data||[]).find((r:any)=>r.role==='assistant')?.content||'').includes('CALL PLAN')
  }catch{return false}
}

export async function POST(req: NextRequest) {
  return (globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT==='1'
    ?import('@/lib/agent/governed-run-context').then(m=>m.withGovernedForeground(()=>withChatChannel(req)))
    :withChatChannel(req)
}

async function handleChatPost(req: NextRequest) {
  const __trace = startTrace('web')
  if (!sameOrigin(req)) return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  const session = await getSession()
  __trace.mark('session')
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const user = await resolveDashboardUser(session.telegramId)
  __trace.mark('user')
  if (!user) return NextResponse.json({ error: 'user_not_found' }, { status: 404 })
  if (!user.whatsapp_id) return NextResponse.json({ error: 'whatsapp_not_linked' }, { status: 409 })
  meterAs(session.telegramId, 'dashboard')
  if((globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT==='1')await import('@/lib/agent/governed-run-context').then(m=>m.bindGovernedForegroundOwner(session.telegramId))

  const body = await req.json().catch(() => null) as any
  __trace.mark('body')
  let text = String(body?.text || '').trim().slice(0, 2000)
  const originalUserText = text
  if (!text) return NextResponse.json({ error: 'empty_message' }, { status: 400 })

  try {
    const actor = await resolveAgentActor({ telegramId:String(session.telegramId), surface:'web' })
    if (/^(?:show\s+)?8mynd intelligence\b/i.test(text)) {
      const { sameBrainIntelligence } = await import('@/lib/intelligence/store')
      const intelligence = await sameBrainIntelligence(text, actor.legacyTelegramId)
      if (intelligence) return NextResponse.json({ text: safeReplyText(intelligence), handledBy: '8mynd-intelligence', status: 'completed' })
    }
    __trace.mark('actor')
    // Secondary authentication belongs only in the owner's secure takeover.
    const loginCode = text.length <= 24 && /\d{4}/.test(text.replace(/[\s-]/g, '')) ? otpReply(text) : null
    if (loginCode) {
      const {humanAuthTakeoverReply,shouldWithholdAuthenticationCode}=await import('@/lib/agent/browser-auth-notice')
      if(await shouldWithholdAuthenticationCode(user.telegram_id,text)){
        const reply=await humanAuthTakeoverReply(user.telegram_id)
        __trace.mark('reply')
        await saveConversation(user.telegram_id,'[authentication code withheld]',reply)
        return NextResponse.json({text:reply,handledBy:'human-auth-required'})
      }
    }
    // Delivered meeting context precedes model/goal clarification on this surface.
    if (/^\s*(?:please\s+)?(?:move|reschedule|shift|postpone)\s+(?:this|that|it)(?:\s+(?:meeting|call))?\s+(?:to\s+)?(?:tomorrow|tmrw|tmw)\s*(?:at\s+)?\d/i.test(text) &&
        !detectFriendReminder(text) && !(isFriendReminderFollowupCandidate(text) && await getPendingFriend(actor.legacyTelegramId))) {
      let reply: string | null = null
      try {
        const contextual = await import('@/lib/agent/contextual-meeting-reschedule')
        if (contextual.isContextualMeetingMove(text)) reply = await contextual.tryContextualMeetingReschedule({telegramId:actor.legacyTelegramId,phone:String(user.whatsapp_id),text,surface:'web'})
      } catch {reply = 'I couldn’t verify that meeting reminder change. Please check your reminders; I haven’t retried the write.'}
      if (reply) {
        await saveConversation(user.telegram_id,text,reply)
        return NextResponse.json({text:reply,handledBy:'contextual-meeting-reschedule'})
      }
    }
    // Round 6 (#34, #31, #49, #48): "Hi", "help", "What can you do?" and "What's pending?" get the same approved
    // replies as WhatsApp, instantly, before any slow matcher (the dashboard Hi took 25 s and used the old intro).
    // Inlined matchers (same as lib/bot/handlers/whatsapp-direct-premium.ts and lib/bot/pending-summary.ts) and lazy
    // imports only on a match, so strict route harnesses keep their dependency maps.
    {
      const quick = text.toLowerCase().replace(/[’]/g, "'").replace(/[\s!.?,]+$/g, '').trim()
      const isHi = /^(?:hi+|hello|hey|hii|hola|namaste|start|\/start)(?:\s+(?:there|askgogo|gogo))?$|^askgogo$/.test(quick)
      const isHelp = /^(?:please\s+|pls\s+)?(?:\/?help|menu|commands|features|what (?:all )?can (?:you|askgogo|gogo) do(?: for me)?|what do you do|how do (?:i|you) use (?:you|askgogo|this)|show (?:me )?(?:the )?(?:help|menu|features|commands)|what are your features)$/.test(quick)
      if (isHi || isHelp) {
        const welcome: any = await import('@/lib/bot/handlers/welcome').catch(() => null)
        const reply = isHi ? welcome?.buildWelcomeBack?.(user.name) : welcome?.HELP_MENU
        if (typeof reply === 'string' && reply) {
          await saveConversation(user.telegram_id, text, reply)
          return NextResponse.json({ text: reply, handledBy: isHi ? 'welcome-back' : 'help-menu', status: 'completed' })
        }
      }
      const isPending = quick.length <= 60 && /^(?:so\s+|ok\s+|and\s+)?(?:what(?:'s| is| all is| else is)?\s+(?:still\s+)?(?:pending|left|open|outstanding)(?:\s+(?:for me|today|now|on my plate))?|anything\s+(?:still\s+)?(?:pending|left|open|outstanding)(?:\s+(?:for me|today))?|what(?:'s| is)\s+on my plate(?:\s+today)?|what do i (?:still )?(?:need|have) to do(?:\s+today)?|my pending (?:items|tasks|stuff)|pending (?:items|tasks|stuff)|what(?:'s|s| is| are)\s+(?:all\s+)?my\s+(?:pending|open|outstanding)\s+(?:items|tasks|to-?dos|things|stuff)|(?:show|list)\s+(?:me\s+)?(?:all\s+)?my\s+(?:pending\s+|open\s+)?(?:tasks|to-?dos)|show (?:me )?(?:what(?:'s| is) )?pending)$/.test(quick)
      if (isPending) {
        const pendingMod: any = await import('@/lib/bot/pending-summary').catch(() => null)
        const reply = typeof pendingMod?.buildPendingSummary === 'function' ? await pendingMod.buildPendingSummary(String(session.telegramId)).catch(() => null) : null
        if (typeof reply === 'string' && reply) {
          await saveConversation(user.telegram_id, text, reply)
          return NextResponse.json({ text: reply, handledBy: 'pending-summary', status: 'completed' })
        }
      }
    }
    // 21 Nov: "run a self-diagnostic" / "health check" reached goal intake (a list of "check …" became a goal plan) or
    // the general planner (an agent run with steps and todos). It gets a read-only report instead, before either can
    // take it: statuses with evidence, no sends, calls, schedule changes or approvals. Imported only on a likely ask.
    if (text.length <= 400 && /diagnos|health[\s-]?check|self[\s-]?(?:test|check)|system|status\s+check|sanity\s+check|everything\s+(?:working|running|up|healthy)|are\s+you\s+(?:working|up|ok|okay|fine|alright|all\s+right|running|healthy)|(?:askgogo|gogo)\s+(?:working|up|ok|okay|fine|alright|running|healthy|status)|(?:tum|aap|tu|gogo)\s+(?:theek|thik|thick|ok|okay|kaam\s+kar|chal\s+rah)|khud|apne\s+aap|services|yourself|pairing|persistence|watchers|integrations|connected\s+services|approvals|memory|voice/i.test(text)) {
      const diag: any = await import('@/lib/agent/system-diagnostic').then(m => m.trySystemDiagnostic(actor, text), () => null)
      if (diag) {
        await saveConversation(user.telegram_id, text, diag.text)
        return NextResponse.json({text:diag.text,handledBy:diag.handledBy,status:'completed',checks:diag.checks,readOnly:true,mutated:false})
      }
    }
    // "What time is it in New York?" answers instantly (23 Oct live: 37 s through the general brain).
    if (text.length <= 80 && /\btime\b/i.test(text) && /\b(?:in|at)\s+[a-z]/i.test(text)) {
      const wt: any = await import('@/lib/bot/world-time').catch(() => null)
      const reply = typeof wt?.worldTimeReply === 'function' ? wt.worldTimeReply(text) : null
      if (typeof reply === 'string' && reply) {
        await saveConversation(user.telegram_id, text, reply)
        return NextResponse.json({ text: reply, handledBy: 'world-time', status: 'completed' })
      }
    }
    // Invite links on the dashboard too (23 Oct live: "Send me my invite link" / "my invites" only worked on WhatsApp).
    {
      const inv: any = /\binvite|\brefer/i.test(text) ? await import('@/lib/invites/core').catch(() => null) : null
      if (inv && (inv.isInviteLinkCommand(text) || inv.isMyInvitesCommand(text))) {
        let reply = `I couldn't get your invite link just now. Please try again in a minute.`
        try {
          const store: any = await import('@/lib/invites/store')
          const { code, remaining } = await store.getOrCreateInviteCode(Number(user.telegram_id), user.name || null)
          if (inv.isMyInvitesCommand(text)) reply = inv.myInvitesReply({ code, remaining, joined: await store.listJoinedFriends(Number(user.telegram_id)) })
          else { const r = inv.inviteLinkReply({ code, remaining }); reply = r.link ? `${r.text}\n\n${r.link}` : r.text }
        } catch (err: any) { console.error('DASHBOARD_INVITE_FAILED:', err?.message || err) }
        await saveConversation(user.telegram_id, text, reply)
        return NextResponse.json({ text: reply, handledBy: 'invite-links', status: 'completed' })
      }
    }
    // 11 Nov: "forget my travel details" deletes the saved booking details, same as WhatsApp.
    if(/^\s*(?:please\s+)?(?:forget|delete|remove|clear)\s+my\b/i.test(text)){
      const tp=await import('@/lib/agent/traveller-profile'),fbk=await import('@/lib/agent/flight-booking')
      if(tp.FORGET_TRAVEL_DETAILS.test(text.trim())){
        const res=await fbk.forgetBookingDetails(actor).catch(()=>({ok:false,pending:0}))
        const ok=res.ok
        const reply=ok?`Done. I’ve deleted your saved travel details (name, email, mobile and seat), including the copy kept with recent bookings. Next time I’ll check your details with you before booking.${res.pending ? ' A booking still waiting for your approval keeps its details until it finishes or you reject it.' : ''}`:'I couldn’t delete your saved travel details just now. Please send it again in a minute.'
        await saveConversation(user.telegram_id,text,reply)
        return NextResponse.json({text:reply,handledBy:'traveller-profile',status:ok?'completed':'failed'})
      }
    }
    // Connected memory front door, same as WhatsApp (lib/memory/front-door.ts).
    if((globalThis as any).process?.env?.GOGO_MEMORY!=='off'&&((globalThis as any).process?.env?.GOGO_BRAIN_USERS||(globalThis as any).process?.env?.VERCEL_ENV==='production')&&memoryEnabledFor(user.whatsapp_id)){
      const door:any=await import('@/lib/memory/front-door').catch(()=>null)
      const memoryTurn=door?.frontDoorCandidate?.(text)?await door.tryLifeGraphTurn({telegramId:Number(user.telegram_id),whatsappTo:user.whatsapp_id?String(user.whatsapp_id):null,userName:user.name||null,text,surface:'web'}).catch(()=>null):null
      if(memoryTurn){
        await saveConversation(user.telegram_id,text,memoryTurn.text)
        return NextResponse.json({text:memoryTurn.text,handledBy:memoryTurn.handledBy,status:'completed'})
      }
    }
    // Occasion invites, same as WhatsApp (approved canvas screen 4).
    if((globalThis as any).process?.env?.VERCEL_ENV){
      const inv=await import('@/lib/agent/occasion-invite').then(m=>m.INVITE_GATE.test(text)?m.tryOccasionInvite({telegramId:String(user.telegram_id),text,name:user.name}):null,()=>null)
      if(inv){
        const out=(inv.mediaUrl?`${inv.text}\n\nCard: ${inv.mediaUrl}`:inv.text)+(inv.followUp?`\n\n${inv.followUp}`:'')
        await saveConversation(user.telegram_id,text,out)
        return NextResponse.json({text:out,handledBy:'occasion-invite',status:'completed',...(inv.mediaUrl?{imageUrl:inv.mediaUrl}:{})})
      }
    }
    const callCommand=/^\s*(?:(?:do\s+a\s+)?test\s+call|make\s+a\s+test\s+call|call\s+me\s+(?:to|for\s+a)\s+test|(?:please\s+)?(?:call|phone|ring)\s+(?!me\b).{2,80}?\s+(?:and|to)\s+(?:book|reserve)\b|(?:yes[,!]?\s*)?(?:please\s+)?(?:go\s+ahead\s+and\s+)?call(?:\s+them|\s+now)?[.!]?\s*$|redial\b|(?:please\s+)?(?:call|try)\s+(?:them\s+)?again\b)/i.test(text)
      || (/^\s*(?:[a-z,!']+\s+){0,6}(?:call|phone|ring)\s/i.exec(text) !== null && await import('@/lib/agent/voice-call').then(m=>m.isCallRequestFor(String(user.telegram_id),text),()=>false))
    // A business number typed after Gogo's own fresh request is handled before goal intake/the brain.
    // It can only create a call plan; placing a call still requires a separate yes to the exact plan.
    if(/^\+?[\d\s().-]{9,24}$/.test(text)){
      const numberMod:any=await import('@/lib/agent/voice-call').catch(()=>null)
      if(numberMod?.isGeneralCallNumberReply&&await numberMod.isGeneralCallNumberReply(String(user.telegram_id),text)){
        const plan=await numberMod.tryVoiceCall({actor,text,surface:'web'}).catch(()=>null)
        if(plan){
          await saveConversation(user.telegram_id,text,plan.text)
          return NextResponse.json({text:plan.text,handledBy:plan.handledBy,status:'completed'})
        }
      }
    }
    // Goal-to-Done (Addendum 5): a message with several goals becomes one plan of who does what, as on WhatsApp, and
    // the same open plan is continued from either place. Owners in both GOGO_GOAL_INTAKE and GOGO_GOAL_INTAKE_WEB; null means routing continues
    // unchanged. Every goal it starts goes through its own tool's approvals. Results that take longer than the reply
    // are saved to this conversation and shown on Tasks › Overview; nothing is pushed to WhatsApp from here.
    if(!callCommand&&(globalThis as any).process?.env?.VERCEL_ENV&&process.env.GOGO_GOAL_INTAKE&&process.env.GOGO_GOAL_INTAKE_WEB){
      const goalReply=await import('@/lib/agent/goal-intake').then(async m=>{
        if(!m.goalIntakeWebEnabledFor(String(user.telegram_id)))return null
        // A reminder for a friend, or a reply to one being set up, keeps its own flow (as on WhatsApp).
        if(detectFriendReminder(text)||(isFriendReminderFollowupCandidate(text)&&await getPendingFriend(actor.legacyTelegramId)))return null
        // A typed approval or decline belongs to the approval it answers, never to the plan (as on WhatsApp).
        if((await import('@/lib/agent/whatsapp-bridge')).approvalIntent(text))return null
        const {after}=await import('next/server')
        return m.tryGoalIntake(actor,text,{surface:'web',background:work=>after(work),send:async t=>{const {error}=await supabaseAdmin.from('conversations').insert([{telegram_id:user.telegram_id,role:'assistant',content:t}]);if(error)console.error('DASHBOARD_GOAL_RESULT_SAVE_FAILED:',String(error.code||'error').slice(0,20))}})
      }).catch((e:any)=>{console.error('GOAL_INTAKE_ENTRY_FAILED:',String(e?.code||e?.name||'error').slice(0,60));return null})
      if(goalReply){
        await saveConversation(user.telegram_id,text,goalReply)
        return NextResponse.json({text:goalReply,handledBy:'goal-intake',status:'completed',readOnly:false,mutated:true})
      }
    }
    // Meeting prep, same as WhatsApp (Duet benchmark, 6 Nov).
    if((globalThis as any).process?.env?.VERCEL_ENV){
      const prep=(await import('@/lib/agent/meeting-prep-ask').then(m=>m.isMeetingPrepAsk(text)?m.tryMeetingPrep(actor,text):null,()=>null))
        ||(await import('@/lib/agent/trip-plan').then(m=>m.tryTripPlan(actor,'web',text),()=>null))
        ||(await import('@/lib/agent/people').then(m=>m.tryPersonAsk(actor,text),()=>null))
      // Same Brain 3.0: "follow up with X on Y" as a durable, approval-gated procedure (flagged owners only).
      const procedureReply=!prep&&(globalThis as any).process?.env?.VERCEL_ENV?(await import('@/lib/procedures/entry').then(m=>m.tryProcedureAsk(actor,text),()=>null)):null
      if(procedureReply){
        await saveConversation(user.telegram_id,text,procedureReply)
        return NextResponse.json({text:procedureReply,handledBy:'procedure',status:'waiting_approval',readOnly:false,mutated:false})
      }
      // AskGogo Events (Addendum 4): same conversation as on WhatsApp, flagged owners only; null falls through.
      const eventReply=!prep&&!procedureReply&&(process.env.GOGO_EVENTS==='1'||process.env.GOGO_EVENTS_OWNERS)?(await import('@/lib/events/entry').then(m=>m.tryEventAsk(actor,text,'dashboard'),()=>null)):null
      if(eventReply){
        const eventSaid=process.env.GOGO_VOICE?await import('@/lib/agent/voice').then(v=>v.inGogosVoice({owner:String(user.telegram_id),reply:eventReply,kind:'events'}),()=>eventReply):eventReply
        await saveConversation(user.telegram_id,text,eventSaid)
        return NextResponse.json({text:eventSaid,handledBy:'events',status:'completed',readOnly:false,mutated:true})
      }
      if(prep){
        await saveConversation(user.telegram_id,text,prep)
        return NextResponse.json({text:prep,handledBy:'meeting-prep',status:'completed',readOnly:true,mutated:false})
      }
    }
    // Home/office saved once, same as WhatsApp (5 Nov, owner).
    if((globalThis as any).process?.env?.VERCEL_ENV&&/^\s*(?:(?:please\s+)?(?:remember|note|save)\s+(?:that\s+)?)?(?:i\s+(?:live|stay)|we\s+(?:live|stay)|my\s+(?:home|house|office|work)|home|office|work)\b|^\s*[A-Za-z0-9][A-Za-z0-9 .,'-]{1,58}$/i.test(text)){
      const placeTurn=await import('@/lib/agent/places-context').then(m=>m.tryPlaceCommand({telegramId:String(user.telegram_id),text}),()=>null)
      if(placeTurn){
        await saveConversation(user.telegram_id,text,placeTurn)
        return NextResponse.json({text:placeTurn,handledBy:'saved-places',status:'completed'})
      }
    }
    // Food taste before the brain, same as WhatsApp (5 Nov live).
    if((globalThis as any).process?.env?.VERCEL_ENV&&/^\s*(?:(?:please\s+)?(?:remember|note|save|forget|avoid|keep|make|show)\b|i\b|i'm|we\b|we're|my\b|no\b|never\b|what\s+do\s+you\s+(?:know|remember)\s+about\s+my\b)/i.test(text)){
      const taste=await import('@/lib/agent/taste').then(m=>m.tryTasteCommand({telegramId:String(user.telegram_id),text}),()=>null)
      if(taste){
        await saveConversation(user.telegram_id,text,taste)
        return NextResponse.json({text:taste,handledBy:'taste',status:'completed'})
      }
    }
    // Explicit page metadata reads use the existing governed browser route before context-first modeling.
    if(text===originalUserText&&typeof tryRunBrowserMetadataRead==='function'){
      const browser=await tryRunBrowserMetadataRead({actor,surface:'web',text})
      if(browser){
        await saveConversation(user.telegram_id,text,browser.text)
        return NextResponse.json(browser)
      }
    }
    if (text === originalUserText && /^(?:remember|show|forget) (?:my )?dated preference\b/i.test(text)) {
      const { handleDatedPreference } = await import('@/lib/agent/dated-preferences')
      const reply = await handleDatedPreference(session.telegramId, text, 'dashboard', actor.timezone || undefined)
      return NextResponse.json({ text: reply, handledBy: 'dated-preference' }, { headers: { 'Cache-Control': 'no-store' } })
    }
    if (text === originalUserText && /^(?:please\s+)?(?:draft|preview|write)\b.*\btest call (?:plan|script)\b/i.test(text)) {
      const draft = await import('@/lib/agent/voice-call').then(m => m.draftSelfAudioCall(text))
      if (draft) {
        await saveConversation(user.telegram_id,text,draft)
        return NextResponse.json({text:draft,handledBy:'voice-call-draft',status:'completed'})
      }
    }
    if (text === originalUserText && /\b(?:number|count)\s+of\s+(?:exact matches|(?:calendar\s+)?(?:events|meetings))\b/i.test(text)) {
      const {wantsCalendarAggregate,isStandaloneCalendarReadRequest} = await import('@/lib/agent/calendar-read')
      if (wantsCalendarAggregate(text) && isStandaloneCalendarReadRequest(text)) {
        const reply = await readTomorrowSchedule({actor,scope:'calendar',text})
        await saveConversation(user.telegram_id,text,reply.text)
        return NextResponse.json({text:reply.text,handledBy:'read-only-schedule',status:'completed',readOnly:true,mutated:false})
      }
    }
    if (text === originalUserText && /^(?:please\s+)?search\b.*\bgmail\s+for\b.*\bexact subject\b/i.test(text)) {
      const {tryExplicitGmailSearch} = await import('@/lib/agent/same-brain')
      const reply = await tryExplicitGmailSearch(actor,text)
      if (reply) {
        await saveConversation(user.telegram_id,text,reply)
        return NextResponse.json({text:reply,handledBy:'explicit-gmail-search',readOnly:true,mutated:false})
      }
    }
    if (text === originalUserText && /^(?:please\s+|pls\s+|can\s+you\s+|could\s+you\s+)?(?:draft|write|compose|prepare)\b[^\n]*?\b(?:e-?mail|mail)\b/i.test(text)) {
      const gmail = await import('@/lib/agent/gmail-send').catch(() => null)
      if (gmail?.parseGmailComposeCommand?.(text)) {
        const draft = await gmail.tryRunGmailSendCommand({actor,text})
        if (draft?.text) {
          await saveConversation(user.telegram_id,text,draft.text)
          return NextResponse.json(draft)
        }
      }
    }
    // 4 Dec (owner: cart from chat, and no need to say "Swiggy"). Both checks use the person's own words and load
    // their module only when a cheap test passes, so strict route harnesses keep their import maps.
    if (/^\s*(?:(?:add|pick|choose|select|take|order)\s+)?(?:the\s+)?(?:(?:option|number|no\.?|item)\s*)?#?\s*(?:[1-5](?:st|nd|rd|th)?|first|second|third|fourth|fifth)(?:\s+(?:one|option|item))?(?:\s+please)?\s*[.!]?\s*$|^\s*replace(?:\s+(?:it|cart|my cart|the cart))?[.!]?\s*$/i.test(originalUserText)) {
      const foodPick: any = await import('@/lib/commerce/swiggy-food-cart').then((m: any) => typeof m?.tryFoodCartPick === 'function' ? m.tryFoodCartPick({telegramId: actor.legacyTelegramId, text: originalUserText, surface: 'web'}) : null)
        .catch((err: any) => { console.error('SWIGGY_FOOD_CART_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (foodPick?.text) {
        await saveConversation(user.telegram_id,text,foodPick.text)
        return NextResponse.json(foodPick)
      }
    }
    // 6 Dec (owner: one flow for a trip). "Plan a trip to Goa next weekend": live hotels (BOOK n), live fares as a
    // follow-up, things to do and weather in one reply. Nothing is booked here.
    if (/^\s*(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+|can you\s+|could you\s+)?(?:help me\s+)?(?:plan|organi[sz]e|arrange)\s+(?:a\s+|my\s+|our\s+|me\s+a\s+|us\s+a\s+)?(?:short\s+|quick\s+|family\s+|weekend\s+)?(?:trip|getaway|holiday|vacation|break)\s+to\s/i.test(originalUserText)) {
      const tripReply: any = await import('@/lib/agent/trip-planner').then((m: any) => typeof m?.tryPlanTrip === 'function' ? m.tryPlanTrip({actor, surface: 'web', text: originalUserText}) : null)
        .catch((err: any) => { console.error('TRIP_PLAN_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (tripReply?.text) {
        await saveConversation(user.telegram_id,text,tripReply.text)
        return NextResponse.json(tripReply)
      }
    }
    // 6 Dec: "cancel my hotel" shows the cost of cancelling; only CANCEL HOTEL, answering it, cancels.
    if (/^\s*(?:(?:please\s+)?cancel\s+(?:my|the)\s+(?:hotel|stay)\b|cancel\s+hotel\s*[.!]*\s*$)/i.test(originalUserText)) {
      const cancelReply: any = await import('@/lib/agent/hotel-booking').then((m: any) => typeof m?.tryHotelCancel === 'function' ? m.tryHotelCancel({telegramId: actor.legacyTelegramId, text: originalUserText}) : null)
        .catch((err: any) => { console.error('HOTEL_CANCEL_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (cancelReply?.text) {
        await saveConversation(user.telegram_id,text,cancelReply.text)
        return NextResponse.json(cancelReply)
      }
    }
    // 6 Dec (owner: all use cases live). "BOOK 2" after a live hotel list: prebook that offer and send the private
    // payment link. Binds only to the hotel list it answers; otherwise the module returns nothing.
    if (/^\s*book\s+(?:hotel\s+|option\s+|#)?[1-5]\s*[.!]*\s*$/i.test(originalUserText)) {
      const hotelReply: any = await import('@/lib/agent/hotel-booking').then((m: any) => typeof m?.tryHotelBooking === 'function' ? m.tryHotelBooking({telegramId: actor.legacyTelegramId, text: originalUserText, surface: 'web'}) : null)
        .catch((err: any) => { console.error('HOTEL_BOOKING_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (hotelReply?.text) {
        await saveConversation(user.telegram_id,text,hotelReply.text)
        return NextResponse.json(hotelReply)
      }
    }
    // 6 Dec (owner: all use cases live). Event tickets: "book 2 tickets for <event>", then a show number, BOOK TICKETS
    // and PAID, each bound only to the step Gogo just showed; otherwise the module returns nothing.
    if (/^\s*(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+)?(?:(?:can|could)\s+you\s+)?(?:book|buy|get(?:\s+me)?)\s+(?:\d{1,2}|an?|one|two|three|four|five|six|seven|eight|nine|ten)\s+tickets?\s+(?:for|to)\s|^\s*book\s+(?:the\s+)?tickets?\s*[.!]*\s*$|^\s*(?:option\s+|number\s+|#)?\d{1,2}\s*[.!]*\s*$|^\s*(?:paid|i(?:'ve| have)? paid|payment (?:is )?done|done paying|check (?:my |the )?payment)\s*[.!]*\s*$/i.test(originalUserText)) {
      const ticketReply: any = await import('@/lib/commerce/scenes-tickets').then((m: any) => typeof m?.tryEventTickets === 'function' ? m.tryEventTickets({telegramId: actor.legacyTelegramId, text: originalUserText, surface: 'web'}) : null)
        .catch((err: any) => { console.error('EVENT_TICKETS_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (ticketReply?.text) {
        await saveConversation(user.telegram_id,text,ticketReply.text)
        return NextResponse.json(ticketReply)
      }
    }
    // 5 Dec (owner: order from chat with a payment link). "Place my Instamart order" shows the live cart; PLACE ORDER
    // and PAID bind only to the summary or payment message they answer. Typed text only, never voice.
    if (/^\s*(?:place order|paid|i(?:'ve| have)? paid|payment (?:is )?done|done paying|i have made the payment|check (?:my |the )?payment|check\s*out|(?:please\s+)?(?:place|confirm|check\s*out|order|buy)\s+(?:(?:my|the|an?|this)\s+(?:(?:instamart|grocery|groceries|swiggy\s+food|food|swiggy)\s+)?(?:order|cart)(?:\s+(?:on|from|in)\s+instamart)?|it|this|these|them)(?:\s+now)?)\s*[.!]*\s*$/i.test(originalUserText)) {
      const orderReply: any = await import('@/lib/commerce/instamart-order').then((m: any) => typeof m?.tryInstamartOrder === 'function' ? m.tryInstamartOrder({telegramId: actor.legacyTelegramId, text: originalUserText, surface: 'web'}) : null)
        .catch((err: any) => { console.error('INSTAMART_ORDER_FAILED:', String(err?.message || err).slice(0, 160)); return null })
        || await import('@/lib/commerce/food-order').then((m: any) => typeof m?.tryFoodOrder === 'function' ? m.tryFoodOrder({telegramId: actor.legacyTelegramId, text: originalUserText, surface: 'web'}) : null)
        .catch((err: any) => { console.error('FOOD_ORDER_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (orderReply?.text) {
        await saveConversation(user.telegram_id,text,orderReply.text)
        return NextResponse.json(orderReply)
      }
    }
    // 5 Dec (owner: full booking). A time or BOOK TABLE binds only while Gogo's last message was the table times or
    // the booking summary; otherwise the module returns nothing and the message carries on as usual.
    if (/^\s*(?:(?:book|reserve)\s+(?:(?:it|the table|a table)\s+)?(?:(?:for|at)\s+)?)?\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)\s*[.!]*\s*$|^\s*book\s+(?:the\s+)?table\s*[.!]*\s*$/i.test(originalUserText)) {
      const tableReply: any = await import('@/lib/commerce/swiggy-dineout-book').then((m: any) => typeof m?.tryTableBookingReply === 'function' ? m.tryTableBookingReply({telegramId: actor.legacyTelegramId, text: originalUserText, surface: 'web'}) : null)
        .catch((err: any) => { console.error('SWIGGY_TABLE_BOOK_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (tableReply?.text) {
        await saveConversation(user.telegram_id,text,tableReply.text)
        return NextResponse.json(tableReply)
      }
    }
    // 5 Dec production: "What is in my Swiggy cart" was answered by general chat ("I can't see your cart"). Read-only.
    if (/^\s*(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+)?(?:(?:can|could)\s+you\s+)?(?:what|show|view|check|see|read|open)\b[^\n]{0,60}\bcart\b/i.test(originalUserText)) {
      const cartView: any = await import('@/lib/commerce/swiggy-cart-view').then((m: any) => typeof m?.trySwiggyCartView === 'function' ? m.trySwiggyCartView({telegramId: actor.legacyTelegramId, text: originalUserText}) : null)
        .catch((err: any) => { console.error('SWIGGY_CART_VIEW_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (cartView?.text) {
        await saveConversation(user.telegram_id,text,cartView.text)
        return NextResponse.json(cartView)
      }
    }
    if (/^(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+|pls\s+)?(?:(?:can|could|will)\s+you\s+)?(?:please\s+)?(?:order|buy|get|add|find|show\s+(?!(?:me\s+)?(?:my|all|the|our|your)\b)|i\s|i')/i.test(originalUserText) && !/\b(?:swiggy|instamart|dineout|scenes|zomato|zepto|blinkit)\b/i.test(originalUserText)) {
      const chooser: any = await import('@/lib/commerce/provider-choice').catch(() => null)
      const ready = typeof chooser?.defaultProviderReady === 'function' ? await chooser.defaultProviderReady(actor.legacyTelegramId) : false
      const kind = ready && typeof chooser?.classifyCommerceAsk === 'function' ? chooser.classifyCommerceAsk(originalUserText) : null
      const sentence = kind === 'grocery' ? chooser.groceryOrderSentence(originalUserText) : null
      const defaulted: any = kind === 'food'
        ? await import('@/lib/commerce/swiggy-food-chat').then((m: any) => m.trySwiggyFoodChat({telegramId: actor.legacyTelegramId, text: originalUserText, defaultProvider: true, surface: 'web'})).catch((err: any) => { console.error('SWIGGY_FOOD_CHAT_FAILED:', String(err?.message || err).slice(0, 160)); return null })
        : sentence
          ? await import('@/lib/commerce/instamart-chat').then((m: any) => m.tryInstamartChat({telegramId: actor.legacyTelegramId, text: sentence, surface: 'web'})).catch((err: any) => { console.error('INSTAMART_CHAT_FAILED:', String(err?.message || err).slice(0, 160)); return null })
          : null
      if (defaulted?.text) {
        await saveConversation(user.telegram_id,text,defaulted.text)
        return NextResponse.json(defaulted)
      }
    }
    // 4 Dec: tables and events with no provider named, for accounts with Swiggy connected (see provider-choice.ts).
    if (/\btables?\b.{0,80}\b(?:at|in)\s+\S|\b(?:concerts?|gigs?|live\s+music|comedy|stand-?up|part(?:y|ies)|karaoke|open\s+mics?|workshops?|festivals?|events?)\b.{0,60}\b(?:in|near|around)\s+\S/i.test(originalUserText) && !/\b(?:remind|reminder|calendar|meetings?|schedule|invite|rsvp|my|add|create|flight|hotel|train|cab|mail|inbox|connected|accounts?|watch|monitor|saved?)\b/i.test(originalUserText) && !/\b(?:swiggy|instamart|dineout|scenes|zomato|zepto|blinkit)\b/i.test(originalUserText)) {
      const chooser: any = await import('@/lib/commerce/provider-choice').catch(() => null)
      const table = typeof chooser?.tableSentence === 'function' ? chooser.tableSentence(originalUserText) : null
      const scene = !table && typeof chooser?.eventsSentence === 'function' ? chooser.eventsSentence(originalUserText) : null
      const outing: any = (table || scene) && typeof chooser?.defaultProviderReady === 'function' && await chooser.defaultProviderReady(actor.legacyTelegramId)
        ? await (table
          ? import('@/lib/commerce/swiggy-dineout-chat').then((m: any) => m.trySwiggyDineoutChat({telegramId: actor.legacyTelegramId, text: table}))
          : import('@/lib/commerce/swiggy-scenes-chat').then((m: any) => m.trySwiggyScenesChat({telegramId: actor.legacyTelegramId, text: scene}))).catch((err: any) => { console.error('SWIGGY_OUTING_FAILED:', String(err?.message || err).slice(0, 160)); return null })
        : null
      // A table ask that never named Dineout, for a venue Dineout does not list or has no slots for, continues to the
      // venue's own booking page.
      if (outing?.text && !(table && (outing.notFound || outing.noSlots))) {
        await saveConversation(user.telegram_id,text,outing.text)
        return NextResponse.json(outing)
      }
    }
    // 4 Dec production: the brain reworded a Dineout slot ask, so it no longer equalled the person's message, skipped
    // this branch and went to the browser agent. The person's own words decide, and are what the reader is given.
    const dineout = /\bdineout\b/i.test(originalUserText)
      ? await import('@/lib/commerce/swiggy-dineout-chat').then(module => module.trySwiggyDineoutChat({telegramId: actor.legacyTelegramId, text: originalUserText}))
      : /\bscenes\b/i.test(originalUserText)
        ? await import('@/lib/commerce/swiggy-scenes-chat').then(module => module.trySwiggyScenesChat({telegramId: actor.legacyTelegramId, text: originalUserText}))
        : null
    if (dineout) {
      await saveConversation(user.telegram_id,text,dineout.text)
      return NextResponse.json(dineout)
    }
    const instamartLookup = text === originalUserText && /\binstamart\b/i.test(text)
      ? await import('@/lib/commerce/instamart-chat').then(module => module.tryInstamartLookup?.(actor.legacyTelegramId, text)).catch(() => null)
      : null
    if (instamartLookup) {
      await saveConversation(user.telegram_id,text,instamartLookup.text)
      return NextResponse.json(instamartLookup)
    }
    if (text===originalUserText && /^what (?:heading|title) did you find\b/i.test(text)) {
      const recalled = await import('@/lib/agent/browser-result-recall').then(module => module.tryRecallBrowserMetadata(actor.legacyTelegramId, text))
      if (recalled) {
        await saveConversation(user.telegram_id,text,recalled)
        return NextResponse.json({text:recalled,handledBy:'browser-result-recall',readOnly:true,mutated:false})
      }
    }
    const readNamedSwiggyFood = async (request: string, explicitProvider = false) => {
      if (!/\bswiggy\b/i.test(request) || /\b(?:instamart|dineout)\b/i.test(request)) return null
      return import('@/lib/commerce/swiggy-food-chat').then(m => m.trySwiggyFoodChat({ telegramId: actor.legacyTelegramId, text: request, explicitProvider }))
        .catch((err: any) => { console.error('SWIGGY_FOOD_CHAT_FAILED:', String(err?.message || err).slice(0, 160)); return null })
    }
    const checkedFoodText = text === originalUserText ? text : null
    const namedSwiggyFood = checkedFoodText === null ? null : await readNamedSwiggyFood(checkedFoodText, true)
    if (namedSwiggyFood) {
      __trace.mark('swiggy-food')
      await saveConversation(user.telegram_id,text,namedSwiggyFood.text)
      return NextResponse.json(namedSwiggyFood)
    }
    // Context-first brain (lib/agent/brain.ts), same as WhatsApp: context before keyword rules. Canary users only.
    // Cheap env gate first: strict route harnesses (and previews) never load the module.
    if(!callCommand&&(globalThis as any).process?.env?.GOGO_BRAIN!=='off'&&((globalThis as any).process?.env?.GOGO_BRAIN_USERS||(globalThis as any).process?.env?.VERCEL_ENV==='production')){
      const brain:any=await import('@/lib/agent/brain').then(m=>m.runBrain({phone:String(user.whatsapp_id||''),telegramId:Number(user.telegram_id),text,name:user.name||null,timezone:(user as any).timezone||null,userId:String(actor.userId||''),whatsappId:String(user.whatsapp_id||''),surface:'web',directLiteral:text===originalUserText})).catch((err:any)=>{console.error('BRAIN_FAILED:',String(err?.message||err).slice(0,160));return null})
      if(brain?.reply){
        await saveConversation(user.telegram_id,text,brain.reply)
        const isDiagnostic=brain.handledBy==='system-diagnostic'||brain.handledBy==='system-diagnostic-clarify'
        // Only the deterministic diagnostic may publish check evidence; ordinary brain chat stays text-only.
        return NextResponse.json({text:brain.reply,handledBy:isDiagnostic?brain.handledBy:'brain',status:'completed',...(isDiagnostic?{checks:brain.checks||[],readOnly:true,mutated:false}:{})})
      }
      if(brain?.text)text=brain.text
    }
    // "Which emails am I waiting on replies for?" / "what am I waiting on": the follow-up tracker, not chat.
    // Guarded: strict route harnesses supply module maps without these exports.
    const tryPure=(f:()=>boolean)=>{try{return f()}catch{return false}}
    if(tryPure(()=>typeof isOpenLoopQuery==='function'&&typeof handleOpenLoopQuery==='function'&&isOpenLoopQuery(text))){
      const loops=await handleOpenLoopQuery({actor,text}).catch((err:any)=>{console.error('OPEN_LOOP_QUERY_FAILED:',String(err?.message||err).slice(0,160));return null})
      if(loops?.text){
        await saveConversation(user.telegram_id,text,loops.text)
        return NextResponse.json(loops)
      }
    }
    // "Order milk on Swiggy Instamart" via the user's connected Swiggy account: three in-stock options, and a
    // 1/2/3 reply binds only while that list is Gogo's latest reply. Lazy so strict harnesses keep their maps.
    // Cheap pre-filter: only an Instamart mention or a bare 1/2/3-style pick loads the module.
    const instamartChat:any=(/\binstamart\b/i.test(text)||/^\s*(?:(?:add|pick|choose|select|take)\s+)?(?:the\s+)?(?:(?:option|number|no\.?|item)\s*)?#?\s*(?:[123](?:st|nd|rd)?|first|second|third)(?:\s+(?:one|option|item))?(?:\s+please)?\s*[.!]?\s*$/i.test(text))?await import('@/lib/commerce/instamart-chat').catch(()=>null):null
    const instamart=typeof instamartChat?.tryInstamartChat==='function'?await Promise.resolve().then(()=>instamartChat.tryInstamartChat({telegramId:actor.legacyTelegramId,text,surface:'web'})).catch((err:any)=>{console.error('INSTAMART_CHAT_FAILED:',String(err?.message||err).slice(0,160));return null}):null
    __trace.mark('instamart')
    if(instamart){
      await saveConversation(user.telegram_id,text,instamart.text)
      return NextResponse.json(instamart)
    }
    // 22 Nov: Swiggy Food (read-only search and menu, then the Swiggy app). Returns null while Swiggy access is off.
    const swiggyFood = text === checkedFoodText ? null : await readNamedSwiggyFood(text)
    __trace.mark('swiggy-food')
    if(swiggyFood){
      await saveConversation(user.telegram_id,text,swiggyFood.text)
      return NextResponse.json(swiggyFood)
    }
    // Phone calls (Bolna): a call plan needs an explicit "yes call"; "test call me" rings the owner's own phone.
    const voiceMod:any=(/^\s*(?:yes[,!]?\s*)?(?:please\s+)?(?:go\s+ahead\s+and\s+)?(?:call|redial|phone|ring|test\s+call|do\s+a\s+test\s+call|make\s+a\s+test\s+call|place\s+the\s+call|try\s+again)\b|^\s*(?:no|don'?t\s+call|do\s+not\s+call|cancel\s+(?:the\s+)?call)[.!]?\s*$/i.test(text) || callCommand || (/^\s*(?:yes|yeah|yep|yup|ok|okay|sure|go\s+ahead|do\s+it|please\s+do|haan|ha)(?:\s+please)?[.!]*\s*$/i.test(text)&&await callPlanWasLastReply(user.telegram_id)))?await import('@/lib/agent/voice-call').catch(()=>null):null
    const voice=typeof voiceMod?.tryVoiceCall==='function'?await Promise.resolve().then(()=>voiceMod.tryVoiceCall({actor,text,surface:'web'})).catch((err:any)=>{console.error('VOICE_CALL_FAILED:',String(err?.message||err).slice(0,160));return null}):null
    if(voice){
      await saveConversation(user.telegram_id,text,voice.text)
      return NextResponse.json(voice)
    }
    // Make: real slides and sheets ("make a pitch deck for …", "create a budget sheet for …") and edits to the one just made.
    if(/^(?:hey\s+gogo[,!]?\s+)?(?:please\s+)?(?:can you\s+|could you\s+|pls\s+)?(?:make|create|build|prepare|draft|generate|put together|design)\b[\s\S]{0,100}\b(?:deck|slides|presentation|powerpoint|ppt|spreadsheet|sheet|excel|budget|expense tracker|cost breakdown)\b/i.test(text)||text.length<=240&&/^(?:please\s+)?(?:can you\s+)?(?:make|change|set|add|remove|delete|drop|rename|shorten|replace|update|move|swap|increase|reduce|cut|put|use|merge|split|reword|rewrite|fix|turn|convert)\b/i.test(text)&&await makeDocWasLastReply(user.telegram_id)){
      const mk:any=await import('@/lib/make/store').catch(()=>null)
      const out=mk?.handleMakeDoc?await Promise.resolve().then(()=>mk.handleMakeDoc({actor,text})).catch((err:any)=>{console.error('MAKE_DOC_FAILED:',String(err?.message||err).slice(0,160));return null}):null
      if(out?.text){
        await saveConversation(user.telegram_id,text,out.text)
        return NextResponse.json(out)
      }
    }
    // "Plan my day tomorrow": a time-blocked plan around the real calendar and reminders.
    if(text.length<=80&&/^(?:please\s+)?(?:can you\s+)?(?:help me\s+)?(?:plan|schedule|organi[sz]e|block out)\s+(?:out\s+)?(?:my\s+)?(?:day|today|tomorrow|morning|evening)\b/i.test(text)){
      const dp:any=await import('@/lib/agent/day-plan').catch(()=>null)
      const which=dp?.dayPlanRequest?.(text)
      const out=which==='tomorrow'?await Promise.resolve().then(()=>dp.buildDayPlan(actor,which)).catch((err:any)=>{console.error('DAY_PLAN_FAILED:',String(err?.message||err).slice(0,160));return null}):null
      if(typeof out==='string'&&out){
        await saveConversation(user.telegram_id,text,out)
        return NextResponse.json({text:out,handledBy:'day-plan',status:'completed'})
      }
    }
    // Dated stay requests skip this shortcut (mirrors lib/agent/dated-stay.ts, inlined because route harnesses stub imports).
    // Local places ("Suggest 3 South Indian restaurants in Rajajinagar"): Google local results, in the area asked.
    if(text.length<=200&&!(/\b(?:hotels?|stays?|resorts?|homestays?|hostels?)\b/i.test(text)&&/\b\d{1,2}(?:st|nd|rd|th)?\s*(?:to|-|–|until|till)\s*\d{1,2}(?:st|nd|rd|th)?\s+[a-z]{3,9}\b|\b\d{4}-\d{2}-\d{2}\b|\b\d+\s+adults?\b|\bper\s+night\b|\bcheck[\s-]?(?:in|out)\b/i.test(text))&&(/^(?:(?:a|an|the|some|good|best|top|nice|cheap|open|veg|non-veg|\d{1,2})\s+){0,3}\b(restaurants?|caf(?:e|é)s?|coffee (?:shops?|places?)|bars?|pubs?|breweries|brewery|bakery|bakeries|places? to eat|dhabas?|darshinis?|mess(?:es)?|biryani|dosa|pizza|burgers?|ice ?cream|desserts?|sweets? shops?|gyms?|salons?|spas?|parks?|hospitals?|clinics?|pharmac(?:y|ies)|chemists?|hotels?|stays?|co-?working spaces?|malls?|supermarkets?|barbers?|barber ?shops?|dentists?|dental clinics?|doctors?|pediatricians?|dermatologists?|physiotherapists?|plumbers?|electricians?|carpenters?|mechanics?|car service(?: centres?| centers?)?|bike service(?: centres?| centers?)?|tailors?|laundr(?:y|ies)|dry cleaners?|vets?|veterinar(?:y|ians?)(?: clinics?)?|pet shops?|opticians?|florists?|atms?|petrol (?:pumps?|bunks?)|ev chargers?|charging stations?)\b\s*(?:near|nearby|in|around|close to)\b/i.test(text)||text.length<=200&&/^(?:please\s+)?(?:can you\s+|could you\s+)?(?:suggest|recommend|find|show|list|give me|what are|which are|any|best|top|good|nice|where can i)\b/i.test(text)&&/\b(?:restaurants?|caf|bars?\b|pubs?|bakery|bakeries|dhaba|darshini|biryani|dosa|pizza|gyms?|salons?|spas?|hospitals?|clinics?|pharmac|hotels?|malls?|supermarkets?|places? to eat|coffee|brewer|ice ?cream|dessert|barber|dentist|dental|doctor|pediatrician|dermatologist|physio|plumber|electrician|carpenter|mechanic|car service|bike service|tailor|laundr|dry clean|vets?\b|veterinar|pet shop|optician|florist|atms?\b|petrol|ev charg|charging station)/i.test(text)&&(/\b(?:in|near|around|at)\s+[a-z]/i.test(text)||/\b(?:nearby|near\s+by|close\s+by)\b/i.test(text))&&!/\b(?:shows?|showtimes?|movies?|films?|screening|tickets?|seats?|playing)\b/i.test(text))){
      const pl:any=await import('@/lib/agent/places-context').catch(()=>null)
      const out=pl?.answerPlacesWithContext?await Promise.resolve().then(()=>pl.answerPlacesWithContext({text,telegramId:String(user.telegram_id)})).catch(()=>null):null
      if(typeof out==='string'&&out){
        await saveConversation(user.telegram_id,text,out)
        return NextResponse.json({text:out,handledBy:'places-search',status:'completed'})
      }
    }
    // Research asks ("Research the best … with sources"): several searches, page reads, cited answer.
    if(text.length<=600&&(/^(?:please\s+)?(?:do\s+(?:a\s+)?|run\s+(?:a\s+)?)?(?:deep\s+)?research\b/i.test(text)||/\bwith (?:sources|citations|references)\b/i.test(text)&&/\b(?:best|compare|comparison|top|options|vs\.?|versus|review|pros and cons)\b/i.test(text))){
      const dr:any=await import('@/lib/agent/deep-research').catch(()=>null)
      if(dr?.isDeepResearchRequest?.(text)){
        const userSourceScope = dr.researchSourceScopeFromUserText(originalUserText)
        const out=await Promise.resolve().then(()=>dr.runDeepResearch(text, { userSourceScope })).catch((err:any)=>{console.error('DEEP_RESEARCH_FAILED:',String(err?.message||err).slice(0,160));return null})
        if(out?.text){
          await saveConversation(user.telegram_id,text,out.text)
          return NextResponse.json({text:out.text,handledBy:'deep-research',status:'completed'})
        }
      }
    }
    // "Summarise https://…": a public page is fetched and summarised directly, not opened in the secure browser.
    if(/https?:\/\//i.test(text)&&/\b(?:summar|tl;?dr|gist|key points|takeaways)/i.test(text)&&text.length<=600){
      const us:any=await import('@/lib/agent/url-summary').catch(()=>null)
      const req=us?.urlSummaryRequest?.(text)
      const summary=req?await Promise.resolve().then(()=>us.summariseUrl(req)).catch(()=>null):null
      if(typeof summary==='string'&&summary){
        await saveConversation(user.telegram_id,text,summary)
        return NextResponse.json({text:summary,handledBy:'url-summary',status:'completed'})
      }
    }
    // Emails that need you: the attention card, its numbered actions ("not important 2", "draft 1") and learned rules.
    // Lazy and pre-filtered so strict harnesses keep their dependency maps.
    {
      const cmds:any=text.length<=140&&/\b(?:e-?mails?|mails?|inbox|flag(?:ging)?|undo|rule)\b|^\s*(?:not important|important|draft|remind|why|open|ignore|skip)\b[^\n]{0,40}\b[1-9]\b/i.test(text)?await import('@/lib/email/attention-commands').catch(()=>null):null
      if(cmds?.mightBeAttentionCommand?.(text)){
        const store:any=await import('@/lib/email/attention-store').catch(()=>null)
        const res=store?await Promise.resolve().then(()=>store.handleEmailAttentionCommand({actor,text})).catch((err:any)=>{console.error('EMAIL_ATTENTION_FAILED:',String(err?.message||err).slice(0,160));return null}):null
        if(res?.rewrite)text=res.rewrite
        else if(res){
          await saveConversation(user.telegram_id,text,res.text)
          return NextResponse.json(res)
        }
      }
    }
    // A short reply to the question Gogo just asked ("This Saturday 8pm" after "What time should I
    // book Toit for?") resumes that request before any feature matcher reads it as something new.
    // Resolved once per turn here; processIncomingMessage below is told so and skips the same reads.
    const pendingQuestionChecked = true
    const pendingAnswer = await tryResolvePendingQuestion({user:{telegramId:Number(user.telegram_id)},text,surface:'web',actor})
    __trace.mark('pendingAnswer')
    if(pendingAnswer?.rewrite){
      // "24k" right after "22K or 24K gold?": route the full request it completes, exactly as if typed.
      text=pendingAnswer.rewrite
    }else if(pendingAnswer){
      await saveConversation(user.telegram_id,text,pendingAnswer.text)
      return NextResponse.json(pendingAnswer)
    }
    // A live Gmail draft needs a bound approval before model routing can answer this follow-up.
    if (/^send (?:it|this reply)[.!?]*$/i.test(String(body?.text || '').trim()) &&
        /^send (?:it|this reply)[.!?]*$/i.test(text.trim())) {
      const {tryRunGmailSendCommand} = await import('@/lib/agent/gmail-send')
      const approval = await tryRunGmailSendCommand({actor,text:text.trim().replace(/[.!?]+$/, '')})
      if (approval) {
        await saveConversation(user.telegram_id,text,approval.text)
        return NextResponse.json(approval)
      }
    }
    const inboxReplyRead = await handleInboxReplyRead({actor,text})
    __trace.mark('inboxReplyRead')
    if(inboxReplyRead){
      await saveConversation(user.telegram_id,text,inboxReplyRead.text)
      return NextResponse.json(inboxReplyRead)
    }
    // Plain inbox questions (6 Nov live): "emails waiting 3 days for my reply", "subscriptions renewing soon",
    // "free trials I forgot", "unpaid bills" read Gmail instead of the brain saying it has no access.
    const emailAsk=(globalThis as any).process?.env?.VERCEL_ENV?await import('@/lib/agent/email-asks').then(m=>m.tryEmailAsk(actor,text),()=>null):null
    if(emailAsk){
      await saveConversation(user.telegram_id,text,emailAsk.text)
      return NextResponse.json({runId:emailAsk.handledBy,status:'completed',capability:'orchestrator',risk:'low',readOnly:true,mutated:false,...emailAsk})
    }
    // A standalone search of the owner's inbox belongs to Gmail before provider-site and connection routing.
    if (/^(?:please\s+)?(?:search|find)\b/i.test(text) && /\b(?:gmail|inbox|e-?mails?)\b/i.test(text)) {
      const mail = await import('@/lib/agent/same-brain').then(m => m.tryExplicitGmailSearch(actor, text))
      if (mail) {
        await saveConversation(user.telegram_id, text, mail)
        return NextResponse.json({ text: mail, handledBy: 'explicit-gmail-search' })
      }
    }
    // A forwarded payment confirmation, and "yes" to its receipt question (6 Nov live).
    const threaded=(globalThis as any).process?.env?.VERCEL_ENV&&text.length<=160?await import('@/lib/agent/open-thread').then(m=>m.tryThreadReply(actor,text),()=>null):null
    const pay=threaded||((globalThis as any).process?.env?.VERCEL_ENV?await import('@/lib/agent/shared-content').then(async m=>(await m.tryShared(user.telegram_id,text))||(text.length<=24?m.takeSharedFollowUp(actor,text):null),()=>null):null)
    if(pay){
      await saveConversation(user.telegram_id,text,pay)
      return NextResponse.json({runId:'payment-confirmation',status:'completed',capability:'orchestrator',risk:'low',readOnly:true,mutated:false,text:pay,handledBy:'payment-confirmation'})
    }
    // Mail-alert rules (6 Nov, owner): "what do you alert me about?", "stop renewals", "add newsletters".
    const mailRules=(globalThis as any).process?.env?.VERCEL_ENV?await import('@/lib/email/mail-alert-commands').then(m=>m.tryMailAlertCommand(user.telegram_id,text),()=>null):null
    if(mailRules){
      await saveConversation(user.telegram_id,text,mailRules)
      return NextResponse.json({runId:'mail-alert-rules',status:'completed',capability:'orchestrator',risk:'low',readOnly:true,mutated:false,text:mailRules,handledBy:'mail-alert-rules'})
    }
    // "morning brief" / "brief me" (9 Nov): write today's topic brief now and answer with it; the card appears on top of the thread.
    if(/^(?:(?:my|the|today'?s)\s+)?(?:morning\s+)?brief(?:ing)?(?:\s+me)?(?:\s+now)?\s*[.!?]?$|^brief\s+me\s*[.!?]?$/i.test(text.trim())&&(globalThis as any).process?.env?.VERCEL_ENV){
      const live=await import('@/lib/spaces/sources-live').catch(()=>null)
      if(live&&typeof live.spacesEnabledFor==='function'&&live.spacesEnabledFor(String(user.telegram_id))===true){
        const made=await import('@/lib/briefing/daily-brief-writer').then(async w=>{const b=await w.writeDailyBrief(String(user.telegram_id));if(!b)return null;const t=await import('@/lib/briefing/topic-brief');return `☀️ *Your brief*\n${t.formatTopicBrief(b)}\n\nTap a topic above to open it. Saved under Make → Briefs.`},()=>null).catch(()=>null)
        if(made){
          await saveConversation(user.telegram_id,text,made)
          return NextResponse.json({runId:'topic-brief',status:'completed',capability:'orchestrator',risk:'low',readOnly:true,mutated:false,text:made,handledBy:'topic-brief'})
        }
      }
    }
    // "Build me one page I can check every morning" (9 Nov, v2 mock): a living page (Space) from chat, Spaces accounts only.
    const pageAskRaw:any=(globalThis as any).process?.env?.VERCEL_ENV?await import('@/lib/spaces/from-chat').then(m=>typeof m?.parsePageAsk==='function'?m.parsePageAsk(text):null,()=>null):null
    const pageAsk=pageAskRaw&&typeof pageAskRaw==='object'&&typeof pageAskRaw.template==='string'?pageAskRaw as {template:'my_day'|'trip_board';title:string|null}:null
    if(pageAsk){
      const live=await import('@/lib/spaces/sources-live').catch(()=>null)
      if(live&&typeof live.spacesEnabledFor==='function'&&live.spacesEnabledFor(String(user.telegram_id))===true){
        const made=await (async()=>{
          const st=await import('@/lib/spaces/store');const fc=await import('@/lib/spaces/from-chat');const reg=await import('@/lib/agent/skill-registry');const bi=await import('@/lib/agent/skills-builtin')
          bi.ensureBuiltinSkills()
          const scope={kind:'user' as const,telegramId:String(user.telegram_id)}
          const existing=await st.getSpace(supabaseAdmin,scope,pageAsk.template).catch(()=>null)
          if(existing)return fc.pageReply({created:false,title:existing.title,slug:existing.id,refreshMinutes:existing.refreshMinutes})
          let space=await st.createFromTemplate(supabaseAdmin,scope,pageAsk.template,String(user.telegram_id),id=>reg.skillDefinition(id))
          if(pageAsk.title)space=await st.applyEdit(supabaseAdmin,scope,space.id,space.version,{op:'rename',title:pageAsk.title},String(user.telegram_id),id=>reg.skillDefinition(id)).catch(()=>space)
          console.info('SPACE_FROM_CHAT:',JSON.stringify({template:pageAsk.template,named:!!pageAsk.title}))
          return fc.pageReply({created:true,title:space.title,slug:space.id,refreshMinutes:space.refreshMinutes})
        })().catch((e:any)=>{console.error('SPACE_FROM_CHAT_FAILED:',String(e?.message||e).slice(0,160));return null})
        if(made){
          await saveConversation(user.telegram_id,text,made)
          return NextResponse.json({runId:'space-from-chat',status:'completed',capability:'orchestrator',risk:'low',readOnly:true,mutated:true,text:made,handledBy:'space-from-chat'})
        }
      }
    }
    // "export my memory" (8 Nov live): the brain answered with its own summary; the export command answers instead.
    if(/^(?:export|download|send me|give me)\s+(?:all\s+)?(?:my\s+)?(?:memory|memories|everything you (?:know|remember)(?: about me)?|my data)\s*[.!]?$/i.test(text.trim())){
      const exported=await import('@/lib/bot/handlers/memory-control').then(m=>typeof m?.buildMemoryControlReply==='function'?m.buildMemoryControlReply(user.telegram_id as any,text.trim().toLowerCase()):null,()=>null)
      if(exported){
        await saveConversation(user.telegram_id,text,exported)
        return NextResponse.json({runId:'memory-export',status:'completed',capability:'orchestrator',risk:'low',readOnly:true,mutated:false,text:exported,handledBy:'memory-export'})
      }
    }
    // Use the same verified memory writes as WhatsApp, ahead of paid chat routing.
    // A forget receipt contains the removed text, so it must not go back into conversation history.
    if (text === originalUserText && /^(?:forget\s|(?:delete|remove|clear)\s|(?:turn\s+)?memory\s)/i.test(text)) {
      const { isMemoryMutationCommand, buildMemoryControlReply } = await import('@/lib/bot/handlers/memory-control')
      if (isMemoryMutationCommand(text)) {
        const { detectPreferenceForget } = await import('@/lib/bot/handlers/preferences')
        if (!detectPreferenceForget(text)) {
          const owner = Number(session.telegramId)
          if (!Number.isSafeInteger(owner) || String(owner) !== session.telegramId) {
            return NextResponse.json({ error: 'memory_owner_unavailable' }, { status: 422 })
          }
          const reply = await buildMemoryControlReply(owner, text)
          return NextResponse.json({ text: reply, handledBy: 'memory-control' }, { headers: { 'Cache-Control': 'no-store' } })
        }
      }
    }
    if (text === originalUserText && /^(?:what (?:did i save|have i saved)|(?:show|find) (?:my )?notes?|search (?:my )?memory)\b/i.test(text)) {
      const { savedPersonalNotesQuery, readSavedPersonalNotes } = await import('@/lib/bot/handlers/memory-control')
      const query = savedPersonalNotesQuery(text)
      if (query) {
        const owner = Number(session.telegramId)
        if (!Number.isSafeInteger(owner) || String(owner) !== session.telegramId) {
          return NextResponse.json({ error: 'memory_owner_unavailable' }, { status: 422 })
        }
        const reply = await readSavedPersonalNotes(owner, query)
        return NextResponse.json({ text: reply, handledBy: 'saved-notes' }, { headers: { 'Cache-Control': 'no-store' } })
      }
    }
    // "Track my orders" (6 Nov, owner): open orders from the shops' emails in Gmail, read-only.
    const orderList=(globalThis as any).process?.env?.VERCEL_ENV?await import('@/lib/agent/order-tracking').then(m=>m.tryOrderList(actor,text),()=>null):null
    if(orderList){
      await saveConversation(user.telegram_id,text,orderList)
      return NextResponse.json({runId:'order-tracking',status:'completed',capability:'orchestrator',risk:'low',readOnly:true,mutated:false,text:orderList,handledBy:'order-tracking'})
    }
    // "Who promised to send the proposal?" — loaded only for those phrasings.
    if (/\b(?:who\s+(?:promised|said\s+(?:they|he|she)|owes\s+me|was\s+(?:going|supposed)\s+to)|what\s+(?:did|has)\s+\S+(?:\s+\S+)?\s+promise|waiting\s+(?:on|for)\s+from\s+\S)/i.test(text)) {
      const {handleWhoPromisedQuery} = await import('@/lib/agent/commitments-query')
      const promised = await handleWhoPromisedQuery({actor,text}).catch(() => null)
      if (promised) {
        await saveConversation(user.telegram_id,text,promised.text)
        return NextResponse.json(promised)
      }
    }
    // "Find everything about Toastr": one read-only search across chat, documents, notes, Gmail and Drive.
    if (/\b(?:search\s+(?:everything|everywhere|all\s+(?:my\s+)?(?:stuff|things|sources|data))\s+(?:for|about)|(?:find|show)\s+(?:me\s+)?everything\s+(?:about|on|for|related\s+to)|everything\s+(?:i\s+have\s+)?(?:about|on)\s+\S)/i.test(text)) {
      const {handleUniversalSearch} = await import('@/lib/agent/universal-search')
      const found = await handleUniversalSearch({actor,text}).catch(() => null)
      if (found) {
        await saveConversation(user.telegram_id,text,found.text)
        return NextResponse.json(found)
      }
    }
    // Same run cancel as WhatsApp ("cancel that task", "stop the flight booking"). Owner-bound; reminders,
    // calendar, watches, lists, orders and Gmail are refused by the parser and keep their own paths.
    const runCancel = await tryCancelRunFromChat({telegramId:actor.legacyTelegramId},text,{surface:'web'})
    __trace.mark('runCancel')
    if(runCancel){
      await saveConversation(user.telegram_id,text,runCancel.text)
      return NextResponse.json(runCancel)
    }
    // Round 6 (#14): "Cancel the Monday review reminder" took 28 s (understand-first + planner) before the
    // deterministic reminder editor asked which one. A named reminder cancel/skip goes straight there.
    if (/^(?:please\s+)?(?:cancel|delete|remove|skip)\b/i.test(text) && /\breminders?\b/i.test(text)
        && !/\b(?:meeting|event|appointment|calendar|standup|task|watch|order|booking|subscription|friend)\b/i.test(text)) {
      const editor: any = await import('@/lib/bot/handlers/edit-reminder').catch(() => null)
      const lowered = text.toLowerCase().replace(/^please\s+/, '').trim()
      if (typeof editor?.editLatestReminder === 'function' && (editor.isCancelReminderCommand?.(lowered) || editor.isSkipReminderCommand?.(lowered))) {
        const reply = await Promise.resolve().then(() => editor.editLatestReminder(Number(user.telegram_id), text.replace(/^please\s+/i, ''))).catch(() => null)
        if (typeof reply === 'string' && reply) {
          await saveConversation(user.telegram_id, text, reply)
          return NextResponse.json({ text: safeReplyText(reply), handledBy: 'edit-reminder', status: 'completed' })
        }
      }
    }
    // Open product asks ("find me a navy linen shirt under 2000") read Google Shopping, same as WhatsApp.
    const productDiscovery = await tryProductDiscovery({ text })
    if (productDiscovery) {
      await saveConversation(user.telegram_id, text, productDiscovery.text)
      return NextResponse.json(productDiscovery)
    }
    // One event id per turn, shared by the understand-first reading and the shadow router outcome.
    const shadowEventId = `web-${randomUUID()}`
    // Understand-first choke point, same as WhatsApp (docs/architecture/06-understand-first-shadow.md). Safe
    // live set only (after the inbox read and run cancel, which keep first refusal); anything else, a timeout or an error returns null and the routing below is unchanged.
    // R03 (22 Oct live): "How is Same Brain learning from my outcomes?" got a generic understand-first answer on the
    // dashboard; WhatsApp checks the measured learning report first. Same order here.
    const brainFirst = /\bsame brain\b|\bhave you (?:learnt|learned) (?:about|from) me\b/i.test(text) && isSameBrainIntrospection(text)
    const understoodReply = brainFirst ? null : await (async () => tryUnderstandFirst({ actor, surface:'web', text, eventId:shadowEventId, externalUserId:String(user.whatsapp_id), userName:user.name||'Gogo', registryChecked:pendingQuestionChecked }))()
      .catch((err:any) => { console.error('UNDERSTAND_FIRST_DASHBOARD_FAILED:', String(err?.message || err).slice(0,160)); return null })
    __trace.mark('understoodReply')
    if (understoodReply?.text) {
      if (!understoodReply.persisted) await saveConversation(user.telegram_id, text, understoodReply.text)
      // The chat shows mediaUrl as an image; a PDF ticket keeps its "Open original" link in the text instead.
      const pdfMedia = /^application\/pdf/i.test(String(understoodReply.mediaType || ''))
      return NextResponse.json(pdfMedia ? { ...understoodReply, mediaUrl: null, mediaType: null } : understoodReply)
    }
    // 20 Oct live: "Jailer qr code" on the dashboard reached same-brain ("I don't have access to your BookMyShow
    // or PVR account… the show's tonight") because #681's ticket retrieval was wired only into WhatsApp. Same
    // owner-bound path here: the ticket attached to the saved booking (then a saved ticket document), with the
    // image for the chat to show, or one honest line. Booking/buying/cancelling asks are not retrievals.
    if (isTicketRetrievalAsk(text)) {
      const ticket = await buildTicketRetrievalReply(Number(user.telegram_id), text, shadowEventId)
      __trace.mark('ticket')
      if (ticket) {
        // The chat renders mediaUrl as an image; a PDF ticket keeps its "Open original" link in the text.
        const image = Boolean(ticket.mediaUrl && /^image\//i.test(String(ticket.mediaType || '')))
        await saveConversation(user.telegram_id, text, ticket.text)
        return NextResponse.json({ text: ticket.text, mediaUrl: image ? ticket.mediaUrl : null, mediaType: image ? ticket.mediaType : null, handledBy: 'ticket-retrieval', status: 'completed', readOnly: true, mutated: false })
      }
    }
    // Same gold-rate watch as WhatsApp: "alert me if gold rate drops by 10%" is a rule, never a one-off quote.
    const goldWatch=await tryCreateGoldRateWatchFromCommand({actor,surface:'web',text})
    __trace.mark('goldWatch')
    if(goldWatch){
      await saveConversation(user.telegram_id,text,goldWatch.text)
      return NextResponse.json(goldWatch)
    }
    // 29 Oct live: "Tell me when the iPhone 16 128GB drops below ₹65,000 on Croma" became a daily reminder to check
    // by hand, and "find me … and keep looking every day" got one search: a planner path claimed both before the watch
    // handlers. Watches are claimed right after the gold-rule handler, before planners.
    const earlyPrice=tryPure(()=>typeof parsePriceWatchCommand==='function'&&!!parsePriceWatchCommand(text))
    const earlyKeepLooking=/\bkeep\s+(?:looking|searching|checking|hunting)\b/i.test(text)&&tryPure(()=>typeof parseWebWatchCommand==='function'&&!!parseWebWatchCommand(text))
    if(earlyPrice||earlyKeepLooking){
      const early=(earlyPrice?await tryRunPriceWatchClarification({actor,surface:'web',text}):await tryCreateWebWatchFromCommand({actor,surface:'web',text}))
      if(early){
        await saveConversation(user.telegram_id,text,early.text)
        return NextResponse.json(early)
      }
    }
    // Share-price watch (26 Oct): a live exchange-quote rule, never a news or search watch.
    // Loaded only for messages that talk about a share/stock watch, so route harnesses keep their dependency maps.
    const stockWatch=/\b(?:share|shares|stock)\b/i.test(text)&&/\b(?:watch|track|monitor|alert|notify|tell me|let me know|keep an eye)\b/i.test(text)
      ?await (await import('@/lib/agent/stock-watch')).tryCreateStockWatchFromCommand({actor,surface:'web',text}):null
    if(stockWatch){
      await saveConversation(user.telegram_id,text,stockWatch.text)
      return NextResponse.json(stockWatch)
    }
    const contentDraft = await tryRunContentWorkflow(actor, text, `web-${randomUUID()}`)
    __trace.mark('contentDraft')
    if (contentDraft) return NextResponse.json(contentDraft)
    // Match WhatsApp's per-request routing before a whole-message handler can
    // combine different products or swallow a delegated reminder.
    const compoundEventId = `web-${randomUUID()}`
    const compoundReplies = await runCompoundShoppingFriendRequests(text, {
      checkPrice: async stepText => {
        const comparison = await tryPriceComparison({telegramId: actor.legacyTelegramId, text: stepText, surface: 'web'})
        __trace.mark('comparison')
        if (!comparison) throw new Error('compound_price_unhandled')
        await saveConversation(user.telegram_id, stepText, comparison.text)
        return comparison.text
      },
      prepareFriend: async (stepText, index) => {
        const reminder = await processIncomingMessage({channel: 'whatsapp', externalUserId: String(user.whatsapp_id),
          text: stepText, userName: user.name || 'Gogo', messageType: 'text', messageId: `${compoundEventId}:${index}`})
        return redactSecretShapedText(reminder.text)
      },
      readReminders: async (stepText, index) => {
        const reminder = await tryRunExpiryReminderPlan({actor, surface: 'web', text: stepText,
          messageId: `${compoundEventId}:${index}`})
        if (!reminder) throw new Error('compound_reminder_read_unhandled')
        await saveConversation(user.telegram_id, stepText, reminder.text)
        return redactSecretShapedText(reminder.text)
      },
      onError: (error, kind, index) => console.error('DASHBOARD_COMPOUND_STEP_FAILED:',
        {kind, index, error: error instanceof Error ? error.message : String(error)}),
    })
    if (compoundReplies) return NextResponse.json({text: compoundReplies.join('\n\n—\n\n'), handledBy: 'compound-shopping-friend'})
    // Keep the number/time/YES continuation with the same reminder state that
    // the compound request opened, rather than allowing a planner to claim it.
    if (detectFriendReminder(text) || (isFriendReminderFollowupCandidate(text) && await getPendingFriend(Number(user.telegram_id)))) {
      const reminder = await processIncomingMessage({channel: 'whatsapp', externalUserId: String(user.whatsapp_id),
        text, userName: user.name || 'Gogo', messageType: 'text', messageId: compoundEventId, pendingQuestionChecked})
      return NextResponse.json({text: redactSecretShapedText(reminder.text), handledBy: reminder.handledBy || 'same-brain'})
    }
    const watcherStatus=await tryGetWatcherStatusFromCommand({actor,text})
    __trace.mark('watcherStatus')
    if(watcherStatus){
      await saveConversation(user.telegram_id,text,watcherStatus.text)
      return NextResponse.json(watcherStatus)
    }
    // Same watch handling as WhatsApp. A price alert asks its one clarifying question (listed price or after
    // offers) before anything is saved, and "stop watching <name>" stops that watch by name. Both read the
    // sentence themselves and return nothing for anything else, so other messages continue below.
    const priceWatch=await tryRunPriceWatchClarification({actor,surface:'web',text})
    __trace.mark('priceWatch')
    if(priceWatch){
      await saveConversation(user.telegram_id,text,priceWatch.text)
      return NextResponse.json(priceWatch)
    }
    const watcherStop=await tryStopWatcherFromCommand({actor,text})
    __trace.mark('watcherStop')
    if(watcherStop){
      await saveConversation(user.telegram_id,text,watcherStop.text)
      return NextResponse.json(watcherStop)
    }
    // Inbox monitoring must create a real watcher before the generic planner
    // can turn the same request into an ordinary task with no scheduled checks.
    const inboxWatch=await tryCreateInboxTriageWatchFromCommand({actor,text,surface:'web'})
    __trace.mark('inboxWatch')
    if(inboxWatch){
      await saveConversation(user.telegram_id,text,inboxWatch.text)
      return NextResponse.json(inboxWatch)
    }
    const meetingReply=await tryMeetingShareFollowup({actor,text,surface:'web'})
    __trace.mark('meetingReply')
    if(meetingReply){
      await saveConversation(user.telegram_id,text,meetingReply.text)
      return NextResponse.json(meetingReply)
    }
    const foodComparison=(/\bcompar(?:e|ison|isons)\b/i.test(text)||namesRetailerPriceRead(text) ? await tryPriceComparison({telegramId:actor.legacyTelegramId,text,surface:'web'}) : null) || await tryFoodComparison({telegramId:actor.legacyTelegramId,text,surface:'web'})
    if(foodComparison){
      await saveConversation(user.telegram_id,text,foodComparison.text)
      return NextResponse.json(foodComparison)
    }
    // "book the cheapest" after a flight result, and the traveller details that follow (same as WhatsApp).
    const flightBooking=await tryFlightBooking({actor,surface:'web',text})
    __trace.mark('flightBooking')
    if(flightBooking){
      await saveConversation(user.telegram_id,text,flightBooking.text)
      return NextResponse.json(flightBooking)
    }
    const typedReply = await tryTypedTimeRouting({actor,text,surface:'web',messageId:`web-${randomUUID()}`})
    __trace.mark('typedReply')
    if(typedReply){
      await saveConversation(user.telegram_id,text,typedReply.text)
      return NextResponse.json(typedReply)
    }
    // Save an explicit persistent search before a one-shot planner can claim it.
    const webWatch = await tryUpdateWebWatchFromCommand({actor,text}) || await tryCreateWebWatchFromCommand({ actor, surface:'web', text })
    __trace.mark('webWatch')
    if (webWatch) {
      await saveConversation(user.telegram_id, text, webWatch.text)
      return NextResponse.json(webWatch)
    }
    const brainReply = await trySameBrainIntrospection({ actor, text })
    __trace.mark('brainReply')
    if (brainReply) {
      await saveConversation(user.telegram_id, text, brainReply.text)
      return NextResponse.json(brainReply)
    }
    let webObservation:Awaited<ReturnType<typeof observeShadowBrainTurn>>|null=null
    try {
      webObservation = await observeShadowBrainTurn({ actor, surface:'web', text, eventId:shadowEventId })
    } catch (shadowError:any) {
      console.error('SHADOW_BRAIN_DASHBOARD_FAILED:', String(shadowError?.message || shadowError).slice(0,180))
    }

    // Saved-object intent precedes provider words inside the object's caption.
    // A past decision or a link save is not a new booking/browser command.
    if(isConnectionCapabilityQuery(text)||isDecisionRecallQuery(text)||isLinkVaultSaveRequest(text)||isLinkVaultQuery(text)){
      const result=await processIncomingMessage({channel:'whatsapp',externalUserId:String(user.whatsapp_id),text,userName:user.name||'Gogo',messageType:'text',messageId:shadowEventId,semantic:webObservation?.jev,pendingQuestionChecked})
      __trace.mark('result')
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:result.handledBy||'same-brain',actualCapability:'memory'}).catch(()=>{})
      return NextResponse.json(result)
    }
    // Same task-status read as WhatsApp, before the general planner can treat it as a new request.
    // A named ask with no matching task returns null and routing continues.
    // Dots parity: "what's scheduled" lists saved schedules, same as WhatsApp.
    const scheduledList = await tryGetScheduledList({ actor, text })
    if (scheduledList) {
      await saveConversation(user.telegram_id, text, scheduledList.text)
      return NextResponse.json(scheduledList)
    }
    if (parseTaskStatusQuery(text)) {
      const taskStatus = await tryGetTaskStatus({ telegramId: actor.legacyTelegramId }, text) || await tryGetAutonomyStatus({ actor, text })
      __trace.mark('taskStatus')
      if (taskStatus) {
        await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:taskStatus.handledBy,actualCapability:'orchestrator',status:taskStatus.status,runId:taskStatus.runId}).catch(()=>{})
        await saveConversation(user.telegram_id, text, taskStatus.text)
        return NextResponse.json(taskStatus)
      }
    }
    const readOnlySchedule = detectReadOnlyScheduleRequest(text)
    if (readOnlySchedule) {
      const summary = await readTomorrowSchedule({ actor, scope: readOnlySchedule.scope, text })
      __trace.mark('summary')
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:'read-only-schedule',actualCapability:'calendar',status:'completed'}).catch(()=>{})
      await recordDecisionLearning({ actor, text, domain:'calendar', handler:'read-only-schedule', decisionId:shadowEventId, outcome:summary.calendarReadVerified?'verified_success':'unknown', verified:summary.calendarReadVerified }).catch(()=>{})
      await saveConversation(user.telegram_id, text, summary.text)
      return NextResponse.json({ text: summary.text, handledBy: 'read-only-schedule', status:'completed', readOnly:true, mutated:false })
    }

    const referenceFx=await buildReferenceFxReply(text)
    __trace.mark('referenceFx')
    if(referenceFx!==null){
      await saveConversation(user.telegram_id,text,referenceFx)
      return NextResponse.json({text:referenceFx,handledBy:'reference-fx',status:'completed',readOnly:true,mutated:false})
    }
    const dayIntent = detectDashboardDayIntent(text)
    if (dayIntent) {
      const dayReply = await getDashboardDayReply(session.telegramId, dayIntent)
      __trace.mark('dayReply')
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:'dashboard-day'}).catch(()=>{})
      await saveConversation(user.telegram_id, text, dayReply)
      return NextResponse.json({ text: dayReply, handledBy: 'dashboard-day' })
    }

    const driveContext = await tryRunWorkspaceDriveContext({actor,surface:'web',text})
    __trace.mark('driveContext')
    if (driveContext) {
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:driveContext.handledBy,actualCapability:'files',status:driveContext.status,runId:driveContext.runId}).catch(()=>{})
      await saveConversation(user.telegram_id,text,driveContext.text)
      return NextResponse.json(driveContext)
    }

    // Same as WhatsApp: provider research runs in the background and the result is messaged back, so the chat
    // never waits minutes on a provider page (20 Oct live: 191s inline on District 6).
    const restaurantReservation = await queueRestaurantReservationResearch({ actor, text, messageId: shadowEventId })
    __trace.mark('restaurantReservation')
    if (restaurantReservation) {
      const suffix = restaurantReservation.status === 'waiting_approval'
        ? '\n\nOpen Gogo Agent to approve or reject this bounded reservation mission.'
        : ''
      const reply = `${restaurantReservation.text || ''}${suffix}`
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:restaurantReservation.handledBy,actualCapability:'browser',status:restaurantReservation.status,runId:restaurantReservation.runId}).catch(()=>{})
      await saveConversation(user.telegram_id, text, reply)
      return NextResponse.json({ text: reply, handledBy: restaurantReservation.handledBy, runId: restaurantReservation.runId, status: restaurantReservation.status })
    }

    // Same appointment brain as Gogo Agent: preserve discovery context across
    // surfaces and keep final provider confirmation behind the Agent approval UI.
    const appointmentFollowup = await tryRunAppointmentFollowup({ actor, surface:'web', text })
    __trace.mark('appointmentFollowup')
    if (appointmentFollowup) {
      const suffix = appointmentFollowup.status === 'waiting_approval'
        ? '\n\nI paused before the consequential provider action. Open Gogo Agent to approve or reject it.'
        : ''
      const reply = `${appointmentFollowup.text || ''}${suffix}`
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:appointmentFollowup.handledBy,actualCapability:(appointmentFollowup as any).capability||'browser',status:appointmentFollowup.status,runId:appointmentFollowup.runId}).catch(()=>{})
      await saveConversation(user.telegram_id, text, reply)
      return NextResponse.json({ text: reply, handledBy: appointmentFollowup.handledBy, runId: appointmentFollowup.runId, status: appointmentFollowup.status })
    }

    const appointmentResearch = await tryRunAppointmentResearch({ actor, surface:'web', text })
    __trace.mark('appointmentResearch')
    if (appointmentResearch) {
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:appointmentResearch.handledBy,actualCapability:(appointmentResearch as any).capability||'browser',status:appointmentResearch.status,runId:appointmentResearch.runId}).catch(()=>{})
      await saveConversation(user.telegram_id, text, appointmentResearch.text)
      return NextResponse.json({ text: appointmentResearch.text, handledBy: appointmentResearch.handledBy, runId: appointmentResearch.runId, status: appointmentResearch.status })
    }

    // Train research started on Dashboard must remain on the web surface. Giving
    // the specialist first refusal here prevents the WhatsApp compatibility bridge
    // from storing source='whatsapp' and later pushing IRCTC handoff/results there.
    const trainResearch = await tryRunTrainResearch({ actor, surface:'web', text })
    __trace.mark('trainResearch')
    if (trainResearch) {
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:trainResearch.handledBy,actualCapability:(trainResearch as any).capability||'travel',status:trainResearch.status,runId:trainResearch.runId}).catch(()=>{})
      await saveConversation(user.telegram_id, text, trainResearch.text)
      return NextResponse.json({
        text: trainResearch.text,
        handledBy: trainResearch.handledBy,
        runId: trainResearch.runId,
        status: trainResearch.status,
      })
    }

    // First-class provider/browser tasks stay on the dashboard surface. This is
    // especially important for Vault-backed tasks such as "find my saved reels
    // on Instagram": the secure browser must own the request before the generic
    // planner or WhatsApp compatibility bridge can claim it.
    // Before the browser: a question about an unconnected account (Amazon orders) gets the Connect card, not a
    // browser run that hits the site's sign-in page (15 Oct live: amazon.in returned 503 and no card was shown).
    const accountGate = await tryAccountSiteAnswer(actor, text)
    __trace.mark('accountGate')
    if (accountGate) {
      await saveConversation(user.telegram_id, text, accountGate.text)
      return NextResponse.json({ text: accountGate.text, handledBy: accountGate.handledBy, status: accountGate.status })
    }

    const browserTask = await tryRunBrowserCommand({ actor, surface:'web', text })
    __trace.mark('browserTask')
    if (browserTask) {
      // The approval text already says what happens and how to approve (APPROVE / REJECT work here too).
      const suffix = browserTask.status === 'waiting_approval' && !/\bAPPROVE\b/.test(String(browserTask.text || ''))
        ? '\n\nReply APPROVE to go ahead or REJECT to cancel.'
        : ''
      const reply = `${browserTask.text || ''}${suffix}`
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:browserTask.handledBy,actualCapability:(browserTask as any).capability||'browser',status:browserTask.status,runId:browserTask.runId}).catch(()=>{})
      await saveConversation(user.telegram_id, text, reply)
      return NextResponse.json({
        text: reply,
        handledBy: browserTask.handledBy,
        runId: browserTask.runId,
        status: browserTask.status,
      })
    }

    if (isTravelResearchDetailsReply(text)) {
      const resumed = await tryRunTravelResearch({actor,surface:'web',text})
      __trace.mark('resumed')
      if (resumed) {
        await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:resumed.handledBy,actualCapability:'travel',status:resumed.status,runId:resumed.runId||null}).catch(()=>{})
        await saveConversation(user.telegram_id,text,resumed.text)
        return NextResponse.json(resumed)
      }
    }

    // 20 Oct live: "Draft an email to Nithin saying I will be 15 minutes late to the 4pm meeting" went to the
    // meeting-slot finder below. A dictated email is a Gmail draft (shown for review; "send it" stages the same
    // approval as a reply; nothing is sent here). Loaded lazily so route harnesses keep their dependency maps.
    if (/^(?:please\s+|pls\s+|can\s+you\s+|could\s+you\s+)?(?:(?:draft|write|compose|prepare|send)\b[^\n]*?\b(?:e-?mail|mail)\b|(?:e-?mail|mail)\s+\S)/i.test(text)) {
      const gmailSend: any = await import('@/lib/agent/gmail-send').catch(() => null)
      if (gmailSend?.parseGmailComposeCommand?.(text)) {
        const draft = await gmailSend.tryRunGmailSendCommand({ actor, text })
        __trace.mark('gmailCompose')
        if (draft?.text) {
          await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:draft.handledBy||'gmail-send',actualCapability:'email',status:draft.status||null,runId:null}).catch(()=>{})
          await saveConversation(user.telegram_id, text, draft.text)
          return NextResponse.json({ text: draft.text, handledBy: draft.handledBy || 'gmail-send', status: draft.status })
        }
      }
    }

    if (isStandaloneWorkspaceMeetingPrep(text)) {
      const meeting = await tryPrepareWorkspaceMeetingPlan({actor,surface:'web',text})
      __trace.mark('meeting')
      if (meeting) {
        await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:meeting.handledBy,actualCapability:meeting.capability,status:meeting.status,runId:meeting.runId}).catch(()=>{})
        await saveConversation(user.telegram_id,text,meeting.text)
        return NextResponse.json(meeting)
      }
    }

    // High-confidence semantic ambiguity stops before the broad planner can act on the wrong object
    // (same guard WhatsApp has). Jev only asks for the missing detail; it never gets execution authority.
    // Grounded reminder commands ("move it", "what reminders do I have") are never second-guessed.
    const jevClarify = isGroundedReminderCommand(text) ? null : jevClarificationReply(webObservation?.jev,text)
    if (jevClarify) {
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:'jev-clarification-guard',actualCapability:null,status:'paused'}).catch(()=>{})
      await saveConversation(user.telegram_id, text, jevClarify)
      return NextResponse.json({ text: jevClarify, handledBy: 'jev-clarification-guard', status: 'paused' })
    }

    // 26 Oct live: "Find the cheapest one-way flight from Bengaluru to Delhi on 20 November…" went to the general
    // planner (23.6s) and came back as snippet fares with no airline, times or date-specific price. Pure travel
    // research uses the specialist engine first, as WhatsApp and /api/agent/run already do. Route harnesses that
    // stub travel-research without this export simply skip the step.
    if (typeof shouldPreferSpecialistTravel === 'function' && shouldPreferSpecialistTravel(text)) {
      const travel = await tryRunTravelResearch({ actor, surface:'web', text })
      __trace.mark('specialistTravel')
      if (travel) {
        const hardened = await hardenTravelResearchResult(travel, text)
        await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:travel.handledBy,actualCapability:(travel as any).capability||'travel',status:(travel as any).status||null,runId:(travel as any).runId||null}).catch(()=>{})
        await saveConversation(user.telegram_id, text, hardened.text)
        return NextResponse.json({ text: hardened.text, handledBy: hardened.handledBy, status: hardened.status, runId: 'runId' in hardened ? hardened.runId : undefined })
      }
    }

    // Plain information questions skip the general planner (20 Oct: 1–2.4s, then it declined). So does a read-only
    // question about the person's own data ("Any important emails today?", "What are my reminders?" 22.9s live):
    // each goes to its read path, and the planner could only decline it or turn it into a multi-step mission.
    const mission = isPlainInfoQuestion(text) || isPersonalDataReadQuestion(text) || isReminderReadOnlyAsk(text) ? null : await tryRunGeneralPlan({
      actor,
      surface:'web',
      text,
      messageId:`web-${randomUUID()}`,
    })
    __trace.mark('generalPlan')
    if (mission) {
      const suffix = mission.status === 'waiting_approval'
        ? '\n\nI paused at a consequential step. Open Gogo Agent to review and approve or reject it.'
        : ''
      const reply = `${mission.text || ''}${suffix}`
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:mission.handledBy,actualCapability:(mission as any).capability||null,status:mission.status,runId:mission.runId}).catch(()=>{})
      await saveConversation(user.telegram_id, text, reply)
      return NextResponse.json({ text: reply, handledBy: mission.handledBy, runId: mission.runId, status: mission.status })
    }

    if (isPublicTravelResearchRequest(text)) {
      const travel = await tryRunTravelResearch({ actor, surface:'web', text })
      __trace.mark('travel')
      if (travel) {
        const hardened = await hardenTravelResearchResult(travel, text)
        __trace.mark('hardened')
        await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:travel.handledBy,actualCapability:(travel as any).capability||'travel',status:(travel as any).status||null,runId:(travel as any).runId||null}).catch(()=>{})
        await saveConversation(user.telegram_id, text, hardened.text)
        return NextResponse.json({ text: hardened.text, handledBy: hardened.handledBy, status: hardened.status, runId: 'runId' in hardened ? hardened.runId : undefined })
      }
    }

    const featureReply = await routeFeatureIntent(String(user.whatsapp_id), text, {
      telegramId: Number(user.telegram_id),
      caption: text,
      semantic: webObservation?.jev,
      surface: 'web',
    })
    __trace.mark('featureReply')

    if (featureReply) {
      await recordShadowRouterOutcome({telegramId:user.telegram_id,surface:'web',eventId:shadowEventId,actualHandler:'feature-intent'}).catch(()=>{})
      await saveConversation(user.telegram_id, text, featureReply)
      return NextResponse.json({ text: safeReplyText(featureReply), handledBy: 'feature-intent' })
    }

    const result = await processIncomingMessage({
      channel: 'whatsapp',
      externalUserId: String(user.whatsapp_id),
      text,
      userName: user.name || 'Gogo',
      messageType: 'text',
      messageId: shadowEventId,
      memorySource:text===String(body?.text||'').trim().slice(0,2000)?'direct':'derived',memorySurface:'dashboard',
      semantic: webObservation?.jev,
      approxLocation: parseApproxLocation(body?.location),
      pendingQuestionChecked,
    })

    await recordShadowRouterOutcome({
      telegramId:user.telegram_id,
      surface:'web',
      eventId:shadowEventId,
      actualHandler:result.handledBy || 'same-brain',
      actualCapability:(result as any).capability || null,
      status:(result as any).status || null,
      runId:(result as any).runId || null,
    }).catch(()=>{})

    return NextResponse.json({
      text: safeReplyText(result.text),
      mediaUrl: result.audioId ? '/api/dashboard/chat?audio=' + result.audioId : result.mediaUrl || null,
      mediaType: result.mediaType || null,
      handledBy: result.handledBy || 'same-brain',
    })
  } catch (error: any) {
    console.error('DASHBOARD_CHAT_FAILED:', error?.message || error)
    return NextResponse.json({ error: 'chat_failed', message: 'Gogo had trouble with that. Try once more.' }, { status: 500 })
  }
}

// Duet parity step 4: channels. The chat handlers save their own conversation rows; when the message was sent in a
// channel, the rows this request created are tagged with it afterwards (owner-scoped, untagged rows only, created
// during this request). Memory, tasks and approvals stay shared across channels.
async function withChatChannel(req: NextRequest) {
  const startedAt = new Date(Date.now() - 1000).toISOString()
  let threadValue = ''
  try { threadValue = String(((await (req as any).clone?.().json().catch(() => null)) as any)?.threadId || '') } catch {}
  const res = await handleChatPost(req)
  if (threadValue && res.status < 400) {
    try {
      const session = await getSession()
      const ctx = await import('@/lib/agent/thread-context').catch(() => null)
      const thread = session && ctx ? await ctx.resolveThreadForUser(String(session.telegramId), threadValue).catch(() => null) : null
      if (thread && session) {
        const tg = parseInt(String(session.telegramId), 10)
        const { error } = await supabaseAdmin.from('conversations').update({ thread_id: thread.id })
          .eq('telegram_id', tg).is('thread_id', null).gte('created_at', startedAt).in('role', ['user', 'assistant'])
        if (error) console.error('DASHBOARD_CHAT_CHANNEL_TAG_FAILED:', error.message)
        else await supabaseAdmin.from('agent_threads').update({ updated_at: new Date().toISOString() }).eq('id', thread.id).eq('telegram_id', String(session.telegramId))
      }
    } catch (err: any) { console.error('DASHBOARD_CHAT_CHANNEL_FAILED:', String(err?.message || err).slice(0, 160)) }
  }
  return brandSafeResponse(res)
}

// The assistant is Gogo: a reply never names the underlying model or vendor (29 Oct live: "…for Claude first").
async function brandSafeResponse(res: any) {
  try {
    if (!res || typeof res.clone !== 'function') return res
    const body: any = await res.clone().json()
    if (!body || typeof body.text !== 'string') return res
    // Same rule as lib/security/outbound-identifiers brandSafe, inline: route harnesses cannot load extra modules.
    // Quoted text between U+2063 markers is left as written; the markers stay for the chat screen to strip.
    // Approval prompts, double-quoted text and factual mentions of Anthropic are left as written (#1104).
    const rw = ((s:string)=>/\bReply\s+\*?YES\b|\bPlease confirm\b|^\s*Approve\b/im.test(s)||/\bClaude\s+(?:Duet|Cowork|Design|Desktop|Chrome|Max|Pro|Team|Enterprise)\b/.test(s)||(/\b(?:ChatGPT|GPT|OpenAI|Gemini|Perplexity|Copilot|Manus|Muse|Instinct|Wajo|Hermes|Grok|Mistral|Llama|DeepSeek|Dots)\b/i.test(s)&&/\bClaude\b/.test(s))?s:s.split(/("[^"\n]*"|“[^”\n]*”)/).map((q:string,i:number)=>i%2?q:q.replace(/(?<![\w./@-])(?:Anthropic['’]s\s+)?Claude(?:\s+(?:AI|Code|Opus|Sonnet|Haiku|Fable|Mythos)(?:\s+\d+(?:\.\d+)?)?)?(?:['’]s)?(?![\w@/-]|\.(?:ai|com)\b)/g,(m:string)=>/['’]s$/.test(m)?'Gogo’s':'Gogo').replace(/\b(made|built|created|developed|trained|powered)\s+by\s+Anthropic(?![\w@/-]|\.com\b)/gi,'$1 by our AI provider')).join(''))
    const text = String(body.text).split(/(\u2063[\s\S]*?\u2063)/).map((part: string) => part.length > 1 && part.startsWith('\u2063') && part.endsWith('\u2063') ? part : rw(part)).join('')
    const noBoss = text.replace(/,[ \t]*boss(?=[ \t]*(?:[.!?…:]|$))/gim, '').replace(/^([ \t]*(?:got it|okay|ok|sure|done|noted|alright|right|hey|hi|hello))[,]?[ \t]+boss\b/gim, '$1')
    return noBoss === body.text ? res : NextResponse.json({ ...body, text: noBoss }, { status: res.status })
  } catch { return res }
}
