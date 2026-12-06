// Where Nuitée's payment form sends the person after paying. Books once (compare-and-set inside), then shows the
// result; the same result is sent to their WhatsApp chat.
import { NextRequest, NextResponse } from 'next/server'
import { completeHotelBooking } from '@/lib/agent/hotel-booking'
import { messagePage } from '@/lib/agent/hotel-pay-page'

export const dynamic = 'force-dynamic'
export const maxDuration = 60
const html = (body: string, status = 200) => new NextResponse(body, {status, headers: {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer'}})

export async function GET(req: NextRequest) {
  const out = await completeHotelBooking(req.nextUrl.searchParams.get('t') || '').catch((err: any) => { console.error('HOTEL_RETURN_FAILED:', String(err?.message || err).slice(0, 120)); return {state: 'error' as const} })
  console.log('HOTEL_RETURN:', JSON.stringify({state: out.state}))
  if (out.state === 'booked') return html(messagePage('Hotel booked ✅', `${out.booking.hotel}, ${out.booking.checkin} to ${out.booking.checkout}. Booking ID ${out.booking.bookingId || ''}. The details are in your WhatsApp chat.`))
  if (out.state === 'not_found') return html(messagePage('Link not found', 'This booking link is not valid.'), 404)
  if (out.state === 'needs_holder') return html(messagePage('Guest details missing', 'Open the payment link from WhatsApp again and add the guest name first.'), 409)
  if (out.state === 'busy' || out.state === 'booking') return html(messagePage('Booking in progress', 'The booking is being made. The result will arrive in your WhatsApp chat in a minute.'))
  return html(messagePage('Not confirmed', 'The hotel did not confirm the booking. I have not retried. If your card was charged and no booking is confirmed, the payment is reversed. The details are in your WhatsApp chat.'))
}
