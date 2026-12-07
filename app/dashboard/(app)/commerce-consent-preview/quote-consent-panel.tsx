'use client'
import {useState} from 'react'

type Provider='zepto'|'instamart'
type Review={provider:Provider;purpose:'quote_read';text:string;expiresAt:number;confirmBy:number;reviewToken:string}
const labels:Record<Provider,string>={zepto:'Zepto',instamart:'Instamart'}
export default function QuoteConsentPanel(){
  const [provider,setProvider]=useState<Provider>('zepto')
  const [review,setReview]=useState<Review|null>(null)
  const [ack,setAck]=useState(false)
  const [busy,setBusy]=useState(false)
  const [message,setMessage]=useState('')
  async function request(action:'prepare'|'confirm'|'revoke'){
    if(busy)return
    if(action==='confirm'&&(!review||!ack||review.provider!==provider))return
    setBusy(true);setMessage('')
    const token=review?.reviewToken
    setReview(null);setAck(false)
    try{
      const response=await fetch('/api/commerce/quote-grant-preview',{method:'POST',credentials:'same-origin',
        cache:'no-store',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(action==='confirm'?{action,provider,reviewToken:token,acknowledge:true}:{action,provider})})
      const data=await response.json()
      if(!response.ok){
        setMessage(data.error==='connection_required'?'A compatible connected staging account is required.':
          'Request was not confirmed. Prepare a fresh review; do not assume permission changed.')
        return
      }
      if(action==='prepare'){
        if(data.provider!==provider||data.purpose!=='quote_read'||typeof data.text!=='string'||
          typeof data.reviewToken!=='string'||!Number.isSafeInteger(data.expiresAt)||!Number.isSafeInteger(data.confirmBy))
          throw new Error('invalid_review_response')
        setReview(data as Review)
      }else if(action==='confirm'&&data.status==='granted'&&data.provider===provider){
        setMessage('Quote-read permission granted until '+new Date(data.expiresAt).toLocaleString()+'. No live comparison is enabled.')
      }else if(action==='revoke'&&data.status==='revoked'&&data.provider===provider){
        setMessage('Quote-read permission revoked.')
      }else throw new Error('invalid_review_response')
    }catch{setMessage('Request outcome unavailable. Do not assume permission changed. You may revoke permission explicitly.')}
    finally{setBusy(false)}
  }
  return <div className="space-y-4 rounded-xl border p-4">
    <label className="block">Connected staging provider
      <select className="ml-2 rounded border p-2" disabled={busy} value={provider} onChange={e=>{
        setProvider(e.target.value as Provider);setReview(null);setAck(false);setMessage('')
      }}><option value="zepto">{labels.zepto}</option><option value="instamart">{labels.instamart}</option></select>
    </label>
    <div className="flex flex-wrap gap-2">
      <button type="button" disabled={busy} onClick={()=>request('prepare')} className="rounded border px-4 py-2">Review quote permission</button>
      <button type="button" disabled={busy} onClick={()=>request('revoke')} className="rounded border px-4 py-2">Revoke quote permission</button>
    </div>
    {review&&<div className="space-y-3 rounded border p-3">
      <p className="font-medium">{labels[review.provider]} — {review.text}</p>
      <p>Permission expires: {new Date(review.expiresAt).toLocaleString()}. Confirm before {new Date(review.confirmBy).toLocaleString()}.</p>
      <label className="flex items-start gap-2"><input type="checkbox" checked={ack} disabled={busy} onChange={e=>setAck(e.target.checked)}/>I agree to this quote-read permission only.</label>
      <button type="button" className="rounded border px-4 py-2" disabled={busy||!ack} onClick={()=>request('confirm')}>Confirm quote-read permission</button>
      <button type="button" className="ml-2 underline" disabled={busy} onClick={()=>{setReview(null);setAck(false)}}>Cancel</button>
    </div>}
    <p role="status" className="text-sm">{busy?'Checking staging consent…':message}</p>
  </div>
}
