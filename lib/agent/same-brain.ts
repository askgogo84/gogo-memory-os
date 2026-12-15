import { randomUUID } from 'crypto'
import { cleanEmailSnippet, formatEmailDateIST, wantsSingleLatestEmail } from './email-format'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { rememberTypedObjects } from './typed-object-context'
import { routeFeatureIntent as routeLegacyFeatureIntent } from '@/lib/feature-intents-legacy'
import { processIncomingMessage } from '@/lib/bot/process-message'
import { redactSecretShapedText } from '@/lib/bot/memory-redaction'
import { buildGmailConnectUrl, revokeGoogleToken } from '@/lib/google-gmail'
import { formatWorkspaceEmailAudit, readWorkspaceDriveText, readWorkspaceEmailBrief, searchWorkspaceContacts, searchWorkspaceDrive, searchWorkspaceEmails } from './google-workspace-read'
import { clearFollowupState, saveFollowupState } from '@/lib/bot/handlers/followup-state'
import type { AgentActor } from './actor'
import { decryptGoogleToken } from '@/lib/security/google-token-crypto'

export type SameBrainResult = {
  text: string
  mediaUrl?: string | null
  mediaType?: string | null
  handledBy: 'feature-intent' | 'same-brain'
}

async function saveFeatureConversation(telegramId: number, userText: string, assistantText: string) {
  const { error } = await supabaseAdmin.from('conversations').insert([
    { telegram_id: telegramId, role: 'user', content: userText },
    { telegram_id: telegramId, role: 'assistant', content: assistantText },
  ])
  if (error) console.error('AGENT_FEATURE_CONVERSATION_SAVE_FAILED:', error.message)
}

function workspaceConnectionReply(actor:AgentActor) {
  const url=buildGmailConnectUrl(actor.legacyTelegramId)
  return url
    ? `Google Workspace needs to be connected or refreshed before I can read that private context.\n\nConnect read-only Gmail, Contacts and Drive here:\n${url}${process.env.COMPOSIO_API_KEY?`\n\nIf Google blocks that sign-in, connect Drive here instead (the Google screen says Composio):\nhttps://app.askgogo.in/api/connect/google-drive`:''}\n\nSending email, changing files and scheduling still require the normal Gogo approval boundary.`
    : 'Google Workspace connection is temporarily unavailable. I did not guess or use another account.'
}

function isWorkspaceDisconnect(text:string) {
  const lower=String(text||'').trim().toLowerCase()
  return /^(?:disconnect|unlink|remove)\s+(?:my\s+)?(?:google(?:\s+workspace)?|gmail)(?:\s+(?:account|connection))?[?!.]*$/.test(lower)
}

async function disconnectWorkspace(actor:AgentActor) {
  const {data,error}=await supabaseAdmin.from('users')
    .select('gmail_access_token,gmail_refresh_token,gmail_connected,google_refresh_token,google_calendar_connected')
    .eq('telegram_id',actor.legacyTelegramId)
    .maybeSingle()
  if(error)throw new Error(`workspace_disconnect_read_failed:${error.message}`)

  // Extra linked Google Calendar accounts live in their own table. A missing table
  // (older environments) simply yields no extras — never block the disconnect.
  const {data:extraAccountsData}=await supabaseAdmin.from('google_calendar_accounts')
    .select('email,refresh_token')
    .eq('telegram_id',String(actor.legacyTelegramId))
  const extraAccounts=Array.isArray(extraAccountsData)?extraAccountsData:[]

  const gmailConnected=!!(data?.gmail_connected||data?.gmail_access_token||data?.gmail_refresh_token)
  const calendarConnected=!!(data?.google_calendar_connected||data?.google_refresh_token||extraAccounts.length)
  if(!gmailConnected && !calendarConnected) {
    return 'Google is already disconnected from AskGogo.'
  }

  // Gmail and Google Calendar are authorised under the SAME Google OAuth client
  // (GOOGLE_CLIENT_ID) but AskGogo stores a SEPARATE refresh token for each:
  // Gmail in users.gmail_refresh_token, the primary Calendar account in
  // users.google_refresh_token, and any extra calendars in google_calendar_accounts.
  // "Disconnect my Google account" must revoke EVERY stored Google token and clear
  // BOTH the Gmail and Calendar state. Clearing only Gmail (the old behaviour) left
  // the account reading as calendar-connected and kept a live calendar token — Bug F.
  const stored=String(data?.gmail_refresh_token||data?.gmail_access_token||'')
  const token=stored ? decryptGoogleToken(stored) : ''
  const revoked=await revokeGoogleToken(token)

  const revokeStoredToken=async (value?:string|null)=>{
    const raw=String(value||'')
    if(!raw)return true
    try { return await revokeGoogleToken(decryptGoogleToken(raw)) } catch { return false }
  }
  const calendarRevoked=await revokeStoredToken(data?.google_refresh_token)
  let extrasRevoked=true
  for(const acc of extraAccounts) {
    if(!(await revokeStoredToken((acc as any)?.refresh_token))) extrasRevoked=false
  }

  const {error:clearError}=await supabaseAdmin.from('users').update({
    gmail_access_token:null,
    gmail_refresh_token:null,
    gmail_connected:false,
    gmail_connected_at:null,
    gmail_email:null,
    gmail_send_connected:false,
    gmail_send_connected_at:null,
    google_refresh_token:null,
    google_calendar_connected:false,
  }).eq('telegram_id',actor.legacyTelegramId)
  if(clearError)throw new Error(`workspace_disconnect_clear_failed:${clearError.message}`)

  if(extraAccounts.length) {
    const {error:extraClearError}=await supabaseAdmin.from('google_calendar_accounts')
      .delete().eq('telegram_id',String(actor.legacyTelegramId))
    if(extraClearError)throw new Error(`workspace_disconnect_extra_clear_failed:${extraClearError.message}`)
  }

  // Purge the transient typed-object cache (stored as agent_activity rows). It can
  // hold Gmail/Calendar-derived subjects and ids for ~30 minutes; after "disconnect"
  // it must not linger. One scoped delete alongside the token clears.
  await supabaseAdmin.from('agent_activity')
    .delete()
    .eq('telegram_id',String(actor.legacyTelegramId))
    .eq('event_type','typed_object_context')

  const allRevoked=revoked && calendarRevoked && extrasRevoked
  return allRevoked
    ? 'Google is disconnected from AskGogo. I removed the Gmail and Google Calendar access stored here.'
    : 'Google is disconnected from AskGogo — I removed the Gmail and Google Calendar access stored here. Google did not confirm remote revocation for every token, so also remove AskGogo from your Google Account permissions for certainty.'
}

function isEmailRead(text:string) {
  const actions=text.replace(/\b(?:do not|don't|never)\s+(?:cancel anything,\s*)?(?:send|forward|compose)\s+(?:any\s+)?(?:emails?|mail|anything)\b/gi,'')
  return /\b(email|emails|gmail|inbox|mail)\b/i.test(text) && /\b(audit|find|show|read|latest|recent|unread|search|look for|check|attached|attachment|brief)\b/i.test(text) && !/\b(send|forward|compose)\b/i.test(actions)
}
function wantsEmailAttachment(text:string) {
  return /\b(attached|attachment|attachments|brief|document|deck|proposal|pdf)\b/i.test(text)
}
function isContactRead(text:string) {
  return /\b(contact|contacts|email address|phone number|how do i reach|address for)\b/i.test(text) && /\b(find|show|look up|search|resolve|get|what is|what's)\b/i.test(text)
}
function isDriveRead(text:string) {
  return /\b(google drive|drive file|google doc|google sheet|in drive)\b/i.test(text) && /\b(find|show|read|search|open|use|look for|get)\b/i.test(text)
}

export function isGeneralInboxDigest(text:string){
  const t=String(text||'').toLowerCase()
  if(!/\b(?:summar(?:y|ise|ize)|digest|catch me up|what came in|unread|check (?:my )?(?:e-?mail|mail|inbox)|any (?:new|important|urgent) (?:e-?mails?|mails?)|my inbox)\b/.test(t))return false
  return !/\bfrom\s+[a-z0-9]|\babout\s+\w|\bregarding\b|\bsubject\b|\battach|\bbrief\b|\bpdf\b|\blatest (?:e-?mail|mail) from\b|\bpromo|\bnewsletter|\bsocial\b/.test(t)
}

async function tryWorkspaceRead(actor:AgentActor,text:string,missionText?:string,explicitMail?:{ includeLinks:boolean; retryQuery?:string; limit?:number; attentionOnly?:boolean; countExactSubject?:string }):Promise<string|null> {
  // A public-only lookup may say "don't contact anyone"; that isn't a request to search Contacts.
  if (/(?:^|[.!?;]\s+)(?:read|use|search)\s+(?:only\s+public\s+(?:pages|sources)|public\s+(?:pages|sources)\s+only)(?=$|[.!?;])/i.test(text)) return null
  try {
    if(isWorkspaceDisconnect(text)) return await disconnectWorkspace(actor)
    if(explicitMail || isEmailRead(text)) {
      // 24 Oct live: "Summarise my unread emails today" listed raw emails with signatures. A general inbox
      // digest (no sender/topic/attachment named) gets the attention card: only what needs the person, and why.
      // 4 Dec production: "How many unread emails do I have?" got the attention card. A count question gets Gmail's counter.
      if(!explicitMail && /\b(?:how many|number of|count (?:of )?(?:my |the )?)\b[^?.!]*\b(?:e-?mails?|mails?|inbox)\b/i.test(text) && !/\bfrom\s+[a-z0-9]|\babout\s+\w|\bregarding\b|\bsubject\b/i.test(text)){
        const gmail:any=await import('@/lib/bot/handlers/gmail-read').catch(()=>null)
        if(typeof gmail?.buildGmailReadReply==='function')return await gmail.buildGmailReadReply(actor.legacyTelegramId,/\bunread\b/i.test(text)?'unread':'latest',5,undefined,false,false,actor.timezone,true)
      }
      if(!explicitMail && isGeneralInboxDigest(text)){
        const store:any=await import('@/lib/email/attention-store').catch(()=>null)
        if(store?.buildAttentionCard){
          try{const card=await store.buildAttentionCard({legacyTelegramId:actor.legacyTelegramId,timezone:actor.timezone});if(card?.text){
            // 6 Nov (owner): important mail includes orders on the way; a missed or delayed delivery is flagged here too.
            const orders=card.connected===false||!(globalThis as any).process?.env?.VERCEL_ENV?'':await import('./order-tracking').then(async m=>{const list=await m.readOrders(actor);const open=list.filter(o=>!['delivered','cancelled','returned','refunded'].includes(o.status));return open.length?`\n\n📦 *Orders on the way*\n${open.slice(0,4).map(o=>`• ${o.label} · ${o.shop} · ${m.isMissed(o)?'⚠️ due date passed':o.problem?'⚠️ '+o.status.replace('_',' '):o.status.replace(/_/g,' ')}`).join('\n')}`:''},()=>'')
            return card.text+orders}}
          catch(err:any){console.error('ATTENTION_DIGEST_FAILED:',String(err?.message||err).slice(0,160))}
        }
      }
      const searchOptions = { missionText, includeMailbox: explicitMail?.includeLinks, attentionOnly: explicitMail?.attentionOnly, exactSubject: explicitMail?.countExactSubject }
      let result=await searchWorkspaceEmails(actor,text,searchOptions)
      if(explicitMail?.countExactSubject){
        const subject=explicitMail.countExactSubject.toLowerCase().normalize('NFC')
        const count=result.messages.filter(message=>String(message.subject).trim().toLowerCase().normalize('NFC')===subject).length
        return result.hasMore ? 'Exact matches on the first Gmail page: '+count+' (total unverified).' : 'Exact matches: '+count+'.'
      }
      if(!result.audit && !result.messages.length && explicitMail?.retryQuery){
        result=await searchWorkspaceEmails(actor,explicitMail.retryQuery,searchOptions)
      }
      const displayLimit=explicitMail?.limit ?? 5
      await rememberTypedObjects(actor.legacyTelegramId,'email',result.messages.slice(0,displayLimit).map((m:any)=>({id:String(m.id),title:String(m.subject||'Email')}))).catch(()=>{})
      if(result.audit)return formatWorkspaceEmailAudit(result)
      if(!result.messages.length)return 'I searched your connected Gmail and did not find a matching recent message. I did not invent one.'

      if(wantsEmailAttachment(text)) {
        const brief=await readWorkspaceEmailBrief(actor,result.messages,text)
        if(brief.status==='found') {
          const email=result.messages.find((m:any)=>m.subject===brief.subject)||result.messages[0]
          return `I found the matching email${email?.from?` from ${email.from}`:''}: ${brief.subject}\n\nAttached file: ${brief.filename}\n\n${brief.text.slice(0,5000)}`
        }
        if(brief.status==='ambiguous') {
          const choices=brief.attachments.map((a:any,index:number)=>`${index+1}. ${a.filename} — ${a.subject}`).join('\n')
          return `I found more than one equally plausible readable attachment. I won't guess which brief you mean:\n\n${choices}`
        }
        if(brief.status==='too_large')return `I found the attachment “${brief.filename}”, but it is larger than Gogo's safe read limit. I did not partially read it and pretend it was complete.`
        if(brief.status==='unreadable')return `I found the attachment “${brief.filename}”, but I couldn't extract reliable text from it. I did not invent its contents.`
        return 'I found matching email context, but no readable attachment matched the brief request. I did not substitute the email snippet for the document.'
      }

      const single=wantsSingleLatestEmail(text)
      const byNewest=[...result.messages].sort((a:any,b:any)=>(Date.parse(b.date||'')||0)-(Date.parse(a.date||'')||0))
      const shown=single?byNewest.slice(0,1):result.messages.slice(0,displayLimit)
      const lines=shown.map((m:any,index:number)=>{
        const date=formatEmailDateIST(m.date),snippet=cleanEmailSnippet(m.snippet)
        const mailbox = String(m.mailbox || '')
        const threadId = String(m.threadId || '')
        const threadLink = explicitMail?.includeLinks
          ? /^[a-f0-9]{6,64}$/i.test(threadId) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mailbox)
            ? `\nOpen in Gmail: https://mail.google.com/mail/u/?authuser=${encodeURIComponent(mailbox)}#all/${threadId}`
            : '\nSource link unavailable for this message.'
          : ''
        return `${single?'':`${index+1}. `}${m.subject}\nFrom: ${m.from}${date?`\nReceived: ${date}`:''}${snippet?`\n${snippet}`:''}${threadLink}`
      })
      await clearFollowupState(actor.legacyTelegramId,'gmail_search_results')
      await saveFollowupState(actor.legacyTelegramId,'gmail_search_results',{messages:explicitMail?.limit ? shown : result.messages.slice(0,6),created_at:new Date().toISOString()})
      if(result.messages.length===1||single){
        await clearFollowupState(actor.legacyTelegramId,'gmail_selected_message')
        await saveFollowupState(actor.legacyTelegramId,'gmail_selected_message',{message:single?shown[0]:result.messages[0],created_at:new Date().toISOString()})
      }
      if(single)return `Your latest matching email:\n\n${lines[0]}`
      return `I found these in your connected Gmail:\n\n${lines.join('\n\n')}`
    }
    if(isContactRead(text)) {
      const result=await searchWorkspaceContacts(actor,text)
      if(result.status==='missing_query')return 'Tell me whose contact you want me to look up.'
      if(result.status==='not_found')return `I couldn't find a matching Google contact for “${result.query}”. I did not guess an address.`
      if(result.status==='ambiguous') {
        const choices=result.contacts.slice(0,5).map((c:any,index:number)=>`${index+1}. ${c.name}${c.emails[0]?` — ${c.emails[0]}`:''}`).join('\n')
        return `I found more than one possible Google contact for “${result.query}”. I won't guess which person you mean:\n\n${choices}`
      }
      const contact=result.contacts[0]
      return `Google Contacts match:\n${contact.name}${contact.emails.length?`\n${contact.emails.join('\n')}`:''}`
    }
    if(isDriveRead(text)) {
      const result=await searchWorkspaceDrive(actor,text)
      if(!result.files.length)return 'I searched your connected Google Drive and did not find a matching file. I did not substitute another document.'
      if(result.files.length===1) {
        const file=result.files[0]
        const read=await readWorkspaceDriveText(actor,file)
        if(read.supported&&read.text)return `Google Drive: ${file.name}\n\n${read.text.slice(0,3500)}`
      }
      const lines=result.files.slice(0,6).map((f:any,index:number)=>`${index+1}. ${f.name}${f.modifiedTime?` — modified ${f.modifiedTime}`:''}`).join('\n')
      return `I found these matching files in your Google Drive:\n\n${lines}`
    }
  } catch(err:any) {
    const code=String(err?.message||'')
    if(code==='workspace_email_consent_missing')return 'I haven’t got your OK to read Gmail yet, so I didn’t read any mail. Reconnect Google once at app.askgogo.in/dashboard/settings/email and I’ll read only what you ask for.'
    if(code==='workspace_email_reading_disabled')return 'Gmail is connected, but reading is disabled in your saved privacy preference. I did not read your mail. Reconnecting Google will not change that preference.'
    if(['workspace_not_connected','workspace_reconnect_required','workspace_scope_required'].includes(code)){console.log('WORKSPACE_CONNECT_NEEDED:',JSON.stringify({code,drive:isDriveRead(text)}));return workspaceConnectionReply(actor)}
    console.error('AGENT_WORKSPACE_READ_FAILED:',code.slice(0,120))
    return 'I could not read that Google Workspace context just now. I did not guess or fall back to another account.'
  }
  return null
}

/** Standalone inbox searches may ask for display fields or explicitly rule out delivery. */
export async function tryExplicitGmailSearch(actor: AgentActor, text: string): Promise<string | null> {
  const qualifierBoundary = /(?:(?<=[.!?;])\s+|(?:\s*,\s*(?:(?:and|then|also)\s+)?|\s+(?:and|then|also)\s+)(?=(?:give|show|include|return|read[- ]only|do not send|don['’]t send|never send)\b))(?=(?:[^"“”]*["“][^"“”]*["”])*[^"“”]*$)/i
  const [query, ...qualifiers] = text.trim().split(qualifierBoundary)
  const search = /^(?:please\s+)?(?:search\s+(?:my\s+)?(?:(?:connected|my connected)\s+)?(?:gmail|inbox)\s+for|find\s+(?:my\s+)?e-?mails?\s+(?:from|about))\s+\S/i
  const action = /(?:\b(?:and|then|also)\b|[;,\n])\s*(?:(?:and|then|also|please)\s*,?\s+)*(?:send|forward|compose|reply|draft|create|share|publish|open|browse|order|book|delete|cancel|remove|remind|schedule|add|set|update|edit|move|call|buy|pay|submit)\b/i
  const display = /^(?:give|show|include|return)(?: me)? (?:the |a )?(?:sender|date|subject|summary|short status|status|link|source thread)\b/i
  const boundedDisplay = /^show(?: me)? up to (one|two|three|four|five|[1-5])(?: (?:messages|emails))?( that need my attention)?[.!?]*$/i
  const readOnly = /^(?:read[ -]only|(?:do not|don['’]t|never) (?:send(?: anything| (?:any )?(?:e-?mails?|mail))?|create a draft)(?: or create a draft)?)[.!?]*$/i
  const exactSubject = query.match(/^(?:please\s+)?search\s+(?:(?:my\s+)?connected\s+|my\s+)?gmail\s+for\s+(?:the\s+)?exact subject\s+(?:["“]([^"”]{1,220})["”]|([^"“”!.?;\n]{1,220}))[.!?]*$/i)
  const countOnly = qualifiers.some(clause => /^(?:return|show|give)(?:\s+me)?\s+only\s+(?:the\s+)?(?:number|count)\s+of\s+exact matches[.!?]*$/i.test(clause))
  const countQualifier = /^(?:(?:return|show|give)(?:\s+me)?\s+only\s+(?:the\s+)?(?:number|count)\s+of\s+exact matches|read[- ]only|(?:do not|don't|never)\s+mark anything read(?:,\s*send mail,?\s*or change gmail)?)[.!?]*$/i
  if (exactSubject && countOnly && qualifiers.every(clause => countQualifier.test(clause))) {
    const subject = (exactSubject[1] || exactSubject[2]).trim()
    if (subject && !action.test(subject)) {
      const reply = await tryWorkspaceRead(actor, query, undefined, {includeLinks:false,countExactSubject:subject})
      return redactSecretShapedText(reply ?? 'I could not complete that search in your connected Gmail.')
    }
  }
  if (!search.test(query) || action.test(query.replace(/["“][^"“”]*["”]/g, '')) ||
      qualifiers.some(clause => action.test(clause) || (!readOnly.test(clause) && !display.test(clause) && !boundedDisplay.test(clause)))) return null
  const utterance = query.replace(/[.!?;]+$/, '')
  const searchText = utterance
    .replace(/^(?:please\s+)?(search\s+(?:my\s+)?(?:gmail|inbox))\s+for\s+/i, '$1 ')
    .replace(/^((?:please\s+)?find\s+(?:my\s+)?)e-mails?\b/i, '$1emails')
  // If a detailed search treats “update” as an extra keyword, retry the same subject without that generic suffix.
  const retryQuery = !/["“]/.test(utterance) && /\b(?:for|about)(?:\s+\S+){3,}\s+update$/i.test(utterance)
    ? searchText.replace(/\s+update$/i, '') : undefined
  const includeLinks = qualifiers.some(clause => /\b(?:link|source thread)\b/i.test(clause))
  const bound = qualifiers.map(clause => boundedDisplay.exec(clause)).find(Boolean)
  const counts: Record<string, number> = {one:1,two:2,three:3,four:4,five:5}
  const limit = bound ? counts[bound[1].toLowerCase()] || Number(bound[1]) : undefined
  const attentionOnly = Boolean(bound?.[2])
  const reply = await tryWorkspaceRead(actor, searchText, undefined, { includeLinks, retryQuery, limit, attentionOnly })
  return redactSecretShapedText(reply ?? 'I could not complete that search in your connected Gmail.')
}

/**
 * Planner steps use deterministic product stores first. Read-only Google
 * Workspace lookups are handled server-side before the mature legacy router, so
 * OAuth tokens never enter an LLM prompt or an Activity payload. We deliberately
 * DO NOT call the Agent-enhanced routeFeatureIntent wrapper because that wrapper
 * can start a new Agent mission; allowing a plan step to invoke it would create
 * planner → router → planner recursion and split one user outcome into nested runs.
 */
export async function dispatchThroughSameBrain(params: {
  internalStep?: boolean
  missionText?: string
  actor: AgentActor
  text: string
  messageId?: string | number | null
}): Promise<SameBrainResult> {
  const text = String(params.text || '').trim().slice(0, 2000)
  if (!text) throw new Error('empty_agent_request')
  if (!params.internalStep && /^search my living knowledge:\s*\S.{0,255}$/i.test(text)) {
    const {personalKnowledgeQuery,readPersonalKnowledge}=await import('@/lib/living-knowledge/personal')
    const query=personalKnowledgeQuery(text)
    if(query)return {text:await readPersonalKnowledge(params.actor.legacyTelegramId,query),handledBy:'same-brain'}
  }

  if (!params.internalStep && /^(?:show\s+)?8mynd intelligence\b/i.test(text)) {
    const { sameBrainIntelligence } = await import('@/lib/intelligence/store')
    const intelligence = await sameBrainIntelligence(text, params.actor.legacyTelegramId)
      .catch(() => '8mynd Intelligence is temporarily unavailable.')
    if (intelligence) return { text: intelligence, handledBy: 'same-brain' }
  }

  if (!params.internalStep && /^(?:show\s+)?8mynd intelligence\b/i.test(text)) {
    const { sameBrainIntelligence } = await import('@/lib/intelligence/store')
    const intelligence = await sameBrainIntelligence(text, params.actor.legacyTelegramId)
      .catch(() => '8mynd Intelligence is temporarily unavailable.')
    if (intelligence) return { text: intelligence, handledBy: 'same-brain' }
  }

  const workspaceReply=await tryWorkspaceRead(params.actor,text,params.missionText)
  if(workspaceReply) {
    return {
      text:redactSecretShapedText(workspaceReply),
      mediaUrl:null,
      mediaType:null,
      handledBy:'same-brain',
    }
  }

  // Research asks get several searches, page reads and a cited answer (public web only).
  if(!params.internalStep){
    const dr:any=/\b(?:research|investigate|sources|citations|references)\b/i.test(text)?await import('./deep-research').catch(()=>null):null
    if(dr?.isDeepResearchRequest?.(text)){
      try{
        const out=await dr.runDeepResearch(text)
        if(out?.text){
          await saveFeatureConversation(params.actor.legacyTelegramId,text,out.text).catch(()=>{})
          return {text:redactSecretShapedText(out.text),mediaUrl:null,mediaType:null,handledBy:'same-brain'}
        }
      }catch(err:any){console.error('DEEP_RESEARCH_FAILED:',String(err?.message||err).slice(0,160))}
    }
  }

  const featureReply = await routeLegacyFeatureIntent(params.actor.whatsappId, text, {
    telegramId: params.actor.legacyTelegramId,
    caption: text,
  })

  if (featureReply) {
    if(!params.internalStep)await saveFeatureConversation(params.actor.legacyTelegramId, text, featureReply)
    return {
      text: redactSecretShapedText(featureReply),
      mediaUrl: null,
      mediaType: null,
      handledBy: 'feature-intent',
    }
  }

  const result = await processIncomingMessage({
    internalStep: params.internalStep,
    channel: 'whatsapp',
    externalUserId: params.actor.whatsappId,
    text,
    userName: params.actor.name || 'Gogo',
    messageType: 'text',
    messageId: params.messageId ?? `agent-step-${randomUUID()}`,
  })

  return {
    text: redactSecretShapedText(result.text),
    mediaUrl: result.mediaUrl || null,
    mediaType: result.mediaType || null,
    handledBy: 'same-brain',
  }
}
