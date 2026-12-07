import {createHmac} from 'node:crypto'
import {readStoredCommerceConnection} from './connection-store'
import {commerceEnabled,type CommerceProvider} from './providers'
import {createQuoteConsentResolver,type ConnectedProvider,type PurposeGrant,type CredentialEvidence} from './parallel-quote-consent'

const oauthProvider=(p:ConnectedProvider):CommerceProvider=>p==='instamart'?'swiggy':'zepto'
// Internal-only generation fingerprint. Never expose it in chat, responses, or logs.
// Refresh/reconnect changes the fingerprint, deliberately requiring a fresh purpose grant.
/** Review (7 Dec, PR #1672): the fingerprint was a plain SHA-256 over the access token. It is stored beside grants, so
 *  anyone who could read that column could test guessed or leaked tokens against it offline. It is now keyed with the
 *  server-only review key (HMAC-SHA-256, its own domain label), so the stored value says nothing about the token
 *  without that key. Pure; returns null when the key is missing or malformed. */
export function quoteCredentialFingerprint(key:string|undefined,owner:string,provider:ConnectedProvider,
  token:{accessToken:string;expiresAt:number;scope:string}):string|null{
  if(!/^[0-9a-f]{64}$/.test(String(key??'')))return null
  return createHmac('sha256',Buffer.from(String(key),'hex'))
    .update(JSON.stringify(['commerce-quote-credential-v1',owner,provider,token.accessToken,token.expiresAt,token.scope])).digest('hex')
}
export async function readQuoteCredentialEvidence(owner:string,provider:ConnectedProvider):Promise<CredentialEvidence|null>{
  if(!commerceEnabled(oauthProvider(provider)))return null
  // Existing owner/provider scoped encrypted vault read. No refresh or provider traffic.
  const token=await readStoredCommerceConnection(owner,oauthProvider(provider))
  if(!token||typeof token.accessToken!=='string'||!token.accessToken||
     !Number.isSafeInteger(token.expiresAt)||typeof token.scope!=='string')return null
  const version=quoteCredentialFingerprint(process.env.COMMERCE_QUOTE_GRANT_REVIEW_KEY,owner,provider,token)
  // No server key: no fingerprint, so no evidence and no grant (fail closed).
  if(!version)return null
  return {owner,provider,version,expiresAt:token.expiresAt,scope:token.scope,active:true}
}
// Not wired to any route or live adapter. A real purpose-grant store and reviewed
// dispatch fence are prerequisites. OAuth connection alone does not authorize a quote.
export function createVaultQuoteConsentResolver(readGrant:(owner:string,provider:ConnectedProvider)=>Promise<PurposeGrant|null>){
  return createQuoteConsentResolver({enabled:p=>commerceEnabled(oauthProvider(p)),readGrant,readCredential:readQuoteCredentialEvidence})
}
