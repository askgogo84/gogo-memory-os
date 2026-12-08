'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'

type Kind='food'|'grocery'|'tickets'|'hotels'
type Limits={perPaymentPaise:number;perDayPaise:number;perMonthPaise:number;allowed:Record<Kind,boolean>}
const KINDS:[Kind,string][]=[['food','Food orders'],['grocery','Groceries'],['tickets','Event tickets'],['hotels','Hotels']]
const ROWS:[keyof Omit<Limits,'allowed'>,string,string,number][]=[
  ['perPaymentPaise','Per payment','Most for one payment',25000],
  ['perDayPaise','Per day','All payments in one day',50000],
  ['perMonthPaise','Per month','Resets on the 1st',100000],
]
const rupees=(paise:number)=>'₹'+Math.round(paise/100).toLocaleString('en-IN')

export function PaymentLimitsForm({initial,saved,spentMonthPaise}:{initial:Limits;saved:boolean;spentMonthPaise:number|null}){
  const router=useRouter()
  const [limits,setLimits]=useState<Limits>(initial)
  const [busy,setBusy]=useState(false)
  const [note,setNote]=useState<{ok:boolean;text:string}|null>(null)
  const bump=(key:keyof Omit<Limits,'allowed'>,by:number)=>{setNote(null);setLimits(l=>({...l,[key]:Math.min(200000000,Math.max(10000,l[key]+by))}))}
  const type=(key:keyof Omit<Limits,'allowed'>,value:string)=>{const n=Math.round(Number(value.replace(/[^\d]/g,'')||0));setNote(null);setLimits(l=>({...l,[key]:n*100}))}
  const flip=(kind:Kind)=>{setNote(null);setLimits(l=>({...l,allowed:{...l.allowed,[kind]:!l.allowed[kind]}}))}
  async function save(){
    if(busy)return
    setBusy(true);setNote(null)
    try{
      const res=await fetch('/api/dashboard/vault/payment-limits',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(limits)})
      const data=await res.json().catch(()=>({}))
      if(!res.ok||!data?.ok)setNote({ok:false,text:String(data?.error||'Could not save your limits. Nothing changed.')})
      else{setNote({ok:true,text:'Saved. These limits apply from your next payment.'});router.refresh()}
    }catch{setNote({ok:false,text:'Could not reach AskGogo. Nothing changed.'})}
    finally{setBusy(false)}
  }
  const pct=spentMonthPaise===null?0:Math.min(100,Math.round(spentMonthPaise/Math.max(1,limits.perMonthPaise)*100))
  return <div className="flex flex-col gap-5">
    <section className="rounded-[20px] border border-gogo-ink/10 bg-gogo-surface/78 p-5">
      <h2 className="text-[13px] font-bold uppercase tracking-[.12em] text-gogo-ink-3">Spending limits</h2>
      <div className="mt-4 flex flex-col gap-4">
        {ROWS.map(([key,label,help,step])=><div key={key} className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <label htmlFor={'limit-'+key} className="block text-[16px] font-semibold text-gogo-ink">{label}</label>
            <p className="text-[14px] text-gogo-ink-3">{help}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" aria-label={'Lower '+label.toLowerCase()} onClick={()=>bump(key,-step)} className="h-11 w-11 rounded-full border border-gogo-ink/15 bg-white text-[20px] text-gogo-ink">−</button>
            <input id={'limit-'+key} inputMode="numeric" value={rupees(limits[key])} onChange={e=>type(key,e.target.value)} className="h-11 w-[104px] rounded-[12px] border border-gogo-ink/15 bg-white px-2 text-center text-[16px] font-semibold text-gogo-ink" />
            <button type="button" aria-label={'Raise '+label.toLowerCase()} onClick={()=>bump(key,step)} className="h-11 w-11 rounded-full border border-gogo-ink/15 bg-white text-[20px] text-gogo-ink">+</button>
          </div>
        </div>)}
      </div>
      <div className="mt-5 border-t border-gogo-ink/10 pt-4">
        {spentMonthPaise===null
          ?<p className="text-[15px] text-gogo-ink-3">This month's total is not available right now.</p>
          :<><p className="text-[15px] text-gogo-ink-3">Used this month: <span className="font-semibold text-gogo-ink">{rupees(spentMonthPaise)}</span> of <span className="font-semibold text-gogo-ink">{rupees(limits.perMonthPaise)}</span></p>
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-gogo-ink/10" role="img" aria-label={pct+' percent of the monthly limit used'}><div className="h-2 rounded-full bg-gogo-teal" style={{width:pct+'%'}} /></div></>}
      </div>
    </section>

    <section className="rounded-[20px] border border-gogo-ink/10 bg-gogo-surface/78 p-5">
      <h2 className="text-[13px] font-bold uppercase tracking-[.12em] text-gogo-ink-3">Where Gogo may prepare payments</h2>
      <div className="mt-3 flex flex-col">
        {KINDS.map(([kind,label])=><div key={kind} className="flex min-h-[48px] items-center justify-between">
          <span className="text-[16px] text-gogo-ink">{label}</span>
          <button type="button" role="switch" aria-checked={limits.allowed[kind]} aria-label={label} onClick={()=>flip(kind)} className="flex h-11 w-[52px] items-center">
            <span className={`relative block h-[30px] w-[52px] rounded-full ${limits.allowed[kind]?'bg-gogo-teal':'bg-gogo-ink/40'}`}><span className={`absolute top-[3px] h-6 w-6 rounded-full bg-white transition-[left] ${limits.allowed[kind]?'left-[25px]':'left-[3px]'}`} /></span>
          </button>
        </div>)}
      </div>
    </section>

    <div className="flex flex-col gap-2">
      <button type="button" onClick={save} disabled={busy} className="inline-flex h-12 items-center justify-center rounded-full bg-gogo-ink px-5 text-[16px] font-semibold text-white disabled:opacity-50">{busy?'Saving…':saved?'Save changes':'Turn on these limits'}</button>
      {note&&<p role="status" className={`text-[15px] ${note.ok?'text-gogo-ink-2':'text-[#9A3B2E]'}`}>{note.text}</p>}
      {!saved&&!note&&<p className="text-[15px] text-gogo-ink-3">No limits are on yet. These are suggestions; nothing applies until you save.</p>}
    </div>
  </div>
}
