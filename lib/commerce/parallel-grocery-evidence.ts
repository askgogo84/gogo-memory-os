// Internal candidate boundary only. No provider client, network, credentials or adapter registration.
// Mapping and fee evidence MUST come from reviewed server-side sources, not chat/client input.
// This checks consistency, not authenticity of an arbitrary object; never mark a candidate live here.
import {createHash} from 'node:crypto'
import {verifiedCartMatches, type CommerceQuote} from './evidence'
import type {Quote, Scope} from './parallel-quote-core'

type GroceryProvider = 'instamart' | 'zepto'
type Line = Readonly<{canonicalSku:string; quantity:number}>
type Request = Readonly<{owner:string; runId:string; deliveryContextId:string; lines:readonly Line[]}>
export type ReviewedMapping = Readonly<{
  owner:string; provider:GroceryProvider; deliveryContextId:string; addressId:string;
  evidenceId:string; expiresAt:number;
  items:readonly {canonicalSku:string; id:string; variantKey:string}[];
}>
export type FeeEvidence = Readonly<{
  owner:string; runId:string; provider:GroceryProvider; cartId:string; addressId:string;
  observedAt:number; payablePaise:number; allMandatoryFeesIncluded:true; evidenceId:string; expiresAt:number;
}>
const token=(x:unknown):x is string=>typeof x==='string'&&x.length>0&&x.length<=256&&x.trim()===x&&!/[\x00-\x1f\x7f]/.test(x)
const integer=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0
const maxAge=5*60_000
const reject=(reason:string):never=>{throw new Error(reason)}
// A canonical SKU identifies the exact brand, pack size, variant and unit, NOT a search term.
export function groceryScope(request:Request):Scope {
  if(!token(request.owner)||!token(request.runId)||!token(request.deliveryContextId)||
     !Array.isArray(request.lines)||request.lines.length<1||request.lines.length>50||
     request.lines.some(x=>!x||!token(x.canonicalSku)||!integer(x.quantity)||x.quantity<1||x.quantity>100)||
     new Set(request.lines.map(x=>x.canonicalSku)).size!==request.lines.length)
    return reject('invalid_canonical_basket')
  const lines=request.lines.map(x=>[x.canonicalSku,x.quantity] as const).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0)
  const equivalenceKey=createHash('sha256').update(JSON.stringify(['grocery-v1',request.owner,request.deliveryContextId,lines])).digest('hex')
  return Object.freeze({owner:request.owner,runId:request.runId,service:'grocery',equivalenceKey})
}

// Reuse existing provider-cart validation, but require separate evidence of cross-provider
// equivalence and ALL mandatory fees (payableIncludesDelivery alone is insufficient).
export function groceryCartCandidate(input:{
  request:Request; mapping:ReviewedMapping; cart:CommerceQuote; fees:FeeEvidence; now?:number;
}):Omit<Quote,'mode'> {
  const {request,mapping,cart,fees}=input
  const scope=groceryScope(request), now=input.now??Date.now()
  if(!integer(now)||!['instamart','zepto'].includes(mapping.provider)||
     mapping.owner!==request.owner||mapping.deliveryContextId!==request.deliveryContextId||
     !token(mapping.addressId)||!token(mapping.evidenceId)||!integer(mapping.expiresAt)||mapping.expiresAt<=now||
     !Array.isArray(mapping.items)||mapping.items.length!==request.lines.length||
     mapping.items.some(x=>!x||!token(x.canonicalSku)||!token(x.id)||!token(x.variantKey))||
     new Set(mapping.items.map(x=>x.canonicalSku)).size!==mapping.items.length||
     new Set(mapping.items.map(x=>JSON.stringify([x.id,x.variantKey]))).size!==mapping.items.length)
    return reject('unverified_grocery_mapping')
  const bySku=new Map(mapping.items.map(x=>[x.canonicalSku,x]))
  const expected=request.lines.map(line=>{
    const mapped=bySku.get(line.canonicalSku)
    if(!mapped)return reject('unmapped_canonical_sku')
    return {id:mapped.id,variantKey:mapped.variantKey,quantity:line.quantity}
  })
  const provider=mapping.provider==='instamart'?'swiggy':'zepto'
  if(cart.provider!==provider||cart.addressId!==mapping.addressId||!token(cart.cartId)||
     !integer(cart.observedAt)||!Array.isArray(cart.items)||
     cart.items.some(x=>!x||!token(x.id)||!token(x.variantKey))||
     !verifiedCartMatches(cart,{owner:scope.owner,runId:scope.runId,basketKey:scope.equivalenceKey,
       deliveryContextId:request.deliveryContextId,service:'grocery'},expected,now))
    return reject('unverified_grocery_cart')
  if(fees.owner!==scope.owner||fees.runId!==scope.runId||fees.provider!==mapping.provider||
     fees.cartId!==cart.cartId||fees.addressId!==cart.addressId||fees.observedAt!==cart.observedAt||
     !integer(fees.payablePaise)||fees.payablePaise!==cart.payablePaise||
     fees.allMandatoryFeesIncluded!==true||!token(fees.evidenceId)||
     !integer(fees.expiresAt)||fees.expiresAt<=now)
    return reject('unverified_mandatory_fees')
  const expiresAt=Math.min(mapping.expiresAt,fees.expiresAt,cart.observedAt+maxAge)
  if(expiresAt<=now)return reject('stale_grocery_candidate')
  // No raw cart/address IDs or URLs are returned. Hash is a correlation ID, not a signature.
  const evidenceId=createHash('sha256').update(JSON.stringify([
    scope.owner,scope.runId,scope.equivalenceKey,mapping.provider,mapping.evidenceId,fees.evidenceId,
    cart.cartId,cart.addressId,cart.observedAt,fees.payablePaise,expiresAt
  ])).digest('hex')
  return Object.freeze({...scope,provider:mapping.provider,evidenceId,currency:'INR',
    observedAt:cart.observedAt,expiresAt,available:true,totalIncludesAllMandatoryFees:true,
    payablePaise:fees.payablePaise,etaMinutes:null})
}
