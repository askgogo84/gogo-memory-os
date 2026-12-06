import {createHash} from 'node:crypto'
import {readStoredCommerceConnection} from './connection-store'
import {commerceEnabled,type CommerceProvider} from './providers'
import {createQuoteConsentResolver,type ConnectedProvider,type PurposeGrant,type CredentialEvidence} from './parallel-quote-consent'

const oauthProvider=(p:ConnectedProvider):CommerceProvider=>p==='instamart'?'swiggy':'zepto'
// Internal-only generation fingerprint. Never expose it in chat, responses, or logs.
// Refresh/reconnect changes the fingerprint, deliberately requiring a fresh purpose grant.
export async function readQuoteCredentialEvidence(owner:string,provider:ConnectedProvider):Promise<CredentialEvidence|null>{
  if(!commerceEnabled(oauthProvider(provider)))return null
  // Existing owner/provider scoped encrypted vault read. No refresh or provider traffic.
  const token=await readStoredCommerceConnection(owner,oauthProvider(provider))
  if(!token||typeof token.accessToken!=='string'||!token.accessToken||
     !Number.isSafeInteger(token.expiresAt)||typeof token.scope!=='string')return null
  const version=createHash('sha256').update(JSON.stringify([owner,provider,token.accessToken,token.expiresAt,token.scope])).digest('hex')
  return {owner,provider,version,expiresAt:token.expiresAt,scope:token.scope,active:true}
}
// Not wired to any route or live adapter. A real purpose-grant store and reviewed
// dispatch fence are prerequisites. OAuth connection alone does not authorize a quote.
export function createVaultQuoteConsentResolver(readGrant:(owner:string,provider:ConnectedProvider)=>Promise<PurposeGrant|null>){
  return createQuoteConsentResolver({enabled:p=>commerceEnabled(oauthProvider(p)),readGrant,readCredential:readQuoteCredentialEvidence})
}
