import {createHmac,timingSafeEqual} from 'node:crypto'

export const MAX_HOOK_BYTES=16384
export const MAX_CLOCK_SKEW_SECONDS=120
export const DELIVERY_PATH='/api/integrations/askdivine/auth-hook'
export type OtpDelivery={phone:string;otp:string}

export function normalizeHookSecret(value:string):Buffer|null{
 const s=value.trim().replace(/^v1,/,'').replace(/^whsec_/,'')
 if(!/^[A-Za-z0-9+/]+={0,2}$/.test(s))return null
 const b=Buffer.from(s,'base64')
 return b.length>=24&&b.toString('base64').replace(/=+$/,'')===s.replace(/=+$/,'')?b:null
}
export function validHookId(id:string){return /^[A-Za-z0-9_-]{1,128}$/.test(id)}
export function verifyHook(raw:string,id:string,ts:string,signature:string,secret:Buffer,now=Date.now()){
 if(secret.length<24||!validHookId(id)||!/^\d{10}$/.test(ts)||Math.abs(now/1000-Number(ts))>MAX_CLOCK_SKEW_SECONDS||Buffer.byteLength(raw)>MAX_HOOK_BYTES||signature.length>1024)return false
 const expected=createHmac('sha256',secret).update(id+'.'+ts+'.'+raw).digest()
 return signature.split(/\s+/).some(part=>{
  if(!/^v1,[A-Za-z0-9+/]+={0,2}$/.test(part))return false
  const actual=Buffer.from(part.slice(3),'base64')
  return actual.length===expected.length&&timingSafeEqual(actual,expected)
 })
}
export function parseDelivery(raw:string):OtpDelivery|null{
 try{
  const p=JSON.parse(raw)
  if(!p||typeof p!=='object'||typeof p.user?.phone!=='string'||typeof p.sms?.otp!=='string'||!/^\d{6}$/.test(p.sms.otp)||p.user?.is_anonymous===true)return null
  const phone=p.user.phone.startsWith('+')?p.user.phone:'+'+p.user.phone
  if(!/^\+[1-9]\d{7,14}$/.test(phone))return null
  return {phone,otp:p.sms.otp}
 }catch{return null}
}
export function phoneDigest(secret:Buffer,phone:string){return createHmac('sha256',secret).update('askdivine-otp-phone:'+phone).digest('hex')}
export async function boundedHookBody(req:Request){
 const len=req.headers.get('content-length');if(len!==null&&(!/^\d+$/.test(len)||Number(len)>MAX_HOOK_BYTES))return null
 if(!req.body)return null
 const reader=req.body.getReader();let size=0;const chunks:Uint8Array[]=[]
 try{while(true){const r=await reader.read();if(r.done)break;size+=r.value.byteLength;if(size>MAX_HOOK_BYTES){await reader.cancel();return null}chunks.push(r.value)}
 return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))
 }catch{return null}finally{reader.releaseLock()}
}
