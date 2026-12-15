import { NextRequest, NextResponse } from 'next/server'
import { createHash, timingSafeEqual } from 'node:crypto'
import { processIncomingMessage } from '@/lib/bot/process-message'
import { resolveUser } from '@/lib/bot/resolve-user'
import { acquireBrainUserLease, claimInboundEvent, completeInboundEvent, failInboundEvent, releaseBrainUserLease } from '@/lib/agent/brain-runtime-guard'
import {
  deleteTelegramMessage,
  sendTelegramAnimation,
  sendTelegramChatAction,
  sendTelegramMessage,
} from '@/lib/channels/telegram'
import { downloadTelegramFile, transcribeVoice } from '@/lib/whisper'
import { detectIntent } from '@/lib/bot/detect-intent'
import * as links from '@/lib/channels/links'
import { getStatusText, shouldUseAnimation } from '@/lib/bot/status-message'

export const dynamic = 'force-dynamic'

const PREMIUM_LOADING_GIF =
  'https://media.giphy.com/media/xTkcEQACH24SMPxIQg/giphy.gif'

// Reject ambiguous Telegram chat owners before any inbound claim, lookup or send.
// Telegram JSON ids are numeric, while canonical decimal strings remain accepted
// for existing compatible callers. Never round a chat id into another owner.
function exactTelegramChatId(raw: unknown): number | null {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null
  if (typeof raw === 'string' && !/^-?[1-9][0-9]*$/.test(raw)) return null
  const id = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isSafeInteger(id) || id === 0) return null
  if (typeof raw === 'string' && String(id) !== raw) return null
  return id
}

function getTelegramUserName(message: any): string {
  return (
    message?.from?.first_name ||
    message?.from?.username ||
    message?.chat?.first_name ||
    'Friend'
  )
}

export async function POST(req: NextRequest) {
  // Verify Telegram's configured webhook secret before reading or claiming any untrusted update.
  // When setWebhook uses secret_token, Telegram echoes it in this request header.
  // Missing configuration must fail CLOSED: never treat unsigned input as an owner.
  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET
  if (!expectedSecret || !/^[A-Za-z0-9_-]{1,256}$/.test(expectedSecret)) {
    return NextResponse.json({ ok: false, error: 'telegram_webhook_unavailable' }, { status: 503 })
  }
  const suppliedSecret = req.headers.get('x-telegram-bot-api-secret-token')
  if (!suppliedSecret || !/^[A-Za-z0-9_-]{1,256}$/.test(suppliedSecret)) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  // Compare fixed-length digests; avoid leaking the configured token's length or contents.
  const expectedDigest = createHash('sha256').update(expectedSecret, 'utf8').digest()
  const suppliedDigest = createHash('sha256').update(suppliedSecret, 'utf8').digest()
  if (!timingSafeEqual(expectedDigest, suppliedDigest)) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  // Hoisted out of the try so the catch can reach it to send a user-facing error reply.
  // Null until we've parsed the inbound chat; the catch guards on it.
  let chatId: number | null = null
  let inboundClaim:any=null
  let inboundClaimOwned=false
  let inboundFailed=false
  let brainUserKey=''
  let brainLeaseOwner=''
  try {
    const body = await req.json()
    const message = body?.message || body?.edited_message

    if (message?.chat?.id === undefined) {
      return NextResponse.json({ ok: true, skipped: 'no message' })
    }

    const acceptedChatId = exactTelegramChatId(message.chat.id)
    if (acceptedChatId === null) {
      return NextResponse.json({ ok: false, error: 'invalid_telegram_chat_id' }, { status: 400 })
    }
    chatId = acceptedChatId
    const userName = getTelegramUserName(message)
    const updateId = body?.update_id
    const eventKey = updateId != null
      ? String(updateId)
      : `${chatId}:${String(message?.message_id || 'unknown')}`

    inboundClaim = await claimInboundEvent({
      surface:'telegram',
      eventKey,
      externalUserId:String(chatId),
      leaseSeconds:120,
    })
    inboundClaimOwned = !inboundClaim.duplicate
    if (inboundClaim.duplicate) {
      return NextResponse.json({ ok:true, duplicate:true, status:inboundClaim.status })
    }

    // Whose account this chat speaks for (15 Dec): a linked AskGogo owner, the chat's own Telegram-only account,
    // or nobody yet. A chat id is never matched to a WhatsApp account by number alone. A failed read throws.
    const startCode = typeof message.text === 'string' ? links.telegramStartCode(message.text) : null
    if (startCode) {
      const redeemed = await links.redeemTelegramLink(startCode, String(chatId))
      console.log('TELEGRAM_LINK:', JSON.stringify({ ok: redeemed.ok }))
      await sendTelegramMessage(chatId, redeemed.text)
      return NextResponse.json({ ok: true, linked: redeemed.ok })
    }
    const chatOwner = await links.telegramOwnerFor(String(chatId))
    if (chatOwner.kind === 'blocked') {
      await sendTelegramMessage(chatId, links.TELEGRAM_LINK_NEEDED)
      return NextResponse.json({ ok: true, skipped: 'link_needed' })
    }
    const ownerId = chatOwner.id

    const resolvedUser = await resolveUser({ channel:'telegram', externalUserId:ownerId, userName })
    brainUserKey = `user:${resolvedUser.telegramId}`
    const brainLease = await acquireBrainUserLease(brainUserKey, 90)
    if (!brainLease) {
      await failInboundEvent({ id: inboundClaim.id, ownerToken: inboundClaim.ownerToken, error:'brain_user_lease_busy' })
      inboundClaimOwned = false
      return NextResponse.json({ ok:false, error:'busy' }, { status:503 })
    }
    brainLeaseOwner = brainLease.ownerToken

    let inputText = ''
    let messageType: 'text' | 'voice' | 'image' | 'document' = 'text'

    if (typeof message.text === 'string' && message.text.trim()) {
      inputText = message.text.trim()
      messageType = 'text'
    } else if (message.voice?.file_id) {
      messageType = 'voice'
      await sendTelegramChatAction(chatId, 'record_voice')
      const fileBuffer = await downloadTelegramFile(message.voice.file_id)
      const transcript = await transcribeVoice(fileBuffer)
      inputText = transcript?.trim() || 'Voice note received'
    } else {
      await sendTelegramMessage(
        chatId,
        'I can handle text and voice right now. Image and document flows will be re-added in the next phase.'
      )
      return NextResponse.json({ ok: true, skipped: 'unsupported message type' })
    }

    const intent = detectIntent(inputText)
    const statusText = getStatusText(intent.type, messageType)

    let tempMessageId: number | null = null

    if (shouldUseAnimation(intent.type, messageType)) {
      try {
        const anim = await sendTelegramAnimation(chatId, PREMIUM_LOADING_GIF, statusText)
        tempMessageId = anim?.result?.message_id ?? null
      } catch {
        try {
          const sent = await sendTelegramMessage(chatId, statusText)
          tempMessageId = sent?.result?.message_id ?? null
        } catch {
          tempMessageId = null
        }
      }
    }

    const result = await processIncomingMessage({
      channel: 'telegram',
      externalUserId: ownerId,
      text: inputText,
      userName,
      messageType,
      messageId: message?.message_id ?? null,
    })

    if (tempMessageId) {
      try {
        await deleteTelegramMessage(chatId, tempMessageId)
      } catch {
      }
    }

    const outgoing =
      messageType === 'voice'
        ? `Heard you via voice note\n${result.text}`
        : result.text

    await sendTelegramMessage(chatId, outgoing)

    return NextResponse.json({ ok: true })
  } catch (error: any) {
    inboundFailed = true
    console.error('Telegram webhook error:', error)
    // Never leave the user in silence on an error. Telegram has no 24h-window
    // restriction, but we only reach this catch from an inbound message anyway.
    // Wrapped so a send failure here can't throw back out of the catch. Generic text
    // only — the error is logged above, never shown to the user.
    if (chatId != null) {
      try {
        await sendTelegramMessage(chatId, 'Something went wrong — try once more?')
      } catch (notifyErr: any) {
        console.error('TELEGRAM_ERROR_NOTIFY_FAILED:', { error: notifyErr?.message || notifyErr })
      }
    }
    return NextResponse.json(
      { ok: false, error: error?.message || 'Unknown error' },
      { status: 200 }
    )
  } finally {
    if (inboundClaimOwned && inboundClaim) {
      try {
        if (inboundFailed) {
          await failInboundEvent({ id: inboundClaim.id, ownerToken: inboundClaim.ownerToken, error:'telegram_processing_failed' })
        } else {
          await completeInboundEvent({ id: inboundClaim.id, ownerToken: inboundClaim.ownerToken, result:{ accepted:true } })
        }
      } catch (guardError:any) {
        console.error('TELEGRAM_INBOUND_GUARD_FINALIZE_FAILED:', guardError?.message || guardError)
      }
    }
    if (brainUserKey && brainLeaseOwner) {
      try {
        await releaseBrainUserLease(brainUserKey, brainLeaseOwner)
      } catch (leaseError:any) {
        console.error('TELEGRAM_BRAIN_LEASE_RELEASE_FAILED:', leaseError?.message || leaseError)
      }
    }
  }
}
