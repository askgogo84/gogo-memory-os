import { sanitizeBrowserReadDiagnostics } from './browser-read-diagnostics'
import { retiredRunReason } from './task-lifecycle'
import { createHash } from 'node:crypto'
import { sourceBoundReport } from './make-request'
import { browserFailureSummary } from './browser-failure-notice'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { rememberTypedObjects } from './typed-object-context'
import { redactSecretShapedText } from '@/lib/bot/memory-redaction'
import { capabilityPausedText, evaluateAgentExecutionPolicy, pausedBrowserCapability, type AgentPermissionLevel } from './policy'
import { evaluateAgentSentinel } from './sentinel'
import { runSecureBrowser, tryObscuraBrowserRead, type BrowserMode } from './secure-computer'
import type { AgentActor } from './actor'
import type { AgentSurface } from './orchestrator'
import { buildVaultAddLink } from '@/lib/vault/connect-link'
import { VAULT_PROVIDERS } from '@/lib/vault/providers'
import { buildSignupHandback, type SignupHandbackReason } from './signup-handback'
import { buildApprovalBinding, assertApprovalBinding } from './approval-binding'
import { hasLeadingReportMutation } from '@/lib/services/reporting-directive'
import { findVaultProviderForDomain } from '@/lib/vault/providers'
import { withDeliveryPincode } from './delivery-pincode'
import { bookingDirectUrl, bookingOtpMessage, bookingPaymentMessage, bookingReviewMessage, bookingTargetFromObjective, indianMobileFromWhatsApp } from './provider-booking'

export type BrowserCommand = {
  url:string
  objective:string
  mode:BrowserMode
  risk:'low'|'medium'|'high'
  approvalAction?:'submit_form'|'booking'|'purchase'
  vaultCredentialId?:string
  flow?:'account_creation'|'provider_booking'
}

function safe(value:unknown,max=1800){return redactSecretShapedText(String(value??'').trim().slice(0,max))}

function browserApprovalFingerprintInput(runId:string,stepId:string,command:BrowserCommand){
  const u=new URL(command.url)
  return {
    missionId:runId,
    stepId,
    capability:'browser',
    actionType:String(command.approvalAction||'submit_form'),
    target:u.origin+u.pathname,
    payload:{
      objective:safe(command.objective,1200),
      url_sha256:createHash('sha256').update(command.url).digest('hex'),
      mode:'execute',
    },
  }
}

/** The approval binding for an approved secure-browser run (the same fingerprint execution checks). */
export function browserApprovalBinding(runId:string,stepId:string,command:BrowserCommand){
  return buildApprovalBinding(browserApprovalFingerprintInput(runId,stepId,command))
}

function commandFlow(value:unknown):BrowserCommand['flow']{
  return value==='account_creation'||value==='provider_booking'?value:undefined
}

function extractUrl(text:string){
  const m=String(text||'').match(/https?:\/\/[^\s<>)\]}]+/i)
  if(!m)return null
  try{const u=new URL(m[0]);if(!['http:','https:'].includes(u.protocol))return null;return u.toString()}catch{return null}
}

function actionTextWithoutUrls(text:string){
  return String(text||'').replace(/https?:\/\/[^\s<>)\]}]+/gi,' ').replace(/\s+/g,' ').trim().toLowerCase()
}

function explicitlyNegates(text:string, actionPattern:string){
  const prefix=`(?:do\\s+not|don't|dont|never|without)`
  return new RegExp(`${prefix}\\s+(?:\\w+[\\s,]+){0,4}(?:${actionPattern})\\b`,'i').test(text)
}

export function parseBrowserCommand(text:string):BrowserCommand|null{
  const raw=String(text||'').trim()
  // Explicit citations belong to the Make report planner.
  if(sourceBoundReport(raw))return null
  const url=extractUrl(raw);if(!url)return null
  const t=actionTextWithoutUrls(raw)
  const signal=/\b(open|browse|browser|website|site|page|form|fill|apply|submit|book|checkout|buy|purchase|reserve|navigate|go to|visit|inspect|check|read|research|summari[sz]e|look|search|find|tell|show|what|when|where|why|how)\b/.test(t)
  if(!signal)return null

  const noPurchase=explicitlyNegates(t,'buy|purchase|checkout|pay|payment')
  const noBooking=explicitlyNegates(t,'book|booking|reserve|reservation|confirm')
  const noSubmit=explicitlyNegates(t,'submit|send|apply|confirm|create')
  const purchase=!noPurchase && /\b(buy|purchase|checkout|pay|payment)\b/.test(t)
  const booking=!noBooking && /\b(book|booking|reserve|reservation)\b/.test(t)
  const submit=!noSubmit && /\b(submit|send application|apply for|complete and send|confirm form)\b/.test(t)
  const fill=/\b(fill|complete form|prepare form|type into|enter my|draft application)\b/.test(t)
  // 3 Oct live Amazon test: a long "Do not sign in, add to cart or buy"
  // list exceeded the negation matcher. An explicit read-only instruction
  // bounds authority even when a later prohibition contains a purchase verb.
  const readOnly=/(?:^|[.!?;])\s*read[ -]only\b/.test(t)
  const mode:BrowserMode=readOnly?'read':(purchase||booking||submit)?'execute':fill?'draft':'read'
  return {
    url,
    objective:safe(raw,1800),
    mode,
    risk:mode==='execute'?'high':mode==='draft'?'medium':'low',
    approvalAction:mode!=='execute'?undefined:purchase?'purchase':booking?'booking':submit?'submit_form':undefined,
  }
}

function providerContentSearch(text:string){
  return text.match(/^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:find|search\s+for|show(?:\s+me)?)\s+(.+?)\s+on\s+(.+)$/i)
    ||text.match(/^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:find|search\s+for|show(?:\s+me)?)\s+(.+?)\s+from\s+(.+)$/i)
}

function normalizeProviderTarget(text:string){
  return text.toLowerCase().replace(/^(?:the|a|an|my|your|our)\s+/,'').replace(/^(?:app|website|site)\s+(?:for\s+)?/,'')
}
function startsWithProviderTarget(text:string){
  const target=normalizeProviderTarget(text)
  return [...Object.values(VAULT_PROVIDERS).flatMap(provider=>provider.aliases||[provider.key]),'blinkit','instamart','swiggy instamart','zepto'].some(alias=>target.startsWith(alias)&&!/[a-z0-9]/i.test(target.charAt(alias.length)))
}

export function parseConnectedProviderReadCommand(text:string):BrowserCommand|null{
  const raw=String(text||'').trim()
  if(!raw||sourceBoundReport(raw))return null
  // A provider named only inside a shared link is not a request to read that provider:
  // a pasted instagram.com reel link was sent to Instagram's login page (13 Oct 18:46).
  // A social account handle is the object being read, not a second provider
  // navigation target (for example @zomato on Instagram).
  const proseOnly=raw.replace(/https?:\/\/[^\s<>)\]}]+/gi,' ').replace(/@[a-z0-9._]+/gi,' ')
  // Public shopping sites need browser routing even without a Vault integration.
  // Keep these entry points separate from password-provider configuration.
  const shoppingSites=[
    {alias:/\bblinkit\b/i,loginUrl:'https://blinkit.com/'},
    {alias:/\b(?:swiggy\s+)?instamart\b/i,loginUrl:'https://www.swiggy.com/instamart'},
    {alias:/\bzepto\b/i,loginUrl:'https://www.zepto.com/'},
  ].filter(site=>site.alias.test(proseOnly))
  const vaultCandidates=Object.values(VAULT_PROVIDERS).map(provider=>({
    alias:new RegExp('\\b(?:'+(provider.aliases||[provider.key]).map(name=>name.replace(/\./g,'\\.')).join('|')+')\\b','i'),
    loginUrl:provider.loginUrl,
  })).filter(provider=>provider.alias.test(proseOnly))
  const candidates=[...shoppingSites,...vaultCandidates]
  let provider=candidates[0]
  // Provider names inside search content are not extra navigation targets.
  // Still reject actual multi-provider work instead of silently dropping a site.
  const sourceTarget=providerContentSearch(raw)?.[2]||''
  const directNavigation=raw.match(/^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:open|browse|visit|show(?:\s+me)?|search(?!\s+for\b)|navigate\s+to|go\s+to)\s+(.+)$/i)?.[1]||''
  const navigationText=startsWithProviderTarget(directNavigation)?directNavigation:sourceTarget||directNavigation
  const targetText=normalizeProviderTarget(navigationText).split(/\s+(?:and|for|to|then|about|from|by|mentioning)\b|[!?;,]/i)[0]
  if(candidates.length>1||targetText){
    const targets=candidates.filter(candidate=>candidate.alias.test(targetText))
    if(targets.length!==1)return null
    const others=candidates.filter(candidate=>candidate!==targets[0])
    if(!others.every(candidate=>[...raw.matchAll(new RegExp(candidate.alias.source,'gi'))].every(match=>
      /\b(?:from|about|by|mentioning|for)\s+(?:(?:the|a|an)\s+)?$/i.test(raw.slice(0,match.index)))))return null
    provider=targets[0]
  }
  if(!provider)return null

  const lower=raw.toLowerCase()
  if(/^(?:please\s+)?(?:show|open|read|find|check)\s+(?:me\s+)?(?:my|the)\s+[^.!?]*\b(?:lists?|notes?|memories|memory)\b/.test(lower))return null
  // Remove only explicitly prohibited action verbs and coordinated verb lists.
  // Do not discard the rest of a sentence: a later affirmative action must still
  // reject read routing ("do not like posts, but follow this account").
  const mutationVerbs=['like','comment','follow','unfollow','publish','send','reply','delete','edit','change','buy','purchase','checkout','pay','book','reserve','submit','reorder','cancel','confirm','place','make','create','add','remove','empty','clear','update','increase','decrease','put','move','save','apply','redeem','subscribe','unsubscribe','renew','share','block','unblock','reschedule','postpone','modify']
  const compoundOrder='(?:place|make|create|complete|confirm|cancel)\\s+(?:a|an|the|my|this|that|our|your)\\s+(?:order|purchase|booking|reservation|payment)'
  const prohibitedVerb=`(?:${[...mutationVerbs,'message','post','order','set','default','use','return','exchange','refund','rate','report'].join('|')})`
  const negatedActions=new RegExp(`\\b(?:do\\s+not|don['\\u2019]?t|never)\\s+(?:${compoundOrder}\\b|(?:start|begin|continue|keep)\\s+\\w+ing\\b|${prohibitedVerb}\\b(?:\\s*(?:,\\s*(?:(?:or|and)\\s+)?|(?:or|and)\\s+)${prohibitedVerb}\\b)*)(?:(?![.!?;,\\n]|\\b(?:and|but|then|however|instead|except|before|after|while|until|once|when|to)\\b)[\\s\\S])*`,'gi')
  const actionable=lower.replace(negatedActions,' ')
    .replace(/\bmake\s+sure\s+([^.!?;,]*?\b(?:available|in\s+stock)\b)/g,'check $1')
    .replace(/\bpurchase\s+(history|details|receipt|status)\b/g,'order $1')
    .replace(/\b(my|the|your|our|this|that)\s+place\b/g,'$1 location')
    .replace(/\bupdate\s+me\s+(?:on|about)\b/g,'show me')
    .replace(/\b(the|an?|my|latest|recent|current|status)\s+update\b/g,'$1 status')
    .replace(/(^|[.!?;])([ \t]*(?:did|has|does|will)\s+(?:amazon|flipkart|blinkit|zepto|instamart|they)\s+)(?:cancel|confirm|update)(?=\s+(?:my|the|this|that|our|your)\s+(?:latest\s+|last\s+)?order\b)/g,'$1$2')
  const tokens=new Set((actionable.match(/[a-z0-9.]+/g)||[]).map(value=>value.replace(/\.$/,'')))
  const has=(...values:string[])=>values.some(value=>tokens.has(value))

  // Deterministic mutations always keep their native handlers.
  const reminderMutation=
    lower.includes('save this as a reminder') ||
    lower.includes('save as a reminder') ||
    lower.includes('create reminder') ||
    lower.includes('create a reminder') ||
    has('reminder') ||
    /^remind\b/.test(lower) ||
    /\bremind me\b/.test(lower)

  const calendarOrListMutation=
    lower.includes('create calendar event') ||
    lower.includes('create an event') ||
    lower.includes('create a list') ||
    lower.includes('schedule this') ||
    lower.includes('schedule it') ||
    (/\badd\b/.test(lower) && /\bto\s+(?:my\s+)?(?:calendar|list)\b/.test(lower))

  if(reminderMutation||calendarOrListMutation)return null
  if(/(?:^|[.!?;,]|\b(?:and|then|to)\b)\s*(?:please\s+)?(?:return|exchange|refund|rate)(?!\s+(?:(?:the|my|this)\s+)?(?:price|results?|information|details|availability|summary|answer|control)\b)\s+/.test(actionable))return null
  // "report" as a clause-leading verb is a provider mutation (report a seller /
  // story / reel / post / message / account / listing as spam/abuse — an open-ended
  // set). The ONE benign exception is a reporting DIRECTIVE that tells Gogo how to
  // answer ("Report only verified results", "report back the findings", "report the
  // price/status"). hasLeadingReportMutation() judges each occurrence locally so a
  // benign trailing directive cannot mask a leading mutation.
  if(hasLeadingReportMutation(actionable))return null
  if(/\b(?:start|begin|continue|keep|before|after|while|until|once|when)\s+(?:ordering|buying|purchasing|booking|paying|submitting|redeeming|applying|following|unfollowing|liking|commenting|publishing|sending|replying|deleting|editing|changing|saving|blocking|unblocking|sharing|posting|messaging|returning|refunding|exchanging|canceling|cancelling|confirming|placing|making|creating|adding|removing|emptying|clearing|updating|increasing|decreasing|putting|moving|subscribing|unsubscribing|renewing|rescheduling|postponing|modifying|rating|reporting)\b/.test(actionable))return null
  if(shoppingSites.length&&/\bget\s+(?!(?:(?!\b(?:and|then|but|at|for|with|to|from|on|under|below|above|over)\b)[^.!?;,])*\b(?:prices?|costs?|availability|information|details|status)\b)/.test(actionable))return null
  if(/\b(?:request|initiate|process|claim)\b[^.!?]*\b(?:refund|return|cancellation)\b/.test(actionable))return null
  if(/(?:\bset\b|(?:^|[.!?;,]|\b(?:and|then|to)\b)\s*(?:please\s+)?default\b)[^.!?]*\b(?:address|profile|delivery|payment|cart|basket)\b/.test(actionable))return null
  if(/\buse\s+(?:(?:my|the|this|a|an)\s+)?(?:coupon|promo|voucher|code)\b/.test(actionable))return null
  if(/\b(?:add|remove|empty|clear|update|increase|decrease)\b[^.!?]*\b(?:cart|basket)\b/.test(actionable))return null

  // Consequential provider actions must never be downgraded to read mode.
  const writeTokens=mutationVerbs
  if(writeTokens.some(value=>tokens.has(value)))return null
  if(/\bcomplete\b[^.!?]*\b(?:order|purchase|checkout|payment)\b/.test(actionable))return null
  // Classify ambiguous order/message nouns within their own clause. A read in
  // one clause never licenses a purchase or message in a later clause.
  const clauses=actionable.split(/([.!?;,\n]|\b(?:and|then|but)\b)/)
  let previousRead=false
  for(const clause of clauses){
    if(!clause.trim())continue
    if(/^(?:[.!?;,\n]|and|then|but)$/.test(clause)){
      if(clause!==','&&clause!=='and')previousRead=false
      continue
    }
    if(!/\b(?:order|message)\b/.test(clause)){previousRead=/\b(?:read|check|show|find|see|view|track)\b/.test(clause);continue}
    // Validate each ambiguous occurrence, not just the first read object.
    for(const nounPart of clause.match(/[\s\S]*?\b(?:order|message)\b/g)||[]){
      const questionPart=nounPart.replace(/^\s*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?tell\s+me\s+/,'')
      const question=/^\s*(?:where|when|what|why|which|whose|how|has|have|had|do|does|did|am|is|are|was|were|can|could|will|would|shall|should|may|might|must)\b/.test(questionPart)
        && /\b(?:my|the|a|an|any|this|that|our|your)\b[^.!?;,]*\b(?:order|message)\b/.test(nounPart)
      const readObject=/\b(?:read|check|show|find|see|view|track|look\s+at|status\s+of|details\s+of|open(?=\s+(?:my|the|a|an|this|that|our|your)\b))\b[^.!?;,]*\b(?:order|message)\b/.test(nounPart)
      const coordinatedNoun=previousRead&&/^\s*(?:(?:my|the|a|an|this|that|our|your|last|latest|recent|current|previous|first|next|amazon|flipkart|instagram|facebook|linkedin|blinkit|zepto|instamart)\s+)+(?:order|message)\s*$/.test(nounPart)
      if(!question&&!readObject&&!coordinatedNoun)return null
      previousRead=true
    }
  }
  if(tokens.has('post') && /\bpost\s+(?:this|that|it|a|an|the|to)\b/.test(actionable))return null

  const readTokens=['find','search','show','look','check','open','read','see','saved','reel','reels','post','posts','order','orders','wishlist','message','messages','inbox','booking','bookings','history','receipt','receipts','invoice','invoices']
  const shoppingRead=shoppingSites.length===1&&/\b(?:price|prices|cost|costs|how\s+much|available|availability|in\s+stock|stock\s+status)\b/.test(actionable) || (shoppingSites.length===1&&/\b(?:does|do)\s+(?:blinkit|zepto|(?:swiggy\s+)?instamart)\s+(?:have|carry|stock|sell)\b/.test(actionable))
  if(!readTokens.some(value=>tokens.has(value))&&!shoppingRead)return null

  return {
    url:provider.loginUrl,
    // In this explicit address question PIN means postal code, not a credential.
    // Normalize the label before redaction; never exempt credential labels globally.
    objective:safe(raw.replace(/\b(ask\s+(?:me\s+)?for\s+(?:my\s+)?area\s+and\s+)pin\s+code(?=\s+if\s+(?:needed|required)\b)/gi,'$1postal code'),1800),
    mode:'read',
    risk:'low',
  }
}
// Explicitly-authorized "add to cart" on a shopping provider. This is a consequential
// action, so it returns an EXECUTE command with an approvalAction — it must pass through
// the approval gate before anything is added, and it must NOT place an order / pay /
// checkout (those stay human-only / rejected). Kept separate from the read parser so the
// delicate read path stays strictly read-only.
export function parseConnectedProviderCartAction(text:string):BrowserCommand|null{
  const raw=String(text||'').trim()
  if(!raw||sourceBoundReport(raw))return null
  const lower=raw.toLowerCase()
  // Must be an explicit, affirmative "add <item> to cart/basket" — not negated.
  const wantsCart=/\badd\b[^.!?;,]*\bto\s+(?:my\s+|the\s+)?(?:cart|basket)\b/i.test(lower)
  if(!wantsCart)return null
  if(explicitlyNegates(lower,'add'))return null
  // Never let a cart action carry an order/payment/checkout. Those are human-only. Check
  // EACH forbidden action independently: a cart request is refused if ANY of them is
  // present and not explicitly negated (so "add to cart; do not order, but checkout and
  // pay" is refused because checkout/pay are affirmative even though order is negated).
  const forbiddenActions=['order','buy','purchase','checkout','check\\s*out','pay','payment']
  for(const verb of forbiddenActions){
    if(new RegExp(`\\b(?:${verb})\\b`,'i').test(lower) && !explicitlyNegates(lower,verb))return null
  }
  if(/\bplace\s+(?:the\s+|my\s+|an?\s+)?order\b/i.test(lower) && !explicitlyNegates(lower,'place'))return null
  // A contrast marker re-introduces an affirmative action even if an earlier clause
  // negated one ("do not order, BUT checkout and pay" must be refused).
  if(/\b(?:but|however|instead|yet|except)\b[^.!?]*\b(?:order|buy|purchase|checkout|check\s*out|pay|payment)\b/i.test(lower))return null
  const shoppingSites=[
    {alias:/\bblinkit\b/i,loginUrl:'https://blinkit.com/'},
    {alias:/\b(?:swiggy\s+)?instamart\b/i,loginUrl:'https://www.swiggy.com/instamart'},
    {alias:/\bzepto\b/i,loginUrl:'https://www.zepto.com/'},
  ].filter(site=>site.alias.test(raw))
  const vaultCandidates=Object.values(VAULT_PROVIDERS).map(provider=>({
    alias:new RegExp('\\b(?:'+(provider.aliases||[provider.key]).map(name=>name.replace(/\./g,'\\.')).join('|')+')\\b','i'),
    loginUrl:provider.loginUrl,
  })).filter(provider=>provider.alias.test(raw))
    // "Swiggy Instamart" names one store: the Swiggy login provider is the same site, not a second candidate.
    .filter(provider=>!shoppingSites.some(site=>new URL(site.loginUrl).host===new URL(provider.loginUrl).host))
  const candidates=[...shoppingSites,...vaultCandidates]
  if(candidates.length!==1)return null
  return {
    url:candidates[0].loginUrl,
    objective:safe(raw.replace(/\b(ask\s+(?:me\s+)?for\s+(?:my\s+)?area\s+and\s+)pin\s+code(?=\s+if\s+(?:needed|required)\b)/gi,'$1postal code'),1800),
    mode:'execute',
    risk:'high',
    approvalAction:'submit_form',
  }
}

export function isExplicitProviderBrowserRead(text:string){
  const raw=String(text||'').trim()
  const providerSearch=providerContentSearch(raw)
  const nativeObject=/\b(?:email|mail|gmail|notes?|memory|memories|lists?|tasks|todos|to-dos|reminders?|calendar)\b|\b(?:my|our)\s+(?:(?:next|upcoming|scheduled)\s+)?(?:appointments?|meetings?|events?)\b/i
  const hasNativeObject=(value:string)=>nativeObject.test(value.replace(/\b(?:for|about|from|by|mentioning)\s+(?:(?!\b(?:and|then|but)\b)[^.!?;,])*/gi,''))
  const searchTarget=providerSearch&&!hasNativeObject(providerSearch[1])?providerSearch[2]:undefined
  const directNavigation=raw.match(/^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:open|browse|visit|show(?:\s+me)?|search(?!\s+for\b)|navigate\s+to|go\s+to)\s+(.+)$/i)?.[1]||''
  const target=startsWithProviderTarget(directNavigation)?directNavigation:searchTarget||directNavigation
  if(!target)return false
  const navigationTarget=normalizeProviderTarget(target)
  if(hasNativeObject(navigationTarget))return false
  const directTarget=startsWithProviderTarget(navigationTarget)
  return directTarget&&!!parseConnectedProviderReadCommand(text)
}

async function permission(tg:number):Promise<AgentPermissionLevel>{
  const {data,error}=await supabaseAdmin.from('agent_permissions').select('level').eq('telegram_id',String(tg)).eq('capability','browser').maybeSingle()
  if(error)throw new Error(`browser_permission_failed:${error.message}`)
  return (data?.level as AgentPermissionLevel|undefined)||'ask'
}

async function activity(tg:number,runId:string,event:string,message:string,metadata:Record<string,unknown>={}){
  const {error}=await supabaseAdmin.from('agent_activity').insert({telegram_id:String(tg),run_id:runId,event_type:event,message:safe(message,900),metadata_json:metadata})
  if(error)console.error('BROWSER_AGENT_ACTIVITY_FAILED:',error.message)
}

export async function assertBrowserRunGovernance(metadata: { browser_governance_required?: unknown }, owner: string) {
  if (metadata.browser_governance_required !== true) return
  const { governedEnabled } = await import('./governed-runtime')
  if (!governedEnabled('personal', owner)) throw new Error('browser_run_governance_revoked')
}

async function makeRun(params:{actor:AgentActor;surface:AgentSurface;command:BrowserCommand}){
  const now=new Date().toISOString();const host=new URL(params.command.url).hostname
  const governanceRequired = (globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT === '1' &&
    (await import('./governed-runtime')).governedEnabled('personal', String(params.actor.legacyTelegramId))
  const {data,error}=await supabaseAdmin.from('agent_runs').insert({
    telegram_id:String(params.actor.legacyTelegramId),type:'secure_browser',capability:'browser',status:'queued',
    title:`Browser · ${host}`,summary:'Gogo is preparing an isolated browser session.',progress:0,
    why:'This work is isolated from the AskGogo server in a per-user secure computer.',source:params.surface,
    metadata_json:{plan_type:'secure_browser',url:params.command.url,objective:params.command.objective,mode:params.command.mode,risk:params.command.risk,approval_action:params.command.approvalAction||null,vault_credential_id:params.command.vaultCredentialId||null,flow:params.command.flow||null,browser_governance_required:governanceRequired},
    started_at:now,updated_at:now,
  }).select('id').single()
  if(error||!data?.id)throw new Error(`browser_run_create_failed:${error?.message||'unknown'}`)
  const runId=String(data.id)
  const {data:step,error:stepError}=await supabaseAdmin.from('agent_steps').insert({
    telegram_id:String(params.actor.legacyTelegramId),run_id:runId,ordinal:1,tool_name:'secure_browser',
    title:params.command.mode==='read'?'Read website in secure browser':params.command.mode==='draft'?'Prepare browser flow without submitting':'Complete approved browser action',
    status:'queued',input_json:{url:params.command.url,mode:params.command.mode},output_json:{},
  }).select('id').single()
  if(stepError||!step?.id)throw new Error(`browser_step_create_failed:${stepError?.message||'unknown'}`)
  await activity(params.actor.legacyTelegramId,runId,'run_created',`Secure browser request created for ${host}.`,{mode:params.command.mode,host})
  return {runId,stepId:String(step.id)}
}

async function approval(params:{actor:AgentActor;runId:string;stepId:string;command:BrowserCommand}){
  if(!params.command.approvalAction)return null
  const host=new URL(params.command.url).hostname
  const binding=buildApprovalBinding(browserApprovalFingerprintInput(params.runId,params.stepId,params.command))
  const {data,error}=await supabaseAdmin.from('agent_approvals').insert({
    telegram_id:String(params.actor.legacyTelegramId),run_id:params.runId,action_type:params.command.approvalAction,
    title:`Approve browser action on ${host}`,
    description:'Gogo can prepare and inspect the website safely, but this action may submit information, make a booking, or spend money.',
    payload_preview:[{label:'Website',value:host},{label:'Action',value:safe(params.command.objective,500)},{label:'Risk',value:'high'}],
    execution_payload:{plan_type:'secure_browser',stepId:params.stepId,url:params.command.url},risk_level:'high',status:'pending',...binding,
  }).select('id').single()
  if(error||!data?.id)throw new Error(`browser_approval_failed:${error?.message||'unknown'}`)
  await supabaseAdmin.from('agent_steps').update({status:'waiting_approval'}).eq('id',params.stepId)
  await supabaseAdmin.from('agent_runs').update({status:'waiting_approval',summary:'Waiting for approval before Gogo submits anything.',progress:25,updated_at:new Date().toISOString()}).eq('id',params.runId).eq('telegram_id',String(params.actor.legacyTelegramId))
  await activity(params.actor.legacyTelegramId,params.runId,'approval_requested',`Approval required for browser action on ${host}.`,{approval_id:data.id})
  return String(data.id)
}

// Gogo could not finish an account creation: save its generated password to the Vault (so the
// person can finish or sign in themselves) and report what to use. Never throws.
async function handBackSignupPassword(ownerId:string,runId:string){
  try{
    const {resumeSignupCredential,resolveSignupCredential,signupVaultLabel}=await import('@/lib/vault/signup-credential')
    const begun=await resumeSignupCredential({ownerId,runId})
    if(!begun)return {vault:null,label:null}
    const vault=await resolveSignupCredential(begun,'handback')
    console.log('SIGNUP_HANDBACK_VAULT:',JSON.stringify({runId,vault}))
    return {vault,label:signupVaultLabel(begun.domain,begun.username)}
  }catch(error:any){
    console.error('SIGNUP_HANDBACK_VAULT_FAILED:',String(error?.message||error).slice(0,120))
    return {vault:null,label:null}
  }
}

function appBaseUrl(){return String(process.env.NEXT_PUBLIC_APP_URL||process.env.APP_URL||'https://app.askgogo.in').replace(/\/$/,'')}

async function signupHandbackText(params:{ownerId:string;runId:string;command:BrowserCommand;reason:SignupHandbackReason;submitted:boolean;takeoverUrl?:string|null}){
  const saved=await handBackSignupPassword(params.ownerId,params.runId)
  return buildSignupHandback({signupUrl:params.command.url,objective:params.command.objective,reason:params.reason,submitted:params.submitted,
    vault:saved.vault,vaultLabel:saved.label,vaultUrl:`${appBaseUrl()}/dashboard/you/vault`,takeoverUrl:params.takeoverUrl||null})
}

async function releaseOlderReadHandoffs(tg:number,userId:string,exceptRunId:string){
  const {data}=await supabaseAdmin.from('agent_runs').select('id,metadata_json').eq('telegram_id',String(tg)).eq('type','secure_browser').eq('status','paused')
    .neq('id',exceptRunId).not('metadata_json->handoff','is',null).order('updated_at',{ascending:false}).limit(10)
  for(const run of (data||[]) as any[]){
    const meta=run.metadata_json||{}
    if(String(meta.mode||'read')!=='read'||meta.flow||meta.commerce_parent_id||meta.comparison_parent_id||meta.site_session)continue
    const handoff=meta.handoff
    // A page handed back on request may be in active use: leave it while its browser is live.
    if(meta.handback&&await (await import('./browser-handoff-health')).browserHandoffIsLive(handoff?.takeoverUrl).catch(()=>false))continue
    if(handoff?.token&&handoff?.releaseUrl){
      const {cancelProviderBrowserHandoff}=await import('./provider-browser-handoff')
      await cancelProviderBrowserHandoff(userId,handoff).catch(()=>{})
    }
    const {handoff:_h,login_code:_c,...rest}=meta
    await supabaseAdmin.from('agent_runs').update({metadata_json:{...rest,state:'closed_stale'},summary:'Replaced by your newer request.',updated_at:new Date().toISOString()})
      .eq('id',run.id).eq('telegram_id',String(tg)).eq('status','paused')
  }
}

// 23 Oct live: a paused Instagram sign-in whose browser had already closed (20-minute limit) still held the
// reservation, so a Flipkart price check failed as "browser busy". Waiting reads whose takeover browser is no
// longer live are released for any new read; a live sign-in the person may be using is left alone.
async function releaseClosedReadHandoffs(tg:number,userId:string,exceptRunId:string){
  const {data}=await supabaseAdmin.from('agent_runs').select('id,metadata_json').eq('telegram_id',String(tg)).eq('type','secure_browser').eq('status','paused')
    .neq('id',exceptRunId).not('metadata_json->handoff','is',null).order('updated_at',{ascending:false}).limit(10)
  const {browserHandoffIsLive}=await import('./browser-handoff-health')
  for(const run of (data||[]) as any[]){
    const meta=run.metadata_json||{}
    if(String(meta.mode||'read')!=='read'||meta.flow||meta.commerce_parent_id||meta.site_session)continue
    const handoff=meta.handoff
    if(await browserHandoffIsLive(handoff?.takeoverUrl))continue
    if(handoff?.token&&handoff?.releaseUrl){
      const {cancelProviderBrowserHandoff}=await import('./provider-browser-handoff')
      await cancelProviderBrowserHandoff(userId,handoff).catch(()=>{})
    }
    const {handoff:_h,login_code:_c,...rest}=meta
    await supabaseAdmin.from('agent_runs').update({metadata_json:{...rest,state:'closed_stale'},updated_at:new Date().toISOString()})
      .eq('id',run.id).eq('telegram_id',String(tg)).eq('status','paused')
  }
}

// 16 Oct live: a Blinkit comparison read stopped for a delivery location and its handoff held the shared commerce
// browser, so the next comparison never started. A new comparison read releases older comparison handoffs from
// other comparisons; those stores are already reported to the person as blocked.
async function releaseOlderComparisonHandoffs(tg:number,userId:string,exceptRunId:string,parentId:string){
  const {data}=await supabaseAdmin.from('agent_runs').select('id,metadata_json').eq('telegram_id',String(tg)).eq('type','secure_browser').eq('status','paused')
    .neq('id',exceptRunId).not('metadata_json->handoff','is',null).order('updated_at',{ascending:false}).limit(10)
  for(const run of (data||[]) as any[]){
    const meta=run.metadata_json||{}
    if(!meta.comparison_parent_id||meta.comparison_parent_id===parentId)continue
    const handoff=meta.handoff
    if(handoff?.token&&handoff?.releaseUrl){
      const {cancelProviderBrowserHandoff}=await import('./provider-browser-handoff')
      await cancelProviderBrowserHandoff(userId,handoff).catch(()=>{})
    }
    const {handoff:_h,...rest}=meta
    await supabaseAdmin.from('agent_runs').update({metadata_json:{...rest,state:'closed_stale'},summary:'Released for a newer comparison.',updated_at:new Date().toISOString()})
      .eq('id',run.id).eq('telegram_id',String(tg)).eq('status','paused')
  }
}

async function executeBrowser(params:{actor:AgentActor;runId:string;stepId:string;command:BrowserCommand;mode:BrowserMode;approved?:boolean;bookingOtp?:string|null;loginCode?:string|null;resumeRequested?:boolean;resumeHandoffToken?:string}){
  const tg=params.actor.legacyTelegramId
  const sentinel=evaluateAgentSentinel({
    capability:'browser',mode:params.mode,risk:params.command.risk,irreversible:params.mode==='execute',
    approved:params.approved===true,instruction:params.command.objective,url:params.command.url,actionCount:12,
  })
  if(!sentinel.allowed)throw new Error(`sentinel_${sentinel.reason}`)

  const {data:currentRun,error:currentRunError}=await supabaseAdmin.from('agent_runs').select('metadata_json').eq('id',params.runId).eq('telegram_id',String(tg)).maybeSingle()
  if(currentRunError||!currentRun)throw new Error('browser_handoff_run_unavailable')
  const runMetadata:any=currentRun.metadata_json||{}
  if (runMetadata.browser_governance_required === true) await assertBrowserRunGovernance(runMetadata, String(tg))
  const persistentCommerce=Boolean(runMetadata.commerce_parent_id||runMetadata.comparison_parent_id)&&params.mode==='read'
  const accountCreation=params.command.flow==='account_creation'
  const providerBooking=params.command.flow==='provider_booking'&&params.mode==='execute'
  // A read on a site with a saved login (Swiggy, Amazon…) keeps its browser open, so a texted sign-in code can be
  // typed into the same page when the person sends it (16 Oct). Same owner as ordinary reads: same saved cookies.
  const vaultAccountRead=params.mode==='read'&&!persistentCommerce&&(()=>{try{return Boolean(findVaultProviderForDomain(new URL(params.command.url).hostname))}catch{return false}})()
  const persistentAccountSession=accountCreation||providerBooking||vaultAccountRead
  const handoff=runMetadata.handoff
  if(params.resumeHandoffToken&&params.resumeHandoffToken!==handoff?.token)throw new Error('browser_resume_not_paused')
  const resumeManagedSessionId=params.resumeRequested&&params.mode==='read'&&!persistentCommerce&&!persistentAccountSession&&
    typeof handoff?.token==='string'&&typeof handoff?.releaseUrl==='string'&&
    typeof handoff?.managedSessionId==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(handoff.managedSessionId)
    ?handoff.managedSessionId:undefined
  // Launch kill switches (GOGO_BOOKING / GOGO_LOGGED_IN_BROWSER): the one place every secure-browser run passes
  // before a browser starts, including approved runs already queued when the switch was flipped. Nothing is opened.
  const pausedCapability=typeof pausedBrowserCapability==='function'&&pausedBrowserCapability({mode:params.mode,flow:params.command.flow||null,approvalAction:params.command.approvalAction||null,
    vaultCredentialId:params.command.vaultCredentialId||null,accountSite:vaultAccountRead||!!resumeManagedSessionId,
    commerceSession:Boolean(runMetadata.commerce_parent_id)&&!runMetadata.comparison_parent_id,siteSession:Boolean(runMetadata.site_session)})
  if(pausedCapability){
    const text=capabilityPausedText(pausedCapability,{searchLink:params.command.url})
    const at=new Date().toISOString()
    await supabaseAdmin.from('agent_steps').update({status:'failed',error:`capability_paused:${pausedCapability}`,completed_at:at}).eq('id',params.stepId)
    await supabaseAdmin.from('agent_runs').update({status:'failed',error:`capability_paused:${pausedCapability}`,summary:safe(text,600),completed_at:at,updated_at:at}).eq('id',params.runId).eq('telegram_id',String(tg))
    await activity(tg,params.runId,'capability_paused',`Not started: ${pausedCapability} is paused. Nothing was done.`,{capability:pausedCapability})
    return {runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,text,handledBy:'secure-browser' as const}
  }
  const browserOwner=persistentCommerce?linkedBrowserOwner(params.actor.userId,{...runMetadata,url:runMetadata.url||params.command.url}):accountCreation?params.actor.userId+':account:'+params.runId:providerBooking?params.actor.userId+':booking:'+params.runId:params.actor.userId
  const resumePage=(persistentCommerce||persistentAccountSession)&&Boolean(runMetadata.handoff)
  // Captured before the handoff is released below: a resumed run must never hand the page back again.
  const resumedFromHandoff=Boolean(runMetadata.handoff)||runMetadata.handback===true
  const reconciledResult=runMetadata.browser_safe_to_retry===false
    ? await (await import('./post-auth-outcome')).inspectPostAuthRun(String(tg),params.runId,runMetadata):undefined
  if(reconciledResult===null)return {runId:params.runId,status:'outcome_unknown' as const,capability:'browser' as const,risk:params.command.risk,text:'The browser session is unavailable. Verify the outcome directly with the provider; Gogo will not repeat the action.',handledBy:'secure-browser' as const}
  if(reconciledResult?.status==='blocked')return {runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,text:reconciledResult.summary,handledBy:'secure-browser' as const}
  if(resumeManagedSessionId){
    const {data,error}=await supabaseAdmin.from('agent_runs')
      .update({status:'running',updated_at:new Date().toISOString()}).eq('id',params.runId).eq('telegram_id',String(tg))
      .eq('status','paused').contains('metadata_json',{handoff:{token:handoff.token}}).select('id').maybeSingle()
    if(error)throw new Error('browser_resume_claim_failed')
    if(!data)throw new Error('browser_resume_not_paused')
  }
  // 16 Oct live: a Swiggy read still waiting for its sign-in code held the browser, so the next "Check my Swiggy
  // account" failed with browser_handoff_in_use. A new read on the person's own browser closes older reads that are
  // only waiting (never bookings, sign-ups, comparisons or approved actions).
  if(params.mode==='read'&&runMetadata.comparison_parent_id&&!runMetadata.handoff)await releaseOlderComparisonHandoffs(tg,params.actor.userId,params.runId,String(runMetadata.comparison_parent_id)).catch((err:any)=>console.error('OLDER_COMPARISON_HANDOFF_RELEASE_FAILED:',String(err?.message||err).slice(0,120)))
  if(params.mode==='read'&&!runMetadata.handoff)await releaseClosedReadHandoffs(tg,params.actor.userId,params.runId).catch((err:any)=>console.error('CLOSED_READ_HANDOFF_RELEASE_FAILED:',String(err?.message||err).slice(0,120)))
  if(params.mode==='read'&&browserOwner===params.actor.userId)await releaseOlderReadHandoffs(tg,params.actor.userId,params.runId).catch((err:any)=>console.error('OLDER_READ_HANDOFF_RELEASE_FAILED:',String(err?.message||err).slice(0,120)))
  if(runMetadata.handoff?.releaseUrl){
    // Release the human browser's profile lock only after permission/approval checks.
    const {releaseBrowserHandoff}=await import('./browser-handoff')
    try{
      await releaseBrowserHandoff(String(runMetadata.handoff.releaseUrl),{allowExpired:true})
    }catch(error){
      if(resumeManagedSessionId)await supabaseAdmin.from('agent_runs').update({status:'paused',updated_at:new Date().toISOString()})
        .eq('id',params.runId).eq('telegram_id',String(tg)).eq('status','running').contains('metadata_json',{handoff:{token:handoff.token}})
      throw error
    }
    delete runMetadata.handoff
    const update=supabaseAdmin.from('agent_runs').update({metadata_json:runMetadata}).eq('id',params.runId).eq('telegram_id',String(tg))
    if(resumeManagedSessionId){
      const {data,error}=await update.eq('status','running').contains('metadata_json',{handoff:{token:handoff.token}}).select('id').maybeSingle()
      if(error)throw new Error('browser_handoff_release_save_failed')
      if(!data)throw new Error('browser_resume_not_paused')
    }else if((await update).error)throw new Error('browser_handoff_release_save_failed')
  }

  const start=supabaseAdmin.from('agent_runs').update({status:'running',summary:'Gogo is working in an isolated secure browser.',progress:45,updated_at:new Date().toISOString()}).eq('id',params.runId).eq('telegram_id',String(tg))
  if(resumeManagedSessionId){
    const {data,error}=await start.eq('status','running').select('id').maybeSingle()
    if(error)throw new Error('browser_resume_claim_failed')
    if(!data)throw new Error('browser_resume_not_paused')
  }else await start
  await supabaseAdmin.from('agent_steps').update({status:'running',error:null,completed_at:null,started_at:new Date().toISOString()}).eq('id',params.stepId)
  if(params.resumeRequested)await activity(tg,params.runId,'run_resumed','Gogo resumed the browser task after secure login setup.',{source:'vault'})
  await activity(tg,params.runId,'run_started','Gogo started the isolated browser session.',{mode:params.mode})
  let pendingHandoffReservation:string|undefined
  try{
    if (runMetadata.browser_governance_required === true) {
      const { assertManagedBrowserAllowance } = await import('./governed-managed-browser')
      await assertManagedBrowserAllowance(String(tg))
    }
    // 27 Oct: a flight booking uses the ticket mobile the person gave and approved; other bookings use their WhatsApp number.
    const approvedMobile=/^[6-9]\d{9}$/.test(String(runMetadata?.flight_booking?.contact_mobile||''))?String(runMetadata.flight_booking.contact_mobile):null
    const bookingPhone=providerBooking?(approvedMobile||indianMobileFromWhatsApp(params.actor.whatsappId)):null
    // Read-only public search can use the disposable Obscura observer first.
    // Existing account/Take Control browser still owns any fallback. Only this
    // exact explicit Flipkart search shape can take the public preflight.
    const publicPreflightAllowed=process.env.GOGO_OBSCURA_PUBLIC_READ==='1'
      && params.mode==='read' && !persistentCommerce && !accountCreation
      && !providerBooking && !runMetadata.handoff
      && !params.bookingOtp && !params.loginCode && !reconciledResult && !resumeManagedSessionId
    const publicProbe=publicPreflightAllowed
      ?(await import('./obscura-public-read')).explicitPublicRetailSearch(params.command,runMetadata):false
    const publicReadDeadline=publicProbe?Date.now()+180_000:undefined
    const publicResult=publicProbe
      ?await tryObscuraBrowserRead({userId:params.actor.userId,url:params.command.url,
          objective:params.command.objective,mode:'read'},publicReadDeadline)
      :null
    // 26 Oct: comparison store reads are public product pages, but their kept-alive commerce session made Obscura
    // ineligible, so it never ran in production. Try the stateless observer once first; the kept-alive browser keeps
    // every fallback, handoff and sign-in path. Both share one read budget. No Vault, handoff or account flow here.
    const comparisonObscuraAllowed=process.env.GOGO_OBSCURA_PUBLIC_READ==='1'&&params.mode==='read'
      &&Boolean(runMetadata.comparison_parent_id)&&!resumePage&&!runMetadata.handoff&&!params.command.vaultCredentialId
      &&!params.bookingOtp&&!params.loginCode&&!reconciledResult&&!accountCreation&&!providerBooking&&!publicResult
    const comparisonReadDeadline=comparisonObscuraAllowed?Date.now()+180_000:undefined
    const comparisonResult=comparisonObscuraAllowed
      ?await tryObscuraBrowserRead({userId:params.actor.userId,url:params.command.url,
          objective:params.command.objective,mode:'read'},comparisonReadDeadline)
      :null
    // The stateless observer cannot enter the comparison delivery PIN, so its evidence is the listed price only.
    if(comparisonResult)comparisonResult.summary=`${comparisonResult.summary} (Listed price; your delivery PIN was not applied on this read.)`
    const fallbackReadDeadline=publicReadDeadline||comparisonReadDeadline
    // Store reads enter the delivery pincode themselves (the requested one, else the person's saved one) so nobody has
    // to type it in the remote Take Control view. Reads only; executions keep their approved objective unchanged.
    const readObjective=params.mode==='read'&&!params.command.vaultCredentialId&&typeof withDeliveryPincode==='function'
      ?withDeliveryPincode(params.command.objective,params.command.url).objective:params.command.objective
    const result=reconciledResult||publicResult||comparisonResult||await runSecureBrowser({reservePasswordHandoff:!resumeManagedSessionId,reserveHumanHandoff:!resumeManagedSessionId,userId:params.actor.userId,runId:params.runId,accountCreation,...(resumeManagedSessionId?{resumeManagedSessionId}:{}),
      ...(providerBooking?{providerBooking:true,bookingPhone,bookingOtp:params.bookingOtp||null}:{}),...(params.loginCode?{loginCode:params.loginCode}:{}),...(vaultAccountRead&&indianMobileFromWhatsApp(params.actor.whatsappId)?{phoneLogin:{number:indianMobileFromWhatsApp(params.actor.whatsappId)!,telegramId:String(tg)}}:{}),url:params.command.url,objective:readObjective,mode:params.mode,vaultCredentialId:params.command.vaultCredentialId||null,...(runMetadata.comparison_parent_id&&params.mode==='read'?{publicOnly:true}:{}),...(fallbackReadDeadline?{readDeadline:fallbackReadDeadline}:{}),...(persistentCommerce||persistentAccountSession?{keepAlive:true,keepAliveOwner:browserOwner,sessionTaskId:params.runId,resumePage}:{})})
    pendingHandoffReservation=result.handoffReservation
    // Why a run stopped, without page text, selectors or values: answers "why was it blocked?".
    try{console.log('BROWSER_RUN_RESULT:',JSON.stringify({runId:params.runId,status:result.status,blockReason:(result as any).blockReason||null,authReason:(result as any).authReason||null,host:(()=>{try{return new URL(String(result.url||'')).hostname}catch{return null}})(),title:String(result.title||'').slice(0,80),steps:(result.actions||[]).slice(0,20).map((a:any)=>`${a.kind}:${a.status}`),signupVault:(result as any).signupVault||null}))}catch{}
    const at=new Date().toISOString()

    if(result.status==='blocked'){
      runMetadata.browser_safe_to_retry=!result.actions.some(action=>(action.kind==='submit'||action.consequential===true)&&action.status!=='skipped')
      runMetadata.auth_action_log=result.actions
      runMetadata.auth_original_url=params.command.url
      const blockReason=result.blockReason||'provider_access_limited'
      const compact={url:result.url,title:result.title,summary:result.summary,blockReason,authReason:result.authReason||null,credentialSelectionRequired:result.credentialSelectionRequired===true}
      await supabaseAdmin.from('agent_steps').update({status:'failed',output_json:compact,error:blockReason,completed_at:at}).eq('id',params.stepId)
      await supabaseAdmin.from('agent_runs').update({status:'paused',summary:result.summary,progress:50,error:blockReason,metadata_json:runMetadata,completed_at:at,updated_at:at}).eq('id',params.runId).eq('telegram_id',String(tg))
      // Display URLs can be redacted. Use the validated original for operations
      // when redaction made the observed URL unusable.
      let continuationUrl=params.command.url
      try{const observed=new URL(result.url);if(['https:','http:'].includes(observed.protocol)&&!observed.username&&!observed.password&&!/redacted|withheld/i.test(result.url))continuationUrl=observed.href}catch{}
      await activity(tg,params.runId,blockReason,blockReason==='delivery_location_required'?'Gogo needs a delivery location before looking up availability.':blockReason==='human_auth_required'?'Gogo paused at a human authentication boundary.':'Gogo paused because the provider limited automated access.',{host:new URL(continuationUrl).hostname,auth_reason:result.authReason||null})
      if(accountCreation&&blockReason==='provider_access_limited'){
        const submitted=result.actions.some(a=>a.kind==='submit'&&a.status==='done')
        const text=await signupHandbackText({ownerId:params.actor.userId,runId:params.runId,command:params.command,reason:'blocked',submitted})
        await supabaseAdmin.from('agent_runs').update({status:'failed',summary:safe(text,1600),updated_at:new Date().toISOString()}).eq('id',params.runId).eq('telegram_id',String(tg))
        return {runId:params.runId,status:'failed' as const,capability:'browser' as const,risk:params.command.risk,text,handledBy:'secure-browser' as const}
      }
      if(blockReason==='provider_access_limited'&&runMetadata.browser_safe_to_retry===false){
        const outcome=await (await import('./post-auth-outcome')).markAuthOutcomeUnknown(String(tg),params.runId,runMetadata)
        return {...outcome,capability:'browser' as const,risk:params.command.risk,handledBy:'secure-browser' as const}
      }
      if(blockReason==='human_auth_required'||blockReason==='delivery_location_required'){
        if((result.handoffReservation||(result.authReason&&result.authReason!=='password'))&&!result.credentialSelectionRequired){
          const {startProviderBrowserHandoff,cancelProviderBrowserHandoff}=await import('./provider-browser-handoff')
          const handoff=await startProviderBrowserHandoff({userId:browserOwner,url:continuationUrl,originalUrl:params.command.url,reservationToken:result.handoffReservation,sessionTaskId:params.runId,...((persistentCommerce||persistentAccountSession)?{keepAlive:true}:{})})
          // A booking waiting for its OTP accepts one WhatsApp reply with the code for 10 minutes.
          const bookingOtp=providerBooking&&result.bookingStage==='otp'
            ?{requested_at:new Date().toISOString(),attempts:Number(runMetadata.booking_otp?.attempts||0)+(result.otpRejected?1:0)}:null
          const {error}=await supabaseAdmin.from('agent_runs').update({metadata_json:{...runMetadata,handoff,...(providerBooking?{booking_otp:bookingOtp,booking_stage:result.bookingStage||'review'}:{})},completed_at:null}).eq('id',params.runId).eq('telegram_id',String(tg))
          if(error){
            await cancelProviderBrowserHandoff(browserOwner,handoff).catch(()=>{})
            throw new Error('browser_handoff_save_failed')
          }
          const appBase=String(process.env.NEXT_PUBLIC_APP_URL||process.env.APP_URL||'https://app.askgogo.in').replace(/\/$/,'')
          const resumeUrl=`${appBase}/dashboard/activity/${encodeURIComponent(params.runId)}/browser`
          if(result.authReason==='login_unavailable'){
            const {loginUnavailableMessage}=await import('./browser-auth-notice')
            const site=new URL(params.command.url).hostname.replace(/^www\./,'')
            const text=loginUnavailableMessage(site,resumeUrl)
            await supabaseAdmin.from('agent_runs').update({summary:safe(text.split('\n')[0],600)}).eq('id',params.runId).eq('telegram_id',String(tg))
            return {runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,text,blockedReason:blockReason,handledBy:'secure-browser' as const}
          }
          if(result.loginCodeStage){
            // The person may send the code in chat or on WhatsApp for 10 minutes; three wrong codes hand over.
            const attempts=Number(runMetadata.login_code?.attempts||0)+(result.otpRejected?1:0)
            const tooMany=attempts>=3
            const site=new URL(params.command.url).hostname.replace(/^www\./,'')
            const text=loginCodeMessage({site,rejected:result.otpRejected===true,tooMany,takeoverUrl:resumeUrl,whatsappNumber:result.phoneLoginViaWhatsApp?indianMobileFromWhatsApp(params.actor.whatsappId):null})
            await supabaseAdmin.from('agent_runs').update({summary:safe(text.split('\n')[0],600),metadata_json:{...runMetadata,handoff,login_code:tooMany?null:{requested_at:new Date().toISOString(),attempts}}}).eq('id',params.runId).eq('telegram_id',String(tg))
            return {runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,text,blockedReason:blockReason,loginCodeStage:!tooMany,handledBy:'secure-browser' as const}
          }
          if(providerBooking&&result.bookingStage){
            const host=new URL(params.command.url).hostname.replace(/^www\./,'')
            const tooMany=result.bookingStage==='otp'&&Number(bookingOtp?.attempts||0)>=3
            const text=result.bookingStage==='payment'?bookingPaymentMessage({host,takeoverUrl:resumeUrl})
              :result.bookingStage==='otp'&&!tooMany?bookingOtpMessage({host,mobile:bookingPhone,takeoverUrl:resumeUrl,rejected:result.otpRejected===true,channel:result.otpChannel})
              :bookingReviewMessage({host,takeoverUrl:resumeUrl,directUrl:bookingDirectUrl(continuationUrl,params.command.url),target:bookingTargetFromObjective(params.command.objective),robotCheck:(result as any).robotCheck===true,loginSwitchRefused:result.loginSwitchRefused===true,accountCreationRefused:result.accountCreationRefused===true,...(runMetadata?.flight_booking?{flightSteps:`Pick ${String(runMetadata.flight_booking.airline||'the same airline')}${runMetadata.flight_booking.return?', then the return flight,':''} and tap Continue to book. You pay on the airline's page.`}:{})})
            if(tooMany)await supabaseAdmin.from('agent_runs').update({metadata_json:{...runMetadata,handoff,booking_otp:null,booking_stage:'review'}}).eq('id',params.runId).eq('telegram_id',String(tg))
            await supabaseAdmin.from('agent_runs').update({summary:safe(text.split('\n')[0],600)}).eq('id',params.runId).eq('telegram_id',String(tg))
            return {runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,text,blockedReason:blockReason,bookingStage:result.bookingStage,handledBy:'secure-browser' as const}
          }
          if(accountCreation&&result.authReason==='captcha'){
            const submitted=result.actions.some(a=>a.kind==='submit'&&a.status==='done')
            const text=await signupHandbackText({ownerId:params.actor.userId,runId:params.runId,command:params.command,reason:'captcha',submitted,takeoverUrl:resumeUrl})
            return {runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,text,blockedReason:blockReason,handledBy:'secure-browser' as const}
          }
          return {
            runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,
            text:`${result.summary}\n\nOpen this link, tap Take control, finish that step, then tap Resume this task:\n${resumeUrl}\n\nNever send passwords or codes in chat.`,
            blockedReason:blockReason,handledBy:'secure-browser' as const,
          }
        }
        if(blockReason==='delivery_location_required')return {runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,text:result.summary,blockedReason:blockReason,handledBy:'secure-browser' as const}
        const host=new URL(continuationUrl).hostname
        const vault=await buildVaultAddLink({
          telegramId:tg,
          domain:host,
          runId:params.runId,
        }).catch(()=>null)
        const appBase=String(process.env.NEXT_PUBLIC_APP_URL||process.env.APP_URL||'https://app.askgogo.in').replace(/\/$/,'')
        const accountChoiceUrl=`${appBase}/dashboard/activity/${encodeURIComponent(params.runId)}/browser`
        const loginHelp=result.credentialSelectionRequired
          ? `\n\nI found more than one saved login for this provider. Choose the account Gogo should use here:\n${accountChoiceUrl}`
          : vault
            ? `\n\nDon't send your password here. Save or update the ${vault.provider.label} login securely:\n${vault.url}\n\nAfter you save it, Gogo will automatically retry this same task.`
            : '\n\nUse Take Control to complete the provider sign-in securely. Do not paste passwords or one-time codes into chat.'
        return {
          runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,
          text:`${result.summary}\n\nGogo paused before authentication. Passwords, OTPs, passkeys and payment-auth values are not requested, inferred or stored by the agent.${loginHelp}`,
          blockedReason:'human_auth_required' as const,handledBy:'secure-browser' as const,
        }
      }
      return {
        runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,
        text:`${result.summary}\n\nNo provider-side action was made.`,
        blockedReason:'provider_access_limited' as const,handledBy:'secure-browser' as const,
      }
    }

    const candidateSource=result.sourceUrl||result.url
    let sourceUrl=''
    try{
      const source=new URL(candidateSource)
      if(['https:','http:'].includes(source.protocol)&&!source.username&&!source.password&&!source.search&&!source.hash&&!/redacted|withheld/i.test(candidateSource))sourceUrl=source.toString()
    }catch{}
    const sourceText=sourceUrl?'\n\nSource: '+sourceUrl:''
    const resultText = result.summary.trim() === result.title.trim() || !result.title.trim()
      ? result.summary
      : `${result.summary}\n\n${result.title}`
    const compact={url:result.url,...(sourceUrl?{sourceUrl}:{}),title:result.title,summary:result.summary,formCount:result.forms.length,actions:result.actions}
    await supabaseAdmin.from('agent_steps').update({status:'completed',output_json:compact,error:null,completed_at:at}).eq('id',params.stepId)
    await supabaseAdmin.from('agent_runs').update({status:'completed',summary:safe(resultText,1600)+sourceText,progress:100,completed_at:at,error:null,updated_at:at}).eq('id',params.runId).eq('telegram_id',String(tg))
    await activity(tg,params.runId,'run_completed',result.summary,{host:new URL(sourceUrl||params.command.url).hostname,action_count:result.actions.length})
    // 26 Oct live: "open <page> read-only and hand control back to me" read the page but offered no way to take over.
    // A plain public read (no commerce, comparison, Vault, booking or sign-up session) asked for control now opens
    // the same Take Control browser the activity page offers, on the page that was read.
    if(params.mode==='read'&&!persistentCommerce&&!persistentAccountSession&&!params.command.vaultCredentialId&&!resumedFromHandoff
      &&!reconciledResult&&runMetadata.browser_safe_to_retry!==false&&wantsBrowserHandBack(params.command.objective)){
      const appBase=String(process.env.NEXT_PUBLIC_APP_URL||process.env.APP_URL||'https://app.askgogo.in').replace(/\/$/,'')
      const controlUrl=`${appBase}/dashboard/activity/${encodeURIComponent(params.runId)}/browser`
      const base=resultText+sourceText
      try{
        const {startProviderBrowserHandoff,cancelProviderBrowserHandoff}=await import('./provider-browser-handoff')
        const handoff=await startProviderBrowserHandoff({userId:browserOwner,url:sourceUrl||params.command.url,sessionTaskId:params.runId})
        const {data:saved,error}=await supabaseAdmin.from('agent_runs').update({status:'paused',metadata_json:{...runMetadata,handoff,handback:true},completed_at:null,updated_at:new Date().toISOString(),
          summary:'The page is open for you. Take control in the secure browser; nothing is added to cart, ordered or submitted by Gogo.'})
          .eq('id',params.runId).eq('telegram_id',String(tg)).eq('status','completed').select('id').maybeSingle()
        if(error||!saved){await cancelProviderBrowserHandoff(browserOwner,handoff).catch(()=>{});throw new Error('browser_handback_save_failed')}
        console.log('BROWSER_HANDBACK:',JSON.stringify({runId:params.runId,outcome:'opened'}))
        return {runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,
          text:`${base}\n\nThe page is open for you. Open this link and tap Take control:\n${controlUrl}\n\nTyping is easier in your own browser? Open the page directly (Gogo won't see what you do there):\n${sourceUrl||params.command.url}\n\nGogo won't add to cart, order or submit anything. Never send passwords or codes in chat.`,handledBy:'secure-browser' as const}
      }catch(err:any){
        console.error('BROWSER_HANDBACK:',JSON.stringify({runId:params.runId,outcome:'failed',error:String(err?.message||'error').replace(/[^a-z0-9_]/gi,'_').slice(0,60)}))
        return {runId:params.runId,status:'completed' as const,capability:'browser' as const,risk:params.command.risk,
          text:`${base}\n\nI couldn't open a browser for you to take control just now. You can open the page directly: ${sourceUrl||params.command.url}`,handledBy:'secure-browser' as const}
      }
    }
    return {runId:params.runId,status:'completed' as const,capability:'browser' as const,risk:params.command.risk,text:`${resultText}${sourceText}\n${params.mode==='read'?'':safe(result.pageText,1800)}`,handledBy:'secure-browser' as const}
  }catch(err:any){
    if(pendingHandoffReservation)await (await import('./provider-browser-handoff')).cancelBrowserHandoffReservation(browserOwner,pendingHandoffReservation).catch(()=>{})
    if(err?.browserExecutionStarted===true)runMetadata.browser_safe_to_retry=false
    if(accountCreation&&params.mode==='execute'){
      // Hand the sign-up back instead of a vague "outcome could not be verified".
      const message=String(err?.message||'secure_browser_failed');const at=new Date().toISOString()
      const submitted=err?.browserSubmitted===true
      const reason:SignupHandbackReason=/captcha|human_verification/i.test(message)?'captcha':message==='browser_objective_unverified'?'unverified':'error'
      const text=await signupHandbackText({ownerId:params.actor.userId,runId:params.runId,command:params.command,reason,submitted})
      await Promise.resolve(supabaseAdmin.from('agent_steps').update({status:'failed',error:safe(message,500),completed_at:at}).eq('id',params.stepId)).catch(()=>{})
      await Promise.resolve(supabaseAdmin.from('agent_runs').update({status:'failed',summary:safe(text,1600),error:safe(message,500),
        metadata_json:{...runMetadata,signup_handback:{reason,submitted}},completed_at:at,updated_at:at}).eq('id',params.runId).eq('telegram_id',String(tg))).catch(()=>{})
      await activity(tg,params.runId,'run_failed','Gogo handed the sign-up back to you.',{error:safe(message,250),submitted})
      return {runId:params.runId,status:'failed' as const,capability:'browser' as const,risk:params.command.risk,text,handledBy:'secure-browser' as const}
    }
    if(providerBooking){
      // Nothing is paid without the person. Say so plainly and give the provider page.
      const message=String(err?.message||'secure_browser_failed');const at=new Date().toISOString()
      const text=`I couldn't finish the booking steps on ${new URL(params.command.url).hostname.replace(/^www\./,'')}, so nothing is booked or paid. You can book directly here:\n${params.command.url}`
      await Promise.resolve(supabaseAdmin.from('agent_steps').update({status:'failed',error:safe(message,500),completed_at:at}).eq('id',params.stepId)).catch(()=>{})
      await Promise.resolve(supabaseAdmin.from('agent_runs').update({status:'failed',summary:safe(text,1600),error:safe(message,500),metadata_json:{...runMetadata,booking_otp:null},completed_at:at,updated_at:at}).eq('id',params.runId).eq('telegram_id',String(tg))).catch(()=>{})
      await activity(tg,params.runId,'run_failed','Gogo could not finish the booking steps.',{error:safe(message,250)})
      return {runId:params.runId,status:'failed' as const,capability:'browser' as const,risk:params.command.risk,text,handledBy:'secure-browser' as const}
    }
    if(runMetadata.browser_safe_to_retry===false){
      const outcome=await (await import('./post-auth-outcome')).markAuthOutcomeUnknown(String(tg),params.runId,runMetadata)
      return {...outcome,capability:'browser' as const,risk:params.command.risk,handledBy:'secure-browser' as const}
    }
    // 26 Oct live: Croma's page didn't load within 45s, so "hand control back to me" ended with "I couldn't open
    // croma.com". The person asked to take over, so a slow or unreadable public page still gets the Take Control
    // browser, opened on the page they sent. Same exclusions as the completed-read hand-back.
    if(params.mode==='read'&&!persistentCommerce&&!persistentAccountSession&&!params.command.vaultCredentialId&&!resumedFromHandoff
      &&!reconciledResult&&wantsBrowserHandBack(params.command.objective)
      &&/page\.goto: Timeout|net::ERR_TIMED_OUT|browser_read_deadline|browser_objective_unverified|browser_planning_failed/.test(String(err?.message||''))){
      const site=(()=>{try{return new URL(params.command.url).hostname.replace(/^www\./,'')}catch{return 'the site'}})()
      const appBase=String(process.env.NEXT_PUBLIC_APP_URL||process.env.APP_URL||'https://app.askgogo.in').replace(/\/$/,'')
      const controlUrl=`${appBase}/dashboard/activity/${encodeURIComponent(params.runId)}/browser`
      const readError=String(err?.message||'')
      const slow=/page\.goto: Timeout|net::ERR_TIMED_OUT|browser_read_deadline/.test(readError)
      try{
        const {startProviderBrowserHandoff,cancelProviderBrowserHandoff}=await import('./provider-browser-handoff')
        const handoff=await startProviderBrowserHandoff({userId:browserOwner,url:params.command.url,sessionTaskId:params.runId})
        // Only a run still in flight is reopened; a cancelled one stays cancelled.
        const {data:saved,error}=await supabaseAdmin.from('agent_runs').update({status:'paused',metadata_json:{...runMetadata,handoff,handback:true},completed_at:null,updated_at:new Date().toISOString(),
          summary:'The page is open for you. Take control in the secure browser; nothing is added to cart, ordered or submitted by Gogo.'})
          .eq('id',params.runId).eq('telegram_id',String(tg)).eq('status','running').select('id').maybeSingle()
        if(error||!saved){await cancelProviderBrowserHandoff(browserOwner,handoff).catch(()=>{});throw new Error('browser_handback_save_failed')}
        const doneAt=new Date().toISOString()
        await Promise.resolve(supabaseAdmin.from('agent_steps').update({status:'failed',error:safe(readError,500),completed_at:doneAt}).eq('id',params.stepId)).catch(()=>{})
        await activity(tg,params.runId,'handback_opened','Gogo could not read the page and opened it for you to take control.',{host:site,error:safe(readError,250)}).catch(()=>{})
        console.log('BROWSER_HANDBACK:',JSON.stringify({runId:params.runId,outcome:'opened_after_read_failure'}))
        return {runId:params.runId,status:'paused' as const,capability:'browser' as const,risk:params.command.risk,handledBy:'secure-browser' as const,
          text:`${slow?`${site} was slow to load for me, so I couldn't read the page.`:`I couldn't read the details on ${site}.`} I've opened it in a secure browser for you. Open this link and tap Take control:\n${controlUrl}\n\nTyping is easier in your own browser? Open the page directly (Gogo won't see what you do there):\n${params.command.url}\n\nGogo won't add to cart, order or submit anything. Never send passwords or codes in chat.`}
      }catch(handbackErr:any){
        console.error('BROWSER_HANDBACK:',JSON.stringify({runId:params.runId,outcome:'failed_after_read_failure',error:String(handbackErr?.message||'error').replace(/[^a-z0-9_]/gi,'_').slice(0,60)}))
      }
    }
    const message=String(err?.message||'secure_browser_failed');const at=new Date().toISOString()
    const failureSummary=params.mode==='read'||message==='managed_browser_budget_blocked'?browserFailureSummary(message):'Gogo could not complete the secure browser session.'
    const readDiagnostics=params.mode==='read'?sanitizeBrowserReadDiagnostics(err?.browserReadDiagnostics):[]
    await Promise.resolve(supabaseAdmin.from('agent_steps').update({status:'failed',error:safe(message,500),...(readDiagnostics.length?{output_json:{diagnostics:readDiagnostics}}:{}),completed_at:at}).eq('id',params.stepId)).catch(()=>{})
    await Promise.resolve(supabaseAdmin.from('agent_runs').update({status:'failed',summary:failureSummary,error:safe(message,500),completed_at:at,updated_at:at}).eq('id',params.runId).eq('telegram_id',String(tg))).catch(()=>{})
    await activity(tg,params.runId,'run_failed','Secure browser session failed.',{error:safe(message,250)})
    if(message.includes('browser_live_session_expired')){
      const summary=params.mode==='read'?failureSummary:'The live browser page expired or was replaced by another task. Open this comparison and choose your account or delivery location again. No cart or order was changed by this read.'
      await supabaseAdmin.from('agent_runs').update({summary}).eq('id',params.runId).eq('telegram_id',String(tg))
      return {runId:params.runId,status:'failed' as const,capability:'browser' as const,risk:params.command.risk,text:summary,handledBy:'secure-browser' as const}
    }
    if(message==='browser_handoff_in_use')return {runId:params.runId,status:'failed' as const,capability:'browser' as const,risk:params.command.risk,text:await (await import('./browser-auth-notice')).browserHandoffInUseReply(tg),handledBy:'secure-browser' as const}
    if(message==='browser_read_deadline'||message==='managed_browser_budget_blocked')return {runId:params.runId,status:'failed' as const,capability:'browser' as const,risk:params.command.risk,text:failureSummary,handledBy:'secure-browser' as const}
    if(message==='browser_objective_unverified'||message==='browser_planning_failed')return {runId:params.runId,status:'failed' as const,capability:'browser' as const,risk:params.command.risk,text:params.mode==='read'?failureSummary:'I could not verify the information you requested from the provider page. This task is not complete; I have no verified result to report.',handledBy:'secure-browser' as const}
    throw err
  }
}

/** The person explicitly asked to take over the page after the read. */
export function wantsBrowserHandBack(objective:string){
  const t=String(objective||'').replace(/[’]/g,"'")
  if(/\b(?:don'?t|do not|never|no need to|without)\s+(?:\w+\s+){0,3}(?:hand|give|pass|let me take|take)\b/i.test(t))return false
  return /\b(?:hand|give|pass|return)\s+(?:the\s+)?(?:browser\s+|page\s+)?control\s+(?:back\s+)?to\s+me\b/i.test(t)
    ||/\b(?:hand|give|pass)\s+(?:it|the\s+(?:browser|page))\s+back\s+to\s+me\b/i.test(t)
    ||/\b(?:let me|so i can|i(?:'ll| will| want to))\s+take\s+(?:over|control)(?:\s+of)?\s+(?:the\s+(?:page|browser|tab)|it|from\s+(?:here|there))\b/i.test(t)
}

// Link a paused read before execution; a lost response must not spawn a second
// browser task. The normal resume path rechecks current permission and policy.
export async function prepareLinkedBrowserRead(params:{actor:AgentActor;surface:AgentSurface;url:string;objective:string;parentRunId:string;parentKind?:'comparison'}){
  const command:BrowserCommand={url:params.url,objective:safe(params.objective,1800),mode:'read',risk:'low'}
  const {runId}=await makeRun({...params,command})
  const parentKey=params.parentKind==='comparison'?'comparison_parent_id':'commerce_parent_id'
  const {data,error}=await supabaseAdmin.from('agent_runs').update({status:'paused',metadata_json:{plan_type:'secure_browser',url:command.url,objective:command.objective,mode:'read',risk:'low',[parentKey]:params.parentRunId}})
    .eq('id',runId).eq('telegram_id',String(params.actor.legacyTelegramId)).eq('status','queued').select('id').maybeSingle()
  if(error||!data)throw new Error('commerce_browser_prepare_failed')
  return runId
}

export async function restoreReadBrowserHandoff(params:{actor:AgentActor;runId:string;linkedOnly?:boolean}){
  const owner=String(params.actor.legacyTelegramId)
  const {data:run,error}=await supabaseAdmin.from('agent_runs').select('id,status,metadata_json,error,summary').eq('id',params.runId).eq('telegram_id',owner).eq('type','secure_browser').maybeSingle()
  const meta=run?.metadata_json
  const linked=Boolean(meta?.commerce_parent_id||meta?.comparison_parent_id)
  const standalone=!params.linkedOnly&&!linked&&run?.status==='paused'&&meta?.plan_type==='secure_browser'&&Boolean(meta?.handoff?.takeoverUrl)
  if(error||!run||retiredRunReason(run)||!['paused','completed','failed'].includes(run.status)||meta?.mode!=='read'||(!linked&&!standalone)||meta.browser_safe_to_retry===false)throw new Error('browser_control_unavailable')
  if (meta.browser_governance_required === true) await assertBrowserRunGovernance(meta, owner)
  let target:URL
  try{target=new URL(String(meta.url||''))}catch{throw new Error('browser_control_unavailable')}
  if(!['https:','http:'].includes(target.protocol)||target.username||target.password||!target.hostname||target.hostname==='localhost'||target.hostname.endsWith('.local'))throw new Error('browser_control_unavailable')
  if(meta.comparison_parent_id){
    const {assertComparisonChild}=await import('@/lib/commerce/price-comparison')
    await assertComparisonChild(owner,String(meta.comparison_parent_id),run.id)
  }else if(meta.commerce_parent_id){
    const {readCommerceTask}=await import('@/lib/commerce/task')
    const parent=await readCommerceTask(owner,meta.commerce_parent_id)
    if(!parent||parent.metadata_json.state!=='browser_research'||!Object.values(parent.metadata_json.browser_runs||{}).includes(run.id))throw new Error('commerce_parent_unavailable')
  }
  const policy=evaluateAgentExecutionPolicy({capability:'browser',permissionLevel:await permission(params.actor.legacyTelegramId),mode:'read',risk:'low',irreversible:false,approvalStatus:null})
  if(!policy.allowed)throw new Error('browser_control_permission_blocked')
  const {browserHandoffIsLive}=await import('./browser-handoff-health')
  if(run.status==='paused'&&await browserHandoffIsLive(meta.handoff?.takeoverUrl))return
  const {startProviderBrowserHandoff,cancelProviderBrowserHandoff}=await import('./provider-browser-handoff')
  const browserOwner=linked?linkedBrowserOwner(params.actor.userId,meta):params.actor.userId
  const handoff=await startProviderBrowserHandoff({userId:browserOwner,url:target.toString(),sessionTaskId:run.id,...(linked?{keepAlive:true}:{})})
  let update=supabaseAdmin.from('agent_runs').update({status:'paused',metadata_json:{...meta,handoff},summary:'Complete the human step in the provider browser, then resume this same task. Do not send login codes in chat.',completed_at:null,updated_at:new Date().toISOString()})
    .eq('id',run.id).eq('telegram_id',owner).eq('status',run.status)
  // A second restore must not overwrite a newer handoff on the same run.
  update=meta.handoff?.token?update.contains('metadata_json',{handoff:{token:meta.handoff.token}}):update.is('metadata_json->handoff',null)
  const {data:saved,error:saveError}=await update.select('id').maybeSingle()
  if(saveError||!saved){await cancelProviderBrowserHandoff(browserOwner,handoff).catch(()=>{});throw new Error('browser_control_save_failed')}
}

// Commerce's direct take-control action must remain tied to its saved parent.
export async function takeControlOfCommerceRead(params:{actor:AgentActor;runId:string}){
  return restoreReadBrowserHandoff({...params,linkedOnly:true})
}

// Electronics comparison stores each get their own browser so they can be read at the same time (16 Oct);
// grocery and food stores keep the shared commerce browser that remembers the delivery location.
function linkedBrowserOwner(userId:string,meta:any){
  if(meta?.comparison_parent_id){
    try{const host=new URL(String(meta.url||'')).hostname.replace(/^www\./,'')
      const store=host==='amazon.in'?'amazon':host==='flipkart.com'?'flipkart':host==='croma.com'?'croma':host==='reliancedigital.in'?'reliance':host==='swiggy.com'?'swiggy':host==='zomato.com'?'zomato':null
      if(store)return userId+':commerce:'+store}catch{}
  }
  return userId+':commerce'
}

// An overlapping read must point at the existing task, not create a second
// run that fails the owner browser lock. Terminal and stale runs are not reused.
async function findActiveBrowserRead(owner:string,command:BrowserCommand){
  if(command.mode!=='read')return null
  const {data,error}=await supabaseAdmin.from('agent_runs').select('id,status,summary')
    // 26 Oct: a background-queued read waits as paused until the worker picks it up; a resent message must not
    // queue a second read that would then find the browser in use.
    .eq('telegram_id',owner).eq('type','secure_browser')
    .or('status.eq.running,and(status.eq.paused,error.in.(background_read_queued,background_read_running,whatsapp_browser_response_timeout)),and(status.eq.paused,error.like.background_resume_claimed*)')
    .eq('metadata_json->>mode','read').eq('metadata_json->>url',command.url)
    .eq('metadata_json->>objective',command.objective)
    .gte('started_at',new Date(Date.now()-10*60_000).toISOString())
    .order('started_at',{ascending:false}).limit(1).maybeSingle()
  if(error)throw new Error('browser_active_read_lookup_failed')
  return data
}

export async function runBrowserCommand(params:{actor:AgentActor;surface:AgentSurface;command:BrowserCommand}){
  const command=params.command
  const sentinel=evaluateAgentSentinel({capability:'browser',mode:command.mode,risk:command.risk,irreversible:command.mode==='execute',approved:false,instruction:command.objective,url:command.url,actionCount:12})
  if(!sentinel.allowed && sentinel.reason!=='approval_missing'){
    return {runId:'',status:'paused' as const,capability:'browser' as const,risk:command.risk,text:`Gogo Sentinel blocked this browser request: ${sentinel.reason}`,handledBy:'secure-browser' as const}
  }

  // Launch kill switches: refuse before any run or approval is created (cart actions, account flows, saved logins).
  const pausedCapability=typeof pausedBrowserCapability==='function'&&pausedBrowserCapability({mode:command.mode,flow:command.flow||null,approvalAction:command.approvalAction||null,
    vaultCredentialId:command.vaultCredentialId||null,accountSite:(()=>{try{return Boolean(findVaultProviderForDomain(new URL(command.url).hostname))}catch{return false}})()})
  if(pausedCapability)return {runId:'',status:'paused' as const,capability:'browser' as const,risk:command.risk,text:capabilityPausedText(pausedCapability,{searchLink:command.url}),handledBy:'secure-browser' as const}

  const tg=params.actor.legacyTelegramId
  const existing=await findActiveBrowserRead(String(tg),command)
  if(existing)return {runId:existing.id,status:'running' as const,capability:'browser' as const,risk:command.risk,
    text:'I’m still working on this same browser task. You do not need to send it again.\nTask progress: https://app.askgogo.in/dashboard/activity/'+existing.id,handledBy:'secure-browser' as const}
  const {runId,stepId}=await makeRun({actor:params.actor,surface:params.surface,command})
  await rememberTypedObjects(tg,'browser',[{id:runId,title:'Browser task'}]).catch(()=>{})
  const level=await permission(tg)
  const policy=evaluateAgentExecutionPolicy({capability:'browser',permissionLevel:level,mode:command.mode,risk:command.risk,irreversible:command.mode==='execute',approvalStatus:null})
  if(!policy.allowed){
    if(command.mode==='execute' && command.approvalAction && (policy.reason==='approval_required'||policy.reason==='auto_not_allowed_for_consequential_action')){
      const approvalId=await approval({actor:params.actor,runId,stepId,command})
      // 26 Oct live: the cart approval said only "I need your approval before the final submit/booking/purchase"
      // with no item or store. Say what Gogo will do, where, and what it will never do.
      let site='the site';try{site=new URL(command.url).hostname.replace(/^www\./,'')}catch{}
      const ask=String(command.objective||'').split(/(?<=[.!?])\s/)[0].replace(/\s+/g,' ').trim().slice(0,200)
      const cart=/\b(?:cart|basket)\b/i.test(command.objective||'')
      return {runId,status:'waiting_approval' as const,capability:'browser' as const,risk:'high' as const,
        text:`Ready on ${site}: ${ask}\n\n${cart?'Gogo will add it to your cart in the secure browser and stop there. It never checks out or pays.':'Gogo will do this in the secure browser and stop before any payment.'}\n\nReply *APPROVE* to go ahead or *REJECT* to cancel.`,approvalId,approvalRequired:true,handledBy:'secure-browser' as const}
    }
    await supabaseAdmin.from('agent_runs').update({status:'paused',summary:`Browser blocked by Gogo Safe Mode: ${policy.reason}`,updated_at:new Date().toISOString()}).eq('id',runId).eq('telegram_id',String(tg))
    return {runId,status:'paused' as const,capability:'browser' as const,risk:command.risk,text:`Gogo Safe Mode blocked the browser action: ${policy.reason}`,handledBy:'secure-browser' as const}
  }
  return executeBrowser({actor:params.actor,runId,stepId,command,mode:command.mode,approved:false})
}

export async function tryRunBrowserMetadataRead(params:{actor:AgentActor;surface:AgentSurface;text:string}){
  const command=parseBrowserCommand(params.text)
  if(command?.mode!=='read')return null
  const {isHeadingOnlyObjective,isTitleOnlyObjective}=await import('./browser-evidence')
  if(!isHeadingOnlyObjective(command.objective)&&!isTitleOnlyObjective(command.objective))return null
  return runBrowserCommand({actor:params.actor,surface:params.surface,command})
}

export async function tryRunBrowserCommand(params:{actor:AgentActor;surface:AgentSurface;text:string}){
  const command=parseConnectedProviderCartAction(params.text)||parseBrowserCommand(params.text)||parseConnectedProviderReadCommand(params.text)
  if(!command)return null
  return runBrowserCommand({actor:params.actor,surface:params.surface,command})
}

/**
 * 26 Oct live (WhatsApp): "Open <croma page> read-only and hand control back to me" ran inside the webhook's 42s
 * window, timed out, and the orphaned read still held the browser, so the background retry failed with
 * browser_handoff_in_use. A plain public page read now goes straight to the background worker (300s), which sends
 * the result (including any Take Control link) on WhatsApp. Cart actions, drafts, executions and saved-login sites
 * keep their existing inline paths.
 */
export async function tryQueueWhatsAppPublicRead(params:{actor:AgentActor;text:string}){
  if(parseConnectedProviderCartAction(params.text))return null
  const command=parseBrowserCommand(params.text)
  if(!command||command.mode!=='read')return null
  let host=''
  try{host=new URL(command.url).hostname}catch{return null}
  if(findVaultProviderForDomain(host))return null
  const sentinel=evaluateAgentSentinel({capability:'browser',mode:'read',risk:'low',irreversible:false,approved:false,instruction:command.objective,url:command.url,actionCount:12})
  if(!sentinel.allowed)return null
  const existing=await findActiveBrowserRead(String(params.actor.legacyTelegramId),command)
  if(existing)return {runId:existing.id,status:'running' as const,capability:'browser' as const,risk:'low' as const,
    text:'I’m still working on this same browser task. You do not need to send it again.\nTask progress: https://app.askgogo.in/dashboard/activity/'+existing.id,handledBy:'secure-browser' as const}
  // Once queued, never fall back to the inline read: that would start a second run for the same message.
  let queued:Awaited<ReturnType<typeof queueBrowserRead>>=null
  try{queued=await queueBrowserRead({actor:params.actor,surface:'whatsapp',text:params.text})}
  catch(err:any){
    console.error('WHATSAPP_BACKGROUND_READ_QUEUE_FAILED:',String(err?.message||'error').slice(0,120))
    return {runId:'',status:'failed' as const,capability:'browser' as const,risk:'low' as const,handledBy:'secure-browser' as const,
      text:`I couldn't start opening ${host.replace(/^www\./,'')} just now. Nothing was bought, booked or submitted. Please send it again in a minute.`}
  }
  if(!queued)return null
  await rememberTypedObjects(params.actor.legacyTelegramId,'browser',[{id:queued.runId,title:'Browser task'}]).catch(()=>{})
  const site=host.replace(/^www\./,'')
  return {...queued,text:`Opening ${site} now. I’ll send what I find here in a minute or two. Nothing will be bought, booked or submitted.`}
}

export async function executeApprovedBrowserCommand(params:{actor:AgentActor;runId:string;bookingOtp?:string|null}){
  const tg=params.actor.legacyTelegramId
  const {data:run,error}=await supabaseAdmin.from('agent_runs').select('metadata_json').eq('id',params.runId).eq('telegram_id',String(tg)).maybeSingle()
  if(error)throw new Error(`agent_run_read_failed:${error.message}`);if(!run)throw new Error('agent_run_not_found')
  const meta:any=run.metadata_json||{};if(meta.plan_type!=='secure_browser')throw new Error('not_secure_browser_run')
  const command:BrowserCommand={url:String(meta.url||''),objective:safe(meta.objective,1800),mode:'execute',risk:'high',approvalAction:meta.approval_action||'submit_form',vaultCredentialId:String(meta.vault_credential_id||'').trim()||undefined,flow:commandFlow(meta.flow)}
  const {data:approved}=await supabaseAdmin.from('agent_approvals').select('id,status,execution_payload,action_hash,policy_version').eq('run_id',params.runId).eq('telegram_id',String(tg)).eq('status','approved').order('resolved_at',{ascending:false}).limit(1).maybeSingle()
  if(!approved)throw new Error('approval_required')
  const approvedStepId=String((approved.execution_payload as any)?.stepId||'')
  if(!approvedStepId)throw new Error('approval_binding_step_missing')
  assertApprovalBinding(browserApprovalFingerprintInput(params.runId,approvedStepId,command),approved)
  const level=await permission(tg)
  const policy=evaluateAgentExecutionPolicy({capability:'browser',permissionLevel:level,mode:'execute',risk:'high',irreversible:true,approvalStatus:'approved'})
  if(!policy.allowed)throw new Error(policy.reason)
  const sentinel=evaluateAgentSentinel({capability:'browser',mode:'execute',risk:'high',irreversible:true,approved:true,instruction:command.objective,url:command.url,actionCount:12})
  if(!sentinel.allowed)throw new Error(`sentinel_${sentinel.reason}`)
  const {data:step}=await supabaseAdmin.from('agent_steps').select('id').eq('run_id',params.runId).eq('telegram_id',String(tg)).eq('tool_name','secure_browser').limit(1).maybeSingle()
  if(!step?.id)throw new Error('browser_step_missing')
  const result=await executeBrowser({actor:params.actor,runId:params.runId,stepId:String(step.id),command,mode:'execute',approved:true,bookingOtp:command.flow==='provider_booking'?params.bookingOtp||null:null})
  if(result.status==='completed')await supabaseAdmin.from('agent_approvals').update({status:'executed',executed_at:new Date().toISOString()}).eq('id',approved.id).eq('telegram_id',String(tg))
  return result
}


export async function resumePausedBrowserRun(params:{actor:AgentActor;runId:string;loginCode?:string|null}){
  const tg=params.actor.legacyTelegramId
  const {data:run,error}=await supabaseAdmin.from('agent_runs')
    .select('id,status,type,metadata_json,error,summary')
    .eq('id',String(params.runId))
    .eq('telegram_id',String(tg))
    .maybeSingle()
  if(error)throw new Error(`browser_resume_read_failed:${error.message}`)
  if(!run||run.type!=='secure_browser')throw new Error('browser_resume_run_not_found')
  if(retiredRunReason(run)||!['paused','failed','waiting_approval'].includes(String(run.status)))throw new Error('browser_resume_not_paused')

  const meta:any=run.metadata_json||{}
  if (meta.browser_governance_required === true) await assertBrowserRunGovernance(meta, String(tg))
  // An Events venue lookup (lib/events/venue-browse.ts) has its own runner. It is never run as a general read: that
  // would use the person's main browser and return the browser's written answer.
  if(meta.venue_browse===true||meta.venue_enquiry!==undefined)throw new Error('browser_resume_venue_lookup')
  const mode=String(meta.mode||'read') as BrowserMode

  if(meta.comparison_parent_id){
    if(mode!=='read')throw new Error('comparison_read_only')
    const {assertComparisonChild}=await import('@/lib/commerce/price-comparison')
    await assertComparisonChild(String(tg),String(meta.comparison_parent_id),run.id)
  }

  if(meta.commerce_parent_id){
    const {readCommerceTask}=await import('@/lib/commerce/task')
    const parent=await readCommerceTask(String(tg),String(meta.commerce_parent_id))
    if(!parent||parent.metadata_json.state!=='browser_research'||!Object.values(parent.metadata_json.browser_runs||{}).includes(run.id))throw new Error('commerce_parent_unavailable')
  }

  // Consequential runs must resume through the exact approval path. The
  // approval survives a password/MFA pause, so we revalidate it rather than
  // silently downgrading the run or bypassing approval.
  if(mode==='execute'){
    const {data:approved,error:approvalError}=await supabaseAdmin.from('agent_approvals')
      .select('id,status')
      .eq('run_id',String(params.runId))
      .eq('telegram_id',String(tg))
      .eq('status','approved')
      .order('resolved_at',{ascending:false})
      .limit(1)
      .maybeSingle()
    if(approvalError)throw new Error(`browser_resume_approval_failed:${approvalError.message}`)
    if(!approved)throw new Error('approval_required')
    return executeApprovedBrowserCommand({actor:params.actor,runId:String(params.runId)})
  }

  const command:BrowserCommand={
    url:String(meta.url||''),
    objective:safe(meta.objective,1800),
    mode,
    risk:mode==='draft'?'medium':'low',
    approvalAction:meta.approval_action||undefined,
    vaultCredentialId:String(meta.vault_credential_id||'').trim()||undefined,
    flow:commandFlow(meta.flow),
  }
  if(!command.url)throw new Error('browser_resume_missing_url')

  // Re-evaluate the CURRENT permission and policy on every resume. A user may
  // have changed Safe Mode/browser permissions while the run was paused.
  const level=await permission(tg)
  const policy=evaluateAgentExecutionPolicy({
    capability:'browser',
    permissionLevel:level,
    mode,
    risk:command.risk,
    irreversible:false,
    approvalStatus:null,
  })
  if(!policy.allowed)throw new Error(`browser_resume_permission_blocked:${policy.reason}`)

  const sentinel=evaluateAgentSentinel({
    capability:'browser',
    mode,
    risk:command.risk,
    irreversible:false,
    approved:false,
    instruction:command.objective,
    url:command.url,
    actionCount:12,
  })
  if(!sentinel.allowed)throw new Error(`sentinel_${sentinel.reason}`)

  const {data:step,error:stepError}=await supabaseAdmin.from('agent_steps')
    .select('id')
    .eq('run_id',String(params.runId))
    .eq('telegram_id',String(tg))
    .eq('tool_name','secure_browser')
    .order('ordinal',{ascending:false})
    .limit(1)
    .maybeSingle()
  if(stepError)throw new Error(`browser_resume_step_failed:${stepError.message}`)
  if(!step?.id)throw new Error('browser_resume_step_missing')

  return executeBrowser({
    actor:params.actor,
    runId:String(params.runId),
    stepId:String(step.id),
    command,
    mode,
    resumeRequested:true,
    ...(typeof meta.handoff?.token==='string'?{resumeHandoffToken:meta.handoff.token}:{}),
    ...(params.loginCode&&mode==='read'?{loginCode:params.loginCode}:{}),
    approved:false,
  })
}


/**
 * The person replied on WhatsApp with the OTP for a booking that is waiting for it. Continue the
 * same approved run in the same browser with the code. The code is passed through only: it is
 * never stored, logged or shown to a model. Returns null when no booking is waiting for a code.
 */
export async function findBookingAwaitingOtp(tg:number){
  const {data,error}=await supabaseAdmin.from('agent_runs').select('id,status,metadata_json,updated_at')
    .eq('telegram_id',String(tg)).eq('type','secure_browser').eq('status','paused')
    .eq('metadata_json->>flow','provider_booking').order('updated_at',{ascending:false}).limit(1).maybeSingle()
  if(error||!data)return null
  const requested=Date.parse(String((data.metadata_json as any)?.booking_otp?.requested_at||''))
  if(!Number.isFinite(requested)||Date.now()-requested>10*60_000||Date.now()<requested)return null
  return String(data.id)
}

export async function claimBookingOtpRun(tg:number,runId:string){
  const {data:run}=await supabaseAdmin.from('agent_runs').select('metadata_json').eq('id',runId).eq('telegram_id',String(tg)).eq('status','paused').maybeSingle()
  const meta:any=run?.metadata_json
  if(!meta?.booking_otp?.requested_at)return false
  // Optimistic claim: the code is used once, by the request that flips paused->running (not
  // queued, so the approved-run sweeper never races it without the code).
  const {data:claimed}=await supabaseAdmin.from('agent_runs')
    .update({status:'running',metadata_json:{...meta,booking_otp:{...meta.booking_otp,requested_at:null}},summary:'Gogo is entering the code and continuing the booking.',updated_at:new Date().toISOString()})
    .eq('id',runId).eq('telegram_id',String(tg)).eq('status','paused').select('id').maybeSingle()
  return Boolean(claimed?.id)
}

export function loginCodeMessage(params:{site:string;rejected?:boolean;tooMany?:boolean;takeoverUrl:string;whatsappNumber?:string|null}){
  return params.site+" needs you to complete secondary authentication. Open this, tap Take control, enter the code yourself, then tap Resume to continue the same question. Keep passwords and sign-in codes out of chat.\n"+params.takeoverUrl
}

/** A read run waiting (for up to 10 minutes) for the sign-in code the site texted the person. */
export async function findLoginCodeRun(tg:number|string){
  const {data,error}=await supabaseAdmin.from('agent_runs').select('id,metadata_json')
    .eq('telegram_id',String(tg)).eq('type','secure_browser').eq('status','paused')
    .not('metadata_json->login_code->>requested_at','is',null).order('updated_at',{ascending:false}).limit(1).maybeSingle()
  if(error||!data)return null
  const requested=Date.parse(String((data.metadata_json as any)?.login_code?.requested_at||''))
  if(!Number.isFinite(requested)||Date.now()-requested>10*60_000||Date.now()<requested)return null
  return String(data.id)
}

/**
 * 16 Oct 12:52 live: the SMS reached him before Gogo had saved that it was waiting (the code arrived 4 seconds early)
 * and went to the chat model. While a read for this person is still running or just paused, wait briefly for it.
 */
/** A browser task for this person ran in the last few minutes (a bare number is then very likely a sign-in code). */
export async function hasRecentBrowserRun(tg:number|string,withinMs=15*60_000){
  const {data}=await supabaseAdmin.from('agent_runs').select('id').eq('telegram_id',String(tg)).eq('type','secure_browser')
    .gte('updated_at',new Date(Date.now()-withinMs).toISOString()).limit(1)
  return Boolean(data?.length)
}

export async function waitForLoginCodeRun(tg:number|string,maxMs=24_000){
  const since=new Date(Date.now()-3*60_000).toISOString()
  const {data:active}=await supabaseAdmin.from('agent_runs').select('id').eq('telegram_id',String(tg)).eq('type','secure_browser')
    .in('status',['running','paused']).gte('updated_at',since).limit(1)
  if(!active?.length)return null
  const deadline=Date.now()+maxMs
  while(Date.now()<deadline){
    const runId=await findLoginCodeRun(tg)
    if(runId)return runId
    await new Promise(resolve=>setTimeout(resolve,2000))
  }
  return null
}

/** Use the code once: whichever request clears requested_at first owns it. The run stays paused for the resume. */
export async function claimLoginCodeRun(tg:number|string,runId:string){
  const {data:run}=await supabaseAdmin.from('agent_runs').select('metadata_json').eq('id',runId).eq('telegram_id',String(tg)).eq('status','paused').maybeSingle()
  const meta:any=run?.metadata_json
  const requested=meta?.login_code?.requested_at
  if(!requested)return false
  const {data:claimed}=await supabaseAdmin.from('agent_runs')
    .update({metadata_json:{...meta,login_code:{...meta.login_code,requested_at:null}},summary:'Gogo is entering your code.',updated_at:new Date().toISOString()})
    .eq('id',runId).eq('telegram_id',String(tg)).eq('status','paused').eq('metadata_json->login_code->>requested_at',String(requested)).select('id').maybeSingle()
  return Boolean(claimed?.id)
}

function internalBaseUrl(){return String(process.env.NEXT_PUBLIC_APP_URL||process.env.APP_URL||'https://app.askgogo.in').replace(/\/$/,'')}

/**
 * Start a public read in the background instead of inside the WhatsApp webhook (60s budget).
 * 11 Oct live run: opening a Playo listing took longer than the webhook's 42s window, the reply
 * said "I stopped waiting", and the run that was left behind still held the browser, so the
 * background retry failed with browser_handoff_in_use. The internal route has 300s and sends the
 * result on WhatsApp, followed by notifySuffix. Returns null when this cannot be queued.
 */
export async function queueBrowserRead(params:{actor:AgentActor;surface:AgentSurface;text:string;notifySuffix?:string;metadata?:Record<string,unknown>}){
  // Account reads ("check my last Amazon order") start from the site's sign-in page so the saved login is used.
  const command=parseBrowserCommand(params.text)||parseConnectedProviderReadCommand(params.text)
  if(!command||command.mode!=='read')return null
  const tg=params.actor.legacyTelegramId
  const policy=evaluateAgentExecutionPolicy({capability:'browser',permissionLevel:await permission(tg),mode:'read',risk:'low',irreversible:false,approvalStatus:null})
  if(!policy.allowed)return null
  const governanceRequired = (globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT === '1'
    && (await import('./governed-runtime')).governedEnabled('personal', String(tg))
  const {runId}=await makeRun({actor:params.actor,surface:params.surface,command})
  const metadata={plan_type:'secure_browser',url:command.url,objective:command.objective,mode:'read',risk:'low',approval_action:null,vault_credential_id:null,flow:null,notify_suffix:String(params.notifySuffix||'').slice(0,900)||null,...(params.metadata||{}),browser_governance_required:governanceRequired}
  const {error:queueError}=await supabaseAdmin.from('agent_runs').update({status:'paused',error:'background_read_queued',summary:'Gogo is opening this page in the background.',metadata_json:metadata,updated_at:new Date().toISOString()}).eq('id',runId).eq('telegram_id',String(tg))
  // A run that never reached the queue would be picked up by nobody; say so instead of promising a result.
  if(queueError)throw new Error('background_read_queue_save_failed')
  let dispatched=false
  const secret=process.env.CRON_SECRET
  if(secret){
    try{
      const res=await fetch(`${internalBaseUrl()}/api/agent/approved-browser`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${secret}`},body:JSON.stringify({runId,read:true}),signal:AbortSignal.timeout(15_000)})
      dispatched=res.ok
      if(!res.ok)console.error('BACKGROUND_READ_TRIGGER_REJECTED:',res.status,runId)
    }catch(err:any){console.error('BACKGROUND_READ_TRIGGER_FAILED:',runId,String(err?.message||'').slice(0,120))}
  }
  // Fallback: the every-minute background sweeper resumes paused reads with this marker.
  if(!dispatched)await supabaseAdmin.from('agent_runs').update({error:'whatsapp_browser_response_timeout',updated_at:new Date().toISOString()}).eq('id',runId).eq('telegram_id',String(tg)).eq('error','background_read_queued')
  return {runId,status:'running' as const,capability:'browser' as const,risk:'low' as const,host:new URL(command.url).hostname.replace(/^www\./,''),handledBy:'secure-browser' as const}
}

/**
 * A new secure-browser run that waits for approval, separate from the read that opened the page.
 * 11 Oct live run: the approval reused an older read run, so Gogo booked from the wrong page, and
 * reusing a read that is still running would let it overwrite the approval state.
 */
export async function createApprovalBrowserRun(params:{actor:AgentActor;surface:AgentSurface;command:BrowserCommand;metadata:Record<string,unknown>}){
  const {runId,stepId}=await makeRun({actor:params.actor,surface:params.surface,command:params.command})
  const {error}=await supabaseAdmin.from('agent_runs').update({metadata_json:params.metadata,updated_at:new Date().toISOString()}).eq('id',runId).eq('telegram_id',String(params.actor.legacyTelegramId))
  if(error)throw new Error(`browser_approval_run_failed:${error.message}`)
  return {runId,stepId}
}
