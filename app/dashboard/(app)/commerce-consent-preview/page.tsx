import {notFound} from 'next/navigation'
import {getSession} from '@/lib/dashboard/session'
import {quoteGrantPreviewConfigured,quoteGrantPreviewEnabled} from '@/lib/commerce/parallel-quote-grant-review'
import QuoteConsentPanel from './quote-consent-panel'

export const dynamic='force-dynamic'
export default async function CommerceConsentPreview(){
  if(!quoteGrantPreviewConfigured(process.env))notFound()
  const session=await getSession()
  if(!session||!quoteGrantPreviewEnabled(process.env,session.telegramId))notFound()
  return <section className="mx-auto max-w-2xl space-y-4 py-6">
    <h1 className="text-2xl font-semibold">Commerce quote consent — staging only</h1>
    <p>This page is for authorized staging accounts only. It can change a quote-read grant in the staging database. It does not fetch merchant prices, change carts, book rides or place orders.</p>
    <QuoteConsentPanel/>
  </section>
}
