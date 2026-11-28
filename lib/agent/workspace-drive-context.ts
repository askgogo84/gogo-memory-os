import { rememberTypedObjects } from './typed-object-context'
import { calendarAffirmativeText } from './calendar-read'
import Anthropic from '@anthropic-ai/sdk'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { redactSecretShapedText } from '@/lib/bot/memory-redaction'
import { buildGmailConnectUrl } from '@/lib/google-gmail'
import { readWorkspaceDriveText, searchWorkspaceDrive } from './google-workspace-read'
import { readWorkspaceDriveBinaryText } from './google-workspace-drive-binary'
import type { AgentActor } from './actor'

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! })
const MAX_MODEL_CONTEXT = 24_000
const MAX_ANSWER = 3_000

type DriveFile = {
  id:string
  name:string
  mimeType:string
  matchesExactName?:boolean
  modifiedTime?:string
  webViewLink?:string
  size?:number|null
}

function safe(value:unknown,max=1200){
  return redactSecretShapedText(String(value??'').replace(/\s+/g,' ').trim().slice(0,max))
}

export function isWorkspaceDriveContextRequest(text:string){
  const t=calendarAffirmativeText(String(text||''))
  const outsideTitle=t.replace(/[\"\u201c][^\"\u201d]*[\"\u201d]/g,'')
  // Leave independent actions with the compound planner, including positive
  // writes. Prohibitions have already been removed from the affirmative scope.
  if (/\b(send|forward|compose|email|create|add|save|remember|update|set|schedule|remind|cancel|delete|archive|modify|change|write|prepare|edit|rename|move|share|invite|buy|pay|book|post|publish|renew)\b/i.test(outsideTitle)
    || /\b(?:show|check|review|list|read)\s+(?:my\s+)?(?:calendar|reminders|inbox|flights)\b/i.test(outsideTitle)) return false
  const drive=/\bgoogle drive\b/i.test(t) || /\bdrive\b/i.test(t) && /\b(doc|document|file|sheet|spreadsheet|proposal|deck|brief|notes|report)s?\b/i.test(t)
  const document=/\b(doc|docs|document|documents|file|files|sheet|spreadsheet|proposal|deck|brief|notes|report)\b/i.test(t)
  const action=/\b(find|search|read|show|summari[sz]e|review|use|check|look at|tell me|extract)\b/i.test(t)
  return action && (drive || (/\bgoogle\b/i.test(t)&&document))
}

function quotedNames(text:string){
  return Array.from(String(text||'').matchAll(/["“]([^"”]{2,160})["”]/g)).map(m=>safe(m[1],160).toLowerCase()).filter(Boolean)
}

function exactDriveFilename(text:string):{name:string; metadataOnly:boolean}|null{
  const outsideQuotes=text.replace(/"[^"\r\n]*"|“[^”\r\n]*”/g,value=>'_'.repeat(value.length))
  const markers=Array.from(outsideQuotes.matchAll(/\bexact\s+(?:file\s*name|file\s+title|title)\s*(?:is\s+|:\s*)?/gi))
  const quotedMarkers=markers.filter(marker=>/^\s*["“]/.test(text.slice((marker.index??0)+marker[0].length)))
  if(quotedMarkers.length>1)return {name:'',metadataOnly:true}
  const match=quotedMarkers[0]||markers[0]
  if(!match)return null
  const tail=text.slice((match.index??0)+match[0].length).trim()
  const quoted=tail.match(/^(?:"([^"\r\n]+)"|“([^”\r\n]+)”)/)
  const title=quoted?.[0] ?? tail.split(/[.!?](?:\s|$)|[;\r\n]|\s+and\s+(?:tell|show|read|summari[sz]e|open|extract|review)\b/i,1)[0]
  const name=quoted ? quoted[1]||quoted[2] : title.replace(/\s+(?:from|in|on)\s+(?:my\s+)?(?:connected\s+)?(?:google\s+)?drive\s*$/i,'').trim()
  const before=calendarAffirmativeText(outsideQuotes.slice(0,match.index))
  const after=calendarAffirmativeText(tail.slice(title.length).replace(/"[^"\r\n]*"|“[^”\r\n]*”/g,''))
  const request=outsideQuotes.replace(/’/g,"'")
  // An "if" clause can authorize a read subject to finding the file.
  const questions=request.replace(/\b(?:tell\s+me|check|confirm|verify|see|report|say|find\s+out)\s+if\b/gi,'whether')
  const asksForExactMatch=/\bwhether\s+(?:there\s+(?:is|was)|(?:my\s+)?(?:google\s+)?drive\s+(?:has|contains|found|returned))\s+(?:an?\s+)?exact\s+match\b/i.test(questions)
  const asksIfFileExists=/\bwhether\s+(?:(?:the|this|that|a|an|my|exact)\s+)*(?:file(?:\s*name)?|document|title|it|_{2,})\s+(?:exists?|is\s+(?:present|there|in\s+(?:my\s+)?(?:google\s+)?drive))\b/i.test(questions)
  const wantsExistence=asksForExactMatch||asksIfFileExists||/\b(?:existence[- ]only|metadata[- ]only)\b/i.test(request)
  const restrictions:string[]=request.match(/\b(?:do not|don't|dont|never|without)\s+[^.;!?\n]*/gi)??[]
  const prohibitsReading=restrictions.some(clause=>{
    const action=/^(?:do not|don't|dont|never|without)\s+(?:open(?:ing)?|read(?:ing)?|summari[sz](?:e|ing)|extract(?:ing)?|review(?:ing)?|(?:show(?:ing)?|display(?:ing)?)\s+(?:me\s+)?(?:the\s+)?(?:other\s+(?:file(?:\s*name)?s?|titles)\s+or\s+)?(?:(?:file|document)\s+)?(?:contents?|text))\b/i.exec(clause)
    return action!==null&&!/^(?:\s+(?:and|or)\s+(?:open|read|review))*\s+(?:(?:any|all|the)\s+)?other\s+(?:files?|docs?|documents?|spreadsheets?|presentations?)\s*$/i.test(clause.slice(action[0].length))
  })
  const affirmative=before+' '+after
  const usesDocument=/\buse\s+(?:(?:my|the|this|that|google|drive)\s+)*(?:document|file|spreadsheet|sheet|presentation)\b/i.test(before)
    && /\bto\s+(?:answer|tell|check|find|identify|determine|give|explain|compare)\b/i.test(after)
  const explicitlyReads=/\b(?:read(?!-only\b|\s+only\s+(?:check|lookup|search)\b)|summari[sz]e|extract|open)\b/i.test(affirmative)
    || /\breview\s+(?:it\b|(?:(?:my|the|this|that|google|drive)\s+)*(?:document|file|spreadsheet|sheet|presentation|contents?)\b)/i.test(affirmative)
    || /\b(?:show|display)\s+(?:me\s+)?(?:the\s+)?(?:(?:file|document)\s+)?(?:contents?|text)\b/i.test(affirmative)
  return {name:name.trim()&&name.length<=160 && !/^[“”"]/.test(name) ? name : '',metadataOnly:wantsExistence||prohibitsReading||!(explicitlyReads||usesDocument)}
}

export function selectWorkspaceDriveFile(files:DriveFile[],text:string):{status:'selected';file:DriveFile}|{status:'not_found'|'ambiguous';files:DriveFile[]}{
  const usable=(files||[]).filter(x=>x?.id&&x?.name)
  if(!usable.length)return {status:'not_found',files:[]}
  if(usable.length===1)return {status:'selected',file:usable[0]}

  const quoted=quotedNames(text)
  if(quoted.length){
    const exact=usable.filter(file=>quoted.some(q=>file.name.toLowerCase()===q))
    if(exact.length===1)return {status:'selected',file:exact[0]}
    const contains=usable.filter(file=>quoted.some(q=>file.name.toLowerCase().includes(q)))
    if(contains.length===1)return {status:'selected',file:contains[0]}
  }

  if(/\b(latest|newest|most recent|recent)\b/i.test(text)){
    const dated=usable.filter(x=>x.modifiedTime).sort((a,b)=>String(b.modifiedTime).localeCompare(String(a.modifiedTime)))
    if(dated.length)return {status:'selected',file:dated[0]}
  }

  return {status:'ambiguous',files:usable.slice(0,6)}
}

async function createRun(actor:AgentActor,text:string){
  const now=new Date().toISOString()
  const {data,error}=await supabaseAdmin.from('agent_runs').insert({
    telegram_id:String(actor.legacyTelegramId),
    type:'workspace_drive_context',capability:'files',status:'running',
    title:'Read Google Drive context',
    summary:'Gogo is reading only the Drive context you asked for.',
    why:'User asked Gogo to find or use a document from their connected Google Drive.',
    source:'workspace',started_at:now,updated_at:now,
    metadata_json:{plan_type:'workspace_drive_context',input_text:String(text||'').slice(0,1800),mutationsAllowed:false},
  }).select('id').single()
  if(error||!data?.id)throw new Error(`workspace_drive_run_create_failed:${error?.message||'unknown'}`)
  return String(data.id)
}

async function finishRun(actor:AgentActor,runId:string,params:{status:'completed'|'paused'|'failed';summary:string;metadata?:Record<string,unknown>;error?:string}){
  const now=new Date().toISOString()
  const {error}=await supabaseAdmin.from('agent_runs').update({
    status:params.status,summary:safe(params.summary,900),updated_at:now,
    ...(params.status==='completed'||params.status==='failed'?{completed_at:now}:{}),
    ...(params.error?{error:safe(params.error,400)}:{}),
    ...(params.metadata?{metadata_json:params.metadata}:{}),
  }).eq('id',runId).eq('telegram_id',String(actor.legacyTelegramId))
  if(error)console.error('WORKSPACE_DRIVE_RUN_FINISH_FAILED:',error.message)
  await supabaseAdmin.from('agent_activity').insert({
    telegram_id:String(actor.legacyTelegramId),run_id:runId,
    event_type:`workspace_drive_${params.status}`,
    message:safe(params.summary,900),metadata_json:{mutated:false,...(params.metadata||{})},
  }).then(({error})=>{if(error)console.error('WORKSPACE_DRIVE_ACTIVITY_FAILED:',error.message)})
}

async function createArtifact(actor:AgentActor,runId:string,file:DriveFile,answer:string,extraction?:string){
  const content={
    answer:safe(answer,MAX_ANSWER),
    sections:[
      {title:'Document summary',tool:'files',result:{text:safe(answer,MAX_ANSWER)}},
      {title:'Source',tool:'files',result:{text:`${safe(file.name,240)}${file.webViewLink ? `\n${file.webViewLink}` : ''}\nRead-only Google Drive context; no source file was changed.`}},
    ],
    source:{
      provider:'google-drive',id:String(file.id),name:safe(file.name,240),mimeType:String(file.mimeType||''),
      modifiedTime:String(file.modifiedTime||''),webViewLink:String(file.webViewLink||''),
      extraction:extraction||'native-text',
    },
    safety:{readOnly:true,mutationsAllowed:false,credentialsStored:false},
  }
  const {data,error}=await supabaseAdmin.from('agent_artifacts').insert({
    telegram_id:String(actor.legacyTelegramId),type:'research_brief',
    title:`Drive context · ${safe(file.name,160)}`,subtitle:'Read-only Google Drive context',
    schema_version:1,content_json:content,
    source_refs:[{type:'google_drive_file',id:String(file.id),name:safe(file.name,180)}],
  }).select('id').single()
  if(error||!data?.id)throw new Error(`workspace_drive_artifact_failed:${error?.message||'unknown'}`)
  return String(data.id)
}

async function answerFromDocument(text:string,documentText:string,file:DriveFile){
  const excerpt=String(documentText||'').slice(0,MAX_MODEL_CONTEXT)
  if(!excerpt.trim())return 'I found the document, but it did not contain readable text.'
  try{
    const res=await anthropic.messages.create({
      model:'claude-haiku-4-5',max_tokens:900,temperature:0,
      messages:[{role:'user',content:`Answer the user's request using ONLY the supplied Google Drive document. Do not invent facts or use outside knowledge. If the requested fact is not in the document, say that clearly. Keep the answer concise and useful.\n\nUser request: ${JSON.stringify(String(text||'').slice(0,1800))}\n\nDocument name: ${JSON.stringify(file.name)}\n\nDocument text:\n${excerpt}`}],
    })
    const out=res.content[0]?.type==='text'?res.content[0].text:''
    return safe(out||'I read the document, but could not produce a reliable answer from it.',MAX_ANSWER)
  }catch(err:any){
    console.error('WORKSPACE_DRIVE_SUMMARY_FAILED:',err?.message||err)
    return safe(excerpt,1800)
  }
}

function connectWorkspace(actor:AgentActor){
  const url=buildGmailConnectUrl(actor.legacyTelegramId)
  return url?`Connect or refresh Google Workspace first:\n${url}`:'Google Workspace connection is temporarily unavailable.'
}

export async function tryRunWorkspaceDriveContext(params:{actor:AgentActor;surface:string;text:string}){
  if(!isWorkspaceDriveContextRequest(params.text))return null
  const {actor,text}=params
  const runId=await createRun(actor,text)
  try{
    const exact=exactDriveFilename(text)
    if(exact&&!exact.name){
      const summary='Please put the exact filename in quotation marks so I can check Google Drive.'
      await finishRun(actor,runId,{status:'paused',summary})
      return {runId,status:'paused',capability:'files',risk:'low',text:summary,handledBy:'workspace-drive-context'}
    }
    let search:any
    try{
      search=await searchWorkspaceDrive(actor,text,exact?{exactName:exact.name}:{})
    }catch(err:any){
      const code=String(err?.message||'')
      if(['workspace_not_connected','workspace_reconnect_required','workspace_scope_required'].includes(code)){
        const summary='Google Workspace needs to be connected or refreshed before Gogo can read Drive context.'
        await finishRun(actor,runId,{status:'paused',summary,metadata:{plan_type:'workspace_drive_context',input_text:text,mutationsAllowed:false}})
        return {runId,status:'paused',capability:'files',risk:'low',text:`${summary}\n\n${connectWorkspace(actor)}`,handledBy:'workspace-drive-context'}
      }
      throw err
    }

    const files:DriveFile[]=search?.files||[]
    const exactMatches=exact?files.filter(file=>file.id&&file.matchesExactName):[]
    if(exact&&(exact.metadataOnly||search?.hasMore||exactMatches.length!==1)){
      const summary=search?.hasMore
        ? 'Google Drive answered, but the search was incomplete. I could not verify the exact filename.'
        : exactMatches.length===0
          ? 'Google Drive answered. No file matched the exact filename.'
          : exactMatches.length===1
            ? 'Google Drive answered. One file matched the exact filename. I did not open it.'
            : 'Google Drive answered. Multiple files used the exact filename. I did not open any of them.'
      const status=search?.hasMore||exactMatches.length>1?'paused':'completed'
      await finishRun(actor,runId,{status,summary,metadata:{plan_type:'workspace_drive_context',input_text:text,mutationsAllowed:false,
        exactName:exact.name,matchCount:exactMatches.length,complete:!search?.hasMore,contentRead:false}})
      return {runId,status,capability:'files',risk:'low',text:summary,handledBy:'workspace-drive-context'}
    }
    const choice=selectWorkspaceDriveFile(exact?exactMatches:files,text)
    await rememberTypedObjects(actor.legacyTelegramId,'files',choice.status==='selected'?[{id:choice.file.id,title:choice.file.name}]:choice.files.map(f=>({id:f.id,title:f.name})),choice.status==='selected'?choice.file.id:null)
    if(choice.status==='not_found'){
      const summary='I could not find a matching file in your connected Google Drive. I did not substitute a web result or guess another document.'
      await finishRun(actor,runId,{status:'paused',summary,metadata:{plan_type:'workspace_drive_context',input_text:text,mutationsAllowed:false,queryTerms:search?.queryTerms||[]}})
      return {runId,status:'paused',capability:'files',risk:'low',text:summary,handledBy:'workspace-drive-context'}
    }
    if(choice.status==='ambiguous'){
      // 26 Oct live: the list showed raw timestamps ("2026-10-26T13:03:00.732Z") and no way to open a file.
      const edited=(iso?:string)=>{const d=new Date(String(iso||''));return Number.isFinite(d.getTime())?d.toLocaleDateString('en-IN',{day:'numeric',month:'short',year:d.getFullYear()===new Date().getFullYear()?undefined:'numeric',timeZone:'Asia/Kolkata'}):''}
      const options=choice.files.map((file,i)=>{const when=edited(file.modifiedTime);const link=/^https:\/\/(?:docs|drive)\.google\.com\//.test(String(file.webViewLink||''))?`\n   ${file.webViewLink}`:'';return `${i+1}. ${safe(file.name,180)}${when?` · edited ${when}`:''}${link}`}).join('\n')
      const summary=`I found ${choice.files.length} Drive files that could match, so I haven't opened one.`
      await finishRun(actor,runId,{status:'paused',summary,metadata:{plan_type:'workspace_drive_context',input_text:text,mutationsAllowed:false,candidateFileIds:choice.files.map(f=>f.id)}})
      return {runId,status:'paused',capability:'files',risk:'low',text:`${summary}\n\n${options}\n\nAsk for the file by name and I'll read it, or open it from the link.`,handledBy:'workspace-drive-context'}
    }

    if(choice.status!=='selected')throw new Error('workspace_drive_selection_invalid')
    const file=choice.file
    const nativeRead=await readWorkspaceDriveText(actor,file)
    const read:any=nativeRead.supported?nativeRead:await readWorkspaceDriveBinaryText(actor,file)
    if(!read.supported){
      const sizeNote=read.reason==='too_large'?' It is larger than Gogo’s bounded 8 MB document-reader limit.':''
      const summary=`I found ${safe(file.name,180)}, but this Drive file could not be safely extracted.${sizeNote}`
      await finishRun(actor,runId,{status:'paused',summary,metadata:{plan_type:'workspace_drive_context',input_text:text,mutationsAllowed:false,fileId:file.id,mimeType:file.mimeType,readFailure:read.reason||'unsupported'}})
      return {runId,status:'paused',capability:'files',risk:'low',text:`${summary} I did not pretend to read it.`,handledBy:'workspace-drive-context'}
    }

    const extraction=String(read.extraction||'native-text')
    const answer=await answerFromDocument(text,read.text,file)
    const artifactId=await createArtifact(actor,runId,file,answer,extraction)
    const summary=`Read ${safe(file.name,180)} from Google Drive and saved a private sourced context artifact. No Drive file was changed.`
    const metadata={
      plan_type:'workspace_drive_context',input_text:text,mutationsAllowed:false,
      fileId:file.id,fileName:safe(file.name,240),mimeType:file.mimeType,extraction,artifactId,
    }
    await finishRun(actor,runId,{status:'completed',summary,metadata})
    return {
      runId,status:'completed',capability:'files',risk:'low',handledBy:'workspace-drive-context',artifactId,
      text:`${answer}\n\nSource: ${safe(file.name,180)}${file.webViewLink?`\n${file.webViewLink}`:''}\n\nGogo used read-only Drive access. Nothing in Drive was changed.\n\nPrivate report: https://app.askgogo.in/dashboard/reports/${encodeURIComponent(artifactId)}`,
    }
  }catch(err:any){
    const summary='Gogo could not safely finish the Drive document request. No Drive file was changed.'
    await finishRun(actor,runId,{status:'failed',summary,error:String(err?.message||'workspace_drive_context_failed'),metadata:{plan_type:'workspace_drive_context',input_text:text,mutationsAllowed:false}})
    console.error('WORKSPACE_DRIVE_CONTEXT_FAILED:',String(err?.message||err).slice(0,180))
    return {runId,status:'failed',capability:'files',risk:'low',text:summary,handledBy:'workspace-drive-context'}
  }
}

