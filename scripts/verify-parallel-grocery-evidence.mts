import assert from 'node:assert/strict'
import {groceryScope,groceryCartCandidate,type ReviewedMapping,type FeeEvidence} from '../lib/commerce/parallel-grocery-evidence'
import {compareQuotes,type Adapter,type Provider} from '../lib/commerce/parallel-quote-core'
import type {CommerceQuote} from '../lib/commerce/evidence'

// Entirely synthetic fixtures; no provider traffic or merchant authorization implied.
const now=1_800_000_000_000
const request={owner:'owner-a',runId:'run-a',deliveryContextId:'address-context-a',lines:[
  {canonicalSku:'brand-a-milk-500ml',quantity:2},{canonicalSku:'brand-b-rice-1kg',quantity:1},
]}
const scope=groceryScope(request)
assert.equal(groceryScope({...request,lines:[...request.lines].reverse()}).equivalenceKey,scope.equivalenceKey)
assert.notEqual(groceryScope({...request,deliveryContextId:'other'}).equivalenceKey,scope.equivalenceKey)
assert.notEqual(groceryScope({...request,owner:'other'}).equivalenceKey,scope.equivalenceKey)
assert.notEqual(groceryScope({...request,lines:[{...request.lines[0],quantity:1},request.lines[1]]}).equivalenceKey,scope.equivalenceKey)
assert.throws(()=>groceryScope({...request,lines:[request.lines[0],request.lines[0]]}),/invalid_canonical_basket/)
assert.throws(()=>groceryScope({...request,lines:[{canonicalSku:'x',quantity:0}]}),/invalid_canonical_basket/)
const mapping:ReviewedMapping={owner:request.owner,provider:'instamart',deliveryContextId:request.deliveryContextId,
  addressId:'im-address',evidenceId:'mapping-fixture-im',expiresAt:now+1000,items:[
    {canonicalSku:request.lines[0].canonicalSku,id:'im-1',variantKey:'im-v1'},
    {canonicalSku:request.lines[1].canonicalSku,id:'im-2',variantKey:'im-v2'},
  ]}
const cart:CommerceQuote={owner:request.owner,runId:request.runId,service:'grocery',provider:'swiggy',
  addressId:mapping.addressId,deliveryContextId:request.deliveryContextId,basketKey:scope.equivalenceKey,
  observedAt:now-20,currency:'INR',evidence:'provider_cart',available:true,itemPaise:null,deliveryPaise:null,
  otherFeesPaise:null,discountPaise:null,payablePaise:34000,payableIncludesDelivery:true,
  items:[{id:'im-2',variantKey:'im-v2',quantity:1},{id:'im-1',variantKey:'im-v1',quantity:2}],
  cartId:'im-cart',providerUrl:'https://example.invalid/private'}
const fees:FeeEvidence={owner:request.owner,runId:request.runId,provider:'instamart',cartId:cart.cartId,
  addressId:cart.addressId,observedAt:cart.observedAt,payablePaise:34000,allMandatoryFeesIncluded:true,
  evidenceId:'fee-fixture-im',expiresAt:now+500}
const base={request,mapping,cart,fees,now}
const candidate=groceryCartCandidate(base)
assert.equal(candidate.provider,'instamart');assert.equal(candidate.payablePaise,34000)
assert.equal(candidate.expiresAt,now+500)
assert.equal('mode' in candidate,false);assert.equal('cartId' in candidate,false);assert.equal('addressId' in candidate,false)
assert.equal('providerUrl' in candidate,false)
for(const changed of [
  {...mapping,owner:'other'},{...mapping,deliveryContextId:'other'},{...mapping,expiresAt:now},
  {...mapping,items:[mapping.items[0],{...mapping.items[1],id:mapping.items[0].id,variantKey:mapping.items[0].variantKey}]},
])assert.throws(()=>groceryCartCandidate({...base,mapping:changed}),/unverified_grocery_mapping/)
assert.throws(()=>groceryCartCandidate({...base,mapping:{...mapping,items:[mapping.items[0],{...mapping.items[1],canonicalSku:'unknown'}]}}),/unmapped_canonical_sku/)
for(const changed of [
  {...cart,owner:'other'},{...cart,runId:'other'},{...cart,addressId:'other'},{...cart,basketKey:'echo-other'},
  {...cart,provider:'zepto' as const},{...cart,payableIncludesDelivery:false},
  {...cart,items:[{...cart.items[0],quantity:2},cart.items[1]]},
  {...cart,items:[{...cart.items[0],variantKey:'substitution'},cart.items[1]]},
  {...cart,items:[...cart.items,{id:'extra',variantKey:'extra',quantity:1}]},
])assert.throws(()=>groceryCartCandidate({...base,cart:changed}),/unverified_grocery_cart/)
for(const changed of [
  {...fees,owner:'other'},{...fees,runId:'other'},{...fees,cartId:'other'},{...fees,addressId:'other'},
  {...fees,observedAt:now-21},{...fees,payablePaise:1},{...fees,expiresAt:now},
])assert.throws(()=>groceryCartCandidate({...base,fees:changed}),/unverified_mandatory_fees/)
assert.throws(()=>groceryCartCandidate({...base,fees:{...fees,allMandatoryFeesIncluded:false as unknown as true}}),/unverified_mandatory_fees/)
assert.throws(()=>groceryCartCandidate({...base,cart:{...cart,observedAt:now-300000},fees:{...fees,observedAt:now-300000}}),/stale_grocery_candidate/)
const zmap:ReviewedMapping={...mapping,provider:'zepto',addressId:'z-address',evidenceId:'mapping-fixture-z',
  items:mapping.items.map(x=>({...x,id:'z-'+x.id,variantKey:'z-'+x.variantKey}))}
const zcart:CommerceQuote={...cart,provider:'zepto',addressId:zmap.addressId,cartId:'z-cart',payablePaise:32000,
  items:cart.items.map(x=>({...x,id:'z-'+x.id,variantKey:'z-'+x.variantKey}))}
const zfees:FeeEvidence={...fees,provider:'zepto',addressId:zcart.addressId,cartId:zcart.cartId,payablePaise:32000,evidenceId:'fee-fixture-z'}
const zcandidate=groceryCartCandidate({request,mapping:zmap,cart:zcart,fees:zfees,now})
assert.equal(zcandidate.equivalenceKey,candidate.equivalenceKey)
const adapters:Adapter[]=[candidate,zcandidate].map(c=>({provider:c.provider,mode:'fixture',authorizedContract:false,
  read:async()=>({...c,mode:'fixture'})}))
const compare=await compareQuotes({scope,providers:['instamart','zepto','blinkit'],mode:'fixture',adapters,
  now:()=>now,consent:async(owner,provider:Provider,service)=>({owner,provider,service,grantId:'fixture-grant',
    expiresAt:now+1000,purpose:'quote_read',active:true})})
assert.equal(compare.coverage,'partial');assert.equal(compare.lowestAmongQuoted?.provider,'zepto')
assert.equal(compare.results[2].status,'unconfigured')
console.log('Canonical grocery evidence fixtures passed (no live merchant traffic)')
