// Real voice-note replies and two-voice podcasts (Muse parity cases 12 and 13).
//
// 11 Oct live test: "reply as a voice note" got a text block titled "Voice Note Transcript" and no
// audio. Gogo now synthesises speech with OpenAI text-to-speech, stores the MP3 in the private
// user-documents bucket, and sends WhatsApp a short-lived signed link to it.
import { speechText } from '@/lib/voice/speech-text'
import { randomUUID } from 'node:crypto'
import OpenAI from 'openai'
// Per-user gate (21 Nov): the switch, the key, the production approval AND the person served being in GOGO_SARVAM_USERS.
import { sarvamEnabled } from './sarvam-gate'

import Anthropic from '@anthropic-ai/sdk'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { SONNET_MODEL, forModel, textOf } from '@/lib/services/model-ids'

const BUCKET = 'user-documents'

/** Exact private storage owner: never let a rounded JS number, malformed string or
 * out-of-range signed 64-bit ID choose a different account's audio prefix. */
function exactAudioOwner(value: number | string): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value !== 0 ? String(value) : null
  }
  if (typeof value !== 'string' || !/^-?[1-9]\d*$/.test(value)) return null
  try {
    const id = BigInt(value)
    return id >= BigInt('-9223372036854775808') && id <= BigInt('9223372036854775807') ? value : null
  } catch {
    return null
  }
}

/** The person asked for the answer as audio ("reply as a voice note", "send it as audio"). */
export function wantsVoiceReply(text: string): boolean {
  const t = String(text || '')
  return /\b(?:reply|respond|answer|tell\s+me|send(?:\s+(?:it|me|this))?|explain|read\s+it)\b[^.?!]{0,40}\b(?:as|in|with|via|through)\s+(?:an?\s+)?(?:voice\s*-?\s*note|voice\s+message|audio(?:\s+note|\s+message)?)\b/i.test(t)
    || /\bvoice\s*-?\s*note\s+(?:reply|answer)\b/i.test(t)
}

/** A request to generate a podcast episode ("make a 5-minute two-voice podcast debating X"). */
export function podcastRequest(text: string): { topic: string; minutes: number } | null {
  const t = String(text || '').trim()
  if (!/\b(?:make|create|generate|record|produce)\b[^.?!]{0,40}\bpodcast\b/i.test(t)) return null
  const topicMatch = /\b(?:debating|about|on|discussing|covering)\s+(.+?)[.!?]*$/i.exec(t)
  const topic = topicMatch?.[1].trim() || ''
  if (topic.length < 3) return null
  const request = t.slice(0, topicMatch?.index)
  const duration = /\b(\d{1,2}|one|two|three|four|five)\s*-?\s*min(?:ute)?s?\b/i.exec(request)?.[1]?.toLowerCase()
  const words = ['one', 'two', 'three', 'four', 'five']
  const requestedMinutes = duration ? (words.indexOf(duration) + 1 || Number(duration)) : 3
  const minutes = Math.min(5, Math.max(1, requestedMinutes))
  return { topic: topic.slice(0, 200), minutes }
}

export { speechText }

async function speak(openai: OpenAI | null, input: string, voice: string, distinctVoices = false): Promise<Buffer> {
  if (sarvamEnabled('GOGO_SARVAM_TTS')) {
    try {
      // Bulbul v3 accepts simple short speaker names; v4 requires a different persona catalogue.
      const isV4 = !distinctVoices && process.env.GOGO_SARVAM_TTS_MODEL === 'bulbul:v4-flash'
      const { sarvamTextToSpeech } = await import('./sarvam-voice')
      return await sarvamTextToSpeech(input, {
        model: isV4 ? 'bulbul:v4-flash' : 'bulbul:v3',
        speaker: isV4 ? undefined : voice === 'onyx' ? 'ritu' : 'shubh',
      })
    } catch (e: any) { console.error('SARVAM_TTS_FALLBACK:', String(e?.code || 'provider_error').slice(0, 50)) }
  }
  if (!openai) throw new Error('tts_provider_unavailable')
  const models = [process.env.GOGO_TTS_MODEL || 'gpt-4o-mini-tts', 'tts-1']
  let lastError: unknown
  for (const model of models) {
    try {
      const res = await openai.audio.speech.create({ model, voice: voice as any, input, response_format: 'mp3' } as any)
      return Buffer.from(await res.arrayBuffer())
    } catch (error) { lastError = error }
  }
  throw lastError instanceof Error ? lastError : new Error('tts_failed')
}

async function storeAudio(telegramId: string, audio: Buffer, audioId = randomUUID()): Promise<string> {
  const path = `${telegramId}/voice-replies/${audioId}.mp3`
  const { error } = await supabaseAdmin.storage.from(BUCKET).upload(path, audio, { contentType: 'audio/mpeg', upsert: false })
  if (error) throw new Error(`voice_upload_failed:${error.message}`)
  const { data, error: signError } = await supabaseAdmin.storage.from(BUCKET).createSignedUrl(path, 3600)
  if (signError || !data?.signedUrl) throw new Error(`voice_sign_failed:${signError?.message || 'unknown'}`)
  return data.signedUrl
}

export async function signSavedVoiceReply(ownerId: number | string, audioId: string): Promise<string | null> {
  const owner = exactAudioOwner(ownerId)
  if (!owner || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(audioId)) return null
  const { data, error } = await supabaseAdmin.storage.from(BUCKET).createSignedUrl(`${owner}/voice-replies/${audioId.toLowerCase()}.mp3`, 3600)
  return error ? null : data?.signedUrl || null
}

/** MP3 bytes for `text`, for the dashboard Listen button (nothing is stored). Null when TTS is off or fails. */
export async function synthesizeSpeech(text: string, maxChars = 1500): Promise<Buffer | null> {
  const input = speechText(text).slice(0, maxChars)
  if (!input || (!process.env.OPENAI_API_KEY && !sarvamEnabled('GOGO_SARVAM_TTS'))) return null
  try { return await speak(process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null, input, 'alloy') }
  catch (error: any) { console.error('LISTEN_TTS_FAILED:', String(error?.message || error).slice(0, 160)); return null }
}

/** Synthesise a voice note of `text`; returns a signed MP3 link, or null if it could not be made. */
export async function createVoiceNote(telegramId: number | string, text: string): Promise<string | null> {
  const owner = exactAudioOwner(telegramId)
  if (!owner) return null
  const input = speechText(text)
  if (!input || (!process.env.OPENAI_API_KEY && !sarvamEnabled('GOGO_SARVAM_TTS'))) return null
  try {
    const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null
    const audio = await speak(openai, input, 'alloy')
    return await storeAudio(owner, audio)
  } catch (error: any) {
    console.error('VOICE_NOTE_FAILED:', String(error?.message || error).slice(0, 160))
    return null
  }
}

type PodcastLine = { speaker: 'A' | 'B'; text: string }

/** Parse the script the model returns, accepting only its two named hosts. */
export function parsePodcastScript(raw: string): PodcastLine[] {
  const json = String(raw || '').match(/\[[\s\S]*\]/)?.[0]
  if (!json) return []
  try {
    const lines = JSON.parse(json)
    return (Array.isArray(lines) ? lines : [])
      .filter((l: any) => (l?.speaker === 'A' || l?.speaker === 'B') && typeof l.text === 'string')
      .map((l: any) => ({ speaker: l.speaker, text: speechText(l.text).slice(0, 900) } as PodcastLine))
      .filter((l) => l.text.length > 0)
      .slice(0, 24)
  } catch { return [] }
}

/** Write a balanced two-host debate, voice each line, and return the script and a signed MP3 link. */
export async function createPodcast(telegramId: number | string, topic: string, minutes: number): Promise<{ script: PodcastLine[]; url: string | null; audioId?: string }> {
  const owner = exactAudioOwner(telegramId)
  if (!owner) return { script: [], url: null }
  if (!process.env.ANTHROPIC_API_KEY || (!process.env.OPENAI_API_KEY && !sarvamEnabled('GOGO_SARVAM_TTS'))) return { script: [], url: null }
  const words = minutes * 150
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  const msg = await anthropic.messages.create(forModel({
    model: SONNET_MODEL, max_tokens: 3000,
    messages: [{ role: 'user', content: `Write a balanced, factual two-host podcast debate for listeners in India on: ${JSON.stringify(topic)}. About ${words} words in total, 10 to 18 turns. Host A argues for, host B argues against; both stay civil, concrete and accurate, and say "we don't know" rather than inventing numbers. No sound effects or stage directions. Return ONLY a JSON array like [{"speaker":"A","text":"..."},{"speaker":"B","text":"..."}].` }],
  }))
  const raw = textOf(msg.content)
  const script = parsePodcastScript(raw)
  if (!script.some(line => line.speaker === 'A') || !script.some(line => line.speaker === 'B')) return { script, url: null }
  try {
    const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null
    const parts = await Promise.all(script.map((l) => speak(openai, l.text, l.speaker === 'A' ? 'alloy' : 'onyx', true)))
    // MP3 frames are self-contained, so joining whole files plays back as one episode.
    const audioId = randomUUID()
    return { script, url: await storeAudio(owner, Buffer.concat(parts), audioId), audioId }
  } catch (error: any) {
    console.error('PODCAST_AUDIO_FAILED:', String(error?.message || error).slice(0, 160))
    return { script, url: null }
  }
}
