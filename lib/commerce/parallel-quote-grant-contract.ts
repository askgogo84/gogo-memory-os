import {type ConnectedProvider,type PurposeGrant} from './parallel-quote-consent'

const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
export const validGrantOwner=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=256&&v.trim()===v
export const validGrantProvider=(v:unknown):v is ConnectedProvider=>v==='instamart'||v==='zepto'
export const validGrantRevision=uuid
export const validCredentialVersion=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v)
export type GrantState=Readonly<{revision:string;grant:PurposeGrant|null}>
// Missing row and revoked row are distinct: the latter retains the CAS revision.
export function parseGrantState(raw:unknown,owner:string,provider:ConnectedProvider):GrantState|null{
  if(!validGrantOwner(owner)||!validGrantProvider(provider))throw new Error('invalid_quote_grant_scope')
  if(raw===null)return null
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('invalid_quote_grant_row')
  const r=raw as Record<string,unknown>
  if(r.owner_id!==owner||r.provider!==provider||!uuid(r.revision))throw new Error('invalid_quote_grant_row')
  if(r.active===false){
    if(r.grant_id!==null||r.credential_version!==null||r.expires_at!==null)throw new Error('invalid_quote_grant_row')
    return Object.freeze({revision:r.revision,grant:null})
  }
  const expiresAt=typeof r.expires_at==='string'?Date.parse(r.expires_at):NaN
  if(r.active!==true||!uuid(r.grant_id)||!validCredentialVersion(r.credential_version)||!Number.isSafeInteger(expiresAt))throw new Error('invalid_quote_grant_row')
  return Object.freeze({revision:r.revision,grant:Object.freeze({owner,provider,service:'grocery',purpose:'quote_read',
    id:r.grant_id,revision:r.revision,credentialVersion:r.credential_version,expiresAt,active:true})})
}
