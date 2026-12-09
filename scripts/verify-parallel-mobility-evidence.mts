import assert from 'node:assert/strict'
import {mobilityScope,mobilityFareCandidate,type MobilityRequest,type ReviewedRideMapping,type RideReadback} from '../lib/commerce/parallel-mobility-evidence'
import {compareQuotes,type Adapter} from '../lib/commerce/parallel-quote-core'

// Synthetic normalized readback fixtures, NOT provider API schemas or live fares.
const now=1_800_000_000_000
const request:MobilityRequest={owner:'owner-a',runId:'run-a',pickupContextId:'pickup-a',
  dropoffContextId:'airport-a',vehicleClass:'compact_cab',passengers:2,airConditioned:true,
  trip:'immediate_private_one_way'}
const scope=mobilityScope(request)
for(const changed of [
  {...request,owner:'other'},{...request,pickupContextId:'another-pickup'},
  {...request,dropoffContextId:'another-terminal'},{...request,vehicleClass:'sedan' as const},
  {...request,passengers:3},{...request,airConditioned:false},
  {...request,pickupContextId:request.dropoffContextId,dropoffContextId:request.pickupContextId},
]) assert.notEqual(mobilityScope(changed).equivalenceKey,scope.equivalenceKey)
assert.equal(mobilityScope({...request,runId:'another-run'}).equivalenceKey,scope.equivalenceKey)
for(const changed of [
  {...request,pickupContextId:request.dropoffContextId},{...request,passengers:0},
  {...request,vehicleClass:'bike' as const,airConditioned:false},
  {...request,vehicleClass:'auto' as const},{...request,passengers:7},
]) assert.throws(()=>mobilityScope(changed),/invalid_mobility_request/)

const mapping:ReviewedRideMapping={owner:request.owner,provider:'uber',
  pickupContextId:request.pickupContextId,dropoffContextId:request.dropoffContextId,
  pickupProviderId:'uber-pickup',dropoffProviderId:'uber-terminal',providerProductId:'uber-compact-fixture',
  vehicleClass:request.vehicleClass,seats:4,airConditioned:true,trip:request.trip,
  evidenceId:'uber-mapping-fixture',expiresAt:now+500}
const ride:RideReadback={owner:request.owner,runId:request.runId,provider:mapping.provider,
  pickupProviderId:mapping.pickupProviderId,dropoffProviderId:mapping.dropoffProviderId,
  providerProductId:mapping.providerProductId,passengers:2,trip:request.trip,currency:'INR',
  available:true,fareKind:'fixed',allMandatoryFeesIncluded:true,payablePaise:84900,
  pickupEtaMinutes:5,observedAt:now-20,expiresAt:now+1000,evidenceId:'uber-ride-fixture'}
const base={request,mapping,ride,now}
const candidate=mobilityFareCandidate(base)
assert.equal(candidate.payablePaise,84900);assert.equal(candidate.expiresAt,now+500)
assert.equal(candidate.equivalenceKey,scope.equivalenceKey)
for(const field of ['mode','pickupProviderId','dropoffProviderId','providerProductId','fareKind'])
  assert.equal(field in candidate,false)
for(const changed of [
  {...mapping,owner:'other'},{...mapping,pickupContextId:'other'},
  {...mapping,dropoffContextId:'wrong-airport-terminal'},
  {...mapping,vehicleClass:'sedan' as const},{...mapping,seats:1},
  {...mapping,airConditioned:false},{...mapping,expiresAt:now},
  {...mapping,pickupProviderId:mapping.dropoffProviderId},
]) assert.throws(()=>mobilityFareCandidate({...base,mapping:changed}),/unverified_ride_mapping/)
for(const changed of [
  {...ride,owner:'other'},{...ride,runId:'other'},{...ride,provider:'ola' as const},
  {...ride,pickupProviderId:ride.dropoffProviderId,dropoffProviderId:ride.pickupProviderId},
  {...ride,dropoffProviderId:'wrong-terminal'},{...ride,providerProductId:'wrong-class'},
  {...ride,passengers:3},{...ride,observedAt:now+1},{...ride,expiresAt:ride.observedAt},
]) assert.throws(()=>mobilityFareCandidate({...base,ride:changed}),/unverified_ride_readback/)
for(const changed of [
  {...ride,fareKind:'estimate' as const},{...ride,fareKind:'range' as const},
  {...ride,fareKind:'metered' as const},{...ride,allMandatoryFeesIncluded:false},
  {...ride,payablePaise:1.5},{...ride,payablePaise:-1},{...ride,pickupEtaMinutes:-1},
]) assert.throws(()=>mobilityFareCandidate({...base,ride:changed}),/noncomparable_ride_fare/)
assert.throws(()=>mobilityFareCandidate({...base,ride:{...ride,available:false}}),/ride_unavailable/)
assert.throws(()=>mobilityFareCandidate({...base,ride:{...ride,expiresAt:now}}),/stale_ride_candidate/)
assert.throws(()=>mobilityFareCandidate({...base,ride:{...ride,observedAt:now-300000}}),/stale_ride_candidate/)

const omap:ReviewedRideMapping={...mapping,provider:'ola',pickupProviderId:'ola-pickup',
  dropoffProviderId:'ola-terminal',providerProductId:'ola-compact-fixture',evidenceId:'ola-mapping-fixture'}
const oride:RideReadback={...ride,provider:'ola',pickupProviderId:omap.pickupProviderId,
  dropoffProviderId:omap.dropoffProviderId,providerProductId:omap.providerProductId,
  evidenceId:'ola-fare-fixture',payablePaise:97500,pickupEtaMinutes:4}
const ocandidate=mobilityFareCandidate({request,mapping:omap,ride:oride,now})
assert.equal(candidate.equivalenceKey,ocandidate.equivalenceKey)
const adapters:Adapter[]=[candidate,ocandidate].map(c=>({provider:c.provider,mode:'fixture',
  authorizedContract:false,read:async()=>({...c,mode:'fixture'})}))
const result=await compareQuotes({scope,providers:['uber','ola','rapido'],adapters,mode:'fixture',
  now:()=>now,consent:async(owner,provider,service)=>({owner,provider,service,grantId:'fixture',
    purpose:'quote_read',active:true,expiresAt:now+1000})})
assert.equal(result.coverage,'partial')
assert.equal(result.lowestAmongQuoted?.provider,'uber')
assert.equal(result.results[2].status,'unconfigured')
console.log('Canonical mobility evidence fixtures passed (no live merchant traffic)')
