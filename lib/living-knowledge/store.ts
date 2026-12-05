import {supabaseAdmin} from '@/lib/supabase-admin'
import {UUID_RE,WorkspaceError} from '@/lib/workspaces/access'
import {randomUUID} from 'node:crypto'
import {redactSecretShapedText} from '@/lib/bot/memory-redaction'
export type StoredSource={id:string;kind:'document'|'meeting';title:string;body:string;revision:number;updated_at:string;expires_at:string}
const validActor=(actor:string)=>/^-?[1-9]\d{0,18}$/.test(actor)
export async function readStoredKnowledge(actor:string,workspaceId:string):Promise<StoredSource[]> {
  if(!validActor(actor)||!UUID_RE.test(workspaceId))throw new WorkspaceError('workspace_forbidden')
  const {data,error}=await supabaseAdmin.rpc('living_knowledge_read',{p_workspace:workspaceId,p_actor:actor})
  if(error)throw new WorkspaceError('workspace_unavailable')
  if(data===null)throw new WorkspaceError('workspace_forbidden')
  if(!Array.isArray(data)||data.length>21)throw new WorkspaceError('workspace_unavailable')
  return data as StoredSource[]
}
export async function writeStoredKnowledge(actor:string,workspaceId:string,raw:unknown) {
  if(!validActor(actor)||!UUID_RE.test(workspaceId))throw new WorkspaceError('workspace_forbidden')
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new WorkspaceError('invalid_question')
  const b=raw as Record<string,unknown>
  const op=b.operation
  const expected=b.expectedRevision
  if(!['put','delete'].includes(String(op))||typeof expected!=='number'||!Number.isSafeInteger(expected)||expected<0||expected>=2147483647)throw new WorkspaceError('invalid_question')
  const id=expected===0&&op==='put'&&b.id===undefined?randomUUID():b.id
  if(typeof id!=='string'||!UUID_RE.test(id))throw new WorkspaceError('invalid_question')
  let kind:null|string=null,title:null|string=null,body:null|string=null,expires:null|string=null
  if(op==='put'){
    // This is an explicit publish of approved text, not authority inferred from a meeting attendee.
    if(b.approvedForWorkspace!==true||!['document','meeting'].includes(String(b.kind))||typeof b.title!=='string'||typeof b.body!=='string'||b.title.length>180||b.body.length>16000||!b.title.trim()||!b.body.trim())throw new WorkspaceError('invalid_question')
    kind=String(b.kind);title=redactSecretShapedText(b.title).trim();body=redactSecretShapedText(b.body)
    if(!title||!body.trim())throw new WorkspaceError('invalid_question')
    expires=new Date(Date.now()+30*86400000).toISOString()
  }
  const {data,error}=await supabaseAdmin.rpc('living_knowledge_write',{p_workspace:workspaceId,p_actor:actor,p_id:id,p_expected:expected,p_operation:op,p_kind:kind,p_title:title,p_body:body,p_expires:expires})
  if(error||!data)throw new WorkspaceError('workspace_unavailable')
  if(data.error==='forbidden')throw new WorkspaceError('workspace_forbidden')
  if(data.error==='conflict')throw new WorkspaceError('knowledge_revision_conflict')
  if(data.error)throw new WorkspaceError('invalid_question')
  return {id:String(data.id),revision:Number(data.revision),operation:data.operation}
}
