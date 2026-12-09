import {supabaseAdmin} from '@/lib/supabase-admin'
import {type ConnectedProvider,type PurposeGrant} from './parallel-quote-consent'
import {parseGrantState,type GrantState,validGrantOwner,validGrantProvider,validGrantRevision,validCredentialVersion} from './parallel-quote-grant-contract'
import {createVaultQuoteConsentResolver,readQuoteCredentialEvidence} from './parallel-quote-vault'
import {hasQuoteCredentialScopes} from './parallel-quote-consent'

// Server only. No client/model route may invoke these methods. An authenticated
// explicit-purpose confirmation handler and atomic Hachi dispatch fence are still required.
function scope(owner:string,provider:ConnectedProvider){
  if(!validGrantOwner(owner)||!validGrantProvider(provider))throw new Error('invalid_quote_grant_scope')
}
export async function readQuoteGrantState(owner:string,provider:ConnectedProvider):Promise<GrantState|null>{
  scope(owner,provider)
  const {data,error}=await supabaseAdmin.from('commerce_quote_purpose_grants')
    .select('owner_id,provider,grant_id,revision,credential_version,expires_at,active')
    .eq('owner_id',owner).eq('provider',provider).maybeSingle()
  if(error)throw new Error('quote_grant_store_unavailable')
  return parseGrantState(data,owner,provider)
}
export async function readPersistedQuoteGrant(owner:string,provider:ConnectedProvider):Promise<PurposeGrant|null>{
  return (await readQuoteGrantState(owner,provider))?.grant??null
}
export const resolvePersistedQuoteConsent=createVaultQuoteConsentResolver(readPersistedQuoteGrant)

// Expected revision and credential generation must come from the same server-side
// consent review, not be silently refreshed after a CAS rejection. No auto retry.
export async function issueReviewedQuoteGrant(input:{
  owner:string;provider:ConnectedProvider;expectedRevision:string|null;reviewedCredentialVersion:string;expiresAt:number
}):Promise<string|null>{
  scope(input.owner,input.provider)
  if(!(input.expectedRevision===null||validGrantRevision(input.expectedRevision))||
    !validCredentialVersion(input.reviewedCredentialVersion)||!Number.isSafeInteger(input.expiresAt))throw new Error('invalid_quote_grant_review')
  const c=await readQuoteCredentialEvidence(input.owner,input.provider)
  const now=Date.now()
  if(!c||!c.active||c.version!==input.reviewedCredentialVersion||!hasQuoteCredentialScopes(input.provider,c.scope)||
    input.expiresAt<=now||input.expiresAt>Math.min(now+86400000,c.expiresAt-60000))throw new Error('invalid_quote_grant_review')
  const {data,error}=await supabaseAdmin.rpc('commerce_quote_grant_issue',{
    p_owner:input.owner,p_provider:input.provider,p_expected_revision:input.expectedRevision,
    p_credential_version:input.reviewedCredentialVersion,p_expires_at:new Date(input.expiresAt).toISOString()
  })
  if(error)throw new Error('quote_grant_store_unavailable')
  if(data!==null&&!validGrantRevision(data))throw new Error('invalid_quote_grant_response')
  return data
}
// Revoke is independent of provider availability and leaves an irreversible
// revision change. A later grant requires a fresh explicit consent review.
export async function revokeQuoteGrant(owner:string,provider:ConnectedProvider):Promise<void>{
  scope(owner,provider)
  const {data,error}=await supabaseAdmin.rpc('commerce_quote_grant_revoke',{p_owner:owner,p_provider:provider})
  if(error||!validGrantRevision(data))throw new Error('quote_grant_store_unavailable')
}
