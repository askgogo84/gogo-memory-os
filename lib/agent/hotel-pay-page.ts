// The two small pages around Nuitée's payment form: the pay page (guest name if missing, then Nuitée's own card form)
// and the result page after the return. Plain HTML, mobile first, light theme, no card field of AskGogo's own.
import type { HotelBooking } from './hotel-booking'

const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]!))
const money = (amount: number, currency: string) => currency === 'INR' ? '₹' + Math.round(amount).toLocaleString('en-IN') : currency + ' ' + amount.toFixed(2)
const shell = (title: string, body: string, head = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)} · AskGogo</title>
<style>body{margin:0;background:#faf7f0;color:#1d1b16;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}main{max-width:480px;margin:0 auto;padding:24px 18px 48px}h1{font-size:22px;margin:0 0 4px}.muted{color:#6b665c;font-size:14px}.card{background:#fff;border:1px solid #e7e1d4;border-radius:14px;padding:16px;margin:16px 0}.row{display:flex;justify-content:space-between;gap:12px;margin:6px 0}.total{font-weight:700;font-size:18px}label{display:block;font-size:14px;margin:12px 0 4px}input{width:100%;box-sizing:border-box;font-size:16px;padding:12px;border:1px solid #d8d1c2;border-radius:10px;background:#fff}button,.lp-submit-button{width:100%;min-height:48px;margin-top:16px;border:0;border-radius:12px;background:#1d1b16;color:#fff;font-size:16px;font-weight:600}</style>${head}</head><body><main>${body}</main></body></html>`

export function summaryCard(b: HotelBooking) {
  return `<div class="card"><div style="font-weight:700">${esc(b.hotel)}</div><div class="muted">${esc(b.room)}${b.board ? ', ' + esc(b.board.toLowerCase()) : ''}</div>
<div class="row"><span>Dates</span><span>${esc(b.checkin)} → ${esc(b.checkout)}</span></div><div class="row"><span>Guests</span><span>${b.adults} adult${b.adults === 1 ? '' : 's'}</span></div>
<div class="row"><span>Cancellation</span><span>${b.refundable ? 'Free' + (b.cancelBy ? ' until ' + esc(b.cancelBy) : '') : 'Non-refundable'}</span></div>
<div class="row total"><span>Total</span><span>${esc(money(b.price, b.currency))}</span></div></div>`
}
export function messagePage(title: string, text: string) {
  return shell(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p><p class="muted">You can close this page and go back to WhatsApp.</p>`)
}
export function holderPage(b: HotelBooking, token: string, error = '') {
  return shell('Guest details', `<h1>Who is the booking for?</h1><p class="muted">The hotel needs the lead guest's name and email. Nothing is booked yet.</p>${summaryCard(b)}
<form method="post" action="/api/hotels/pay?t=${esc(token)}">${error ? `<p style="color:#a33">${esc(error)}</p>` : ''}
<label for="f">First name</label><input id="f" name="firstName" autocomplete="given-name" required maxlength="40">
<label for="l">Last name</label><input id="l" name="lastName" autocomplete="family-name" required maxlength="60">
<label for="e">Email</label><input id="e" name="email" type="email" autocomplete="email" required maxlength="160">
<button type="submit">Continue to payment</button></form>`)
}
export function paymentPage(b: HotelBooking, token: string, appUrl: string) {
  const config = JSON.stringify({publicKey: b.sandbox ? 'sandbox' : 'live', secretKey: b.secretKey, returnUrl: `${appUrl}/api/hotels/return?t=${token}`,
    targetElement: '#pay', appearance: {theme: 'flat'}, options: {business: {name: 'AskGogo'}}}).replace(/</g, '\\u003c')
  return shell('Pay for your hotel', `<h1>Pay for your hotel</h1><p class="muted">Booked for ${esc(b.holder?.firstName)} ${esc(b.holder?.lastName)}. The card form below is Nuitée's secure payment page; AskGogo never sees your card. The room is booked only after the payment goes through.</p>${summaryCard(b)}${b.sandbox ? '<p class="muted">Test mode: card 4242 4242 4242 4242, any future date, any 3-digit code.</p>' : ''}<div id="pay"></div>`,
    `<script src="https://payment-wrapper.liteapi.travel/dist/liteAPIPayment.js?v=a1"></script><script>document.addEventListener('DOMContentLoaded',function(){new LiteAPIPayment(${config}).handlePayment()})</script>`)
}
