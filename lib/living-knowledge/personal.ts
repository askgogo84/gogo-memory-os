import {supabaseAdmin} from '@/lib/supabase-admin'
import {isSecretShapedMemory,redactSecretShapedText} from '@/lib/bot/memory-redaction'
import {compileKnowledge,searchKnowledge} from './compiler.mjs'
import {createHash} from 'node:crypto'
const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
const exact=(actor:number)=>Number.isSafeInteger(actor)&&actor!==0
export const personalKnowledgeQuery=(text:string)=>/^search my living knowledge:\s*(\S.{0,255})$/i.exec(text.trim())?.[1]||null
export async function readPersonalKnowledge(actor:number,query:string){
  if(!exact(actor)||typeof query!=='string'||!query.trim()||query.length>256||isSecretShapedMemory(query))return 'Use a short non-sensitive search query.'
  if(process.env.GOGO_LIVING_KNOWLEDGE_PERSONAL!=='1'||!(process.env.GOGO_LIVING_KNOWLEDGE_PERSONAL_ACTORS||'').split(',').map(s=>s.trim()).includes(String(actor)))return 'Personal Living Knowledge is not enabled for this account.'
  if(String(process.env.GOGO_MEMORY||'').toLowerCase()==='off')return 'Memory is off. No knowledge was read.'
  const owner=String(actor)
  const consent=async()=>{
    const {data,error}=await supabaseAdmin.from('user_consent_settings').select('memory_enabled').eq('telegram_id',owner).maybeSingle()
    return !error&&data?.memory_enabled===true
  }
  if(!await consent())return 'Personal memory requires explicit current memory consent. No knowledge was read.'
  // Read current literal saved notes only. Never copy personal data into workspace or another store.
  const read=async()=>{
    const {data,error}=await supabaseAdmin.from('memories').select('id,content,created_at,gogo_provenance').eq('telegram_id',owner).order('created_at',{ascending:false}).limit(101)
    if(error||!Array.isArray(data))throw Error('knowledge_unavailable')
    return data
  }
  try{
    const first=await read(),rows=await read()
    if(JSON.stringify(first)!==JSON.stringify(rows)||!await consent())return 'Memory changed during this search. Please try again.'
    const now=Date.now(),scope='personal:'+hash(owner),principal=hash(owner)
    const sources=[],candidates=[]
    for(const row of rows.slice(0,100)){
      const p=row.gogo_provenance,at=Date.parse(p?.observed_at)
      if(p?.origin!=='authenticated_literal'||p?.explicit_save!==true||!['whatsapp','dashboard'].includes(p?.surface)||!Number.isFinite(at)||at>now||typeof row.content!=='string'||isSecretShapedMemory(row.content)||!row.content.trim())continue
      const content=redactSecretShapedText(row.content).slice(0,1800)
      if(!content.trim())continue
      const id=hash(String(row.id)),revision=hash(content)
      sources.push({scope,id,revision,state:'active',readers:[principal],text:content,observedAt:at,expiresAt:null})
      candidates.push({scope,sourceId:id,revision,key:id,start:0,end:content.length,quote:content})
    }
    const snapshot=compileKnowledge({scope,principal,now,sources,candidates})
    const matches=searchKnowledge(snapshot,query,8).flatMap(page=>page.variants.flatMap(v=>v.evidence))
    if(!matches.length)return 'No matching explicitly saved personal notes were found in the latest 100 rows. No enterprise sources were accessed.'
    return ['Your personal Living Knowledge — explicitly saved notes only:',...matches.map(e=>'- '+e.quote+' (saved '+new Date(e.observedAt).toISOString().slice(0,10)+')'),'No workspace sources or external model calls were used.'].join('\n')
  }catch{return 'Personal Living Knowledge is temporarily unavailable. No answer was inferred.'}
}
