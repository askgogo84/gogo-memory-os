import {notFound} from 'next/navigation'
import {getSession} from '@/lib/dashboard/session'
import {commercePreviewEnabled,parsePreviewScenario,runCommercePreview} from '@/lib/commerce/parallel-quote-preview'

export const dynamic='force-dynamic'
const names={uber:'Uber',ola:'Ola',rapido:'Rapido',blinkit:'Blinkit',zepto:'Zepto',instamart:'Instamart'}
const statuses:Record<string,string>={quoted:'Simulated quote',unconfigured:'No fixture adapter',consent_required:'Simulated consent denied',invalid_quote:'Not comparable',stale:'Expired',timeout:'Timed out',unavailable:'Unavailable',provider_error:'Provider error',contract_unverified:'Contract unverified'}
const money=(paise:number)=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:2}).format(paise/100)

export default async function CommercePreview({searchParams}:{searchParams:Promise<{scenario?:string|string[]}>}) {
  if(process.env.VERCEL_ENV!=='preview'||process.env.COMMERCE_COMPARE_FIXTURE_PREVIEW!=='on') notFound()
  const session=await getSession()
  if(!session||!commercePreviewEnabled(process.env,session.telegramId)) notFound()
  const scenario=parsePreviewScenario((await searchParams).scenario)
  const result=scenario?await runCommercePreview(process.env,session.telegramId,scenario):null
  return <section className="mx-auto max-w-3xl space-y-5 py-6">
    <div className="rounded-xl border border-orange-400/50 bg-orange-400/10 p-4">
      <p className="text-xs font-semibold uppercase tracking-widest text-orange-300">Offline fixture preview · no live prices</p>
      <h1 className="mt-2 text-2xl font-semibold">AskGogo Commerce</h1>
      <p className="mt-2 text-sm">Sample prices and availability only. No provider connection, payment, booking or personal data is used.</p>
    </div>
    <form method="GET" action="/dashboard/commerce-preview" className="flex flex-wrap gap-2">
      <button name="scenario" value="mobility" className="rounded-lg border px-4 py-2">Compare sample cabs</button>
      <button name="scenario" value="grocery" className="rounded-lg border px-4 py-2">Compare sample groceries</button>
      <button name="scenario" value="consent-denied" className="rounded-lg border px-4 py-2">Consent denied</button>
      <button name="scenario" value="mismatched-basket" className="rounded-lg border px-4 py-2">Basket mismatch</button>
    </form>
    {result&&<div className="space-y-3">
      <p className="text-sm">Scenario: {scenario==='mobility'||scenario==='consent-denied'?'synthetic compact cab route':'synthetic identical grocery basket'}. Coverage: {result.coverage} ({result.rows.filter(r=>r.status==='quoted').length}/{result.rows.length}).</p>
      {result.rows.map(row=><div key={row.provider} className="flex items-center justify-between gap-4 rounded-xl border border-white/15 p-4">
        <div><h2 className="font-medium">{names[row.provider]}</h2><p className="text-sm opacity-70">{statuses[row.status]??'No comparable quote'}</p></div>
        <div className="text-right">{row.payablePaise!==null&&<p className="font-semibold">{money(row.payablePaise)} (sample)</p>}{row.etaMinutes!==null&&<p className="text-sm opacity-70">Sample ETA {row.etaMinutes} min</p>}</div>
      </div>)}
      <p className="rounded-lg border border-white/15 p-3 text-sm">{result.lowest?result.tiedLowest?'Multiple sample quotes tie for lowest.':names[result.lowest]+' is lowest among returned comparable sample quotes.':'Not enough comparable sample quotes to identify a lowest option.'} {result.coverage!=='complete'?'Coverage is incomplete; no market-wide price claim.':''}</p>
    </div>}
    <p className="text-xs opacity-70">Read-only simulation. Live merchant connectivity, checkout and rewards are intentionally unavailable here.</p>
  </section>
}
