// app.askgogo.in/api/hotels/pay?t=<token>: the private link sent after "BOOK <n>". Guest name if the account has none,
// then Nuitée's own card form. The token is the only key; it is single-purpose, expires in 30 minutes and is stored
// only as a hash. Nothing here books or charges; the booking is made by /api/hotels/return after the payment.
import { NextRequest, NextResponse } from 'next/server'
import { findHotelBooking, holderFromName, moveHotelBooking, HOTEL_PAY_TTL_MS } from '@/lib/agent/hotel-booking'
import { holderPage, messagePage, paymentPage } from '@/lib/agent/hotel-pay-page'

export const dynamic = 'force-dynamic'
const APP = () => (process.env.NEXT_PUBLIC_APP_URL || 'https://app.askgogo.in').replace(/\/$/, '')
const html = (body: string, status = 200) => new NextResponse(body, {status, headers: {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer'}})

async function open(req: NextRequest) {
  const token = req.nextUrl.searchParams.get('t') || ''
  const row = await findHotelBooking(token)
  if (!row) return {page: html(messagePage('Link not found', 'This payment link is not valid. Ask AskGogo for hotels again.'), 404)}
  const b = row.booking
  if (b.stage === 'booked') return {page: html(messagePage('Already booked', `${b.hotel} is booked. The confirmation is in your WhatsApp chat.`))}
  if (b.stage !== 'awaiting_payment') return {page: html(messagePage('Link closed', 'This booking is no longer waiting for payment. Check your WhatsApp chat for the latest update.'))}
  if (Date.now() - Date.parse(b.createdAt) > HOTEL_PAY_TTL_MS) return {page: html(messagePage('Link expired', 'This payment link has expired, so nothing was booked or charged. Ask AskGogo for hotels again for fresh rates.'))}
  return {token, row}
}

export async function GET(req: NextRequest) {
  const opened = await open(req)
  if ('page' in opened) return opened.page
  const b = opened.row.booking
  return html(b.holder ? paymentPage(b, opened.token, APP()) : holderPage(b, opened.token))
}

export async function POST(req: NextRequest) {
  const opened = await open(req)
  if ('page' in opened) return opened.page
  const form = await req.formData().catch(() => null)
  const first = String(form?.get('firstName') || '').trim(), last = String(form?.get('lastName') || '').trim(), email = String(form?.get('email') || '').trim()
  const holder = holderFromName(first + ' ' + last, email)
  if (!holder || first.includes(' ')) return html(holderPage(opened.row.booking, opened.token, 'Please enter a first name, a last name and a valid email.'), 400)
  if (!await moveHotelBooking(opened.row, {...opened.row.booking, holder}, 'paused', 'Guest details added; waiting for card payment. Nothing is booked.')) return html(messagePage('Please try again', 'The page changed while you were filling it in. Open the link from WhatsApp again.'), 409)
  return NextResponse.redirect(`${APP()}/api/hotels/pay?t=${encodeURIComponent(opened.token)}`, 303)
}
