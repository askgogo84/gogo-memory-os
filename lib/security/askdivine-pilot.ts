import { createPrivateKey, sign } from 'node:crypto'

const endpoint = 'https://mkgfffrrrhckgovyyjxj.supabase.co/functions/v1/askdivine-stop'
const statuses = new Set(['read','delivered','failed','undelivered'])
const keywords = new Set(['STOP ASKDIVINE','STOP','STOPALL','UNSUBSCRIBE','QUIT','END','CANCEL','बंद','रोकें','ನಿಲ್ಲಿಸಿ'])

// Caller must verify the provider signature over the original, unambiguous form first.
export async function relayPilot(p: Record<string,string>, kind: 'stop'|'status', verified: boolean) {
  if (!verified || !process.env.ASKDIVINE_PILOT_RELAY) return 'ignore'
  const inbound = kind === 'stop'
  const body = (p.Body || '').trim().toUpperCase()
  if (inbound ? !(keywords.has(body) || p.OptOutType === 'STOP') : !statuses.has(p.MessageStatus)) return 'ignore'
  const sid = p.MessageSid || p.SmsMessageSid
  const sender = (process.env.TWILIO_WHATSAPP_NUMBER || '').trim().replace(/^whatsapp:/,'')
  if (!/^(SM|MM)[a-f0-9]{32}$/i.test(sid || '') || !p.AccountSid || p.AccountSid !== process.env.TWILIO_ACCOUNT_SID ||
      !sender || (inbound ? p.To : p.From) !== 'whatsapp:'+sender) return 'ignore'
  try {
    const {key,pilot} = JSON.parse(process.env.ASKDIVINE_PILOT_RELAY)
    if (!/^\+[1-9]\d{7,14}$/.test(pilot) || (inbound ? p.From : p.To) !== 'whatsapp:'+pilot) return 'ignore'
    const event = JSON.stringify({purpose:'askdivine-pilot-v1',time:Date.now(),sid,status:inbound?'stop':p.MessageStatus})
    const privateKey = createPrivateKey({key:Buffer.from(key,'base64'),format:'der',type:'pkcs8'})
    const signature = sign(null, Buffer.from(event), privateKey).toString('base64')
    for (let i=0;i<2;i++) {
      const r = await fetch(endpoint,{method:'POST',body:event,redirect:'error',signal:AbortSignal.timeout(2600),
        headers:{'Content-Type':'application/json','X-Pilot-Signature':signature}}).catch(()=>null)
      if (r) { await r.body?.cancel(); if (r.ok) return 'ok' }
    }
  } catch { /* Never include message or key material in logs. */ }
  console.error('ASKDIVINE_PILOT_RELAY_FAILED',kind)
  return 'failed'
}
