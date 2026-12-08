import {supabaseAdmin} from '@/lib/supabase-admin'
import {sendWhatsAppAuthOtp} from '@/lib/whatsapp'
import {boundedHookBody,normalizeHookSecret,verifyHook,parseDelivery,phoneDigest} from '@/lib/askdivine/auth-hook'
export const runtime='nodejs'
export const dynamic='force-dynamic'
export const maxDuration=15
function error(status:number,message:string){return Response.json({error:{http_code:status,message}},{status,headers:{'Cache-Control':'no-store'}})}
export async function POST(req:Request){
 // This is not a browser login endpoint. Only the dedicated Supabase Auth hook can invoke it.
 // The explicit template flag asserts operator review of the approved AskGogo template for this use.
 const secret=normalizeHookSecret(process.env.ASKDIVINE_AUTH_HOOK_SECRET||'')
 if(process.env.ASKDIVINE_AUTH_HOOK_ENABLED!=='true'||process.env.ASKDIVINE_AUTH_TEMPLATE_REUSE_APPROVED!=='true'||!secret)return error(503,'Verification delivery unavailable')
 if(!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type')||''))return error(415,'Unsupported media')
 const id=req.headers.get('webhook-id')||'',ts=req.headers.get('webhook-timestamp')||'',sig=req.headers.get('webhook-signature')||''
 const raw=await boundedHookBody(req)
 if(raw===null)return error(400,'Invalid request')
 if(!verifyHook(raw,id,ts,sig,secret))return error(401,'Unauthorized')
 const delivery=parseDelivery(raw)
 if(!delivery)return error(400,'Invalid verification request')
 // Atomically reserve before provider call. Unknown or blocked AskGogo accounts are not auto-created.
 // Supabase Auth, not this endpoint, owns OTP issuance, verification and session creation.
 try{
  const {data,error:dbError}=await supabaseAdmin.rpc('askdivine_reserve_otp_delivery_v1',{p_event:id,p_phone_digest:phoneDigest(secret,delivery.phone)})
  if(dbError)return error(503,'Verification delivery unavailable')
  if(data!==true)return error(429,'Verification rate limit reached')
 }catch{return error(503,'Verification delivery unavailable')}
 try{
  await sendWhatsAppAuthOtp(delivery.phone,delivery.otp)
  return Response.json({}, {headers:{'Cache-Control':'no-store'}})
 }catch{return error(503,'Verification delivery unavailable')}
}
