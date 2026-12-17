import { parseTwilioSignatureParams, evaluateTwilioSignature } from '@/lib/security/webhook-signature'
import { relayPilot } from '@/lib/security/askdivine-pilot'

export async function POST(req: Request) {
  if (new URL(req.url).search || !req.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded') ||
      Number(req.headers.get('content-length')) > 32768) return new Response(null,{status:400})
  const p = parseTwilioSignatureParams(await req.formData())
  if (!p) return new Response(null,{status:400})
  const verdict = evaluateTwilioSignature({
    signature:req.headers.get('x-twilio-signature'), params:p, authToken:process.env.TWILIO_AUTH_TOKEN,
    candidateUrls:['https://app.askgogo.in/api/webhooks/askdivine-status']
  })
  if (verdict.outcome !== 'valid') return new Response(null,{status:403})
  const result = await relayPilot(p,'status',true)
  return new Response(null,{status:result==='failed'?503:204})
}
