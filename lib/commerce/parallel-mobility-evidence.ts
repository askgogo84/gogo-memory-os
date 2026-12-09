// Read-only candidate consistency boundary. This is NOT a provider adapter or a proof
// of authenticity. Only a reviewed server-side location/product mapping and authorized
// merchant readback may supply these objects. No network, booking, or credential use.
import {createHash} from 'node:crypto'
import type {Quote,Scope} from './parallel-quote-core'

type MobilityProvider='uber'|'ola'|'rapido'
export type VehicleClass='bike'|'auto'|'compact_cab'|'sedan'|'xl_cab'
export type MobilityRequest=Readonly<{
  owner:string; runId:string; pickupContextId:string; dropoffContextId:string;
  vehicleClass:VehicleClass; passengers:number; airConditioned:boolean;
  // Initial contract: immediate private point-to-point rides only.
  trip:'immediate_private_one_way';
}>
export type ReviewedRideMapping=Readonly<{
  owner:string; provider:MobilityProvider; pickupContextId:string; dropoffContextId:string;
  pickupProviderId:string; dropoffProviderId:string; providerProductId:string;
  vehicleClass:VehicleClass; seats:number; airConditioned:boolean; trip:MobilityRequest['trip'];
  evidenceId:string; expiresAt:number;
}>
export type RideReadback=Readonly<{
  owner:string; runId:string; provider:MobilityProvider; pickupProviderId:string;
  dropoffProviderId:string; providerProductId:string; passengers:number;
  trip:MobilityRequest['trip']; currency:'INR'; available:boolean;
  fareKind:'fixed'|'estimate'|'range'|'metered';
  allMandatoryFeesIncluded:boolean; payablePaise:number; pickupEtaMinutes:number|null;
  observedAt:number; expiresAt:number; evidenceId:string;
}>
const token=(x:unknown):x is string=>typeof x==='string'&&x.length>0&&x.length<=256&&x.trim()===x&&!/[\x00-\x1f\x7f]/.test(x)
const integer=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0
const maxAge=5*60_000
const classes:readonly VehicleClass[]=['bike','auto','compact_cab','sedan','xl_cab']
const reject=(reason:string):never=>{throw new Error(reason)}
const hash=(fields:unknown[])=>createHash('sha256').update(JSON.stringify(fields)).digest('hex')

export function mobilityScope(request:MobilityRequest):Scope {
  if(!token(request.owner)||!token(request.runId)||!token(request.pickupContextId)||
     !token(request.dropoffContextId)||request.pickupContextId===request.dropoffContextId||
     !classes.includes(request.vehicleClass)||!integer(request.passengers)||request.passengers<1||
     request.passengers>6||(request.vehicleClass==='bike'&&request.passengers!==1)||
     typeof request.airConditioned!=='boolean'||
     (['bike','auto'].includes(request.vehicleClass)&&request.airConditioned)||
     request.trip!=='immediate_private_one_way')return reject('invalid_mobility_request')
  return Object.freeze({owner:request.owner,runId:request.runId,service:'mobility',
    equivalenceKey:hash(['mobility-v1',request.owner,request.pickupContextId,request.dropoffContextId,
      request.vehicleClass,request.passengers,request.airConditioned,request.trip])})
}

// Reject fare estimates/ranges/metered rides rather than treating them as fixed totals.
// All fees, including mandatory tolls and airport charges where applicable, must be
// covered by merchant evidence. Future estimated-fare display needs a separate contract.
export function mobilityFareCandidate(input:{
  request:MobilityRequest; mapping:ReviewedRideMapping; ride:RideReadback; now?:number;
}):Omit<Quote,'mode'> {
  const {request,mapping,ride}=input
  const scope=mobilityScope(request), now=input.now??Date.now()
  if(!integer(now)||!['uber','ola','rapido'].includes(mapping.provider)||
     mapping.owner!==scope.owner||mapping.pickupContextId!==request.pickupContextId||
     mapping.dropoffContextId!==request.dropoffContextId||!token(mapping.pickupProviderId)||
     !token(mapping.dropoffProviderId)||mapping.pickupProviderId===mapping.dropoffProviderId||
     !token(mapping.providerProductId)||mapping.vehicleClass!==request.vehicleClass||
     !integer(mapping.seats)||mapping.seats<request.passengers||mapping.seats>6||
     mapping.airConditioned!==request.airConditioned||mapping.trip!==request.trip||
     !token(mapping.evidenceId)||!integer(mapping.expiresAt)||mapping.expiresAt<=now)
    return reject('unverified_ride_mapping')
  if(ride.owner!==scope.owner||ride.runId!==scope.runId||ride.provider!==mapping.provider||
     ride.pickupProviderId!==mapping.pickupProviderId||ride.dropoffProviderId!==mapping.dropoffProviderId||
     ride.providerProductId!==mapping.providerProductId||ride.passengers!==request.passengers||
     ride.trip!==request.trip||ride.currency!=='INR'||!token(ride.evidenceId)||
     !integer(ride.observedAt)||ride.observedAt>now||!integer(ride.expiresAt)||
     ride.expiresAt<=ride.observedAt||typeof ride.available!=='boolean')
    return reject('unverified_ride_readback')
  if(!ride.available)return reject('ride_unavailable')
  if(ride.fareKind!=='fixed'||ride.allMandatoryFeesIncluded!==true||!integer(ride.payablePaise)||
     !(ride.pickupEtaMinutes===null||integer(ride.pickupEtaMinutes)))
    return reject('noncomparable_ride_fare')
  const expiresAt=Math.min(mapping.expiresAt,ride.expiresAt,ride.observedAt+maxAge)
  if(expiresAt<=now)return reject('stale_ride_candidate')
  const evidenceId=hash([scope.owner,scope.runId,scope.equivalenceKey,mapping.provider,
    mapping.evidenceId,ride.evidenceId,mapping.pickupProviderId,mapping.dropoffProviderId,
    mapping.providerProductId,ride.observedAt,expiresAt,ride.payablePaise,ride.pickupEtaMinutes])
  // Correlation hash only; no route IDs, coordinates, raw provider payload, or live/fixture mode.
  return Object.freeze({...scope,provider:mapping.provider,evidenceId,currency:'INR',
    observedAt:ride.observedAt,expiresAt,available:true,totalIncludesAllMandatoryFees:true,
    payablePaise:ride.payablePaise,etaMinutes:ride.pickupEtaMinutes})
}
