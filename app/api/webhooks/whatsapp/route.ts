import { isSportsVenueRequest } from '@/lib/agent/appointment-research'
import { unsupportedCapability } from '@/lib/bot/unsupported-capabilities'
import { otpReply } from '@/lib/agent/provider-booking'
import { subscriptionReviewText } from '@/lib/agent/general-planner'
import { tryPriceComparison } from '@/lib/commerce/price-comparison'
import {tryRunContentWorkflow} from '@/lib/agent/content-workflow-entry'
import { namesRetailerPriceRead } from '@/lib/commerce/comparison-model'
import {detectFriendReminder, getPendingFriend, isFriendReminderFollowupCandidate} from '@/lib/bot/handlers/friend-reminders'
import {runCompoundShoppingFriendRequests} from '@/lib/bot/compound-shopping-friend'
import { tryMeetingShareFollowup, tryImageMeetingShareFollowup } from '@/lib/agent/meeting-share-followup'
import { parseWebWatchCommand, isWatcherStatusQuery } from '@/lib/agent/watch-command'
import { tryTypedTimeRouting } from '@/lib/agent/typed-time-routing'
import { tryFoodComparison } from '@/lib/agent/food-comparison'
import { completeReminderOccurrence } from '@/lib/bot/handlers/reminder-completion'
import { detectReadOnlyScheduleRequest, readTomorrowSchedule } from '@/lib/agent/read-only-schedule'
import { recordDecisionLearning } from '@/lib/agent/decision-learning'
import { trySameBrainIntrospection } from '@/lib/agent/brain-introspection'
import { memoryEnabledFor } from '@/lib/memory/canary'
import { isConnectionCapabilityQuery } from '@/lib/agent/autonomy-status'
import { NextRequest, NextResponse } from 'next/server'
import { processIncomingMessage } from '@/lib/bot/process-message'
import { isGoldRateAlertPhrasing, isGoldWatchEditCommand } from '@/lib/agent/gold-rate-rule'
import { auditInboundTwilioSignature, parseTwilioSignatureParams } from '@/lib/security/webhook-signature'
import { runWithQaTrace } from '@/lib/qa-trace'
import { sendWhatsAppMessage, sendWhatsAppMediaMessage, sendWhatsAppTyping } from '@/lib/channels/whatsapp'
import { resolveUser } from '@/lib/bot/resolve-user'
import { checkWhatsAppAccess } from '@/lib/access/gate'
import { inviteLinkReply, inviteeWelcomeLine, isInviteLinkCommand, isMyInvitesCommand, myInvitesReply } from '@/lib/invites/core'
import { completeInviteJoin, getOrCreateInviteCode, listJoinedFriends } from '@/lib/invites/store'
import { meterAs } from '@/lib/metering/core'
import { isStopMessage, suppressAllForRecipient } from '@/lib/bot/handlers/reminder-optout'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { addToList } from '@/lib/lists'
import { getDirectWhatsappPremiumReply, isGreeting } from '@/lib/bot/handlers/whatsapp-direct-premium'
import { normalizeVoicePromptForBot } from '@/lib/bot/handlers/voice-normalizer'
import { buildMemoryControlReply, isMemoryControlCommand } from '@/lib/bot/handlers/memory-control'
import { buildNotesReply, isNotesCommand, isMeetingNotesCommand, buildMeetingNotesListReply } from '@/lib/bot/handlers/notes-control'
import { buildPaymentIntentReply, isPaymentIntentCommand } from '@/lib/bot/handlers/payment-intent'
import { buildAdminWhatsAppReply, isAdminCommand, isAdminPhone } from '@/lib/bot/handlers/admin-analytics'
import { isOpsAlertNumber, parseOpsCommand, runOpsCommand } from '@/lib/ops/alerts'
import { buildFirstValueReferralNudge } from '@/lib/bot/handlers/first-value-nudge'
import { getLatestFollowupState } from '@/lib/bot/handlers/followup-state'
import {
  buildSaveLastContextReply,
  isSaveLastContextCommand,
} from '@/lib/bot/handlers/save-last-context'
import {
  buildMeetingNotesReply,
  cleanTypedMeetingNotesText,
  isTypedMeetingNotesCommand,
  shouldTreatAudioAsMeeting,
} from '@/lib/bot/handlers/meeting-notes'
import {
  buildReferralUnlockReply,
  buildReferralWelcomeNote,
  buildShareMyWinReply,
  isReferralCommand,
  isShareMyWinCommand,
  recordReferralJoinFromText,
} from '@/lib/bot/handlers/referral-unlock'
import { checkFeatureLimit, logUsage } from '@/lib/limits'
import { buildTimezoneCommandReply, inferTimezoneFromPhone, isTimezoneCommand } from '@/lib/bot/handlers/user-timezone'
import { routeFeatureIntent } from '@/lib/feature-intents'
import { parseRunCancel } from '@/lib/agent/run-cancel'
import { approvalIntent, tryAnswerOpenFlightQuestion, tryRunWhatsAppApprovalNumber, tryRunWhatsAppAccountSite, tryRunWhatsAppAgent, tryRunWhatsAppAttentionCommand, tryRunWhatsAppJevSpecialist, tryRunWhatsAppTaskStatus } from '@/lib/agent/whatsapp-bridge'
import { parseTaskStatusQuery } from '@/lib/agent/task-status'
import { resolveAgentActor } from '@/lib/agent/actor'
import { tryResolvePendingQuestion } from '@/lib/bot/pending-question-resolver'
import { tryUnderstandFirst, isUnderstandFirstReady } from '@/lib/agent/understand-first'
import { tryProductDiscovery } from '@/lib/agent/product-discovery'
import { mayBeAccountRequest, mentionsExternalAccountCreation, parseAccountProfile, parseExternalAccountRequest, parseLooseAccountProfile, tryRunExternalAccountFlow } from '@/lib/agent/external-account'
import { contextualizeSavedItemReply } from '@/lib/agent/contextual-association'
import { observeShadowBrainTurn, type ShadowBrainObservation } from '@/lib/agent/shadow-brain'
import { jevClarificationReply, promotedJevIntent, recordJevRoutingHint, sameChatReminderCommand } from '@/lib/agent/jev-router'
import { isFollowUpCommand, isFollowUpAnswer } from '@/lib/agent/follow-up-command'
import { autoResolveOpenLoopsFromTurn, captureExplicitOpenLoopFromTurn, captureJevOpenLoopFromTurn, isOpenLoopActionCandidate, isOpenLoopQuery, isOpenLoopResolutionCandidate } from '@/lib/agent/open-loops'
import { recordShadowRouterOutcome } from '@/lib/agent/shadow-router-outcome'
import { isGmailVerificationQuery } from '@/lib/agent/gmail-verification'
import { acquireBrainUserLease, claimInboundEvent, completeInboundEvent, failInboundEvent, releaseBrainUserLease } from '@/lib/agent/brain-runtime-guard'
import { parseConnectedProviderReadCommand, parseConnectedProviderCartAction, isExplicitProviderBrowserRead } from '@/lib/agent/browser-command'
import { isRestaurantReservationRequest, isRestaurantAvailabilityRequest, queueRestaurantReservationResearch } from '@/lib/agent/restaurant-reservation'
import {
  isAudioContentType,
  transcribeTwilioVoiceNote,
} from '@/lib/services/voice-transcription'
import { isMeetingSearchCommand, buildMeetingSearchReply } from '@/lib/services/meeting-search'
import { buildOnboardingMenu, buildOnboardingFollowup, isOnboardingMenuReply } from '@/lib/bot/handlers/onboarding'
import { isNameReply, parseNameReply, relabelTranscript } from '@/lib/services/speaker-profiles'
import { isImageTranslationRequest, translateImage, buildImageTranslationReply, translateText, buildTranslationReply, parseTargetLanguage } from '@/lib/services/translator'
import { buildFollowupReminderMessage } from '@/lib/services/followup-reminder'
import { transcribeMeeting } from '@/lib/services/meeting-transcription'
import {
  compactImageNoteForSaving,
  isImageContentType,
  readAndSummarizeImageNote,
} from '@/lib/services/image-note-reader'
import { isInstagramReelPreview, detectReelUrl, detectInstagramPreviewCard, detectLinkedInPreviewCard } from '@/lib/services/reel-saver'
import { saveMediaMemory, isMediaMemoryCommand, buildMediaMemoryReply, detectPlatformFromText } from '@/lib/services/media-memory'
import { saveLinkVaultItem } from '@/lib/services/link-vault'
import { indexMemory } from '@/lib/services/memory-index'
import { buildThrowbackLine, isThrowbackReply, handleThrowbackReply, getLastAssistantMessage } from '@/lib/bot/handlers/throwback'
import { detectPreferenceForget, forgetPreference } from '@/lib/bot/handlers/preferences'
import { handleBucketCommand } from '@/lib/bot/handlers/shared-memory'
import { parsePdfTicket, parseImageTicket, classifyPdfDocument, isReadOnlyPdfCaption, readAndSummarizePdfDocument, type PdfClass } from '@/lib/services/pdf-reader'
import { redactSecretShapedText } from '@/lib/bot/memory-redaction'
import { persistAndRemindTicket } from '@/lib/services/travel-tickets'
import { saveDocumentNote, saveTicketDocument, deriveNoteTitleFromReader } from '@/lib/services/document-store'
import { tryHandleAssetSave, isAssetRetrievalCommand, buildAssetRetrievalReply, buildAssetFieldReply, isTicketRetrievalAsk, buildTicketRetrievalReply } from '@/lib/services/asset-memory'
import { describeCadence, formatReminderWhen, cleanReminderName } from '@/lib/services/reminder-series'
import { handleNutritionPhoto, isNutritionPhotoCaption, handleNutritionGoalSelection } from '@/lib/bot/handlers/nutrition'
import { shouldTreatMediaAsLinkPreview } from '@/lib/services/whatsapp-preview-routing'
import { downloadTwilioWhatsappInboundMedia } from '@/lib/services/twilio-whatsapp-inbound-egress'

// Detect WhatsApp link preview cards (any website shared as a card)
// These come as: Body = "Site Title | Site Name" + MediaUrl0 = thumbnail
function isLinkPreviewCard(bodyText: string, mediaType: string): boolean {
  if (!bodyText || !bodyText.trim()) return false
  if (!mediaType.includes('image')) return false
  const t = bodyText.trim()
  // Must look like a title, not a personal message
  // Link preview titles: short, contain | or -, title-case, no first-person
  const hasLinkTitlePattern = (
    t.includes(' | ') ||
    t.includes(' - ') ||
    t.includes(': ') ||
    /^[A-Z]/.test(t)
  )
  const looksPersonal = /^(i |hey|hi|hello|can you|please|what|how|when|where|why|remind|add|save|show|my |the |ok|yes|no |sure)/i.test(t)
  const isShortTitle = t.length < 200 && t.split(' ').length < 25
  return hasLinkTitlePattern && !looksPersonal && isShortTitle
}
import {
  buildReceiptSummary,
  extractReceiptGroupName,
  isSplitReceiptCaption,
  scanReceiptFromImage,
} from '@/lib/splitwise/receipt-reader'
import { addScannedReceiptToSplit, handleReceiptItemizeCommand, isReceiptItemizeCommand } from '@/lib/splitwise/receipt-itemizer'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

function normalizeWhatsAppNumber(value: string | null | undefined): string {
  return (value || '').replace(/^whatsapp:/, '').trim()
}

const REMINDER_BUTTON_TITLES: Record<string, string> = { 'done': 'done', 'snooze 10m': 'snooze_10', 'snooze 10 min': 'snooze_10', 'move to 8pm': 'move_8pm', 'move to 8 pm': 'move_8pm' }
/** The reminder Quick-Reply button a tap's title names, or '' (only for a real tap: Twilio sends ButtonText). */
function reminderButtonPayloadFromTitle(title: string): string {
  return REMINDER_BUTTON_TITLES[String(title || '').trim().toLowerCase().replace(/\s+/g, ' ')] || ''
}

function emptyTwiml() {
  return `<?xml version="1.0" encoding="UTF-8"?><Response></Response>`
}

async function saveConversation(telegramId: number, role: 'user' | 'assistant', content: string) {
  await supabaseAdmin.from('conversations').insert({ telegram_id: telegramId, role, content })
}

// Onboarding (approved screen 3, 5 Nov): after the welcome, ask home once (then office). Never blocks the welcome.
async function askHomeOnce(telegramId: number, to: string) {
  const q = await import('@/lib/agent/places-context').then(m => m.startPlaceOnboarding?.(String(telegramId)), () => null).catch(() => null)
  if (!q) return
  await saveConversation(telegramId, 'assistant', q)
  await sendWhatsAppMessage(to, q)
}

async function saveMemory(telegramId: number, content: string) {
  const { data } = await supabaseAdmin
    .from('memories')
    .insert({ telegram_id: telegramId, content })
    .select('id')
    .single()
  if (data?.id) {
    await indexMemory({ telegramId, sourceId: String(data.id), content })
  }
}

function getReplyText(reply: any) {
  return typeof reply === 'string' ? reply : String(reply?.text || '')
}

function recentImageMarker(params: { mediaUrl: string; contentType: string }) {
  return `[image_media] ${JSON.stringify({
    mediaUrl: params.mediaUrl,
    contentType: params.contentType,
    createdAt: new Date().toISOString(),
  })}`
}

async function saveRecentImageContext(params: {
  telegramId: number
  mediaUrl: string
  contentType: string
}) {
  await saveConversation(
    params.telegramId,
    'user',
    recentImageMarker({ mediaUrl: params.mediaUrl, contentType: params.contentType })
  )
}

async function createReminder(params: { telegramId: number; message: string; remindAtIso: string; whatsappTo?: string | null; timezone?: string | null }) {
  const { data: u } = await supabaseAdmin.from('users').select('timezone').eq('telegram_id', params.telegramId).maybeSingle()
  const payload: any = { telegram_id: params.telegramId, chat_id: params.telegramId, message: params.message, remind_at: params.remindAtIso, sent: false, timezone: params.timezone || u?.timezone || 'Asia/Kolkata' }
  if (params.whatsappTo) payload.whatsapp_to = params.whatsappTo
  const { error } = await supabaseAdmin.from('reminders').insert(payload)
  if (error) console.error('MEETING_REMINDER_INSERT_FAILED:', error.message, payload)
}

async function createMeetingActionReminders(params: { telegramId: number; whatsappTo: string | null }) {
  const latest = await getLatestFollowupState(params.telegramId, 'meeting_action_items')
  const items = latest?.payload?.items || []
  if (!items.length) return null

  for (const item of items.slice(0, 5)) {
    if (!item?.message || !item?.remindAtIso) continue
    await createReminder({ telegramId: params.telegramId, message: item.message, remindAtIso: item.remindAtIso, whatsappTo: params.whatsappTo })
  }

  return (
    `OK - Meeting action reminders created\n\n` +
    items.slice(0, 5).map((item: any, index: number) => `${index + 1}. ${item.message}`).join('\n') +
    `\n\nI'll remind you tomorrow through the day.`
  )
}

async function sendWithFirstValueNudge(params: { from: string; telegramId: number; userText: string; reply: string }) {
  const nudge = await buildFirstValueReferralNudge({ telegramId: params.telegramId, userText: params.userText, botReply: params.reply })
  await sendWhatsAppMessage(params.from, `${params.reply}${nudge}`)
}

async function getTextFromIncomingWhatsApp(formData: FormData) {
  // A tap on a list menu may arrive with the chosen item in a list field rather than Body.
  const bodyRaw = String(formData.get('Body') || formData.get('ListTitle') || formData.get('ListId') || '').trim()
  const numMedia = Number(formData.get('NumMedia') || '0')
  if (bodyRaw) return { text: bodyRaw, wasVoice: false, voiceTranscript: null as string | null }
  if (numMedia <= 0) return { text: '', wasVoice: false, voiceTranscript: null as string | null }

  const mediaUrl = String(formData.get('MediaUrl0') || '')
  const contentType = String(formData.get('MediaContentType0') || '')
  if (!mediaUrl || !isAudioContentType(contentType)) return { text: '', wasVoice: false, voiceTranscript: null as string | null }

  const transcript = await transcribeTwilioVoiceNote({ mediaUrl, contentType })
  return { text: transcript, wasVoice: true, voiceTranscript: transcript }
}

function addVoicePrefix(reply: string, transcript: string) {
  const cleanTranscript = transcript.length > 120 ? transcript.slice(0, 117).trim() + '...' : transcript
  return `Voice note heard:\n"${cleanTranscript}"\n\n${reply}`
}

function shouldSendThinkingMedia(text: string) {
  const lower = (text || '').toLowerCase().trim()
  return lower === 'today' || lower === 'morning briefing' || lower === 'today briefing' || lower === 'today summary' || lower.includes('show my unread') || lower.includes('unread emails') || lower.includes('latest emails') || lower.includes('latest mail') || lower.includes('reply to latest') || lower.includes('reply to the latest') || lower.includes('summarize my emails') || lower.includes('summarize my mails') || lower.includes('plan my day') || lower.includes('help me plan')
}

async function sendThinkingIfNeeded(from: string, text: string) {
  if (!shouldSendThinkingMedia(text)) return
  try { await sendWhatsAppMessage(from, 'Working on it...') } catch (error: any) { console.error('WHATSAPP_THINKING_TEXT_FAILED:', { error: error?.message || error }) }
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url)
  const mode = url.searchParams.get('hub.mode')
  const token = url.searchParams.get('hub.verify_token')
  const challenge = url.searchParams.get('hub.challenge')
  if (mode === 'subscribe' && token && token === process.env.WHATSAPP_VERIFY_TOKEN) return new NextResponse(challenge || 'OK', { status: 200 })
  return new NextResponse('Forbidden', { status: 403 })
}

// Messages that could be a food-taste statement, the list or a forget; everything else skips the taste module.
// Home/office statements, or a short reply that could answer the one-time area question.
// Messages that could be part of an occasion invite (a booking confirmation, the occasion, names, send/style).
const INVITE_GATE=/\b(?:reservation|table|booking|confirmed|invite|invitation|birthday|b'?day|anniversary|dinner|occasion|style|design|send|share|not now|skip|later|turning|turns|actually|names?|make it|call it|years?)\b|\b\d{1,3}(?:st|nd|rd|th)\b|^\s*[A-Za-z][A-Za-z .&'-]{1,60},?\s*\d{0,3}(?:st|nd|rd|th)?\s*$/i
const PLACE_GATE=/^\s*(?:(?:please\s+)?(?:remember|note|save)\s+(?:that\s+)?)?(?:i\s+(?:live|stay)|we\s+(?:live|stay)|my\s+(?:home|house|office|work)|home|office|work)\b|^\s*[A-Za-z0-9][A-Za-z0-9 .,'-]{1,58}$/i
const TASTE_GATE=/^\s*(?:(?:please\s+)?(?:remember|note|save|forget|avoid|keep|make|show)\b|i\b|i'm|we\b|we're|my\b|no\b|never\b|what\s+do\s+you\s+(?:know|remember)\s+about\s+my\b)/i

export async function POST(req: NextRequest) {
  // QA: replies to simulated messages (MessageSid SMqa…) are logged as QA_REPLY.
  const qaSid=String((await req.clone().formData().catch(()=>null))?.get('MessageSid')||'')
  return runWithQaTrace(qaSid,()=> (globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT==='1'
    ?import('@/lib/agent/governed-run-context').then(m=>m.withGovernedForeground(()=>handleWhatsAppPost(req)))
    :handleWhatsAppPost(req))
}

async function makeDocWasLastReply(telegramId: number | string) {
  // "make slide 3 shorter" edits the deck or sheet only when Gogo's latest message was that Make reply.
  try {
    const { data } = await supabaseAdmin.from('conversations').select('role,content').eq('telegram_id', telegramId).order('created_at', { ascending: false }).limit(3)
    return /^📊 (?:Your (?:deck|sheet) is ready|Updated|Not updated)/.test(String((data || []).find((r: any) => r.role === 'assistant')?.content || ''))
  } catch { return false }
}

async function callPlanWasLastReply(telegramId: number | string){
  // A bare "yes" goes to the call module only when Gogo's latest message is a call plan (21 Oct live: "Yes" fell
  // through to chat, which claimed it was calling). Read here so other "yes" replies never load the module.
  try{
    const {data}=await supabaseAdmin.from('conversations').select('role,content').eq('telegram_id',telegramId).order('created_at',{ascending:false}).limit(3)
    return String((data||[]).find((r:any)=>r.role==='assistant')?.content||'').includes('CALL PLAN')
  }catch{return false}
}

async function handleWhatsAppPost(req: NextRequest) {
  // Hoisted out of the try so the catch can reach it to send a user-facing error reply.
  // Empty until we've parsed the inbound number; the catch guards on it.
  let from = ''
  let inboundClaim:any=null
  let inboundClaimOwned=false
  let inboundFailed=false
  let brainUserKey=''
  let brainLeaseOwner=''
  try {
    const formData = await req.formData()

    // Reject ambiguous form data before any signature/identity/event processing.
    // Otherwise a last-value signature map can authenticate different values
    // from the first-value FormData.get calls below, even in strict mode.
    const signatureParams = parseTwilioSignatureParams(formData)
    if (!signatureParams) return new NextResponse('Bad Request', { status: 400 })

    // Strict by default in production; explicit opt-out/nonproduction behavior
    // and genuine provider callback compatibility are documented in the helper.
    const signatureAudit = auditInboundTwilioSignature({
      requestUrl: req.url,
      headers: req.headers,
      params: signatureParams,
      route: 'webhooks/whatsapp',
    })
    if (signatureAudit.reject) return new NextResponse('Forbidden', { status: 403 })

    const fromRaw = String(formData.get('From') || '')
    const profileName = String(formData.get('ProfileName') || 'Friend')
    const numMedia = Number(formData.get('NumMedia') || '0')
    const inboundMessageSid = String(formData.get('MessageSid') || formData.get('SmsMessageSid') || '').trim()
    from = normalizeWhatsAppNumber(fromRaw)

    if (inboundMessageSid) {
      inboundClaim = await claimInboundEvent({
        surface:'whatsapp',
        eventKey:inboundMessageSid,
        externalUserId:from || fromRaw,
        leaseSeconds:120,
      })
      inboundClaimOwned = !inboundClaim.duplicate
      if (inboundClaim.duplicate) {
        console.log('WHATSAPP_INBOUND_DUPLICATE:', { messageSid: inboundMessageSid, status: inboundClaim.status })
        // The Meta inbox retries a hand-over that timed out. If the first one is still running, say so, so the inbox
        // waits instead of marking it done and handing over the person's next message while this one is in flight.
        // The request is already signature-checked; the header only changes this answer, for this duplicate.
        if (inboundClaim.status === 'claimed' && req.headers.get('x-gogo-meta-inbox') === '1') return new NextResponse('InFlight', { status: 503 })
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // Runtime logs never carry message text, sender number, profile name, media
    // URLs or arbitrary form values: only shape (length, counts, keys, type) and
    // the MessageSid for operational tracing. A one-time code is marked as such.
    const loggedBody = otpReply(String(formData.get('Body') || '')) ? '[code withheld]' : `[${String(formData.get('Body') || '').length} chars withheld]`
    console.log('RAW_TWILIO:', { MessageSid: String(formData.get('MessageSid') || ''), NumMedia: String(formData.get('NumMedia') || ''), MediaContentType0: String(formData.get('MediaContentType0') || ''), Body: loggedBody, keys: [...formData.keys()].join(',') })
    console.log('WhatsApp inbound:', { fromTail: from ? `***${String(from).slice(-4)}` : '', hasProfileName: Boolean(profileName), numMedia, messageSid: inboundMessageSid, body: loggedBody, mediaType: String(formData.get('MediaContentType0') || ''), allKeys: [...formData.keys()].join(',') })
    if (!from) return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })

    // ── Consent gate: STOP / UNSUBSCRIBE ────────────────────────────────────────
    // Must run BEFORE resolveUser so an opt-out never creates a users row, never
    // triggers the onboarding menu, and never reaches the LLM. A friend-reminder
    // recipient who never opted in must be able to opt out without being onboarded.
    // suppressAllForRecipient records one reminder_optout row per (owner, recipient)
    // pair. We confirm politely even when the number is in no friend_contacts (n=0)
    // or the suppression write errors — the user asked to stop; don't 500 in their face.
    if (isStopMessage(String(formData.get('Body') || ''))) {
      try {
        const pairs = await suppressAllForRecipient(from)
        console.log('OPTOUT_STOP:', { from, pairsSuppressed: pairs })
      } catch (e: any) {
        console.error('OPTOUT_STOP_SUPPRESS_FAILED:', from, e?.message || e)
      }
      await sendWhatsAppMessage(from, `You won't get any more reminders from AskGogo users. Reply START if you change your mind.`)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // ── Access gate: new numbers wait on the waitlist until an admin approves them ──
    const access = await checkWhatsAppAccess(from, profileName, String(formData.get('Body') || ''))
    if (!access.allow) {
      console.log('ACCESS_GATE_HELD:', { from, reason: access.reason })
      if (access.reply) await sendWhatsAppMessage(from, access.reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    if (inboundMessageSid) sendWhatsAppTyping(inboundMessageSid).catch((error: any) => console.error('WHATSAPP_TYPING_BACKGROUND_FAILED:', error?.message || error))

    const resolvedUser = await resolveUser({ channel: 'whatsapp', externalUserId: from, userName: profileName })
    meterAs(resolvedUser.telegramId, 'whatsapp')
    if((globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT==='1')await import('@/lib/agent/governed-run-context').then(m=>m.bindGovernedForegroundOwner(resolvedUser.telegramId))

    brainUserKey = `user:${resolvedUser.telegramId}`
    // Several photos forwarded together arrive as separate webhooks while the first is still
    // being read. Rejecting them (503) let Twilio's quick retries run out and the photo was lost,
    // so wait for the user's turn instead, in arrival order.
    let brainLease = await acquireBrainUserLease(brainUserKey, 90)
    // 29 Oct live: eight forwards in a row (one PDF being read) dropped a text forward after 45 s. Text is quick to
    // handle, so a text message waits up to 70 s; a file still waits 45 s (maxDuration is 120 s).
    const leaseWaitMs = numMedia > 0 ? 45_000 : 70_000
    for (const waitStart = Date.now(); !brainLease && Date.now() - waitStart < leaseWaitMs;) {
      await new Promise(resolve => setTimeout(resolve, 1_000))
      brainLease = await acquireBrainUserLease(brainUserKey, 90)
    }
    if (!brainLease) {
      console.error('WHATSAPP_INBOUND_BUSY_DROPPED:', { messageSid: inboundMessageSid })
      // 23 Oct live: a photo (MM… sid) was dropped here silently. Nothing retries it, so say so instead of going quiet.
      await sendWhatsAppMessage(from, numMedia > 0
        ? "I was still busy with your last message, so I couldn't take that file. Please send it again in a minute."
        : "I was still busy with your last message and missed this one. Please send it again in a minute.").catch(() => {})
      if (inboundClaimOwned && inboundClaim) {
        await failInboundEvent({ id: inboundClaim.id, ownerToken: inboundClaim.ownerToken, error: 'brain_user_lease_busy' })
        inboundClaimOwned = false
      }
      return new NextResponse('Busy', { status: 503 })
    }
    brainLeaseOwner = brainLease.ownerToken

    const bodyText = String(formData.get('Body') || '').slice(0, 2000) // Security: cap input length.trim()

    // Intercept secondary-authentication codes before any model or conversation write.
    const bookingCode = numMedia === 0 ? otpReply(bodyText) : null
    if (bookingCode) {
      const {humanAuthTakeoverReply,shouldWithholdAuthenticationCode}=await import('@/lib/agent/browser-auth-notice')
      if(await shouldWithholdAuthenticationCode(resolvedUser.telegramId,bodyText)){
        const reply=await humanAuthTakeoverReply(resolvedUser.telegramId)
        await saveConversation(resolvedUser.telegramId,'user','[authentication code withheld]')
        await saveConversation(resolvedUser.telegramId,'assistant',reply)
        await sendWhatsAppMessage(from,reply)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }

    // ── Joined with a friend's invite link: welcome them, tell the inviter (once) ──
    if (access.invite?.ok && access.invite.redemptionId && access.invite.inviterTelegramId) {
      const invite = access.invite
      const { inviterName } = await completeInviteJoin({ redemptionId: invite.redemptionId!, inviterTelegramId: invite.inviterTelegramId!, inviteeTelegramId: resolvedUser.telegramId,
        inviteePhone: from, inviteeName: profileName, remaining: invite.remaining }).catch((err: any) => { console.error('INVITE_JOIN_FAILED:', err?.message || err); return { inviterName: null } })
      if (invite.reason === 'joined' || (resolvedUser as any).isNewUser) {
        const welcome = `${inviteeWelcomeLine(inviterName)}\n\n${buildOnboardingMenu(resolvedUser.name || profileName)}`
        await saveConversation(resolvedUser.telegramId, 'user', bodyText)
        await saveConversation(resolvedUser.telegramId, 'assistant', welcome)
        await sendWhatsAppMessage(from, welcome)
        await askHomeOnce(resolvedUser.telegramId, from)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // ── Invite links: "send me my invite link" / "my invites" ──
    if (isInviteLinkCommand(bodyText) || isMyInvitesCommand(bodyText)) {
      let reply: string, link: string | null = null
      try {
        const { code, remaining } = await getOrCreateInviteCode(resolvedUser.telegramId, resolvedUser.name || profileName)
        if (isMyInvitesCommand(bodyText)) reply = myInvitesReply({ code, remaining, joined: await listJoinedFriends(resolvedUser.telegramId), tz: resolvedUser.timezone })
        else ({ text: reply, link } = inviteLinkReply({ code, remaining }))
      } catch (err: any) {
        console.error('INVITE_COMMAND_FAILED:', err?.message || err)
        reply = `I couldn't get your invite link just now. Please try again in a minute.`
      }
      await saveConversation(resolvedUser.telegramId, 'user', bodyText)
      await saveConversation(resolvedUser.telegramId, 'assistant', link ? `${reply}\n${link}` : reply)
      await sendWhatsAppMessage(from, reply)
      if (link) await sendWhatsAppMessage(from, link)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // ── Interactive onboarding menu for new users ───────────────────
    if ((resolvedUser as any).isNewUser) {
      const welcomeMenu = buildOnboardingMenu(resolvedUser.name || profileName)
      await sendWhatsAppMessage(from, welcomeMenu)
      await saveConversation(resolvedUser.telegramId, 'assistant', welcomeMenu)
      // A bare "Hi" is fully answered by the intro; anything else is processed too.
      if (isGreeting(bodyText)) {
        await saveConversation(resolvedUser.telegramId, 'user', bodyText)
        await askHomeOnce(resolvedUser.telegramId, from)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    if (isAdminCommand(bodyText)) {
      if (!isAdminPhone(from)) {
        await sendWhatsAppMessage(from, `Admin access is restricted.`)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
      const reply = await buildAdminWhatsAppReply(bodyText)
      await saveConversation(resolvedUser.telegramId, 'user', bodyText)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      await sendWhatsAppMessage(from, reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // Ops alerts (3 Nov): "alerts", "ack 3", "mute 3 for 1d", "details 3" from the owner's alert number only.
    const opsCommand = isOpsAlertNumber(from) ? parseOpsCommand(bodyText) : null
    if (opsCommand) {
      const reply = await runOpsCommand(opsCommand)
      await saveConversation(resolvedUser.telegramId, 'user', bodyText)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      await sendWhatsAppMessage(from, reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // ── Reminder Quick-Reply button actions (approved buttons template) ─────────
    // When a user taps Done / Snooze 10m / Move to 8pm, Twilio sends ButtonPayload
    // (the button id) alongside a Body that equals the button TITLE. We MUST route
    // on ButtonPayload — the title would not match the typed-reply regexes below.
    // Handled here, before any Body-text routing, so a tap is deterministic.
    // Reminder resolution matches the typed "done"/"snooze" path: the most recently
    // fired reminder (sent_at within ~30 min), else the next pending one. Typed
    // replies keep working unchanged (this block is skipped when there's no payload).
    // A tap always carries ButtonText (the title). If a client drops ButtonPayload, the title still names the
    // button, so "Move to 8pm" never falls through to text routing (19 Oct live).
    const buttonPayload = String(formData.get('ButtonPayload') || '').trim() || reminderButtonPayloadFromTitle(String(formData.get('ButtonText') || ''))
    if(buttonPayload==='done'){
      const reply=await completeReminderOccurrence(resolvedUser.telegramId,String(formData.get('OriginalRepliedMessageSid')||'')||null)
        .catch(()=> 'I couldn’t save that reminder as done. Please try again; I haven’t confirmed it as completed.')
      await saveConversation(resolvedUser.telegramId,'user','[button:done]')
      await saveConversation(resolvedUser.telegramId,'assistant',reply)
      await sendWhatsAppMessage(from,reply)
      return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
    }
    if (buttonPayload === 'snooze_10' || buttonPayload === 'move_8pm') {
      const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()
      const { data: recentFired } = await supabaseAdmin
        .from('reminders')
        .select('id, message, sent, is_recurring, recurring_pattern')
        .eq('telegram_id', resolvedUser.telegramId)
        .eq('sent', true)
        .gte('sent_at', thirtyMinsAgo)
        .order('sent_at', { ascending: false })
        .limit(1)
      const { data: pendingRaw } = await supabaseAdmin
        .from('reminders')
        .select('id, message, sent, is_recurring, recurring_pattern')
        .eq('telegram_id', resolvedUser.telegramId)
        .eq('sent', false)
        .order('remind_at', { ascending: true })
        .limit(1)
      const target = (recentFired?.length ? recentFired : pendingRaw)?.[0]

      let reply: string
      if (!target) {
        reply = `I couldn't find a recent reminder to update. Say *my reminders* to see what's pending.`
      } else if (buttonPayload === 'snooze_10') {
        const newRemindAt = new Date(Date.now() + 10 * 60 * 1000)
        const { error } = await supabaseAdmin.from('reminders').update({ remind_at: newRemindAt.toISOString(), sent: false }).eq('id', target.id)
        if (error) console.error('REMINDER_BTN_SNOOZE_UPDATE_FAILED:', target.id, error.message)
        reply = `⏰ Snoozed for *10 minutes*:\n${target.message}`
      } else {
        // move_8pm → today 20:00 IST. IST is UTC+5:30 with no DST, so 20:00 IST is
        // 14:30 UTC on the current IST calendar day.
        const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
        const moveTarget = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), 14, 30, 0, 0))
        if (moveTarget.getTime() <= Date.now()) moveTarget.setUTCDate(moveTarget.getUTCDate() + 1) // past 8pm IST → tomorrow 8pm
        const { error } = await supabaseAdmin.from('reminders').update({ remind_at: moveTarget.toISOString(), sent: false }).eq('id', target.id)
        if (error) console.error('REMINDER_BTN_MOVE_UPDATE_FAILED:', target.id, error.message)
        reply = `⏰ Moved to *8:00 PM*${moveTarget.getUTCDate() === istNow.getUTCDate() ? ' today' : ' tomorrow'}:\n${target.message}`
      }

      await saveConversation(resolvedUser.telegramId, 'user', `[button:${buttonPayload}]`)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      await sendWhatsAppMessage(from, reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    const firstMediaUrl = String(formData.get('MediaUrl0') || '')
    const firstMediaType = String(formData.get('MediaContentType0') || '')
    // All image-note branches use the same durable meeting offer after OCR.
    const handleImageMeeting = async (readerText: string) => {
      const result = await tryImageMeetingShareFollowup({
        actor: { userId: String(resolvedUser.id), legacyTelegramId: resolvedUser.telegramId, whatsappId: resolvedUser.whatsappId, name: resolvedUser.name || 'Gogo' },
        readerText, caption: bodyText,
      })
      if (!result) {
        // 29 Oct: a hotel booking screenshot becomes a saved stay linked to its trip (lib/memory/stay.ts), not a loose note.
        const env = (globalThis as any).process?.env
        if (env?.GOGO_MEMORY === 'off' || !(env?.GOGO_BRAIN_USERS || env?.VERCEL_ENV === 'production') || !memoryEnabledFor(from)) return false
        const stayMod: any = await import('@/lib/memory/stay').catch(() => null)
        const stayText = stayMod?.looksLikeHotelBooking?.(`${bodyText || ''}\n${readerText}`) ? await stayMod.ingestStayFromText({ telegramId: resolvedUser.telegramId, whatsappTo: from, userName: resolvedUser.name || profileName, userNames: [resolvedUser.name, profileName].filter(Boolean), text: `${bodyText || ''}\n${readerText}`, source: 'image' }).catch(() => null) : null
        if (!stayText) return false
        await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[image] ${bodyText}` : '[hotel booking image]')
        await saveConversation(resolvedUser.telegramId, 'assistant', stayText)
        await sendWhatsAppMessage(from, stayText)
        await saveDocumentNote({ telegramId: resolvedUser.telegramId, readerText, docType: 'document', messageId: inboundMessageSid || null, file: { mediaUrl: firstMediaUrl, accountSid: process.env.TWILIO_ACCOUNT_SID!, authToken: process.env.TWILIO_AUTH_TOKEN!, contentType: firstMediaType } })
        return true
      }
      await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[image] ${bodyText}` : '[meeting invitation image]')
      await saveConversation(resolvedUser.telegramId, 'assistant', result.text)
      await sendWhatsAppMessage(from, result.text)
      await saveDocumentNote({ telegramId: resolvedUser.telegramId, readerText, docType: 'document', messageId: inboundMessageSid || null, file: { mediaUrl: firstMediaUrl, accountSid: process.env.TWILIO_ACCOUNT_SID!, authToken: process.env.TWILIO_AUTH_TOKEN!, contentType: firstMediaType } })
      return true
    }

    // Meeting invitations and their bounded replies take precedence over link previews.
    const meetingReply=await tryMeetingShareFollowup({
      actor:{userId:String(resolvedUser.id),legacyTelegramId:resolvedUser.telegramId,whatsappId:resolvedUser.whatsappId,name:resolvedUser.name||'Gogo'},
      text:bodyText,surface:'whatsapp',
    })
    if(meetingReply){
      await saveConversation(resolvedUser.telegramId,'user',bodyText)
      await saveConversation(resolvedUser.telegramId,'assistant',meetingReply.text)
      await sendWhatsAppMessage(from,meetingReply.text)
      return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
    }
    const isKnownSocialPreview = isInstagramReelPreview(bodyText) || detectInstagramPreviewCard(bodyText) || detectLinkedInPreviewCard(bodyText) || detectReelUrl(bodyText) !== null
    const previewThumbnailOnly = shouldTreatMediaAsLinkPreview({ bodyText, mediaType: firstMediaType, numMedia, mediaUrl: firstMediaUrl }) && !isKnownSocialPreview
    if (previewThumbnailOnly) console.log('WHATSAPP_LINK_PREVIEW_MEDIA_IGNORED:', { body: bodyText.slice(0, 180), mediaType: firstMediaType })

    // Instagram/LinkedIn video cards come as video/mp4 — handle them FIRST before image branch
    const isVideoMedia = firstMediaType.startsWith('video/')
    if (numMedia > 0 && firstMediaUrl && isVideoMedia) {
      // Check if this is a social media link preview card (not a user-sent video)
      const isLinkedInCard = detectLinkedInPreviewCard(bodyText)
      const isIGCard = detectInstagramPreviewCard(bodyText) || isLinkPreviewCard(bodyText, 'image/jpeg')
      if (isIGCard || isLinkedInCard) {
        const detectedUrl = detectReelUrl(bodyText) || undefined
        if (detectedUrl) await saveLinkVaultItem({ telegramId: resolvedUser.telegramId, text: bodyText, url: detectedUrl, sourceSurface:'whatsapp-preview' }).catch(err=>console.error('LINK_VAULT_PREVIEW_SAVE_FAILED:',err?.message||err))
        const platform = detectPlatformFromText(bodyText, detectedUrl)
        const platformLabels: Record<string, string> = {
          instagram: '📸 Saving to Instagram memory...',
          facebook: '👥 Saving to Facebook memory...',
          youtube: '▶️ Saving YouTube video...',
          linkedin: '💼 Saving to LinkedIn memory...',
          twitter: '🐦 Saving to Twitter memory...',
          tiktok: '🎵 Saving TikTok...',
          other: '🔗 Saving content...',
        }
        await sendWhatsAppMessage(from, platformLabels[platform] || '💾 Saving...')
        const { reply: mediaReply, item } = await saveMediaMemory({
          telegramId: resolvedUser.telegramId,
          platform,
          bodyText,
          detectedUrl,
        })
        const contextualMediaReply=await contextualizeSavedItemReply({
          userId:String(resolvedUser.id),telegramId:resolvedUser.telegramId,whatsappId:resolvedUser.whatsappId,name:resolvedUser.name,
          baseReply:mediaReply,item:{kind:'media',platform:item.platform,title:item.title,summary:item.summary,tags:item.tags},
        })
        await saveConversation(resolvedUser.telegramId, 'user', `[${platform}] ${bodyText}`.trim())
        await saveConversation(resolvedUser.telegramId, 'assistant', contextualMediaReply)
        await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || `[${platform}]`, reply: contextualMediaReply })
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
      // Real user-sent video — fall through to Claude
    }

    if (numMedia > 0 && firstMediaUrl && isImageContentType(firstMediaType) && !previewThumbnailOnly) {
      try {
        await saveRecentImageContext({ telegramId: resolvedUser.telegramId, mediaUrl: firstMediaUrl, contentType: firstMediaType })

        // ── Image translation (menus, signs, foreign documents) ────────────
        // Also auto-detect if caption contains foreign script characters
        const hasForeignScript = /[ऀ-ॿ؀-ۿ一-鿿぀-ゟ゠-ヿ가-힯฀-๿]/.test(bodyText)
        if (isImageTranslationRequest(bodyText) || hasForeignScript) {
          await sendWhatsAppMessage(from, '🌐 Translating image...')
          const imageMedia = await downloadTwilioWhatsappInboundMedia({
            mediaUrl: firstMediaUrl, accountSid: process.env.TWILIO_ACCOUNT_SID,
            authToken: process.env.TWILIO_AUTH_TOKEN, kind: 'image',
          })
          if (imageMedia) {
            const imgBuf = imageMedia.arrayBuffer
            const imageBase64 = Buffer.from(imgBuf).toString('base64')
            const targetLang = parseTargetLanguage(bodyText)
            const isMenu = /menu|food|restaurant|cafe/i.test(bodyText)
            const translation = await translateImage({
              imageBase64,
              mediaType: imageMedia.contentType,
              caption: bodyText,
              targetLanguage: targetLang,
            })
            const reply = buildImageTranslationReply(translation, isMenu)
            await saveConversation(resolvedUser.telegramId, 'user', `[image translation] ${bodyText}`)
            await saveConversation(resolvedUser.telegramId, 'assistant', reply)
            await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText, reply })
          }
        } else if (isSplitReceiptCaption(bodyText)) {
          await sendWhatsAppMessage(from, 'Scanning receipt for AskGogo Split...')
          const receipt = await scanReceiptFromImage({ mediaUrl: firstMediaUrl, contentType: firstMediaType, userCaption: bodyText })
          const groupName = extractReceiptGroupName(bodyText)
          const saved = await addScannedReceiptToSplit({ ownerPhone: from, groupName, receipt, rawCaption: bodyText })
          const reply = `${buildReceiptSummary(receipt)}\n\n${saved.reply}\n\nNext: send *itemize receipt Rahul had pizza, Priya had pasta* to assign items to people.`
          await saveConversation(resolvedUser.telegramId, 'user', `[split receipt image] ${bodyText}`.trim())
          await saveConversation(resolvedUser.telegramId, 'assistant', reply)
          await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[split receipt image]', reply })
        } else if (/\b(ticket|boarding\s?pass|e-?ticket|itinerary|pnr)\b/i.test(bodyText)) {
          // ── Captioned ticket photo → structured parse; fall back to note if not a ticket ──
          await sendWhatsAppMessage(from, '🎫 Reading your ticket...')
          let handledAsTicket = false
          try {
            const accountSid = process.env.TWILIO_ACCOUNT_SID!
            const authToken = process.env.TWILIO_AUTH_TOKEN!
            const ticketInfo = await parseImageTicket(firstMediaUrl, accountSid, authToken, firstMediaType)
            if (ticketInfo) {
              const res = await persistAndRemindTicket(ticketInfo, {
                telegramId: resolvedUser.telegramId,
                whatsappTo: from,
                timezone: resolvedUser.timezone || 'Asia/Kolkata',
                source: 'image',
              })
              // 15 Dec: a ticket that leaves India ends with what an Indian passport holder needs to enter and to change planes.
              const shownTicket = await import('@/lib/services/trip-entry-check').then(m => m.withEntryCheck(res.reply, ticketInfo as any, resolvedUser.telegramId), () => res.reply)
              await saveConversation(resolvedUser.telegramId, 'user', `[image ticket] ${bodyText}`.trim())
              await saveConversation(resolvedUser.telegramId, 'assistant', shownTicket)
              await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[image ticket]', reply: shownTicket })
              // Additive: store the file + a documents row alongside travel_tickets.
              await saveTicketDocument({ telegramId: resolvedUser.telegramId, info: ticketInfo, replyText: res.reply, messageId: inboundMessageSid || null, file: { mediaUrl: firstMediaUrl, accountSid, authToken, contentType: firstMediaType } })
              handledAsTicket = true
            }
          } catch (err: any) {
            console.error('TRAVEL_IMAGE_TICKET_FAILED (caption):', err?.message || err)
          }
          if (!handledAsTicket) {
            // Not a recognisable ticket → treat as a normal image note.
            const { readAndSummarizeImageNote } = await import('@/lib/services/image-note-reader')
            const noteReply = await readAndSummarizeImageNote({ mediaUrl: firstMediaUrl, contentType: firstMediaType, userCaption: bodyText })
            if (await handleImageMeeting(noteReply)) return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
            await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[image] ${bodyText}` : '[image]')
            const explained = await import('@/lib/services/image-note-reader').then(m => m.explainReaderNoteWithOffer?.({ readerText: noteReply, caption: bodyText, owner: resolvedUser.telegramId }), () => null)
            const shownNote = explained?.text || noteReply
            if (explained?.offer) await import('@/lib/agent/image-offer').then(m => m.saveImageOffer(String(resolvedUser.telegramId), explained.offer)).catch(() => {})
            await saveConversation(resolvedUser.telegramId, 'assistant', shownNote)
            await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[image]', reply: shownNote })
            // Additive: durably store the document image (captioned ticket that didn't parse).
            await saveDocumentNote({ telegramId: resolvedUser.telegramId, readerText: noteReply, docType: 'document', messageId: inboundMessageSid || null, file: { mediaUrl: firstMediaUrl, accountSid: process.env.TWILIO_ACCOUNT_SID!, authToken: process.env.TWILIO_AUTH_TOKEN!, contentType: firstMediaType } })
          }
        } else if (isNutritionPhotoCaption(bodyText) || !bodyText.trim()) {
          // ── Food photo → first verify it's actually food via quick vision check ──
          let isFoodImage = true
          let isTicketImage = false
          try {
            const Anthropic = (await import('@anthropic-ai/sdk')).default
            const ant = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! })
            const imageMedia = await downloadTwilioWhatsappInboundMedia({
              mediaUrl: firstMediaUrl, accountSid: process.env.TWILIO_ACCOUNT_SID,
              authToken: process.env.TWILIO_AUTH_TOKEN, kind: 'image',
            })
            if (imageMedia) {
              const imgBuf = imageMedia.arrayBuffer
              const b64 = Buffer.from(imgBuf).toString('base64')
              const check = await ant.messages.create({
                model: 'claude-haiku-4-5', max_tokens: 20,
                messages: [{ role: 'user', content: [
                  { type: 'image', source: { type: 'base64', media_type: imageMedia.contentType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp', data: b64 } },
                  { type: 'text', text: 'Classify this image into exactly ONE category. Reply with only the category word:\n- TICKET (a flight/train/bus travel ticket, boarding pass, e-ticket, or itinerary with a PNR/flight number — NOT a purchase receipt)\n- FOOD (a plate, bowl, drink, or meal that is the main subject)\n- DOCUMENT (handwritten notes, printed text, receipts, screenshots, forms, lists)\n- OTHER (people, places, objects, products, anything else)\n\nIf the main subject is handwriting or text on paper or a screen, it is DOCUMENT, not FOOD. Reply with one word only.' }
                ]}]
              })
              const ans = check.content[0]?.type === 'text' ? check.content[0].text.trim() : 'OTHER'
              const upperAns = ans.toUpperCase()
              isTicketImage = upperAns.includes('TICKET')
              // Only treat as food if explicitly classified FOOD — everything else is a note
              isFoodImage = upperAns.includes('FOOD') && !upperAns.includes('DOCUMENT') && !isTicketImage
            } else {
              isFoodImage = false // rejected or unavailable photo must not default to FOOD
            }
          } catch { isFoodImage = false } // default to image note on error — better safe than wrong

          if (!isFoodImage) {
            // Ticket photo → structured parse; ANY miss falls through to the note path below.
            let handledAsTicket = false
            if (isTicketImage) {
              await sendWhatsAppMessage(from, '🎫 Reading your ticket...')
              try {
                const accountSid = process.env.TWILIO_ACCOUNT_SID!
                const authToken = process.env.TWILIO_AUTH_TOKEN!
                const ticketInfo = await parseImageTicket(firstMediaUrl, accountSid, authToken, firstMediaType)
                if (ticketInfo) {
                  const res = await persistAndRemindTicket(ticketInfo, {
                    telegramId: resolvedUser.telegramId,
                    whatsappTo: from,
                    timezone: resolvedUser.timezone || 'Asia/Kolkata',
                    source: 'image',
                  })
                  // 15 Dec: a ticket that leaves India ends with what an Indian passport holder needs to enter and to change planes.
                  const shownTicket = await import('@/lib/services/trip-entry-check').then(m => m.withEntryCheck(res.reply, ticketInfo as any, resolvedUser.telegramId), () => res.reply)
                  await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[image ticket] ${bodyText}` : '[image ticket]')
                  await saveConversation(resolvedUser.telegramId, 'assistant', shownTicket)
                  await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[image ticket]', reply: shownTicket })
                  // Additive: store the file + a documents row alongside travel_tickets.
                  await saveTicketDocument({ telegramId: resolvedUser.telegramId, info: ticketInfo, replyText: res.reply, messageId: inboundMessageSid || null, file: { mediaUrl: firstMediaUrl, accountSid, authToken, contentType: firstMediaType } })
                  handledAsTicket = true
                }
              } catch (err: any) {
                console.error('TRAVEL_IMAGE_TICKET_FAILED (classify):', err?.message || err)
              }
            }
            if (!handledAsTicket) {
              // Asset memory: payment proof / passport / ID → masked structured save
              // (no OCR dump, no notes-list plaintext, no calendar). Returns null when
              // it's not a structured asset (or on any error), so we fall through to the
              // existing image-note path below unchanged.
              const asset = await tryHandleAssetSave({ telegramId: resolvedUser.telegramId, mediaUrl: firstMediaUrl, contentType: firstMediaType, kind: 'image', caption: bodyText, messageId: inboundMessageSid || null, accountSid: process.env.TWILIO_ACCOUNT_SID!, authToken: process.env.TWILIO_AUTH_TOKEN! })
              if (asset) {
                await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[asset] ${bodyText}` : '[asset]')
                await saveConversation(resolvedUser.telegramId, 'assistant', asset.reply)
                await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[asset]', reply: asset.reply })
              } else {
              // Not food, not a ticket — treat as image note instead
              await sendWhatsAppMessage(from, 'Reading your image...')
              const { readAndSummarizeImageNote } = await import('@/lib/services/image-note-reader')
              const noteReply = await readAndSummarizeImageNote({ mediaUrl: firstMediaUrl, contentType: firstMediaType, userCaption: bodyText })
              if (await handleImageMeeting(noteReply)) return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
              await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[image] ${bodyText}` : '[image]')
              const explained = await import('@/lib/services/image-note-reader').then(m => m.explainReaderNoteWithOffer?.({ readerText: noteReply, caption: bodyText, owner: resolvedUser.telegramId }), () => null)
              const shownNote = explained?.text || noteReply
              if (explained?.offer) await import('@/lib/agent/image-offer').then(m => m.saveImageOffer(String(resolvedUser.telegramId), explained.offer)).catch(() => {})
              await saveConversation(resolvedUser.telegramId, 'assistant', shownNote)
              await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[image]', reply: shownNote })
              // Additive: durably store the document image (existing note behaviour unchanged).
              await saveDocumentNote({ telegramId: resolvedUser.telegramId, readerText: noteReply, docType: 'document', messageId: inboundMessageSid || null, file: { mediaUrl: firstMediaUrl, accountSid: process.env.TWILIO_ACCOUNT_SID!, authToken: process.env.TWILIO_AUTH_TOKEN!, contentType: firstMediaType } })
              }
            }
          } else {
          await sendWhatsAppMessage(from, '🥗 Analysing your meal...')
          const nutritionReply = await handleNutritionPhoto({
            telegramId: resolvedUser.telegramId,
            mediaUrl: firstMediaUrl,
            contentType: firstMediaType,
            caption: bodyText
          })
          await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[food photo] ${bodyText}` : '[food photo]')
          await saveConversation(resolvedUser.telegramId, 'assistant', nutritionReply)
          await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[food photo]', reply: nutritionReply })
          } // end isFoodImage
        } else if (isNameReply(bodyText)) {
          // Check if there's a pending speaker relabel state (within last 10 mins)
          const speakerState = await getLatestFollowupState(resolvedUser.telegramId, 'meeting_speaker_relabel')
          const stateAge = speakerState?.payload?.created_at
            ? Date.now() - new Date(speakerState.payload.created_at).getTime()
            : Infinity
          if (stateAge < 10 * 60 * 1000 && speakerState?.payload?.transcript && speakerState?.payload?.speakerCount > 1) {
            const names = parseNameReply(bodyText)
            const namedTranscript = relabelTranscript(speakerState.payload.transcript, names)
            const nameLabels = names.map((n: string, i: number) => `Speaker ${'ABCDEF'[i]} → *${n}*`).join('\n')
            const reply = (
              `✅ *Names saved!*\n\n${nameLabels}\n\n` +
              `📝 *Named transcript:*\n\n${namedTranscript.slice(0, 3500)}` +
              (namedTranscript.length > 3500 ? '\n_...say *my meeting notes* to see full notes_' : '')
            )
            await saveConversation(resolvedUser.telegramId, 'user', bodyText)
            await saveConversation(resolvedUser.telegramId, 'assistant', reply)
            await sendWhatsAppMessage(from, reply)
            return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
          }
          // Not a speaker reply — fall through to normal AI handling below
        } else if (isInstagramReelPreview(bodyText) || isLinkPreviewCard(bodyText, firstMediaType) || (detectReelUrl(bodyText) !== null && numMedia > 0)) {
          // ── Social media content (Instagram, LinkedIn, Facebook, YouTube, Twitter) ──
          // Detect platform and save to the right memory bucket
          const detectedUrl = detectReelUrl(bodyText) || undefined
          if (detectedUrl) await saveLinkVaultItem({ telegramId: resolvedUser.telegramId, text: bodyText, url: detectedUrl, sourceSurface:'whatsapp-preview' }).catch(err=>console.error('LINK_VAULT_PREVIEW_SAVE_FAILED:',err?.message||err))
          const platform = detectPlatformFromText(bodyText, detectedUrl)
          const platformLabels: Record<string, string> = {
            instagram: '📸 Saving to Instagram memory...',
            facebook: '👥 Saving to Facebook memory...',
            youtube: '▶️ Saving YouTube video...',
            linkedin: '💼 Saving to LinkedIn memory...',
            twitter: '🐦 Saving to Twitter memory...',
            tiktok: '🎵 Saving TikTok...',
            other: '🔗 Saving content...',
          }
          await sendWhatsAppMessage(from, platformLabels[platform] || '💾 Saving...')
          const { reply: mediaReply, item } = await saveMediaMemory({
            telegramId: resolvedUser.telegramId,
            platform,
            bodyText,
            mediaUrl: firstMediaUrl || undefined,
            accountSid: process.env.TWILIO_ACCOUNT_SID || undefined,
            authToken: process.env.TWILIO_AUTH_TOKEN || undefined,
            detectedUrl,
          })
          const contextualMediaReply=await contextualizeSavedItemReply({
            userId:String(resolvedUser.id),telegramId:resolvedUser.telegramId,whatsappId:resolvedUser.whatsappId,name:resolvedUser.name,
            baseReply:mediaReply,item:{kind:'media',platform:item.platform,title:item.title,summary:item.summary,tags:item.tags},
          })
          await saveConversation(resolvedUser.telegramId, 'user', `[${platform}] ${bodyText}`.trim())
          await saveConversation(resolvedUser.telegramId, 'assistant', contextualMediaReply)
          await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || `[${platform}]`, reply: contextualMediaReply })
        } else {
          // Asset memory gate first: payment proof / passport / ID → masked save.
          // Null (not a structured asset / any error) falls through to the note path.
          const asset = await tryHandleAssetSave({ telegramId: resolvedUser.telegramId, mediaUrl: firstMediaUrl, contentType: firstMediaType, kind: 'image', caption: bodyText, messageId: inboundMessageSid || null, accountSid: process.env.TWILIO_ACCOUNT_SID!, authToken: process.env.TWILIO_AUTH_TOKEN! })
          if (asset) {
            await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[asset] ${bodyText}` : '[asset]')
            await saveConversation(resolvedUser.telegramId, 'assistant', asset.reply)
            await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[asset]', reply: asset.reply })
            return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
          }
          await sendWhatsAppMessage(from, 'Reading your image...')
          const imageReply = await readAndSummarizeImageNote({
            mediaUrl: firstMediaUrl,
            contentType: firstMediaType,
            userCaption: bodyText,
            expectedPatientName: resolvedUser.name || profileName,
          })
          if (await handleImageMeeting(imageReply)) return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
          const savedNote = compactImageNoteForSaving(imageReply)
          await addToList(resolvedUser.telegramId, 'notes', [savedNote])
          const imageDocTitle = deriveNoteTitleFromReader(imageReply)
          const contextualImageReply=await contextualizeSavedItemReply({
            userId:String(resolvedUser.id),telegramId:resolvedUser.telegramId,whatsappId:resolvedUser.whatsappId,name:resolvedUser.name,
            baseReply:imageReply,item:{kind:'image_note',title:imageDocTitle,summary:savedNote},
          })
          await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[image] ${bodyText}` : '[image note]')
          await saveConversation(resolvedUser.telegramId, 'assistant', contextualImageReply)
          await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[image note]', reply: `${contextualImageReply}\n\n🗂️ Filed under *${imageDocTitle}* — say *my notes* to get it back.` })
          // Additive: durably store the document image (default note path; existing notes write unchanged above).
          await saveDocumentNote({ telegramId: resolvedUser.telegramId, readerText: imageReply, docType: 'document', messageId: inboundMessageSid || null, file: { mediaUrl: firstMediaUrl, accountSid: process.env.TWILIO_ACCOUNT_SID!, authToken: process.env.TWILIO_AUTH_TOKEN!, contentType: firstMediaType } })
        }
      } catch (error: any) {
        console.error('WHATSAPP_IMAGE_PROCESSING_FAILED:', error?.message || error)
        await sendWhatsAppMessage(from, `I couldn't read that image clearly.\n\nFor split receipts, send a clear bill photo with caption: *split receipt Goa Test*.\nFor notes, send a clearer photo of the note, diary page, screenshot, or document.`)
      }
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // ── PDF / Document handler (BEFORE voice transcription) ──────────────
    if (numMedia > 0 && firstMediaUrl && (firstMediaType.includes('pdf') || firstMediaType.includes('document'))) {
      const readOnly = isReadOnlyPdfCaption(bodyText)
      // Type-neutral: at this point we don't yet know whether it's a ticket.
      await sendWhatsAppMessage(from, '📄 Reading your document...')
      try {
        const accountSid = process.env.TWILIO_ACCOUNT_SID!
        const authToken = process.env.TWILIO_AUTH_TOKEN!

        if (readOnly) {
          const reply = await readAndSummarizePdfDocument({mediaUrl:firstMediaUrl,accountSid,authToken,userCaption:bodyText,readOnly:true})
          await sendWhatsAppMessage(from,redactSecretShapedText(reply))
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }

        // Classify the first page before assuming it's a travel ticket. Non-tickets
        // (leases, licences, bills, forms…) go to the summarise-and-save note path,
        // mirroring the image handler. Defaults to DOCUMENT on any classify error so
        // a non-ticket is never forced down the travel-only parser.
        let pdfClass: PdfClass = 'DOCUMENT'
        try {
          pdfClass = await classifyPdfDocument(firstMediaUrl, accountSid, authToken)
        } catch (err: any) {
          console.error('PDF_CLASSIFY_FAILED:', err?.message || err)
        }

        let handledAsTicket = false
        if (pdfClass === 'TICKET') {
          const ticketInfo = await parsePdfTicket(firstMediaUrl, accountSid, authToken)
          if (ticketInfo) {
            // Store legs + fire T-3h (unchanged) and T-24h check-in reminders.
            const res = await persistAndRemindTicket(ticketInfo, {
              telegramId: resolvedUser.telegramId,
              whatsappTo: from,
              timezone: resolvedUser.timezone || 'Asia/Kolkata',
              source: 'pdf',
            })
            // 15 Dec: a ticket that leaves India ends with what an Indian passport holder needs to enter and to change planes.
            const shownTicket = await import('@/lib/services/trip-entry-check').then(m => m.withEntryCheck(res.reply, ticketInfo as any, resolvedUser.telegramId), () => res.reply)
            await saveConversation(resolvedUser.telegramId, 'user', '[PDF ticket]')
            await saveConversation(resolvedUser.telegramId, 'assistant', shownTicket)
            await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: '[PDF ticket]', reply: shownTicket })
            // Additive: store the file + a documents row alongside travel_tickets.
            await saveTicketDocument({ telegramId: resolvedUser.telegramId, info: ticketInfo, replyText: res.reply, messageId: inboundMessageSid || null, file: { mediaUrl: firstMediaUrl, accountSid, authToken, contentType: firstMediaType } })
            handledAsTicket = true
          }
          // Ticket parse missed on a ticket-looking PDF → fall through to the note path.
        }

        if (!handledAsTicket) {
          // Asset memory gate: payment proof / passport / ID PDFs → masked structured
          // save (no OCR dump, no notes plaintext, no calendar). Null falls through to
          // the existing summarise-and-save note path below unchanged.
          const asset = await tryHandleAssetSave({ telegramId: resolvedUser.telegramId, mediaUrl: firstMediaUrl, contentType: firstMediaType, kind: 'pdf', caption: bodyText, messageId: inboundMessageSid || null, accountSid, authToken })
          if (asset) {
            await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[asset pdf] ${bodyText}` : '[asset pdf]')
            await saveConversation(resolvedUser.telegramId, 'assistant', asset.reply)
            await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[asset pdf]', reply: asset.reply })
            return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
          }
          // Not a ticket → summarise the document and save it to the notes list,
          // exactly like the image-note path (readAndSummarizeImageNote).
          const noteReply = await readAndSummarizePdfDocument({
            mediaUrl: firstMediaUrl,
            accountSid,
            authToken,
            userCaption: bodyText,
          })
          const savedNote = compactImageNoteForSaving(noteReply, 'Document')
          await addToList(resolvedUser.telegramId, 'notes', [savedNote])
          await saveConversation(resolvedUser.telegramId, 'user', bodyText ? `[PDF] ${bodyText}` : '[PDF document]')
          const explainedPdf = await import('@/lib/services/image-note-reader').then(m => m.explainReaderNoteWithOffer?.({ readerText: noteReply, caption: bodyText, kind: 'document', owner: resolvedUser.telegramId }), () => null)
          const shownPdf = explainedPdf?.text || noteReply
          if (explainedPdf?.offer) await import('@/lib/agent/image-offer').then(m => m.saveImageOffer(String(resolvedUser.telegramId), explainedPdf.offer)).catch(() => {})
          await saveConversation(resolvedUser.telegramId, 'assistant', shownPdf)
          const pdfDocTitle = deriveNoteTitleFromReader(noteReply)
          await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[PDF document]', reply: explainedPdf?.offer ? `${shownPdf.slice(0, shownPdf.length - explainedPdf.offer.question.length).trim()}\n\n🗂️ Filed under *${pdfDocTitle}*. Say *my notes* to get it back.\n\n${explainedPdf.offer.question}` : `${shownPdf}\n\n🗂️ Filed under *${pdfDocTitle}*. Say *my notes* to get it back.` })
          // Additive: durably store the file + documents row (notes behaviour unchanged above).
          // doc_type carries the classifier verdict (document/other, or ticket on a parse miss).
          await saveDocumentNote({ telegramId: resolvedUser.telegramId, readerText: noteReply, docType: pdfClass.toLowerCase(), messageId: inboundMessageSid || null, file: { mediaUrl: firstMediaUrl, accountSid, authToken, contentType: firstMediaType } })
        }
      } catch (err: any) {
        console.error('PDF_PARSE_ERROR:', err?.message)
        if (readOnly) {
          await sendWhatsAppMessage(from, 'I could not reliably read that PDF. Try a clearer copy or paste the fields you want read.')
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }
        await sendWhatsAppMessage(from, `📄 I received your PDF but had trouble reading it.

Tell me the details and I'll save + set reminders:
_"Bengaluru to Varanasi flight on 2 July at 2:50pm"_`)
      }
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    let incoming
    try { incoming = await getTextFromIncomingWhatsApp(formData) } catch (error: any) {
      console.error('WhatsApp voice transcription failed:', error)
      await sendWhatsAppMessage(from, `I couldn't understand that voice note clearly.\n\nPlease try again with a shorter voice note, or type the message once.`)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    const originalText = incoming.text.trim()
    let text = incoming.wasVoice ? normalizeVoicePromptForBot(originalText) : originalText
    const preserveFriendFlow = Boolean(detectFriendReminder(text)) ||
      (isFriendReminderFollowupCandidate(text) && Boolean(await getPendingFriend(resolvedUser.telegramId)))

    if (!text) {
      await sendWhatsAppMessage(from, `I can read text, voice notes, images and PDFs now.\n\nFor Split Receipt, send a clear bill photo with caption: *split receipt Goa Test*.`)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // 17 Dec live: "Move the Jayshree Mallaya follow-up to 4 January 2027 at 10 am" after Gogo's own follow-up got
    // "I could not resolve an exact Calendar event or reminder". Gogo's follow-up items can be moved, snoozed or closed
    // by name or by replying to that follow-up. Returns null for everything else (plain "done" / "snooze 10 mins" stay
    // with reminders). A reply id is used only on a signed request. Off with GOGO_FOLLOWUP_ITEMS=off.
    // Loaded only for text that can be such a command or a number answering Gogo's "which one?" (no import otherwise).
    const FOLLOWUP_ITEM_GATE = /^\s*(?:please\s+)?(?:move|reschedule|postpone|push|shift|snooze|defer|delay|close|drop|dismiss|done|finished|mark|not needed|no longer needed)\b|\bis\s+(?:done|completed|closed|finished|handled|sorted)\s*[.!]*$|^\s*(?:#|no\.?\s*|option\s+)?[1-4]\s*[.)]?\s*$|^\s*(?:the\s+)?(?:first|second|third|fourth)(?:\s+one)?\s*[.!]?\s*$/i
    if (!preserveFriendFlow && FOLLOWUP_ITEM_GATE.test(text)) {
      const itemsActor = { userId: String(resolvedUser.id), legacyTelegramId: Number(resolvedUser.telegramId), whatsappId: String(resolvedUser.whatsappId || from), name: resolvedUser.name || 'Gogo' }
      const itemsReplyTo = signatureAudit.verdict.outcome === 'valid' ? String(formData.get('OriginalRepliedMessageSid') || '') : ''
      const itemReply = await import('@/lib/agent/follow-up-items').then(m => m.tryFollowUpItemCommand(
        { owner: String(resolvedUser.telegramId), text, replyToSid: itemsReplyTo, timezone: (resolvedUser as any).timezone || null, actor: itemsActor },
        { moveReminder: m.reminderMoverFor(itemsActor), calendarTitles: m.calendarTitlesFor(itemsActor) },
      )).catch(error => { console.error('FOLLOWUP_ITEMS_FAILED:', error instanceof Error ? error.message : 'unknown'); return null })
      if (itemReply) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', itemReply.text)
        await sendWhatsAppMessage(from, itemReply.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // Delivered meeting context precedes model/goal clarification on this surface.
    if (!preserveFriendFlow && /^\s*(?:please\s+)?(?:move|reschedule|shift|postpone)\s+(?:this|that|it)(?:\s+(?:meeting|call))?\s+(?:to\s+)?(?:today|tomorrow|tmrw|tmw)\s*(?:at\s+)?\d/i.test(text)) {
      let reply: string | null = null
      try {
        const contextual = await import('@/lib/agent/contextual-meeting-reschedule')
        if (contextual.isContextualMeetingMove(text)) {
          const replyToSid = String(formData.get('OriginalRepliedMessageSid') || '')
          if (!replyToSid || signatureAudit.verdict.outcome === 'valid') {
            reply = await contextual.tryContextualMeetingReschedule({
              telegramId: resolvedUser.telegramId, phone: from, text, surface: 'whatsapp', replyToSid,
            })
          }
          reply ??= replyToSid
            ? 'I couldn’t match that reply to a delivered meeting reminder. Which meeting do you mean? Nothing was changed.'
            : 'Which meeting or reminder do you mean? You can reply directly to the meeting reminder to use its calendar time and keep your existing alert lead time. Nothing was changed.'
        }
      } catch {reply = 'I couldn’t verify that meeting reminder change. Please check your reminders; I haven’t retried the write.'}
      if (reply) {
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',reply)
        await sendWhatsAppMessage(from,reply)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }
    // 11 Nov: "forget my travel details" deletes the saved booking details (lib/agent/traveller-profile.ts). Checked
    // before memory and taste so no other handler claims it. The raw id is passed; exactOwner rejects unsafe ids.
    if (/^\s*(?:please\s+)?(?:forget|delete|remove|clear)\s+my\b/i.test(text)) {
      const tp = await import('@/lib/agent/traveller-profile'), fbk = await import('@/lib/agent/flight-booking')
      if (tp.FORGET_TRAVEL_DETAILS.test(text.trim())) {
        const res = await fbk.forgetBookingDetails({ userId: String(resolvedUser.id), legacyTelegramId: resolvedUser.telegramId as any, whatsappId: String(resolvedUser.whatsappId || from) } as any).catch(() => ({ ok: false, pending: 0 }))
        const ok = res.ok
        const reply = ok ? `Done. I’ve deleted your saved travel details (name, email, mobile and seat), including the copy kept with recent bookings. Next time I’ll check your details with you before booking.${res.pending ? ' A booking still waiting for your approval keeps its details until it finishes or you reject it.' : ''}` : 'I couldn’t delete your saved travel details just now. Please send it again in a minute.'
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', reply)
        await sendWhatsAppMessage(from, reply)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // WhatsApp marks forwarded messages; they are someone else's words shared with Gogo (29 Oct live).
    const forwardedMessage = String(formData.get('Forwarded') || '').toLowerCase() === 'true'
    if(!forwardedMessage&&!preserveFriendFlow&&!incoming.wasVoice&&!numMedia&&/^(?:please\s+)?(?:moved?|rescheduled?|shift(?:ed)?)\s+(?:(?:this|that|the|my)\s+reminder\s+)?to\s+(?:today|tomorrow|tmrw|tmw)\b/i.test(text)){
      const {tryDeliveredReminderReschedule}=await import('@/lib/agent/delivered-reminder-reschedule')
      const reply=await tryDeliveredReminderReschedule({
        actor:{userId:String(resolvedUser.id),legacyTelegramId:resolvedUser.telegramId,whatsappId:String(resolvedUser.whatsappId||''),name:resolvedUser.name||'Gogo'},
        phone:from,text,replyToSid:String(formData.get('OriginalRepliedMessageSid')||''),signed:signatureAudit.verdict.outcome==='valid',
      })
      if(reply){
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',reply)
        await sendWhatsAppMessage(from,reply)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }
    // Front door step 1 (owner-approved, 12 Nov): shadow comparison only, scheduled before any handler can return, on the
    // text as typed. Off unless GOGO_BRAIN_FRONT_DOOR_SHADOW lists the owner. Runs in after(); it never sends anything.
    if (!preserveFriendFlow && process.env.GOGO_BRAIN_FRONT_DOOR_SHADOW) await import('@/lib/agent/front-door-shadow').then(m => m.scheduleFrontDoorShadow({ phone: from, telegramId: resolvedUser.telegramId, text, name: resolvedUser.name || profileName, timezone: (resolvedUser as any).timezone || null, userId: String(resolvedUser.id), whatsappId: String(resolvedUser.whatsappId || from), forwarded: forwardedMessage })).catch(() => {})
    // Connected memory front door (lib/memory/front-door.ts): a forwarded hotel booking, a date answer to Gogo's stay
    // question, or cab details during a trip are saved and linked to the trip before the brain runs.
    if (!preserveFriendFlow && (globalThis as any).process?.env?.GOGO_MEMORY !== 'off' && ((globalThis as any).process?.env?.GOGO_BRAIN_USERS || (globalThis as any).process?.env?.VERCEL_ENV === 'production') && memoryEnabledFor(from)) {
      const door: any = await import('@/lib/memory/front-door').catch(() => null)
      const memoryTurn = (forwardedMessage || door?.frontDoorCandidate?.(text)) && door?.tryLifeGraphTurn ? await door.tryLifeGraphTurn({ telegramId: resolvedUser.telegramId, whatsappTo: from, userName: resolvedUser.name || profileName, userNames: [resolvedUser.name, profileName].filter(Boolean), text, surface: 'whatsapp', forwarded: forwardedMessage }).catch(() => null) : null
      if (memoryTurn) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', memoryTurn.text)
        await sendWhatsAppMessage(from, memoryTurn.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // Food taste before the brain (5 Nov live): the brain answered "what do you know about my food" from chat
    // history, unformatted. Statements, the list and forget are exact commands; null falls through.
    // Occasion invites (approved canvas screen 4): a forwarded table booking asks the occasion and makes a card.
    if ((globalThis as any).process?.env?.VERCEL_ENV && INVITE_GATE.test(text)) {
      const inv = await import('@/lib/agent/occasion-invite').then(m => m.tryOccasionInvite({ telegramId: String(resolvedUser.telegramId), text, name: resolvedUser.name || profileName }), () => null)
      if (inv) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', inv.text)
        if (inv.mediaUrl) await sendWhatsAppMediaMessage(from, inv.text, inv.mediaUrl)
        else await sendWhatsAppMessage(from, inv.text)
        if (inv.followUp) { await saveConversation(resolvedUser.telegramId, 'assistant', inv.followUp); await sendWhatsAppMessage(from, inv.followUp) }
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    // Meeting prep (Duet benchmark, 6 Nov): "prep me for my next meeting" reads the calendar and recent emails.
    // Trip plan (7 Nov): "plan a Goa trip 12 to 15 Dec with Divya and Nithin" gets a plan skeleton, not a question.
    // "What do I know about Nithin?" (7 Nov): one person across memory, contacts, calendar guests and Gmail.
    if ((globalThis as any).process?.env?.VERCEL_ENV && (/\b(?:prep|prepare|brief)\b[\s\S]{0,40}\b(?:meeting|call|appointment)\b|\bnext\s+(?:meeting|call)\s+about\b|^\s*meeting\s+prep\b/i.test(text) || /^\s*(?:please\s+)?(?:can you\s+|could you\s+|help me\s+)?(?:plan|organi[sz]e|put together|arrange)\b/i.test(text) || /^(?:what|who|tell me about|catch me up on|brief me on|remind me who|when)\b/i.test(text) || text.trim().length <= 60)) {
      const prepActor = await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), surface: 'whatsapp' })
      const prep = (await import('@/lib/agent/meeting-prep-ask').then(m => m.tryMeetingPrep(prepActor, text), () => null))
        || (await import('@/lib/agent/trip-plan').then(m => m.tryTripPlan(prepActor, 'whatsapp', text), () => null))
        || (await import('@/lib/agent/people').then(m => m.tryPersonAsk(prepActor, text), () => null))
      if (prep) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', prep)
        await sendWhatsAppMessage(from, prep)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    // Home/office saved once (5 Nov, owner): a statement, or the one answer to "what's your home area?".
    if ((globalThis as any).process?.env?.VERCEL_ENV && PLACE_GATE.test(text)) {
      const placeTurn = await import('@/lib/agent/places-context').then(m => m.tryPlaceCommand({ telegramId: String(resolvedUser.telegramId), text }), () => null)
      if (placeTurn) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', placeTurn)
        await sendWhatsAppMessage(from, placeTurn)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    if ((globalThis as any).process?.env?.VERCEL_ENV && TASTE_GATE.test(text)) {
      const taste = await import('@/lib/agent/taste').then(m => m.tryTasteCommand({ telegramId: String(resolvedUser.telegramId), text }), () => null)
      if (taste) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', taste)
        await sendWhatsAppMessage(from, taste)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // Understand first (6 Nov live: a ₹41,898 bank SMS became a ₹41 split expense): a forwarded SMS, bank alert, OTP,
    // delivery, booking, bill or security notice is read as what it is, with one offer; "yes" within 30 min does
    // that one thing (log the expense, set the reminder, save the ticket, check the order, find the receipt). Read-only otherwise.
    let threadReplyAfterGoalPlan: null | (() => Promise<string | null>) = null
    if ((globalThis as any).process?.env?.VERCEL_ENV) {
      // 7 Nov: a short reply to Gogo's own proactive message ("it was paid", "check the mail again and track the order",
      // "open it") is read against that message first (lib/agent/open-thread), never as a new question to the brain.
      // The words as typed: a later hook may rewrite `text` (a "yes" to an image offer becomes its instruction).
      const typedText = text
      const threadReply = async () => typedText.length <= 160 ? import('@/lib/agent/open-thread').then(async m => m.tryThreadReply(await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), surface: 'whatsapp' }), typedText), () => null) : null
      // 11 Nov live: with a goal plan open, "… Skip the emails. Get it done" was read as "skip" against an older email
      // alert, which was closed, and the plan never saw it. While a plan is open the plan is offered the message first
      // (below); the alert reply is tried only if the plan says the message is not for it.
      const goalPlanOpen = text.length <= 160 && process.env.GOGO_GOAL_INTAKE
        ? await import('@/lib/agent/goal-intake').then(async m => m.goalIntakeEnabledFor(String(resolvedUser.telegramId)) ? m.hasOpenGoalPlan(await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), surface: 'whatsapp' })) : false).catch(() => false)
        : false
      // A message that carries the plan's own start phrase ("… get it done") is never read against an alert, even if
      // the plan could not read it this time (its model call failed): the person is asked to send it again instead.
      if (goalPlanOpen) threadReplyAfterGoalPlan = (await import('@/lib/agent/goal-intake').then(m => m.wantsStartPhrase(typedText), () => false)) ? null : threadReply
      const threaded = goalPlanOpen ? null : await threadReply()
      if (threaded) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', threaded)
        await sendWhatsAppMessage(from, threaded)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
      const pay = await import('@/lib/agent/shared-content').then(async m => (await m.tryShared(String(resolvedUser.telegramId), text))
        || (text.length <= 24 ? m.takeSharedFollowUp(await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), surface: 'whatsapp' }), text) : null), () => null)
      if (pay) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', pay)
        await sendWhatsAppMessage(from, pay)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    // A yes or explicit replacement clock to an image/PDF offer runs its exact owner-bound reminder/calendar instruction.
    // Short clock replies are resolved before the brain or bare-time classifier; the saved date/subject and atomic claim
    // are checked in the resolver. Forwarded content and friend flows must not accept an image offer.
    if ((globalThis as any).process?.env?.VERCEL_ENV && text.length <= 24 && !forwardedMessage && !preserveFriendFlow) {
      const offered = await import('@/lib/agent/image-offer').then(m => m.isImageOfferReply(text) ? m.takeImageOffer(String(resolvedUser.telegramId), text) : null, () => null)
      if (offered) text = offered
    }
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /\bdeliver it back in this chat\b/i.test(text)) {
      const reminder = sameChatReminderCommand(text)
      if (reminder) {
        const reply = await processIncomingMessage({channel:'whatsapp',externalUserId:from,text:reminder,userName:profileName,messageType:'text',memorySource:'derived',memorySurface:'whatsapp',messageId:inboundMessageSid || null})
        await sendWhatsAppMessage(from,reply.text)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /^(?:please\s+)?(?:draft|preview|write)\b.*\btest call (?:plan|script)\b/i.test(text)) {
      const draft = await import('@/lib/agent/voice-call').then(m => m.draftSelfAudioCall(text))
      if (draft) {
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',draft)
        await sendWhatsAppMessage(from,draft)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }
    // 4 Dec (owner: cart from chat, and no need to say "Swiggy"). Same two checks as the Dashboard route.
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /^\s*(?:(?:add|pick|choose|select|take|order)\s+)?(?:the\s+)?(?:(?:option|number|no\.?|item)\s*)?#?\s*(?:[1-5](?:st|nd|rd|th)?|first|second|third|fourth|fifth)(?:\s+(?:one|option|item))?(?:\s+please)?\s*[.!]?\s*$|^\s*replace(?:\s+(?:it|cart|my cart|the cart))?[.!]?\s*$/i.test(originalText)) {
      const foodPick: any = await import('@/lib/commerce/swiggy-food-cart').then((m: any) => typeof m?.tryFoodCartPick === 'function' ? m.tryFoodCartPick({telegramId: resolvedUser.telegramId, text: originalText, surface: 'whatsapp'}) : null)
        .catch((err: any) => { console.error('SWIGGY_FOOD_CART_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (foodPick?.text) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', foodPick.text)
        await sendWhatsAppMessage(from, foodPick.text)
        return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
      }
    }
    // 6 Dec (owner: one flow for a trip). "Plan a trip to Goa next weekend": live hotels (BOOK n), live fares as a
    // follow-up, things to do and weather in one reply. Nothing is booked here. Typed text only.
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /^\s*(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+|can you\s+|could you\s+)?(?:help me\s+)?(?:plan|organi[sz]e|arrange)\s+(?:a\s+|my\s+|our\s+|me\s+a\s+|us\s+a\s+)?(?:short\s+|quick\s+|family\s+|weekend\s+)?(?:trip|getaway|holiday|vacation|break)\s+to\s/i.test(originalText)) {
      const tripReply: any = await import('@/lib/agent/trip-planner').then(async (m: any) => typeof m?.tryPlanTrip === 'function' ? m.tryPlanTrip({
        actor: await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), whatsappId: resolvedUser.whatsappId || from, surface: 'whatsapp' }), surface: 'whatsapp', text: originalText}) : null)
        .catch((err: any) => { console.error('TRIP_PLAN_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (tripReply?.text) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', tripReply.text)
        await sendWhatsAppMessage(from, tripReply.text)
        return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
      }
    }
    // 6 Dec: "cancel my hotel" shows the cost of cancelling; only CANCEL HOTEL, answering it, cancels. Typed text only.
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /^\s*(?:(?:please\s+)?cancel\s+(?:my|the)\s+(?:hotel|stay)\b|cancel\s+hotel\s*[.!]*\s*$)/i.test(originalText)) {
      const cancelReply: any = await import('@/lib/agent/hotel-booking').then((m: any) => typeof m?.tryHotelCancel === 'function' ? m.tryHotelCancel({telegramId: resolvedUser.telegramId, text: originalText}) : null)
        .catch((err: any) => { console.error('HOTEL_CANCEL_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (cancelReply?.text) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', cancelReply.text)
        await sendWhatsAppMessage(from, cancelReply.text)
        return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
      }
    }
    // 6 Dec (owner: all use cases live). "BOOK 2" after a live hotel list: prebook that offer and send the private
    // payment link. Binds only to the hotel list it answers; otherwise the module returns nothing. Typed text only.
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /^\s*book\s+(?:hotel\s+|option\s+|#)?[1-5]\s*[.!]*\s*$/i.test(originalText)) {
      const hotelReply: any = await import('@/lib/agent/hotel-booking').then((m: any) => typeof m?.tryHotelBooking === 'function' ? m.tryHotelBooking({telegramId: resolvedUser.telegramId, text: originalText, surface: 'whatsapp'}) : null)
        .catch((err: any) => { console.error('HOTEL_BOOKING_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (hotelReply?.text) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', hotelReply.text)
        await sendWhatsAppMessage(from, hotelReply.text)
        return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
      }
    }
    // 6 Dec (owner: all use cases live). Event tickets: "book 2 tickets for <event>", then a show number, BOOK TICKETS
    // and PAID, each bound only to the step Gogo just showed; otherwise the module returns nothing. Typed text only.
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /^\s*(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+)?(?:(?:can|could)\s+you\s+)?(?:book|buy|get(?:\s+me)?)\s+(?:\d{1,2}|an?|one|two|three|four|five|six|seven|eight|nine|ten)\s+tickets?\s+(?:for|to)\s|^\s*book\s+(?:the\s+)?tickets?\s*[.!]*\s*$|^\s*(?:option\s+|number\s+|#)?\d{1,2}\s*[.!]*\s*$|^\s*(?:paid|i(?:'ve| have)? paid|payment (?:is )?done|done paying|check (?:my |the )?payment)\s*[.!]*\s*$/i.test(originalText)) {
      const ticketReply: any = await import('@/lib/commerce/scenes-tickets').then((m: any) => typeof m?.tryEventTickets === 'function' ? m.tryEventTickets({telegramId: resolvedUser.telegramId, text: originalText, surface: 'whatsapp'}) : null)
        .catch((err: any) => { console.error('EVENT_TICKETS_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (ticketReply?.text) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', ticketReply.text)
        await sendWhatsAppMessage(from, ticketReply.text)
        return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
      }
    }
    // 5 Dec (owner: order from chat with a payment link). "Place my Instamart order" shows the live cart; PLACE ORDER
    // and PAID bind only to the summary or payment message they answer. Typed text only, never voice.
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /^\s*(?:place order|paid|i(?:'ve| have)? paid|payment (?:is )?done|done paying|i have made the payment|check (?:my |the )?payment|check\s*out|(?:please\s+)?(?:place|confirm|check\s*out|order|buy)\s+(?:(?:my|the|an?|this)\s+(?:(?:instamart|grocery|groceries|swiggy\s+food|food|swiggy)\s+)?(?:order|cart)(?:\s+(?:on|from|in)\s+instamart)?|it|this|these|them)(?:\s+now)?)\s*[.!]*\s*$/i.test(originalText)) {
      const orderReply: any = await import('@/lib/commerce/instamart-order').then((m: any) => typeof m?.tryInstamartOrder === 'function' ? m.tryInstamartOrder({telegramId: resolvedUser.telegramId, text: originalText, surface: 'whatsapp'}) : null)
        .catch((err: any) => { console.error('INSTAMART_ORDER_FAILED:', String(err?.message || err).slice(0, 160)); return null })
        || await import('@/lib/commerce/food-order').then((m: any) => typeof m?.tryFoodOrder === 'function' ? m.tryFoodOrder({telegramId: resolvedUser.telegramId, text: originalText, surface: 'whatsapp'}) : null)
        .catch((err: any) => { console.error('FOOD_ORDER_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (orderReply?.text) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', orderReply.text)
        await sendWhatsAppMessage(from, orderReply.text)
        return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
      }
    }
    // 5 Dec (owner: full booking). A time or BOOK TABLE binds only while Gogo's last message was the table times or
    // the booking summary; otherwise the module returns nothing and the message carries on as usual.
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /^\s*(?:(?:book|reserve)\s+(?:(?:it|the table|a table)\s+)?(?:(?:for|at)\s+)?)?\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)\s*[.!]*\s*$|^\s*book\s+(?:the\s+)?table\s*[.!]*\s*$/i.test(originalText)) {
      const tableReply: any = await import('@/lib/commerce/swiggy-dineout-book').then((m: any) => typeof m?.tryTableBookingReply === 'function' ? m.tryTableBookingReply({telegramId: resolvedUser.telegramId, text: originalText, surface: 'whatsapp'}) : null)
        .catch((err: any) => { console.error('SWIGGY_TABLE_BOOK_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (tableReply?.text) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', tableReply.text)
        await sendWhatsAppMessage(from, tableReply.text)
        return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
      }
    }
    // 5 Dec production: "What is in my Swiggy cart" was answered by general chat ("I can't see your cart"). Read-only.
    if (!forwardedMessage && !preserveFriendFlow && /^\s*(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+)?(?:(?:can|could)\s+you\s+)?(?:what|show|view|check|see|read|open)\b[^\n]{0,60}\bcart\b/i.test(originalText)) {
      const cartView: any = await import('@/lib/commerce/swiggy-cart-view').then((m: any) => typeof m?.trySwiggyCartView === 'function' ? m.trySwiggyCartView({telegramId: resolvedUser.telegramId, text: originalText}) : null)
        .catch((err: any) => { console.error('SWIGGY_CART_VIEW_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (cartView?.text) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', cartView.text)
        await sendWhatsAppMessage(from, cartView.text)
        return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
      }
    }
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /^(?:(?:hey\s+)?gogo[,\s]+)?(?:please\s+|pls\s+)?(?:(?:can|could|will)\s+you\s+)?(?:please\s+)?(?:order|buy|get|add|find|show\s+(?!(?:me\s+)?(?:my|all|the|our|your)\b)|i\s|i')/i.test(originalText) && !/\b(?:swiggy|instamart|dineout|scenes|zomato|zepto|blinkit)\b/i.test(originalText)) {
      const chooser: any = await import('@/lib/commerce/provider-choice').catch(() => null)
      const ready = typeof chooser?.defaultProviderReady === 'function' ? await chooser.defaultProviderReady(resolvedUser.telegramId) : false
      const kind = ready && typeof chooser?.classifyCommerceAsk === 'function' ? chooser.classifyCommerceAsk(originalText) : null
      const sentence = kind === 'grocery' ? chooser.groceryOrderSentence(originalText) : null
      const defaulted: any = kind === 'food'
        ? await import('@/lib/commerce/swiggy-food-chat').then((m: any) => m.trySwiggyFoodChat({telegramId: resolvedUser.telegramId, text: originalText, defaultProvider: true, surface: 'whatsapp'})).catch((err: any) => { console.error('SWIGGY_FOOD_CHAT_FAILED:', String(err?.message || err).slice(0, 160)); return null })
        : sentence
          ? await import('@/lib/commerce/instamart-chat').then((m: any) => m.tryInstamartChat({telegramId: resolvedUser.telegramId, text: sentence, surface: 'whatsapp'})).catch((err: any) => { console.error('INSTAMART_CHAT_FAILED:', String(err?.message || err).slice(0, 160)); return null })
          : null
      if (defaulted?.text) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', defaulted.text)
        await sendWhatsAppMessage(from, defaulted.text)
        return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
      }
    }
    // 4 Dec: tables and events with no provider named, for accounts with Swiggy connected (see provider-choice.ts).
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /\btables?\b.{0,80}\b(?:at|in)\s+\S|\b(?:concerts?|gigs?|live\s+music|comedy|stand-?up|part(?:y|ies)|karaoke|open\s+mics?|workshops?|festivals?|events?)\b.{0,60}\b(?:in|near|around)\s+\S/i.test(originalText) && !/\b(?:remind|reminder|calendar|meetings?|schedule|invite|rsvp|my|add|create|flight|hotel|train|cab|mail|inbox|connected|accounts?|watch|monitor|saved?)\b/i.test(originalText) && !/\b(?:swiggy|instamart|dineout|scenes|zomato|zepto|blinkit)\b/i.test(originalText)) {
      const chooser: any = await import('@/lib/commerce/provider-choice').catch(() => null)
      const table = typeof chooser?.tableSentence === 'function' ? chooser.tableSentence(originalText) : null
      const scene = !table && typeof chooser?.eventsSentence === 'function' ? chooser.eventsSentence(originalText) : null
      const outing: any = (table || scene) && typeof chooser?.defaultProviderReady === 'function' && await chooser.defaultProviderReady(resolvedUser.telegramId)
        ? await (table
          ? import('@/lib/commerce/swiggy-dineout-chat').then((m: any) => m.trySwiggyDineoutChat({telegramId: resolvedUser.telegramId, text: table}))
          : import('@/lib/commerce/swiggy-scenes-chat').then((m: any) => m.trySwiggyScenesChat({telegramId: resolvedUser.telegramId, text: scene}))).catch((err: any) => { console.error('SWIGGY_OUTING_FAILED:', String(err?.message || err).slice(0, 160)); return null })
        : null
      // A table ask that never named Dineout, for a venue Dineout does not list or has no slots for, continues to the
      // venue's own booking page.
      if (outing?.text && !(table && (outing.notFound || outing.noSlots))) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', outing.text)
        await sendWhatsAppMessage(from, outing.text)
        return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
      }
    }
    const dineout = !forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /\bdineout\b/i.test(originalText)
      ? await import('@/lib/commerce/swiggy-dineout-chat').then(module => module.trySwiggyDineoutChat({telegramId: resolvedUser.telegramId, text: originalText}))
      // Swiggy Scenes (events) is a read-only lookup with the same shape of reply.
      : !forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && /\bscenes\b/i.test(originalText)
        ? await import('@/lib/commerce/swiggy-scenes-chat').then(module => module.trySwiggyScenesChat({telegramId: resolvedUser.telegramId, text: originalText}))
        : null
    if (dineout) {
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', dineout.text)
      await sendWhatsAppMessage(from, dineout.text)
      return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
    }
    const instamartLookup = !forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && text === originalText && /\binstamart\b/i.test(text)
      ? await import('@/lib/commerce/instamart-chat').then(module => module.tryInstamartLookup?.(resolvedUser.telegramId, text)).catch(() => null)
      : null
    if (instamartLookup) {
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', instamartLookup.text)
      await sendWhatsAppMessage(from, instamartLookup.text)
      return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
    }
    if (!forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && text === originalText && /^what (?:heading|title) did you find\b/i.test(text)) {
      const recalled = await import('@/lib/agent/browser-result-recall').then(module => module.tryRecallBrowserMetadata(resolvedUser.telegramId, text))
      if (recalled) {
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',recalled)
        await sendWhatsAppMessage(from,recalled)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }
    const readNamedSwiggyFood = async (request: string, explicitProvider = false) => {
      if (!/\bswiggy\b/i.test(request) || /\b(?:instamart|dineout)\b/i.test(request)) return null
      return import('@/lib/commerce/swiggy-food-chat').then(m => m.trySwiggyFoodChat({ telegramId: resolvedUser.telegramId, text: request, explicitProvider }))
        .catch((err: any) => { console.error('SWIGGY_FOOD_CHAT_FAILED:', String(err?.message || err).slice(0, 160)); return null })
    }
    const checkedFoodText = !forwardedMessage && !preserveFriendFlow && !incoming.wasVoice && text === originalText ? text : null
    const namedSwiggyFood = checkedFoodText === null ? null : await readNamedSwiggyFood(checkedFoodText, true)
    if (namedSwiggyFood) {
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', namedSwiggyFood.text)
      await sendWhatsAppMessage(from, namedSwiggyFood.text)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }
    // Context-first brain (lib/agent/brain.ts): reads the conversation and saved context BEFORE any keyword rule.
    // It answers, asks one question, or rewrites the message into an explicit instruction for the handlers below.
    // Canary users only; exact commands (yes/approve/1/2/3) and any failure keep today's pipeline untouched.
    // 29 Oct: phone-call commands ("test call me", "call <venue> and book…", "yes call") go to the call flow; the brain
    // had answered "Call … and book" with "I can't make calls".
    // 17 Nov: a call for any other ask (room, appointment, enquiry) also counts, decided by the call parser itself so
    // an ordinary "call mom and ask about lunch" keeps the brain and the reminder path (review, PR #1534).
    const callCommand = /^\s*(?:(?:do\s+a\s+)?test\s+call|make\s+a\s+test\s+call|call\s+me\s+(?:to|for\s+a)\s+test|(?:please\s+)?(?:call|phone|ring)\s+(?!me\b).{2,80}?\s+(?:and|to)\s+(?:book|reserve)\b|(?:yes[,!]?\s*)?(?:please\s+)?(?:go\s+ahead\s+and\s+)?call(?:\s+them|\s+now)?[.!]?\s*$|redial\b|(?:please\s+)?(?:call|try)\s+(?:them\s+)?again\b)/i.test(text)
      || (/^\s*(?:[a-z,!']+\s+){0,6}(?:call|phone|ring)\s/i.exec(text) !== null && await import('@/lib/agent/voice-call').then(m => m.isCallRequestFor(String(resolvedUser.telegramId), text), () => false))
    // An owner-confirmed phone reply is not a dial instruction; it produces only an approval-bound call plan.
    // Forwards, friend flows and approval messages are never consumed as phone-number replies.
    if(!forwardedMessage&&!preserveFriendFlow&&!approvalIntent(text)&&/^\+?[\d\s().-]{9,24}$/.test(text)){
      const numberMod:any=await import('@/lib/agent/voice-call').catch(()=>null)
      if(numberMod?.isGeneralCallNumberReply&&await numberMod.isGeneralCallNumberReply(String(resolvedUser.telegramId),text)){
        const plan=await numberMod.tryVoiceCall({actor:{userId:String(resolvedUser.id),legacyTelegramId:resolvedUser.telegramId,whatsappId:String(resolvedUser.whatsappId||from),name:resolvedUser.name||profileName||'Gogo'},text,surface:'whatsapp'}).catch(()=>null)
        if(plan){
          await saveConversation(resolvedUser.telegramId,'user',text)
          await saveConversation(resolvedUser.telegramId,'assistant',plan.text)
          await sendWhatsAppMessage(from,plan.text)
          return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
        }
      }
    }
    // 21 Nov: "run a self-diagnostic" / "health check" gets a read-only report before goal intake, the brain or the
    // planner can turn it into a plan or a task (lib/agent/system-diagnostic). Review (PR #1559): never for a forwarded
    // message, a friend-reminder flow or an approval reply, which keep their own handlers. Imported only on a likely ask.
    if (!preserveFriendFlow && !forwardedMessage && !approvalIntent(text) && text.length <= 400 && /diagnos|health[\s-]?check|self[\s-]?(?:test|check)|system|status\s+check|sanity\s+check|everything\s+(?:working|running|up|healthy)|are\s+you\s+(?:working|up|ok|okay|fine|alright|all\s+right|running|healthy)|(?:askgogo|gogo)\s+(?:working|up|ok|okay|fine|alright|running|healthy|status)|(?:tum|aap|tu|gogo)\s+(?:theek|thik|thick|ok|okay|kaam\s+kar|chal\s+rah)|khud|apne\s+aap|services|yourself|pairing|persistence|watchers|integrations|connected\s+services|approvals|memory|voice/i.test(text)) {
      const diag: any = await import('@/lib/agent/system-diagnostic').then(async m => m.trySystemDiagnostic(await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), whatsappId: resolvedUser.whatsappId || from, surface: 'whatsapp' }), text)).catch(() => null)
      if (diag) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', diag.text)
        await sendWhatsAppMessage(from, diag.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    // Goal-to-Done (Addendum 5): a message with several goals ("organize a birthday, check flight prices, prepare three
    // emails…") becomes one plan of who does what, before any single-goal hook (Events included) takes one piece of it.
    // Also its replies (missing details, "get it done") while that plan is open. Owners in GOGO_GOAL_INTAKE only; null
    // means routing continues unchanged. Every goal it starts goes through its own tool's approvals.
    if (!preserveFriendFlow && !callCommand && !forwardedMessage && !approvalIntent(text) && process.env.VERCEL_ENV && process.env.GOGO_GOAL_INTAKE) {
      const intake = await import('@/lib/agent/goal-intake')
      if (intake.goalIntakeEnabledFor(String(resolvedUser.telegramId))) {
        const goalReply = await (async () => {
          const goalActor = await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), whatsappId: resolvedUser.whatsappId || from, surface: 'whatsapp' })
          const { after } = await import('next/server')
          return intake.tryGoalIntake(goalActor, text, { timezone: (resolvedUser as any).timezone || undefined, background: work => after(work), send: async t => { await sendWhatsAppMessage(from, t); await saveConversation(resolvedUser.telegramId, 'assistant', t).catch(() => {}) } })
        })().catch((e: any) => { console.error('GOAL_INTAKE_ENTRY_FAILED:', String(e?.code || e?.name || 'error').slice(0, 60)); return null })
        if (goalReply) {
          await saveConversation(resolvedUser.telegramId, 'user', text)
          await saveConversation(resolvedUser.telegramId, 'assistant', goalReply)
          await sendWhatsAppMessage(from, goalReply)
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }
      }
    }
    // The plan did not take the message: a reply to an older alert is read now, as it would have been.
    if (threadReplyAfterGoalPlan) {
      const threaded = await threadReplyAfterGoalPlan()
      if (threaded) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', threaded)
        await sendWhatsAppMessage(from, threaded)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    // AskGogo Events (Addendum 4), for owners in GOGO_EVENTS_OWNERS. 10 Nov live: "Plan Divya's birthday on 22 November at
    // 5 pm for 20 people" was answered by understand-first's planner, because the Events hook sat in
    // processIncomingMessage, after the brain and understand-first. A message that is itself about an event is offered
    // here, before them (offerEventsEarly: typed by an owner, not forwarded, not an approval or a bare number). Replies to
    // the draft and yes to Events' own question still go to the later hook, after approvals and the registry. Null means
    // routing continues unchanged. Nothing is sent to any guest from here.
    let eventsCheckedFor: string | null = null
    if (!preserveFriendFlow && !callCommand && process.env.VERCEL_ENV && (process.env.GOGO_EVENTS === '1' || process.env.GOGO_EVENTS_OWNERS)) {
      const entry = await import('@/lib/events/entry')
      if (entry.offerEventsEarly({ owner: String(resolvedUser.telegramId), text, forwarded: Boolean(forwardedMessage), approval: Boolean(approvalIntent(text)), reservation: isRestaurantReservationRequest(text) || isRestaurantAvailabilityRequest(text) || isSportsVenueRequest(text) })) {
        eventsCheckedFor = text
        const eventReply = await (async () => {
          const eventActor = await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), whatsappId: resolvedUser.whatsappId || from, surface: 'whatsapp' })
          return entry.tryEventAsk(eventActor, text, 'whatsapp')
        })().catch((e: any) => { console.error('EVENT_WHATSAPP_ENTRY_FAILED:', String(e?.code || e?.name || 'error').slice(0, 60)); return null })
        if (eventReply) {
          // Shadow comparison for the looping brain (owner only, off unless GOGO_BRAIN_LOOP_USERS is set; never replies).
          if (process.env.GOGO_BRAIN_LOOP_USERS || process.env.GOGO_BRAIN_LOOP_LIVE_USERS) await import('@/lib/agent/brain').then(m => m.scheduleLoopShadow({ phone: from, telegramId: resolvedUser.telegramId, text, name: resolvedUser.name || profileName, timezone: (resolvedUser as any).timezone || null, userId: String(resolvedUser.id), whatsappId: String(resolvedUser.whatsappId || from), forwarded: Boolean(forwardedMessage), surface: 'whatsapp' }, null, 'events')).catch(() => {})
          // Plain words for the draft status header (lib/agent/voice.ts: by rule, no model; off unless GOGO_VOICE lists the owner).
          const eventSaid = process.env.GOGO_VOICE ? await import('@/lib/agent/voice').then(m => m.inGogosVoice({ owner: String(resolvedUser.telegramId), reply: eventReply, kind: 'events' }), () => eventReply) : eventReply
          await saveConversation(resolvedUser.telegramId, 'user', text)
          await saveConversation(resolvedUser.telegramId, 'assistant', eventSaid)
          await sendWhatsAppMessage(from, eventSaid)
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }
      }
    }
    // 17 Nov live: Gogo's own follow-up asked "Has it been handled?" and the owner's "Yes" got "I'm not sure what
    // you're saying yes to". A short yes/no right after a follow-up answers it. This sits before the brain because
    // the follow-up text is not in the conversation, so the brain cannot know what "Recharged" refers to. The handler
    // returns null unless the follow-up was the last thing sent (no chat, no reminder since); then nothing changes.
    if (!preserveFriendFlow && !callCommand && isFollowUpAnswer(text)) {
      const followUpAnswer = await import('@/lib/agent/follow-ups').then(m => m.handleFollowUpAnswer(String(resolvedUser.telegramId), text), () => null)
      if (followUpAnswer) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', followUpAnswer)
        await sendWhatsAppMessage(from, followUpAnswer)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    if (/^(?:remember|show|forget) (?:my )?dated preference\b/i.test(text)) {
      const reply = !forwardedMessage && !incoming.wasVoice && text === originalText
        ? await (await import('@/lib/agent/dated-preferences')).handleDatedPreference(
          resolvedUser.telegramId, text, 'whatsapp', (resolvedUser as any).timezone || undefined)
        : 'Type the dated preference command directly to manage it.'
      await sendWhatsAppMessage(from, reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }
    const explicitMemoryForget = !forwardedMessage && /^forget\s+that\s+\S/i.test(text.trim())
    const explicitGmailSearch = !forwardedMessage && /^(?:please\s+)?(?:search\s+(?:my\s+)?(?:connected\s+)?(?:gmail|inbox)\s+for|find\s+(?:my\s+)?e-?mails?\s+(?:from|about))\b/i.test(text.trim())
    const explicitFlightResearch = !forwardedMessage && /^(?:please\s+)?find\s+(?:(?:me|non[- ]?stop|direct|one[- ]way)\s+)*flights?\s+from\b/i.test(text.trim()) && /[.!?]\s+do not book[.!]?$/i.test(text.trim())
    // Front door, live (owner's decision, 9 Dec): for an owner listed in GOGO_BRAIN_FRONT_DOOR_LIVE (off unless set) the
    // model sees a typed message first. It may look things up (web, the person's events and calendar) and set the
    // person's own reminders; every other job it hands back, and then the handlers below run exactly as before. It sits where the
    // existing brain call sits: after saved-trip memory, phone replies and event asks, before every general handler. Orders,
    // payments, bookings and approvals are never done here. One reply: if it answers, nothing below runs.
    if (!preserveFriendFlow && !callCommand && !explicitMemoryForget && !explicitGmailSearch && !explicitFlightResearch && process.env.GOGO_BRAIN_FRONT_DOOR_LIVE && numMedia <= 0 && !incoming.wasVoice && text) {
      let passedOn: string | null = null
      const looked = await import('@/lib/agent/brain').then(m => m.frontDoorLiveReply({ phone: from, telegramId: resolvedUser.telegramId, text, name: resolvedUser.name || profileName, timezone: (resolvedUser as any).timezone || null, userId: String(resolvedUser.id), whatsappId: String(resolvedUser.whatsappId || from), forwarded: forwardedMessage, inboundSid: inboundMessageSid, onHandOff: (command: string) => { passedOn = command } }), () => null)
      if (looked) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', looked)
        await sendWhatsAppMessage(from, looked)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
      // The model handed a booking or an order back with the sentence it should start from (details that lived in the
      // conversation, spelled out). The handlers below run on that sentence; they still show the details and wait for the
      // person's own confirming word. The sentence can never contain one (checked in frontDoorLiveReply).
      if (passedOn) { console.log('BRAIN_FRONT_DOOR_PASS_ON:', JSON.stringify({ chars: String(passedOn).length })); text = String(passedOn) }
    }
    if (!preserveFriendFlow && !callCommand && !explicitMemoryForget && !explicitGmailSearch && !explicitFlightResearch && (globalThis as any).process?.env?.GOGO_BRAIN !== 'off' && ((globalThis as any).process?.env?.GOGO_BRAIN_USERS || (globalThis as any).process?.env?.VERCEL_ENV === 'production')) {
      const brain = await import('@/lib/agent/brain').then(m => m.runBrain({ phone: from, telegramId: resolvedUser.telegramId, text, name: resolvedUser.name || profileName, timezone: (resolvedUser as any).timezone || null, userId: String(resolvedUser.id), whatsappId: String(resolvedUser.whatsappId || from), surface: 'whatsapp', forwarded: forwardedMessage,directLiteral:!forwardedMessage&&!incoming.wasVoice&&text===originalText })).catch((err: any) => { console.error('BRAIN_FAILED:', String(err?.message || err).slice(0, 160)); return null })
      if (brain?.reply) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', brain.reply)
        await sendWhatsAppMessage(from, brain.reply)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
      if (brain?.text) text = brain.text
    }
    // 29 Oct live (web): a price alert became a daily manual-check reminder. A price alert is a watch; lazy and
    // pre-filtered so the strict route harnesses never load the module for other messages.
    // 29 Oct live (WhatsApp): "Yes" to "include offers or listed price only?" skipped this block (no "below ₹")
    // and reached chat, which falsely said "I'll track it". Short replies to that question are checked here too.
    const priceNew = /\b(?:below|under|less\s+than|lower\s+than|cheaper\s+than)\b/i.test(text) && /(?:₹|\brs\.?|\binr\b|\d{3,})/i.test(text)
    const priceReply = text.length <= 60 && /^\s*(?:yes|yeah|yep|yup|ok|okay|sure|no|nope|both|either|any|haan|ha|listed|with\s+offers|offers|incl\w*\s+offers|without\s+offers|excl\w*\s+offers|\d{2,4}\s*gb|\d\s*tb|not\s+applicable|n\/?a)\b/i.test(text)
    if ((priceNew || priceReply) && (globalThis as any).process?.env?.VERCEL_ENV) {
      const wc: any = await import('@/lib/agent/watch-command').catch(() => null)
      if (priceReply || wc?.parsePriceWatchCommand?.(text)) {
        const actorForWatch: any = { userId: String(resolvedUser.id), legacyTelegramId: resolvedUser.telegramId, name: resolvedUser.name || profileName, whatsappId: String(resolvedUser.whatsappId || from) }
        const pw = await Promise.resolve().then(() => wc.tryRunPriceWatchClarification({ actor: actorForWatch, surface: 'whatsapp', text })).catch((err: any) => { console.error('PRICE_WATCH_EARLY_FAILED:', String(err?.message || err).slice(0, 160)); return null })
        if (pw?.text) {
          await saveConversation(resolvedUser.telegramId, 'user', text)
          await saveConversation(resolvedUser.telegramId, 'assistant', pw.text)
          await sendWhatsAppMessage(from, pw.text)
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }
      }
    }

    // "Order milk on Swiggy Instamart" via the user's connected Swiggy account: three in-stock options, and a
    // 1/2/3 reply binds only while that list is Gogo's latest reply. Lazy so strict harnesses keep their maps.
    // Cheap pre-filter: only an Instamart mention or a bare 1/2/3-style pick loads the module.
    const instamartChat: any = ((/\binstamart\b/i.test(text)||/^\s*(?:(?:add|pick|choose|select|take)\s+)?(?:the\s+)?(?:(?:option|number|no\.?|item)\s*)?#?\s*(?:[123](?:st|nd|rd)?|first|second|third)(?:\s+(?:one|option|item))?(?:\s+please)?\s*[.!]?\s*$/i.test(text)) ? await import('@/lib/commerce/instamart-chat').catch(() => null) : null)
    const instamart = typeof instamartChat?.tryInstamartChat === 'function' ? await Promise.resolve().then(() => instamartChat.tryInstamartChat({ telegramId: resolvedUser.telegramId, text, surface: 'whatsapp' })).catch((err: any) => { console.error('INSTAMART_CHAT_FAILED:', String(err?.message || err).slice(0, 160)); return null }) : null
    if (instamart) {
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', instamart.text)
      await sendWhatsAppMessage(from, instamart.text)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // 22 Nov: Swiggy Food (read-only search and menu, then the Swiggy app). Returns null while Swiggy access is off.
    const swiggyFood = text === checkedFoodText ? null : await readNamedSwiggyFood(text)
    if (swiggyFood) {
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', swiggyFood.text)
      await sendWhatsAppMessage(from, swiggyFood.text)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // Phone calls (Bolna): a call plan needs an explicit "yes call"; "test call me" rings the owner's own phone.
    const voiceMod: any = (/^\s*(?:yes[,!]?\s*)?(?:please\s+)?(?:go\s+ahead\s+and\s+)?(?:call|redial|phone|ring|test\s+call|do\s+a\s+test\s+call|make\s+a\s+test\s+call|place\s+the\s+call|try\s+again)\b|^\s*(?:no|don'?t\s+call|do\s+not\s+call|cancel\s+(?:the\s+)?call)[.!]?\s*$/i.test(text) || callCommand || (/^\s*(?:yes|yeah|yep|yup|ok|okay|sure|go\s+ahead|do\s+it|please\s+do|haan|ha)(?:\s+please)?[.!]*\s*$/i.test(text) && await callPlanWasLastReply(resolvedUser.telegramId))) ? await import('@/lib/agent/voice-call').catch(() => null) : null
    const voice = typeof voiceMod?.tryVoiceCall === 'function' ? await Promise.resolve().then(() => voiceMod.tryVoiceCall({ actor: { userId: String(resolvedUser.id), legacyTelegramId: resolvedUser.telegramId, whatsappId: String(resolvedUser.whatsappId || from), name: resolvedUser.name || profileName || 'Gogo' }, text, surface: 'whatsapp' })).catch((err: any) => { console.error('VOICE_CALL_FAILED:', String(err?.message || err).slice(0, 160)); return null }) : null
    if (voice) {
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', voice.text)
      await sendWhatsAppMessage(from, voice.text)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    const contentDraft = await tryRunContentWorkflow({userId: String(resolvedUser.id), legacyTelegramId: resolvedUser.telegramId,
      whatsappId: String(resolvedUser.whatsappId || from), name: resolvedUser.name || profileName || 'Gogo'}, text, inboundMessageSid)
    if (contentDraft) {
      await sendWhatsAppMessage(from, contentDraft.text)
      return new NextResponse(emptyTwiml(), {status: 200, headers: {'Content-Type': 'text/xml'}})
    }

    // A multiline WhatsApp bubble can contain separate retailer reads and a
    // delegated reminder or reminder lookup. Preserve shared read restrictions.
    // Route each recognised line before whole-message intent
    // handlers can collapse all of them into a single search or reminder.
    const compoundReplies = await runCompoundShoppingFriendRequests(text, {
      checkPrice: async stepText => {
        const comparison = await tryPriceComparison({telegramId: resolvedUser.telegramId, text: stepText, surface: 'whatsapp'})
        if (!comparison) throw new Error('compound_price_unhandled')
        await saveConversation(resolvedUser.telegramId, 'user', stepText)
        await saveConversation(resolvedUser.telegramId, 'assistant', comparison.text)
        return comparison.text
      },
      prepareFriend: async (stepText, index) => {
        const reminder = await processIncomingMessage({channel: 'whatsapp', externalUserId: from,
          text: stepText, userName: profileName, messageType: 'text',
          messageId: inboundMessageSid ? `${inboundMessageSid}:${index}` : null})
        return reminder.text
      },
      readReminders: async (stepText, index) => {
        const reminder = await tryRunWhatsAppJevSpecialist({user: resolvedUser, text: stepText,
          messageId: inboundMessageSid ? `${inboundMessageSid}:${index}` : null, intent: 'reminder_read'})
        if (!reminder) throw new Error('compound_reminder_read_unhandled')
        await saveConversation(resolvedUser.telegramId, 'user', stepText)
        await saveConversation(resolvedUser.telegramId, 'assistant', reminder.text)
        return reminder.text
      },
      onError: (error, kind, index) => console.error('WHATSAPP_COMPOUND_STEP_FAILED:',
        {kind, index, error: error instanceof Error ? error.message : String(error)}),
    })
    if (compoundReplies) {
      for (const reply of compoundReplies) await sendWhatsAppMessage(from, reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    const typedReply=await tryTypedTimeRouting({actor:{userId:String(resolvedUser.id),legacyTelegramId:Number(resolvedUser.telegramId),whatsappId:String(resolvedUser.whatsappId||from),name:resolvedUser.name||'Gogo'},text,surface:'whatsapp',messageId:inboundMessageSid||null})
    if(typedReply){
      await saveConversation(resolvedUser.telegramId,'user',text)
      await saveConversation(resolvedUser.telegramId,'assistant',typedReply.text)
      await sendWhatsAppMessage(from,typedReply.text)
      return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
    }
    const brainReply = await trySameBrainIntrospection({ actor: { legacyTelegramId: Number(resolvedUser.telegramId) }, text })
    if (brainReply) {
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', brainReply.text)
      await sendWhatsAppMessage(from, brainReply.text)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    const scheduleRequest = detectReadOnlyScheduleRequest(text)
    if (scheduleRequest) {
      const actor = await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), surface: 'whatsapp' })
      const summary = await readTomorrowSchedule({ actor, scope: scheduleRequest.scope, text })
      await recordDecisionLearning({ actor, text, domain: 'calendar', handler: 'read-only-schedule', decisionId: inboundMessageSid || null, outcome: summary.calendarReadVerified ? 'verified_success' : 'unknown', verified: summary.calendarReadVerified }).catch(() => {})
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', summary.text)
      await sendWhatsAppMessage(from, summary.text)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    let brainObservation:ShadowBrainObservation|null=null
    try {
      const shadowActor = await resolveAgentActor({ telegramId:String(resolvedUser.telegramId), surface:'whatsapp' })
      brainObservation = await observeShadowBrainTurn({
        actor:shadowActor,
        surface:'whatsapp',
        text,
        eventId:inboundMessageSid || null,
      })
      const explicitOpenLoop=await captureExplicitOpenLoopFromTurn({ actor:shadowActor, text }).catch((err:any)=>{
        console.error('OPEN_LOOP_CAPTURE_FAILED:', String(err?.message || err).slice(0,180))
        return null
      })
      if(!explicitOpenLoop){
        await captureJevOpenLoopFromTurn({ actor:shadowActor, text, jev:brainObservation?.jev }).catch((err:any)=>
          console.error('OPEN_LOOP_JEV_CAPTURE_FAILED:', String(err?.message || err).slice(0,180))
        )
      }
      await autoResolveOpenLoopsFromTurn({ actor:shadowActor, text, jev:brainObservation?.jev }).catch((err:any)=>
        console.error('OPEN_LOOP_AUTO_RESOLVE_FAILED:', String(err?.message || err).slice(0,180))
      )
    } catch (shadowError:any) {
      console.error('SHADOW_BRAIN_WHATSAPP_FAILED:', String(shadowError?.message || shadowError).slice(0,180))
    }

    if (isReceiptItemizeCommand(text)) {
      const reply = await handleReceiptItemizeCommand(from, text)
      if (reply) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', reply)
        await sendWhatsAppMessage(from, reply)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // A bare digit answers the nutrition goal menu only when that menu was the last reply.
    // Any other bare digit (for example "1" for a numbered list of places) carries on routing.
    if (/^[1-5]$/.test(text.trim())) {
      const { data: lastBotMsg } = await supabaseAdmin
        .from('conversations')
        .select('content')
        .eq('telegram_id', resolvedUser.telegramId)
        .eq('role', 'assistant')
        .order('created_at', { ascending: false })
        .limit(1)
        .single()
      const lastContent = (lastBotMsg?.content || '').toLowerCase()
      const isNutritionContext = lastContent.includes('nutrition goal') || lastContent.includes('working towards') ||
        lastContent.includes('lose weight') || lastContent.includes('build muscle') ||
        lastContent.includes('balanced & healthy') || lastContent.includes('maintenance') ||
        lastContent.includes('calorie deficit') || lastContent.includes('calorie surplus')
      if (isNutritionContext) {
        const nutritionReply = await handleNutritionGoalSelection(resolvedUser.telegramId, text)
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', nutritionReply)
        await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: text, reply: nutritionReply })
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    if (isSaveLastContextCommand(text)) {
      const reply = await buildSaveLastContextReply({ telegramId: resolvedUser.telegramId, text })
      await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: text, reply })
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    const yesFollowup = /^(yes|yeah|yep|haan|ok|okay|create reminders|add reminders)( .*)?$/i.test(text)
    if (yesFollowup && !preserveFriendFlow) {
      const meetingReminderReply = await createMeetingActionReminders({ telegramId: resolvedUser.telegramId, whatsappTo: from })
      if (meetingReminderReply) {
        await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
        await saveConversation(resolvedUser.telegramId, 'assistant', meetingReminderReply)
        await sendWhatsAppMessage(from, meetingReminderReply)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    if (!incoming.wasVoice && isTypedMeetingNotesCommand(text)) {
      try {
        await sendWhatsAppMessage(from, 'Preparing meeting notes...')
        const transcript = cleanTypedMeetingNotesText(text)
        const { summaryReply } = await buildMeetingNotesReply({ telegramId: resolvedUser.telegramId, transcript, caption: 'Typed meeting notes' })
        const reply = summaryReply
        await saveConversation(resolvedUser.telegramId, 'user', `[typed meeting notes] ${transcript.slice(0, 500)}`)
        await saveConversation(resolvedUser.telegramId, 'assistant', reply)
        await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: text, reply })
      } catch (error: any) {
        console.error('WHATSAPP_TYPED_MEETING_NOTES_FAILED:', error?.message || error)
        await sendWhatsAppMessage(from, `I couldn't turn that into meeting notes.\n\nTry starting with: *Meeting notes:* followed by the discussion and action items.`)
      }
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // ── Voice translation (voice note + caption "translate" or "translate to Hindi") ──
    if (incoming.wasVoice && /^translate/i.test(bodyText.trim())) {
      const targetLang = parseTargetLanguage(bodyText)
      await sendWhatsAppMessage(from, `🌐 Translating to ${targetLang}...`)
      const result = await translateText({ text: originalText, targetLanguage: targetLang })
      const reply = (
        `🎤 *Voice note heard:*
_"${originalText}"_

` +
        buildTranslationReply({ ...result, originalText })
      )
      await saveConversation(resolvedUser.telegramId, 'user', `[voice translate] ${originalText}`)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: originalText, reply })
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    if (incoming.wasVoice && shouldTreatAudioAsMeeting({ caption: bodyText, transcript: originalText })) {
      try {
        await sendWhatsAppMessage(from, '🎙️ Transcribing your meeting...\n_Speaker detection + multilingual support enabled_')

        // Re-fetch audio for AssemblyAI speaker diarization
        const mediaUrl0 = String(formData.get('MediaUrl0') || '')
        const contentType0 = String(formData.get('MediaContentType0') || 'audio/ogg')
        let txResult = null

        if (mediaUrl0) {
          const audioMedia = await downloadTwilioWhatsappInboundMedia({
            mediaUrl: mediaUrl0, accountSid: process.env.TWILIO_ACCOUNT_SID,
            authToken: process.env.TWILIO_AUTH_TOKEN, kind: 'audio',
          })
          if (audioMedia) {
            txResult = await transcribeMeeting({ audioBuffer: audioMedia.arrayBuffer, contentType: audioMedia.contentType, isMeeting: true })
          }
        }

        const { summaryReply, transcriptChunks, speakerPrompt } = await buildMeetingNotesReply({
          telegramId: resolvedUser.telegramId,
          transcript: originalText,
          speakerTranscript: txResult?.formattedWithSpeakers,
          detectedLanguage: txResult?.detectedLanguage,
          speakerCount: txResult?.speakerCount,
          caption: bodyText,
        })

        await saveConversation(resolvedUser.telegramId, 'user', `[meeting audio] ${bodyText || originalText.slice(0, 300)}`)
        await saveConversation(resolvedUser.telegramId, 'assistant', summaryReply)

        // Send summary first
        await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: bodyText || '[meeting audio]', reply: summaryReply })

        // Then send full transcript as separate message(s)
        for (const chunk of transcriptChunks) {
          await sendWhatsAppMessage(from, chunk)
        }

        // Ask for speaker names if multiple speakers detected
        if (speakerPrompt) {
          await new Promise(r => setTimeout(r, 1500)) // brief pause before asking
          await sendWhatsAppMessage(from, speakerPrompt)
        }
      } catch (error: any) {
        console.error('WHATSAPP_MEETING_NOTES_FAILED:', error?.message || error)
        await sendWhatsAppMessage(from, `I couldn't summarize that meeting audio clearly.\n\nTry a shorter recording, or add caption: *meeting notes* when sending the audio.`)
      }
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // Memory bucket save/share must beat feature-routing (split/reminder) when text
    // contains a time like "...at 6pm" or "3pm". (1.5)
    {
      const bucketReply = await handleBucketCommand(resolvedUser.telegramId, text)
      if (bucketReply) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', bucketReply)
        await sendWhatsAppMessage(from, bucketReply)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // Open-loop / Attention commands are deterministic state reads/writes.
    // Give them first refusal before semantic feature routing so "what am I waiting on?"
    // cannot be mistaken for a generic question or reminder query.
    // 14 Nov follow-ups: "stop follow-ups" / "start follow-ups" also get first refusal (handled in the bridge).
    if (isOpenLoopQuery(text) || isOpenLoopResolutionCandidate(text) || isOpenLoopActionCandidate(text) || parseRunCancel(text) || isFollowUpCommand(text)) {
      const attentionAgent = await tryRunWhatsAppAttentionCommand({
        user:resolvedUser,
        text,
        messageId:inboundMessageSid||null,
      })
      if(attentionAgent){
        await recordShadowRouterOutcome({
          telegramId:resolvedUser.telegramId,
          surface:'whatsapp',
          eventId:inboundMessageSid,
          actualHandler:attentionAgent.handledBy||'open-loops',
          actualCapability:'orchestrator',
          status:attentionAgent.status||null,
          runId:attentionAgent.runId||null,
        }).catch(()=>{})
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',attentionAgent.text)
        await sendWhatsAppMessage(from,attentionAgent.text)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }

    // "Any update?", "what are you working on", "how's the Goa trip going" read the owner's tasks.
    // Pure gate first; a named ask with no matching task returns null and routing continues.
    if (parseTaskStatusQuery(text)) {
      const taskStatusAgent = await tryRunWhatsAppTaskStatus({ user: resolvedUser, text })
      if (taskStatusAgent) {
        await recordShadowRouterOutcome({ telegramId: resolvedUser.telegramId, surface: 'whatsapp', eventId: inboundMessageSid, actualHandler: taskStatusAgent.handledBy || 'task-status', actualCapability: 'orchestrator', status: taskStatusAgent.status || null, runId: taskStatusAgent.runId || null }).catch(() => {})
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', taskStatusAgent.text)
        await sendWhatsAppMessage(from, taskStatusAgent.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // Approve / Reject replies resolve the pending approval deterministically, before any
    // free-form routing. Previously "Approve" fell through to general chat, which replied
    // as if the action had started. If no approval is pending, this returns null and routing
    // continues unchanged.
    if (approvalIntent(text)) {
      const approvalAgent = await tryRunWhatsAppAgent({ user: resolvedUser, text, messageId: inboundMessageSid || null })
      if (approvalAgent) {
        await recordShadowRouterOutcome({ telegramId: resolvedUser.telegramId, surface: 'whatsapp', eventId: inboundMessageSid, actualHandler: approvalAgent.handledBy || 'whatsapp-agent-approval', actualCapability: 'browser', status: approvalAgent.status || null, runId: approvalAgent.runId || null }).catch(() => {})
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', approvalAgent.text)
        await sendWhatsAppMessage(from, approvalAgent.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // 19 Oct live: "1" right after "Reply approve 1 or reject 1" fell to general chat, which invented
    // "Booking confirmed". A bare number answering Gogo's numbered approval list asks approve or
    // reject for that item; it never decides by itself. No list on the table returns null.
    if (/^\s*["'“”‘’`]*#?\s*\d{1,2}\s*["'“”‘’`.!]*\s*$/.test(text)) {
      const numberAgent = await tryRunWhatsAppApprovalNumber({ user: resolvedUser, text })
      if (numberAgent) {
        await recordShadowRouterOutcome({ telegramId: resolvedUser.telegramId, surface: 'whatsapp', eventId: inboundMessageSid, actualHandler: numberAgent.handledBy, actualCapability: 'browser', status: numberAgent.status || null, runId: null }).catch(() => {})
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', numberAgent.text)
        await sendWhatsAppMessage(from, numberAgent.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // A short reply to the question Gogo just asked ("This Saturday 8pm" after "What time should I
    // book Toit for?") resumes THAT request before reservation, Jev clarification or feature
    // routing can read it as something new (19 Oct live: it became a reminder titled "This").
    // Approvals are resolved above and never here; two open questions get "which one?".
    // Understand-first runs right after this: the registry's deterministic binding always wins, and
    // understand-first reads the turn only when the registry had nothing (or the completed request after a rewrite).
    // Make: real slides and sheets and edits to the one just made (same as the dashboard).
    if (resolvedUser.id && resolvedUser.whatsappId && text.length <= 500 && (/^(?:hey\s+gogo[,!]?\s+)?(?:please\s+)?(?:can you\s+|could you\s+|pls\s+)?(?:make|create|build|prepare|draft|generate|put together|design)\b[\s\S]{0,100}\b(?:deck|slides|presentation|powerpoint|ppt|spreadsheet|sheet|excel|budget|expense tracker|cost breakdown)\b/i.test(text) || text.length <= 240 && /^(?:please\s+)?(?:can you\s+)?(?:make|change|set|add|remove|delete|drop|rename|shorten|replace|update|move|swap|increase|reduce|cut|put|use|merge|split|reword|rewrite|fix|turn|convert)\b/i.test(text) && await makeDocWasLastReply(resolvedUser.telegramId))) {
      const mk: any = await import('@/lib/make/store').catch(() => null)
      const actor = { userId: String(resolvedUser.id), legacyTelegramId: resolvedUser.telegramId, whatsappId: String(resolvedUser.whatsappId), name: resolvedUser.name || 'Gogo', timezone: (resolvedUser as any).timezone || undefined }
      const out: any = mk?.handleMakeDoc ? await Promise.resolve().then(() => mk.handleMakeDoc({ actor, text })).catch((err: any) => { console.error('MAKE_DOC_FAILED:', String(err?.message || err).slice(0, 160)); return null }) : null
      if (out?.text) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', out.text)
        await sendWhatsAppMessage(from, out.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    // "Plan my day tomorrow": a time-blocked plan (same as the dashboard).
    if (resolvedUser.id && resolvedUser.whatsappId && text.length <= 80 && /^(?:please\s+)?(?:can you\s+)?(?:help me\s+)?(?:plan|schedule|organi[sz]e|block out)\s+(?:out\s+)?(?:my\s+)?(?:day|today|tomorrow|morning|evening)\b/i.test(text)) {
      const dp: any = await import('@/lib/agent/day-plan').catch(() => null)
      const which = dp?.dayPlanRequest?.(text)
      const actor = { userId: String(resolvedUser.id), legacyTelegramId: resolvedUser.telegramId, whatsappId: String(resolvedUser.whatsappId), name: resolvedUser.name || 'Gogo', timezone: (resolvedUser as any).timezone || undefined }
      const out = which === 'tomorrow' ? await Promise.resolve().then(() => dp.buildDayPlan(actor, which)).catch((err: any) => { console.error('DAY_PLAN_FAILED:', String(err?.message || err).slice(0, 160)); return null }) : null
      if (typeof out === 'string' && out) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', out)
        await sendWhatsAppMessage(from, out)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    // Dated stay requests skip this shortcut (mirrors lib/agent/dated-stay.ts, inlined because route harnesses stub imports).
    // Local places: Google local results in the area asked (same as the dashboard).
    if (text.length <= 200 && !(/\b(?:hotels?|stays?|resorts?|homestays?|hostels?)\b/i.test(text)&&/\b\d{1,2}(?:st|nd|rd|th)?\s*(?:to|-|–|until|till)\s*\d{1,2}(?:st|nd|rd|th)?\s+[a-z]{3,9}\b|\b\d{4}-\d{2}-\d{2}\b|\b\d+\s+adults?\b|\bper\s+night\b|\bcheck[\s-]?(?:in|out)\b/i.test(text))&&(/^(?:(?:a|an|the|some|good|best|top|nice|cheap|open|veg|non-veg|\d{1,2})\s+){0,3}\b(restaurants?|caf(?:e|é)s?|coffee (?:shops?|places?)|bars?|pubs?|breweries|brewery|bakery|bakeries|places? to eat|dhabas?|darshinis?|mess(?:es)?|biryani|dosa|pizza|burgers?|ice ?cream|desserts?|sweets? shops?|gyms?|salons?|spas?|parks?|hospitals?|clinics?|pharmac(?:y|ies)|chemists?|hotels?|stays?|co-?working spaces?|malls?|supermarkets?|barbers?|barber ?shops?|dentists?|dental clinics?|doctors?|pediatricians?|dermatologists?|physiotherapists?|plumbers?|electricians?|carpenters?|mechanics?|car service(?: centres?| centers?)?|bike service(?: centres?| centers?)?|tailors?|laundr(?:y|ies)|dry cleaners?|vets?|veterinar(?:y|ians?)(?: clinics?)?|pet shops?|opticians?|florists?|atms?|petrol (?:pumps?|bunks?)|ev chargers?|charging stations?)\b\s*(?:near|nearby|in|around|close to)\b/i.test(text) || text.length <= 200 && /^(?:please\s+)?(?:can you\s+|could you\s+)?(?:suggest|recommend|find|show|list|give me|what are|which are|any|best|top|good|nice|where can i)\b/i.test(text)&&/\b(?:restaurants?|caf|bars?\b|pubs?|bakery|bakeries|dhaba|darshini|biryani|dosa|pizza|gyms?|salons?|spas?|hospitals?|clinics?|pharmac|hotels?|malls?|supermarkets?|places? to eat|coffee|brewer|ice ?cream|dessert|barber|dentist|dental|doctor|pediatrician|dermatologist|physio|plumber|electrician|carpenter|mechanic|car service|bike service|tailor|laundr|dry clean|vets?\b|veterinar|pet shop|optician|florist|atms?\b|petrol|ev charg|charging station)/i.test(text)&&(/\b(?:in|near|around|at)\s+[a-z]/i.test(text)||/\b(?:nearby|near\s+by|close\s+by)\b/i.test(text))&&!/\b(?:shows?|showtimes?|movies?|films?|screening|tickets?|seats?|playing)\b/i.test(text))) {
      const pl: any = await import('@/lib/agent/places-context').catch(() => null)
      const out = pl?.answerPlacesWithContext ? await Promise.resolve().then(() => pl.answerPlacesWithContext({ text, telegramId: String(resolvedUser.telegramId) })).catch(() => null) : null
      if (typeof out === 'string' && out) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', out)
        await sendWhatsAppMessage(from, out)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    // Research asks: several searches, page reads, cited answer (same as the dashboard).
    if (text.length <= 600 && (/^(?:please\s+)?(?:do\s+(?:a\s+)?|run\s+(?:a\s+)?)?(?:deep\s+)?research\b/i.test(text) || /\bwith (?:sources|citations|references)\b/i.test(text) && /\b(?:best|compare|comparison|top|options|vs\.?|versus|review|pros and cons)\b/i.test(text))) {
      const dr: any = await import('@/lib/agent/deep-research').catch(() => null)
      if (dr?.isDeepResearchRequest?.(text)) {
        const userSourceScope = forwardedMessage ? [] : dr.researchSourceScopeFromUserText(originalText)
        const out = await Promise.resolve().then(() => dr.runDeepResearch(text, { userSourceScope })).catch((err: any) => { console.error('DEEP_RESEARCH_FAILED:', String(err?.message || err).slice(0, 160)); return null })
        if (out?.text) {
          await saveConversation(resolvedUser.telegramId, 'user', text)
          await saveConversation(resolvedUser.telegramId, 'assistant', out.text)
          await sendWhatsAppMessage(from, out.text)
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }
      }
    }
    // "Summarise https://…": a public page is fetched and summarised directly (same as the dashboard).
    if (/https?:\/\//i.test(text) && /\b(?:summar|tl;?dr|gist|key points|takeaways)/i.test(text) && text.length <= 600) {
      const us: any = await import('@/lib/agent/url-summary').catch(() => null)
      const req = us?.urlSummaryRequest?.(text)
      const summary = req ? await Promise.resolve().then(() => us.summariseUrl(req)).catch(() => null) : null
      if (typeof summary === 'string' && summary) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', summary)
        await sendWhatsAppMessage(from, summary)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }
    // Emails that need you: the attention card, its numbered actions and learned rules (same as the dashboard).
    if (resolvedUser.id && resolvedUser.whatsappId && text.length <= 140 && /\b(?:e-?mails?|mails?|inbox|flag(?:ging)?|undo|rule)\b|^\s*(?:not important|important|draft|remind|why|open|ignore|skip)\b[^\n]{0,40}\b[1-9]\b/i.test(text)) {
      const cmds: any = await import('@/lib/email/attention-commands').catch(() => null)
      if (cmds?.mightBeAttentionCommand?.(text)) {
        const store: any = await import('@/lib/email/attention-store').catch(() => null)
        const actor = { userId: String(resolvedUser.id), legacyTelegramId: resolvedUser.telegramId, whatsappId: String(resolvedUser.whatsappId), name: resolvedUser.name || 'Gogo', timezone: (resolvedUser as any).timezone || undefined }
        const res: any = store ? await Promise.resolve().then(() => store.handleEmailAttentionCommand({ actor, text })).catch((err: any) => { console.error('EMAIL_ATTENTION_FAILED:', String(err?.message || err).slice(0, 160)); return null }) : null
        if (res?.rewrite) text = res.rewrite
        else if (res) {
          await saveConversation(resolvedUser.telegramId, 'user', text)
          await saveConversation(resolvedUser.telegramId, 'assistant', res.text)
          await sendWhatsAppMessage(from, res.text)
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }
      }
    }
    // The live-slot step ("What name should I book under?" → "Goverdhan", "Which one should I book?" → "7pm")
    // is a registered question too, so this is its only entry point: one owner, no double handling.
    let pendingQuestionCheckedFor: string | null = null
    if (resolvedUser.id && resolvedUser.whatsappId) {
      pendingQuestionCheckedFor = text
      const pendingAnswer = await tryResolvePendingQuestion({
        user: resolvedUser,
        text,
        surface: 'whatsapp',
        actor: { userId: String(resolvedUser.id), legacyTelegramId: resolvedUser.telegramId, whatsappId: String(resolvedUser.whatsappId), name: resolvedUser.name || 'Gogo' },
        messageId: inboundMessageSid || null,
      })
      if (pendingAnswer?.rewrite) {
        // "24k" right after "22K or 24K gold?": route the full request it completes, exactly as if typed.
        text = pendingAnswer.rewrite
        pendingQuestionCheckedFor = text
        // The shadow brain read the bare reply; its semantics must not steer the completed request.
        brainObservation = null
      } else if (pendingAnswer) {
        await recordShadowRouterOutcome({ telegramId: resolvedUser.telegramId, surface: 'whatsapp', eventId: inboundMessageSid, actualHandler: pendingAnswer.handledBy, actualCapability: pendingAnswer.capability || 'browser', status: pendingAnswer.status || null, runId: pendingAnswer.runId || null }).catch(() => {})
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', pendingAnswer.text)
        await sendWhatsAppMessage(from, pendingAnswer.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    if (!preserveFriendFlow && explicitMemoryForget && isMemoryControlCommand(text)) {
      const reply = await buildMemoryControlReply(resolvedUser.telegramId, text)
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      await sendWhatsAppMessage(from, reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    if (!preserveFriendFlow && explicitGmailSearch) {
      const actor = await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), whatsappId: resolvedUser.whatsappId || from, surface: 'whatsapp' })
      const reply = await import('@/lib/agent/same-brain').then(m => m.tryExplicitGmailSearch(actor, text))
      if (reply) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', reply)
        await sendWhatsAppMessage(from, reply)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    if (!preserveFriendFlow && explicitFlightResearch) {
      const { shouldPreferSpecialistTravel, tryRunTravelResearch } = await import('@/lib/agent/travel-research')
      const travel = shouldPreferSpecialistTravel(text) ? await tryRunTravelResearch({
        actor: await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), whatsappId: resolvedUser.whatsappId || from, surface: 'whatsapp' }),
        surface: 'whatsapp',
        text,
      }) : null
      if (travel) {
        await recordShadowRouterOutcome({ telegramId: resolvedUser.telegramId, surface: 'whatsapp', eventId: inboundMessageSid, actualHandler: travel.handledBy, actualCapability: 'travel', status: travel.status, runId: travel.runId || null }).catch(() => {})
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', travel.text)
        await sendWhatsAppMessage(from, travel.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // An explicit read-only dining lookup is not a product search or generic
    // web question. Give it first refusal after the approval/question registry.
    if (!preserveFriendFlow && isRestaurantAvailabilityRequest(text)) {
      const availability = await (async () => {
        const actor = await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), whatsappId: resolvedUser.whatsappId || from, surface: 'whatsapp' })
        return queueRestaurantReservationResearch({actor,text,messageId:inboundMessageSid || null})
      })().catch(() => null)
      const reply = availability?.text || "I couldn't start the restaurant availability check. No booking was submitted."
      await recordShadowRouterOutcome({telegramId:resolvedUser.telegramId,surface:'whatsapp',eventId:inboundMessageSid,actualHandler:'restaurant-availability-read-only',actualCapability:'browser',status:availability?.status || 'paused',runId:availability?.runId || null}).catch(()=>{})
      await saveConversation(resolvedUser.telegramId,'user',text)
      await saveConversation(resolvedUser.telegramId,'assistant',reply)
      await sendWhatsAppMessage(from,reply)
      return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
    }

    // 2 Nov live: "find me a navy linen shirt under 2000" got a web answer pointing at a category page.
    // Open product asks read Google Shopping results (real products, prices, stores) before the web answer.
    const productDiscovery = await tryProductDiscovery({ text })
    if (productDiscovery) {
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', productDiscovery.text)
      await sendWhatsAppMessage(from, productDiscovery.text)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // Understand-first choke point (docs/architecture/06-understand-first-shadow.md): one reading of the whole
    // message with its owner-bound context, after approvals and the pending-question registry, before
    // reservation, Jev clarification and feature keyword matchers. It answers live only for the safe set
    // (answers to its own clarifying questions, saved documents/tickets, task status, memory recall, web answers, one clarifying
    // question, conversation) at confidence >= 0.82 with a resolved referent; anything else, a timeout or an
    // error returns null and routing below runs unchanged. Approvals, friend flows and button taps never enter.
    const understandSkip = preserveFriendFlow ? 'friend_flow' : approvalIntent(text) ? 'approval_reply' : null
    const understoodReply = understandSkip ? null : await (async () => {
      if (!isUnderstandFirstReady()) return null
      const understandActor = await resolveAgentActor({ telegramId: String(resolvedUser.telegramId), surface: 'whatsapp' })
      return tryUnderstandFirst({
        actor: understandActor, surface: 'whatsapp', text, eventId: inboundMessageSid || null, externalUserId: from, userName: profileName,
        // The registry above already saw this exact text: understand-first must not bind pending answers again.
        registryChecked: pendingQuestionCheckedFor === text,
      })
    })().catch((err: any) => { console.error('UNDERSTAND_FIRST_WHATSAPP_FAILED:', String(err?.message || err).slice(0, 160)); return null })
    if (understoodReply?.text) {
      if (!understoodReply.persisted) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', understoodReply.text)
      }
      if (understoodReply.mediaUrl && !String(understoodReply.mediaType || '').startsWith('audio/')) await sendWhatsAppMediaMessage(from, understoodReply.text, understoodReply.mediaUrl)
      else await sendWhatsAppMessage(from, understoodReply.text)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // Capabilities AskGogo does not have yet get one honest answer and an alternative, before any
    // handler or model can improvise (Muse parity tests 10-11 Oct).
    const unsupported=unsupportedCapability(text)
    if(unsupported){
      console.log('UNSUPPORTED_CAPABILITY:',unsupported.id)
      await saveConversation(resolvedUser.telegramId,'user',text)
      await saveConversation(resolvedUser.telegramId,'assistant',unsupported.reply)
      await sendWhatsAppMessage(from,unsupported.reply)
      return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
    }

    // Watcher commands create/read persistent state; never downgrade them to one-shot search.
    const isDeterministicWatcherCommand =
      isWatcherStatusQuery(text) ||
      /^(?:please\s+)?(?:update|change|correct)\s+.+?\s+(?:watch|monitor)\s+to\b/i.test(text.trim()) ||
      Boolean(parseWebWatchCommand(text)) ||
      isGoldRateAlertPhrasing(text) ||
      isGoldWatchEditCommand(text) ||
      /^(?:watch|monitor|track)\b/i.test(text.trim()) ||
      /^(?:show|list)\s+(?:my\s+)?(?:active\s+)?(?:watchers?|watches|monitors?)\b/i.test(text.trim()) ||
      /^(?:stop|cancel|remove|disable)\b.*\b(?:watcher|watch|monitor)\b/i.test(text.trim())
    if(isDeterministicWatcherCommand){
      const watcherAgent=await tryRunWhatsAppAgent({user:resolvedUser,text,messageId:inboundMessageSid||null})
      if(watcherAgent){
        await recordShadowRouterOutcome({telegramId:resolvedUser.telegramId,surface:'whatsapp',eventId:inboundMessageSid,actualHandler:watcherAgent.handledBy||'watcher',verification:watcherAgent.verification,actualCapability:'browser',status:watcherAgent.status||null,runId:watcherAgent.runId||null}).catch(()=>{})
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',watcherAgent.text)
        await sendWhatsAppMessage(from,watcherAgent.text)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }

    // Restaurant reservations are durable provider workflows, not generic
    // appointments/reminders. Give them deterministic first refusal before
    // legacy feature routing can collapse "next available" into a reminder.
    if (isSportsVenueRequest(text)) {
      const venueAgent = await tryRunWhatsAppAgent({ user: resolvedUser, text, messageId: inboundMessageSid || null })
      if (venueAgent) {
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', venueAgent.text)
        await sendWhatsAppMessage(from, venueAgent.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    if (isRestaurantReservationRequest(text)) {
      const reservationAgent = await tryRunWhatsAppAgent({
        user: resolvedUser,
        text,
        messageId: inboundMessageSid || null,
      })
      if (reservationAgent) {
        await recordShadowRouterOutcome({
          telegramId:resolvedUser.telegramId,
          surface:'whatsapp',
          eventId:inboundMessageSid,
          actualHandler:reservationAgent.handledBy || 'restaurant-reservation',
          actualCapability:(reservationAgent as any).capability || 'browser',
          status:reservationAgent.status || null,
          runId:reservationAgent.runId || null,
        }).catch(()=>{})
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', reservationAgent.text)
        await sendWhatsAppMessage(from, reservationAgent.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type':'text/xml' } })
      }
    }

    // Gmail ordinal/context turns must resolve only against the latest persisted Gmail
    // result set before attachment, document, memory or Jev semantic handlers can steal them.
    if(/^(?:open|show|read|summari[sz]e)\s+(?:the\s+)?(?:first|second|third|1st|2nd|3rd)\s+one\b/i.test(text.trim()) || /^(?:who sent (?:that|it)|when did i receive (?:that|it)|what does (?:that|it) say|tell me about (?:that|it))\b/i.test(text.trim())){
      const gmailContextAgent=await tryRunWhatsAppAgent({user:resolvedUser,text,messageId:inboundMessageSid||null})
      if(gmailContextAgent?.handledBy==='gmail-context'){
        await recordShadowRouterOutcome({telegramId:resolvedUser.telegramId,surface:'whatsapp',eventId:inboundMessageSid,actualHandler:'gmail-context',actualCapability:'email',status:gmailContextAgent.status||null}).catch(()=>{})
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',gmailContextAgent.text)
        await sendWhatsAppMessage(from,gmailContextAgent.text)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }

    // Persisted travel continuation is grounded task state, not semantic ambiguity.
    // Give terse continue/resume turns first refusal before Jev clarification.
    if(/^(?:continue|resume|carry on|keep going)\b/i.test(text.trim())){
      const continuationAgent=await tryRunWhatsAppAgent({user:resolvedUser,text,messageId:inboundMessageSid||null})
      if(continuationAgent){
        await recordShadowRouterOutcome({telegramId:resolvedUser.telegramId,surface:'whatsapp',eventId:inboundMessageSid,actualHandler:continuationAgent.handledBy||'travel-continuation',actualCapability:(continuationAgent as any).capability||'travel',status:continuationAgent.status||null,runId:continuationAgent.runId||null}).catch(()=>{})
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',continuationAgent.text)
        await sendWhatsAppMessage(from,continuationAgent.text)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }

    // The answer to a flight question Gogo just asked ("round trip", "2 adults, business") is task state,
    // not a vague reference. It gets first refusal before Jev clarification and legacy routing.
    if(!preserveFriendFlow&&typeof tryAnswerOpenFlightQuestion==='function'){
      const flightAnswer=await tryAnswerOpenFlightQuestion({user:resolvedUser,text})
      if(flightAnswer){
        await recordShadowRouterOutcome({telegramId:resolvedUser.telegramId,surface:'whatsapp',eventId:inboundMessageSid,actualHandler:flightAnswer.handledBy||'travel-details',actualCapability:'travel',status:(flightAnswer as any).status||null,runId:(flightAnswer as any).runId||null}).catch(()=>{})
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',flightAnswer.text)
        await sendWhatsAppMessage(from,flightAnswer.text)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }

    // Connected-account questions are private state reads, never public web search.
    const isConnectedAccountQuery=isConnectionCapabilityQuery(text)||/^(?:which|what)\s+.*(?:gmail|google|email|calendar).*\bconnected\b.*(?:askgogo|gogo|me)?\??$/i.test(text.trim())
    if(isConnectedAccountQuery){
      const accountAgent=await tryRunWhatsAppAgent({user:resolvedUser,text,messageId:inboundMessageSid||null})
      if(accountAgent){
        await recordShadowRouterOutcome({telegramId:resolvedUser.telegramId,surface:'whatsapp',eventId:inboundMessageSid,actualHandler:accountAgent.handledBy||'connection-status',actualCapability:'memory',status:accountAgent.status||null,runId:accountAgent.runId||null}).catch(()=>{})
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',accountAgent.text)
        await sendWhatsAppMessage(from,accountAgent.text)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }

    // Core v1 objective-first external account creation must beat Jev, legacy feature
    // routing and free-form model replies. Runtime capability, not model prose, decides
    // whether AskGogo can use browser/Vault/Take Control.
    if (parseExternalAccountRequest(text) || mentionsExternalAccountCreation(text) || parseAccountProfile(text) || parseLooseAccountProfile(text) || mayBeAccountRequest(text) || /^\s*(?:https:\/\/\S+|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\s*$/i.test(text)) {
      const externalActor = await resolveAgentActor({
        surface:'whatsapp',
        telegramId:String(resolvedUser.telegramId),
        userId:resolvedUser.id ? String(resolvedUser.id) : undefined,
        whatsappId:String(resolvedUser.whatsappId || from),
      })
      const externalAccount = await tryRunExternalAccountFlow({
        actor:externalActor,
        surface:'whatsapp',
        text,
        messageId:inboundMessageSid || null,
      })
      if (externalAccount) {
        await recordShadowRouterOutcome({
          telegramId:resolvedUser.telegramId,
          surface:'whatsapp',
          eventId:inboundMessageSid,
          actualHandler:externalAccount.handledBy || 'external-account-objective',
          actualCapability:'browser',
          status:externalAccount.status || null,
          runId:(externalAccount as any).runId || null,
        }).catch(()=>{})
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',externalAccount.text)
        await sendWhatsAppMessage(from,externalAccount.text)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }

    // Claim named retailer price/stock reads before Jev, feature routing or PIM
    // can classify "price" as a generic web search.
    const foodComparison=(/\bcompar(?:e|ison|isons)\b/i.test(text)||namesRetailerPriceRead(text) ? await tryPriceComparison({telegramId:resolvedUser.telegramId,text,surface:'whatsapp'}) : null) || await tryFoodComparison({telegramId:resolvedUser.telegramId,text,surface:'whatsapp'})
    if(foodComparison){
      await saveConversation(resolvedUser.telegramId,'user',text)
      await saveConversation(resolvedUser.telegramId,'assistant',foodComparison.text)
      await sendWhatsAppMessage(from,foodComparison.text)
      return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
    }

    // Gmail draft/send/status commands are deterministic provider workflows.
    // Give them first refusal before Jev/read-only semantic routing so a draft cannot
    // be downgraded to Gmail read and a Send-status query cannot hallucinate scopes.
    const isDeterministicGmailCommand =
      isGmailVerificationQuery(text) ||
      Boolean(subscriptionReviewText(text)) ||
      /^(?:draft\s+(?:a\s+)?reply|reply|respond)\s+to\b/i.test(text.trim()) ||
      /^(?:send\s+it|send\s+this\s+reply)$/i.test(text.trim()) ||
      /^(?:is\s+gmail\s+send\b|can\s+you\s+actually\s+send\s+gmail\b|check\s+my\s+gmail\s+send\s+connection)/i.test(text.trim())
    if(isDeterministicGmailCommand){
      const gmailAgent=await tryRunWhatsAppAgent({user:resolvedUser,text,messageId:inboundMessageSid||null})
      if(gmailAgent){
        await recordShadowRouterOutcome({telegramId:resolvedUser.telegramId,surface:'whatsapp',eventId:inboundMessageSid,actualHandler:gmailAgent.handledBy||'gmail-send',verification:gmailAgent.verification,actualCapability:'email',status:gmailAgent.status||null,runId:gmailAgent.runId||null}).catch(()=>{})
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',gmailAgent.text)
        await sendWhatsAppMessage(from,gmailAgent.text)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }

    // Named calendar time reads are provider-backed reads, not reminder creation.
    // Route them before Jev/reminder fallbacks so a question like "What time is
    // <event> tomorrow?" can never create unrelated reminder state.
    const isNamedCalendarRead=/^(?:what\s+time|when)\s+(?:is|does)\s+.+(?:calendar|meeting|event|appointment).*(?:today|tomorrow|on\s+.+)?\??$/i.test(text.trim())
    if(isNamedCalendarRead){
      const calendarReply=await routeFeatureIntent(from,text,{telegramId:resolvedUser.telegramId,caption:bodyText,semantic:brainObservation?.jev})
      if(calendarReply){
        await recordShadowRouterOutcome({telegramId:resolvedUser.telegramId,surface:'whatsapp',eventId:inboundMessageSid,actualHandler:'calendar-named-read',actualCapability:'calendar'}).catch(()=>{})
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',calendarReply)
        await sendWhatsAppMessage(from,calendarReply)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }

    // Deterministic reminder identity beats Jev ambiguity. A freshly-created reminder
    // followed by "move it" is grounded state, not semantic ambiguity. Run this before
    // the clarification guard so Jev cannot discard a valid reminder referent.
    const hasCalendarNoun = /\b(?:meeting|meetings|calendar|event|events|appointment|appointments)\b/i.test(text)
    const isDeterministicReminderCommand = !hasCalendarNoun && (
      /^(?:what|which|show|list|display|my|pending|active|upcoming)\b.*\breminders?\b/i.test(text) ||
      /^(?:show|find|when|what time|how many)\b.*\b(?:reminder|reminders|remind me|calling)\b/i.test(text) ||
      /^(?:move|reschedule|change|update)\b.*(?:\breminder\b|\bit\b|\bthat\b|\bthis\b)/i.test(text)
    )
    if (isDeterministicReminderCommand) {
      const reminderAgent = await tryRunWhatsAppAgent({
        user: resolvedUser,
        text,
        messageId: inboundMessageSid || null,
      })
      if (reminderAgent) {
        await recordShadowRouterOutcome({
          telegramId:resolvedUser.telegramId,
          surface:'whatsapp',
          eventId:inboundMessageSid,
          actualHandler:reminderAgent.handledBy || 'whatsapp-agent-reminder',
          actualCapability:'reminders',
          status:reminderAgent.status || null,
          runId:reminderAgent.runId || null,
        }).catch(()=>{})
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', reminderAgent.text)
        await sendWhatsAppMessage(from, reminderAgent.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // High-confidence semantic ambiguity must stop before any broad legacy/router
    // fallback gets a chance to act on the wrong object. This does not grant Jev
    // execution authority; it only asks for the missing identifying detail.
    // A question about a named site account ("Check my Swiggy account") is not ambiguous: answer it (email, connect
    // link, or a background read of that site) before the ambiguity guard (16 Oct live miss).
    if(!preserveFriendFlow){
      const accountReply=await tryRunWhatsAppAccountSite({user:resolvedUser,text}).catch((err:any)=>{console.error('WHATSAPP_ACCOUNT_SITE_FAILED:',String(err?.message||err).slice(0,120));return null})
      if(accountReply){
        await saveConversation(resolvedUser.telegramId,'user',text)
        await saveConversation(resolvedUser.telegramId,'assistant',accountReply.text)
        await sendWhatsAppMessage(from,accountReply.text)
        return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
      }
    }
    const jevClarify=jevClarificationReply(brainObservation?.jev,text)
    if(jevClarify && !preserveFriendFlow){
      await recordShadowRouterOutcome({
        telegramId:resolvedUser.telegramId,
        surface:'whatsapp',
        eventId:inboundMessageSid,
        actualHandler:'jev-clarification-guard',
        actualCapability:null,
        status:'paused',
      }).catch(()=>{})
      await saveConversation(resolvedUser.telegramId,'user',text)
      await saveConversation(resolvedUser.telegramId,'assistant',jevClarify)
      await sendWhatsAppMessage(from,jevClarify)
      return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
    }

    // Jev is promoted only to specialist *first refusal*. It may choose which
    // existing capability gets the first chance to parse the turn, but it never grants
    // execution authority. The specialist still has to validate the command and all
    // existing approval/policy/provider-verification gates remain unchanged.
    const jevIntent=promotedJevIntent(brainObservation?.jev)
    if(jevIntent&&!isExplicitProviderBrowserRead(text)&&!preserveFriendFlow){
      const agentIntent=['watcher','reminder_read','reminder_mutation','email_read','email_mutation','list_task','memory_context','travel_research','browser_action'].includes(jevIntent)
      if(agentIntent){
        const promotedAgent=await tryRunWhatsAppJevSpecialist({
          user:resolvedUser,
          text,
          messageId:inboundMessageSid||null,
          intent:jevIntent as 'watcher'|'reminder_read'|'reminder_mutation'|'email_read'|'email_mutation'|'list_task'|'memory_context'|'travel_research'|'browser_action',
        })
        if(promotedAgent){
          await recordJevRoutingHint({
            telegramId:resolvedUser.telegramId,
            eventId:inboundMessageSid,
            intent:jevIntent,
            handler:promotedAgent.handledBy||'whatsapp-agent',
            confidence:brainObservation?.jev?.intent?.confidence??null,
            latencyMs:brainObservation?.jev?.latencyMs??null,
          }).catch(()=>{})
          await recordShadowRouterOutcome({
            telegramId:resolvedUser.telegramId,
            surface:'whatsapp',
            eventId:inboundMessageSid,
            actualHandler:promotedAgent.handledBy||'whatsapp-agent',
            actualCapability:(promotedAgent as any).capability||null,
            status:promotedAgent.status||null,
            runId:promotedAgent.runId||null,
          }).catch(()=>{})
          if(!promotedAgent.conversationPersisted){
            await saveConversation(resolvedUser.telegramId,'user',text)
            await saveConversation(resolvedUser.telegramId,'assistant',promotedAgent.text)
          }
          await sendWhatsAppMessage(from,promotedAgent.text)
          return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
        }
      }else if(jevIntent==='calendar_read'||jevIntent==='calendar_mutation'){
        const promotedCalendar=await routeFeatureIntent(from,text,{telegramId:resolvedUser.telegramId,caption:bodyText,semantic:brainObservation?.jev})
        if(promotedCalendar){
          await recordJevRoutingHint({
            telegramId:resolvedUser.telegramId,
            eventId:inboundMessageSid,
            intent:jevIntent,
            handler:'legacy-feature-intent',
            confidence:brainObservation?.jev?.intent?.confidence??null,
            latencyMs:brainObservation?.jev?.latencyMs??null,
          }).catch(()=>{})
          await recordShadowRouterOutcome({
            telegramId:resolvedUser.telegramId,
            surface:'whatsapp',
            eventId:inboundMessageSid,
            actualHandler:'legacy-feature-intent',
            actualCapability:'calendar',
          }).catch(()=>{})
          await saveConversation(resolvedUser.telegramId,'user',text)
          await saveConversation(resolvedUser.telegramId,'assistant',promotedCalendar)
          await sendWhatsAppMessage(from,promotedCalendar)
          return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
        }
      }
    }

    // Vault/provider read tasks must beat legacy feature routing. A phrase like
    // "Find the AI reels I saved recently on Instagram" contains words such as
    // "saved" that legacy media-memory handlers can mistake for a save command.
    // Give the provider browser specialist first refusal before routeFeatureIntent.
    if (parseConnectedProviderReadCommand(text) || parseConnectedProviderCartAction(text)) {
      const providerAgent = await tryRunWhatsAppAgent({
        user: resolvedUser,
        text,
        messageId: inboundMessageSid || null,
      })
      if (providerAgent) {
        await recordShadowRouterOutcome({
          telegramId:resolvedUser.telegramId,
          surface:'whatsapp',
          eventId:inboundMessageSid,
          actualHandler:providerAgent.handledBy || 'whatsapp-agent',
          actualCapability:(providerAgent as any).capability || null,
          status:providerAgent.status || null,
          runId:providerAgent.runId || null,
        }).catch(()=>{})
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', providerAgent.text)
        await sendWhatsAppMessage(from, providerAgent.text)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    const featureReply = preserveFriendFlow ? null : (
      await routeFeatureIntent(from, text, { telegramId: resolvedUser.telegramId, caption: bodyText, semantic: brainObservation?.jev }) ||
      (incoming.wasVoice && originalText !== text ? await routeFeatureIntent(from, originalText, { telegramId: resolvedUser.telegramId, semantic: brainObservation?.jev }) : null)
    )
    if (featureReply) {
      await recordShadowRouterOutcome({
        telegramId:resolvedUser.telegramId,
        surface:'whatsapp',
        eventId:inboundMessageSid,
        actualHandler:'legacy-feature-intent',
      }).catch(()=>{})
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', featureReply)
      await sendWhatsAppMessage(from, featureReply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    if (isPaymentIntentCommand(text)) {
      await recordShadowRouterOutcome({
        telegramId:resolvedUser.telegramId,
        surface:'whatsapp',
        eventId:inboundMessageSid,
        actualHandler:'payment-intent',
        actualCapability:'payments',
      }).catch(()=>{})
      const reply = await buildPaymentIntentReply({ telegramId: resolvedUser.telegramId, text, userName: resolvedUser.name })
      await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      await sendWhatsAppMessage(from, incoming.wasVoice && incoming.voiceTranscript ? addVoicePrefix(reply, originalText) : reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // ── Follow-up reminder done/snooze handler ────────────────────────────────
    const isDone = /^(done|resolved|sorted|closed|completed|cancel reminder|no need)$/i.test(text.trim())
    if(/^(done|resolved|sorted|closed|completed)$/i.test(text.trim())){
      const reply=await completeReminderOccurrence(resolvedUser.telegramId,String(formData.get('OriginalRepliedMessageSid')||'')||null)
        .catch(()=> 'I couldn’t save that reminder as done. Please try again; I haven’t confirmed it as completed.')
      await saveConversation(resolvedUser.telegramId,'user',text)
      await saveConversation(resolvedUser.telegramId,'assistant',reply)
      await sendWhatsAppMessage(from,reply)
      return new NextResponse(emptyTwiml(),{status:200,headers:{'Content-Type':'text/xml'}})
    }
    const snoozeMatch = text.trim().match(/^snooze\s+(.+)$/i)

    if (isDone || snoozeMatch) {
      // Find most recently fired reminder (sent in last 30 mins) OR any pending reminder
      const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()
      // A fired reminder records its time in sent_at (set by the cron); the
      // reminders table has no updated_at column, so filter/order on sent_at.
      const { data: recentFired } = await supabaseAdmin
        .from('reminders')
        .select('id, message, recurring_pattern')
        .eq('telegram_id', resolvedUser.telegramId)
        .eq('sent', true)
        .gte('sent_at', thirtyMinsAgo)
        .order('sent_at', { ascending: false })
        .limit(1)

      const { data: pendingFollowupsRaw } = await supabaseAdmin
        .from('reminders')
        .select('id, message, recurring_pattern')
        .eq('telegram_id', resolvedUser.telegramId)
        .eq('sent', false)
        .order('remind_at', { ascending: true })
        .limit(1)

      // Prefer the most recently fired reminder for snooze
      const pendingFollowups = recentFired?.length ? recentFired : pendingFollowupsRaw

      if (pendingFollowups?.length) {
        const r = pendingFollowups[0]
        if (isDone) {
          // Mark as sent (cancel it)
          const { error: doneErr } = await supabaseAdmin.from('reminders').update({ sent: true }).eq('id', r.id)
          if (doneErr) console.error('REMINDER_DONE_UPDATE_FAILED:', r.id, doneErr.message)
          const reply = `✅ Got it! *${r.message}* marked as resolved.

_Reminder cancelled._`
          await saveConversation(resolvedUser.telegramId, 'user', text)
          await saveConversation(resolvedUser.telegramId, 'assistant', reply)
          await sendWhatsAppMessage(from, reply)
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        } else if (snoozeMatch) {
          // Parse snooze duration
          const snoozeText = snoozeMatch[1].trim()
          const minsMatch = snoozeText.match(/(\d+)\s*(min|mins|minute|minutes)/i)
          const hoursMatch = snoozeText.match(/(\d+)\s*(hour|hours|hr|hrs)/i)
          const daysMatch = snoozeText.match(/(\d+)\s*(day|days)/i)
          const weekdayMap: Record<string, number> = { monday:1,tuesday:2,wednesday:3,thursday:4,friday:5,saturday:6,sunday:0 }
          let snoozeMs = 24 * 60 * 60 * 1000 // default 1 day
          let snoozeLabel = 'tomorrow'
          if (minsMatch) {
            const mins = parseInt(minsMatch[1])
            snoozeMs = mins * 60 * 1000
            snoozeLabel = `in ${mins} minutes`
          } else if (hoursMatch) {
            const hrs = parseInt(hoursMatch[1])
            snoozeMs = hrs * 60 * 60 * 1000
            snoozeLabel = `in ${hrs} hours`
          } else if (daysMatch) {
            const days = parseInt(daysMatch[1])
            snoozeMs = days * 24 * 60 * 60 * 1000
            snoozeLabel = days === 1 ? 'tomorrow' : `in ${days} days`
          } else if (weekdayMap[snoozeText.toLowerCase()] !== undefined) {
            const target = weekdayMap[snoozeText.toLowerCase()]
            const today = new Date().getDay()
            const snoozeDays = ((target - today + 7) % 7) || 7
            snoozeMs = snoozeDays * 24 * 60 * 60 * 1000
            snoozeLabel = `on ${snoozeText}`
          }
          const newRemindAt = new Date(Date.now() + snoozeMs)
          // Only set to 9 AM if snoozing by days, not minutes/hours
          if (snoozeMs >= 24 * 60 * 60 * 1000) newRemindAt.setUTCHours(3, 30, 0, 0) // 9 AM IST
          // NOTE: reminders has no updated_at column — writing it made this whole
          // update silently fail, so snoozes never actually rescheduled.
          const { error: snoozeErr } = await supabaseAdmin.from('reminders').update({ remind_at: newRemindAt.toISOString(), sent: false }).eq('id', r.id)
          if (snoozeErr) console.error('REMINDER_SNOOZE_UPDATE_FAILED:', r.id, snoozeErr.message)
          const reply = `⏰ Snoozed! I'll remind you about *${r.message}* again *${snoozeLabel}*.`
          await saveConversation(resolvedUser.telegramId, 'user', text)
          await saveConversation(resolvedUser.telegramId, 'assistant', reply)
          await sendWhatsAppMessage(from, reply)
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }
      }
    }

    // ── Onboarding menu reply (1-6) ────────────────────────────────────────
    const onboardingChoice = isOnboardingMenuReply(text)
    if (onboardingChoice) {
      const { data: recentConvs } = await supabaseAdmin
        .from('conversations')
        .select('role, content')
        .eq('telegram_id', resolvedUser.telegramId)
        .eq('role', 'assistant')
        .order('created_at', { ascending: false })
        .limit(3)
      const lastBotOB = recentConvs?.[0]?.content || ''
      if (lastBotOB.includes('What do you need most?') || lastBotOB.includes('Welcome to AskGogo')) {
        const followup = buildOnboardingFollowup(onboardingChoice, resolvedUser.name || profileName)
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', followup)
        await sendWhatsAppMessage(from, followup)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    // ── Admin/test: reset onboarding menu ───────────────────────────────────
    if (/^(reset onboarding|show onboarding|onboarding menu|test onboarding)$/i.test(text.trim())) {
      const menu = buildOnboardingMenu(resolvedUser.name || profileName)
      await saveConversation(resolvedUser.telegramId, 'assistant', menu)
      await sendWhatsAppMessage(from, menu)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    if (isMeetingSearchCommand(text)) {
      await sendWhatsAppMessage(from, '🔍 Searching your meeting history...')
      const reply = await buildMeetingSearchReply(resolvedUser.telegramId, text)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      await sendWhatsAppMessage(from, reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    if (isMeetingNotesCommand(text)) {
      const reply = await buildMeetingNotesListReply(resolvedUser.telegramId)
      await sendWhatsAppMessage(from, reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    if (isNotesCommand(text)) {
      const reply = await buildNotesReply(resolvedUser.telegramId, text)
      await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      const finalReply = incoming.wasVoice && incoming.voiceTranscript ? addVoicePrefix(reply, originalText) : reply
      await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: text, reply: finalReply })
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    const referralResult = await recordReferralJoinFromText({ text, referredTelegramId: resolvedUser.telegramId, referredExternalId: from, referredName: profileName })

    if (isTimezoneCommand(text)) {
      const reply = await buildTimezoneCommandReply({
        text,
        telegramId: resolvedUser.telegramId,
        currentTimeZone: resolvedUser.timezone || inferTimezoneFromPhone(from),
      })
      await sendWhatsAppMessage(from, reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    if (isShareMyWinCommand(text)) {
      const reply = await buildShareMyWinReply(resolvedUser.telegramId)
      await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      await sendWhatsAppMessage(from, incoming.wasVoice && incoming.voiceTranscript ? addVoicePrefix(reply, originalText) : reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    if (isReferralCommand(text)) {
      const reply = await buildReferralUnlockReply(resolvedUser.telegramId)
      await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      await sendWhatsAppMessage(from, incoming.wasVoice && incoming.voiceTranscript ? addVoicePrefix(reply, originalText) : reply)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    const referralWelcome = await buildReferralWelcomeNote(text)
    if (referralWelcome && referralResult?.saved) {
      await saveConversation(resolvedUser.telegramId, 'user', text)
      await saveConversation(resolvedUser.telegramId, 'assistant', referralWelcome)
      await sendWhatsAppMessage(from, referralWelcome)
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // Throwback (1B): test command + context-gated keep/forget reply
    {
      const tb = text.trim().toLowerCase()
      if (tb === 'test throwback') {
        const line = await buildThrowbackLine(resolvedUser.telegramId, { ignoreAge: true })
        const reply = line || 'No saved memories to resurface yet — save a few notes first.'
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', reply)
        await sendWhatsAppMessage(from, reply)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
      if (tb === 'keep' || tb === 'forget') {
        const lastBot = await getLastAssistantMessage(resolvedUser.telegramId)
        const action = isThrowbackReply(text, lastBot)
        if (action) {
          const reply = await handleThrowbackReply(resolvedUser.telegramId, action)
          await saveConversation(resolvedUser.telegramId, 'user', text)
          await saveConversation(resolvedUser.telegramId, 'assistant', reply)
          await sendWhatsAppMessage(from, reply)
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }
      }
    }

    // Preference forget (1D) must beat the generic memory 'forget' handler.
    {
      const prefForget = detectPreferenceForget(text)
      if (prefForget) {
        const n = await forgetPreference(resolvedUser.telegramId, prefForget)
        const reply = n ? `Removed ${n} preference${n > 1 ? 's' : ''}.` : `No matching preference found for "${prefForget}".`
        await saveConversation(resolvedUser.telegramId, 'user', text)
        await saveConversation(resolvedUser.telegramId, 'assistant', reply)
        await sendWhatsAppMessage(from, reply)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
    }

    if (isMemoryControlCommand(text)) {
      const reply = await buildMemoryControlReply(resolvedUser.telegramId, text)
      await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
      await saveConversation(resolvedUser.telegramId, 'assistant', reply)
      const finalReply = incoming.wasVoice && incoming.voiceTranscript ? addVoicePrefix(reply, originalText) : reply
      await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: text, reply: finalReply })
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    // ── Asset memory retrieval ────────────────────────────────────────────────
    // Both handlers CLAIM the turn only when they actually resolve to a stored
    // document — otherwise they return null and we fall through to the freeform
    // path unchanged (the existence gate that keeps this from hijacking messages).
    // Field follow-up ("what was the reference number?") is tried first: it needs a
    // fresh last_asset context and no asset noun, so it can't collide with retrieval.
    {
      const fieldReply = await buildAssetFieldReply(resolvedUser.telegramId, text)
      if (fieldReply) {
        await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
        await saveConversation(resolvedUser.telegramId, 'assistant', fieldReply)
        await sendWhatsAppMessage(from, fieldReply)
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
      // 19 Oct live: "Jailer qr code" matched no document by title and fell to general chat. A ticket/QR
      // ask is answered from the saved booking's attached ticket (then saved documents), with the image
      // itself, or one honest line when nothing is stored. It never reaches the model.
      if (isTicketRetrievalAsk(text)) {
        const ticket = await buildTicketRetrievalReply(resolvedUser.telegramId, text, inboundMessageSid || null)
        if (ticket) {
          await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
          await saveConversation(resolvedUser.telegramId, 'assistant', ticket.text)
          await sendWhatsAppMessage(from, ticket.text)
          if (ticket.mediaUrl) {
            try { await sendWhatsAppMediaMessage(from, ' ', ticket.mediaUrl) } catch (mediaError: any) { console.error('WHATSAPP_TICKET_MEDIA_FAILED:', mediaError?.message || mediaError) }
          }
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }
      }
      if (isAssetRetrievalCommand(text)) {
        const assetReply = await buildAssetRetrievalReply(resolvedUser.telegramId, text, inboundMessageSid || null)
        if (assetReply) {
          await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
          await saveConversation(resolvedUser.telegramId, 'assistant', assetReply)
          await sendWhatsAppMessage(from, assetReply)
          return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
        }
      }
    }

    if (incoming.wasVoice) {
      const voiceLimit = await checkFeatureLimit(resolvedUser.telegramId, 'voice_note')
      if (!voiceLimit.allowed) {
        await sendWhatsAppMessage(from, voiceLimit.upgradeMessage || 'Voice note limit reached.')
        return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
      }
      await logUsage(resolvedUser.telegramId, 'voice_note', { transcript: originalText })
    }

    const directReply = getDirectWhatsappPremiumReply(text, resolvedUser.name)
    if (directReply) {
      await saveConversation(resolvedUser.telegramId, 'user', incoming.wasVoice ? `[voice] ${originalText} -> ${text}` : text)
      if (directReply.saveMemory) await saveMemory(resolvedUser.telegramId, directReply.saveMemory)
      const finalReply = incoming.wasVoice && incoming.voiceTranscript ? addVoicePrefix(directReply.text, originalText) : directReply.text
      await saveConversation(resolvedUser.telegramId, 'assistant', finalReply)
      await sendWhatsAppMessage(from, finalReply)
      if (directReply.mediaUrl) {
        try { await sendWhatsAppMediaMessage(from, ' ', directReply.mediaUrl) } catch (mediaError: any) { console.error('WHATSAPP_PREMIUM_MEDIA_FAILED:', { mediaUrl: directReply.mediaUrl, error: mediaError?.message || mediaError }) }
      }
      return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
    }

    await sendThinkingIfNeeded(from, text)
    const result = await processIncomingMessage({ channel: 'whatsapp', externalUserId: from, text, userName: profileName, messageType: incoming.wasVoice ? 'voice' : 'text', memorySource:forwardedMessage?'forwarded':!incoming.wasVoice&&text===originalText?'direct':'derived',memorySurface:'whatsapp', messageId: inboundMessageSid || null, pendingQuestionChecked: pendingQuestionCheckedFor === text, eventsChecked: eventsCheckedFor === text, semantic: brainObservation?.jev })
    await recordShadowRouterOutcome({
      telegramId:resolvedUser.telegramId,
      surface:'whatsapp',
      eventId:inboundMessageSid,
      actualHandler:(result as any).handledBy || 'process-message',
      actualCapability:(result as any).capability || null,
      status:(result as any).status || null,
      runId:(result as any).runId || null,
    }).catch(()=>{})
    const finalReply = incoming.wasVoice && incoming.voiceTranscript ? addVoicePrefix(result.text, originalText) : result.text
    // Send visual card if process-message returned a mediaUrl
    if ((result as any).mediaUrl && String((result as any).mediaType || '').startsWith('audio/')) {
      // WhatsApp does not show a caption on audio: send the text, then the voice note.
      await sendWhatsAppMessage(from, finalReply)
      try { await sendWhatsAppMediaMessage(from, ' ', (result as any).mediaUrl) } catch (mediaError: any) { console.error('WHATSAPP_AUDIO_SEND_FAILED:', mediaError?.message || mediaError) }
    } else if ((result as any).mediaUrl) {
      const caption = finalReply || '📊 Your nutrition card'
      await sendWhatsAppMediaMessage(from, caption, (result as any).mediaUrl)
    } else {
      await sendWithFirstValueNudge({ from, telegramId: resolvedUser.telegramId, userText: text, reply: finalReply })
    }

    return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
  } catch (error: any) {
    inboundFailed = true
    console.error('WhatsApp webhook error:', error)
    // Never leave the user in silence on an error. We only reach this catch from an
    // INBOUND message, so we're inside the 24h session window — a freeform reply
    // delivers and is never business-initiated (no template needed). Wrapped so a send
    // failure here can't throw back out of the catch. Generic text only — the error is
    // logged above, never shown to the user.
    if (from) {
      try {
        await sendWhatsAppMessage(from, 'Something went wrong — try once more?')
      } catch (notifyErr: any) {
        console.error('WHATSAPP_ERROR_NOTIFY_FAILED:', { error: notifyErr?.message || notifyErr })
      }
    }
    return new NextResponse(emptyTwiml(), { status: 200, headers: { 'Content-Type': 'text/xml' } })
  } finally {
    if (inboundClaimOwned && inboundClaim) {
      try {
        if (inboundFailed) {
          await failInboundEvent({ id: inboundClaim.id, ownerToken: inboundClaim.ownerToken, error: 'whatsapp_processing_failed' })
        } else {
          await completeInboundEvent({ id: inboundClaim.id, ownerToken: inboundClaim.ownerToken, result: { accepted:true } })
        }
      } catch (guardError:any) {
        console.error('WHATSAPP_INBOUND_GUARD_FINALIZE_FAILED:', guardError?.message || guardError)
      }
    }
    if (brainUserKey && brainLeaseOwner) {
      try {
        await releaseBrainUserLease(brainUserKey, brainLeaseOwner)
      } catch (leaseError:any) {
        console.error('WHATSAPP_BRAIN_LEASE_RELEASE_FAILED:', leaseError?.message || leaseError)
      }
    }
  }
}


