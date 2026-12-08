import Link from 'next/link'
import { redirect } from 'next/navigation'
import { getSession } from '@/lib/dashboard/session'
import { exactDashboardOwnerId } from '@/lib/dashboard/exact-owner-id'
import { readPaymentLimits, spentSoFar, SUGGESTED_LIMITS } from '@/lib/commerce/payment-limits'
import { PaymentLimitsForm } from '@/components/dashboard/payment-limits-form'

export const dynamic='force-dynamic'

export default async function VaultPaymentsPage(){
  const session=await getSession()
  if(!session)redirect('/dashboard')
  const owner=exactDashboardOwnerId(session.telegramId)
  if(!owner)redirect('/dashboard')
  const [read,spent]=await Promise.all([readPaymentLimits(String(owner)),spentSoFar(String(owner))])
  const limits=read.limits||SUGGESTED_LIMITS

  return <div className="mx-auto w-full max-w-[640px] pb-10">
    <header className="border-b border-gogo-ink/10 pb-5">
      <Link href="/dashboard/you/vault" className="inline-flex min-h-[44px] items-center text-[14px] font-bold uppercase tracking-[.12em] text-gogo-ink-3">← Vault</Link>
      <h1 className="mt-1 font-serif text-[34px] font-semibold tracking-[-.02em] text-gogo-ink">Payments</h1>
      <p className="mt-2 text-[16px] leading-6 text-gogo-ink-3">Set how much Gogo may prepare for payment. You still approve and pay every one yourself.</p>
    </header>

    <div className="mt-6">
      {read.state==='unavailable'
        ?<div className="rounded-[20px] border border-gogo-ink/10 bg-gogo-surface/78 p-5 text-[16px] leading-6 text-gogo-ink-2">Your limits could not be read just now. While that lasts, Gogo will not prepare any payment. Please reload in a minute.</div>
        :<PaymentLimitsForm initial={{perPaymentPaise:limits.perPaymentPaise,perDayPaise:limits.perDayPaise,perMonthPaise:limits.perMonthPaise,allowed:limits.allowed}} saved={read.state==='set'} spentMonthPaise={spent?spent.monthPaise:null} />}
    </div>

    <section className="mt-5 rounded-[20px] border border-gogo-ink/10 bg-gogo-surface/78 p-5">
      <h2 className="text-[13px] font-bold uppercase tracking-[.12em] text-gogo-ink-3">Card</h2>
      <p className="mt-3 text-[16px] leading-6 text-gogo-ink">Saving a card is not available yet.</p>
      <p className="mt-2 text-[15px] leading-6 text-gogo-ink-3">Today you pay on Swiggy's or the hotel partner's own secure page, with UPI or your card. AskGogo never sees or stores a card number, expiry or CVV, and will not ask for them in chat.</p>
    </section>

    <p className="mt-5 text-[15px] leading-6 text-gogo-ink-3">If a payment would cross a limit, Gogo stops and tells you. A limit is changed only here, never from chat.</p>
  </div>
}
