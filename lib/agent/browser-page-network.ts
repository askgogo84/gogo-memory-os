import { browserTargetUrl } from './sentinel'

export type PublicReservationReadScope={entryUrl:string;hosts:string[]}
export const RESERVEX_PUBLIC_DATA_HOST='ytzbalcnlglmxyekxtrh.supabase.co'

export function reserveXPublicVenueId(value:string):string|null{
  try{
    const url=new URL(value)
    if(url.protocol!=='https:'||url.hostname!=='reservex.explorex.co.in'||url.port||url.username||url.password||url.search||url.hash)return null
    return /^\/r\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i.exec(url.pathname)?.[1].toLowerCase()??null
  }catch{return null}
}

export function reservationPublicReadScope(entryUrl:string):PublicReservationReadScope{
  const hosts=Object.keys(browserPageAllowlist(entryUrl))
  if(reserveXPublicVenueId(entryUrl))hosts.push(RESERVEX_PUBLIC_DATA_HOST)
  return {entryUrl,hosts}
}

// These public metadata endpoints are read by ReserveX's venue page. Bind
// them to the selected venue and disallow redirects and cross-table queries.
export const RESERVEX_PUBLIC_DATA_ROUTES=String.raw`
const reserveXPublicDataHost=${JSON.stringify(RESERVEX_PUBLIC_DATA_HOST)};
const reserveXPublicTables=new Map([
  ['/rest/v1/restaurants_public','id'],
  ['/rest/v1/service_periods','restaurant_id'],
  ['/rest/v1/blackout_dates','restaurant_id'],
  ['/rest/v1/recurring_blackouts','restaurant_id'],
  ['/rest/v1/restaurant_sections','restaurant_id'],
  ['/rest/v1/preferences','restaurant_id'],
]);
function reserveXPublicDataAllowed(url, request, venueId) {
  const filter=reserveXPublicTables.get(url.pathname);
  const params=url.searchParams;
  return Boolean(venueId && filter) && url.protocol==='https:' && !url.port && !url.username && !url.password &&
    !request.isNavigationRequest() && ['fetch','xhr'].includes(request.resourceType()) && ['GET','HEAD'].includes(request.method()) &&
    params.getAll(filter).length===1 && params.get(filter)==='eq.'+venueId &&
    params.getAll('select').length<=1 && /^[a-z_0-9,*]*$/i.test(params.get('select')||'') &&
    [...params.keys()].every(key=>[filter,'select','limit','section_id','is_active'].includes(key));
}
async function fulfillPublicReadWithoutRedirect(route) {
  try {
    const response = await route.fetch({maxRedirects:0, timeout:10000});
    try {
      if (response.status() >= 300 && response.status() < 400) await route.abort();
      else await route.fulfill({response});
    } finally {
      await response.dispose();
    }
  } catch {
    await route.abort().catch(() => {});
  }
}
`

// Embedded in the isolated availability-only browser. Fetch each request
// without redirects because Playwright route handlers cannot cover every hop of
// a continued redirect chain.
export const PUBLIC_RESERVATION_READ_ROUTES=String.raw`
${RESERVEX_PUBLIC_DATA_ROUTES}
async function installPublicReservationReadRoutes(context, entryUrl, hosts) {
  const entry = new URL(entryUrl);
  const venueId=entry.hostname==='reservex.explorex.co.in'?/^\/r\/([0-9a-f-]{36})\/?$/i.exec(entry.pathname)?.[1].toLowerCase():null;
  const path = (url) => url.pathname.replace(/\/$/, '');
  const privatePath = (url) => {
    try {
      return /(?:^|[\\/])(?:manage|account|login|sign-in|signin|checkout|confirmation|payments?|cancel|reschedule)(?:[\\/.;_-]|$)/i.test(decodeURIComponent(url.pathname));
    } catch {
      return true;
    }
  };
  const allowed = (url) => url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    !privatePath(url) && hosts.some(host => host.startsWith('*.') ? url.hostname.endsWith(host.slice(1)) : url.hostname === host);
  if (!allowed(entry)) throw Error('restaurant_public_read_scope_invalid');
  await context.routeWebSocket('**/*', socket => socket.close());
  await context.route('**/*', async route => {
    const request = route.request();
    try {
      const url = new URL(request.url());
      const navigation = request.isNavigationRequest() || request.resourceType() === 'document';
      if (!allowed(url) || !['GET','HEAD'].includes(request.method()) ||
        (url.hostname===reserveXPublicDataHost && !reserveXPublicDataAllowed(url,request,venueId)) ||
        (navigation && (url.origin !== entry.origin || path(url) !== path(entry) || url.search !== entry.search))) {
        await route.abort();
        return;
      }
      await fulfillPublicReadWithoutRedirect(route);
    } catch {
      await route.abort().catch(() => {});
    }
  });
}
`

// 2 Oct live Instamart journey: its cloud page stayed blank while the same URL
// rendered locally. These script hosts were observed in the public page DOM.
// Keep the list explicit; page-supplied URLs must not expand browser authority.
const SWIGGY_PAGE_DEPENDENCIES = [
  'media-assets.swiggy.com',
  'instamart-media-assets.swiggy.com',
  'b67f7794189c.edge.sdk.awswaf.com',
  // Cloud HTML response on 2 Oct is an AWS WAF interstitial, not the storefront.
  // Its own script must load normally; no challenge solving or token fabrication.
  'b67f7794189c.f957f42c.ap-south-1.token.awswaf.com',
]
const ZEPTO_PAGE_DEPENDENCIES = [
  '277df17f54ea.f4d9c26b.ap-south-1.token.awswaf.com',
  // 2 Oct live control: stylesheet and application scripts load from this CDN.
  'cdn.zeptonow.com',
  // 16 Oct live comparison: Zepto's own search API (bff-gateway.zepto.com, 4 blocked calls) was aborted, so
  // the results page stayed at 101 characters. First-party Zepto API host only.
  'bff-gateway.zepto.com',
]

// 3 Oct electronics diagnostics: these stylesheet/bootstrap/image hosts were
// read from the actual public Amazon and Flipkart DOM. The broker previously
// aborted them because their domains differ from the storefront hostname.
const AMAZON_PAGE_DEPENDENCIES = ['m.media-amazon.com','images-na.ssl-images-amazon.com']
// 6 Oct bot-block probe (A-vs-B): with only the base www host + flixcart CDNs allowed,
// Flipkart's /account/login timed out because its OWN first-party fraud/data-collector
// API (sonic.fdp.api.flipkart.com) and API gateway (1.rome.api.flipkart.com) were aborted
// by the broker — the registrable-domain siblings never matched `*.www.flipkart.com`.
// These are first-party flipkart.com hosts only; third-party trackers stay blocked.
const FLIPKART_PAGE_DEPENDENCIES = ['static-assets-web.flixcart.com','rukminim2.flixcart.com','sonic.fdp.api.flipkart.com','1.rome.api.flipkart.com']
// 6 Oct probe: croma.com had no entry at all, so its OWN CDN/API (assets.croma.com,
// media-ik.croma.com, api.croma.com) were aborted and the SPA failed to render. First-party
// croma.com hosts only; third-party (adobedtm/fullstory/rudderlabs/appdynamics/go-mpulse) stay blocked.
// 16 Oct live: Reliance Digital loaded blank (69 characters of text) in the cloud browser. A real Chrome shows its theme
// scripts and styles come from cdn.jiostore.online and its catalogue from its own /ext/raven-api; only that CDN was missing.
const RELIANCE_PAGE_DEPENDENCIES = ['cdn.jiostore.online']
const CROMA_PAGE_DEPENDENCIES = ['assets.croma.com','media-ik.croma.com','api.croma.com']
// 7-8 Dec live comparisons: on blinkit.com the delivery-location box took the pincode and showed address suggestions,
// but choosing one never closed it. In every such run exactly one request to www.zomato.com (Blinkit's parent company)
// was aborted by the broker, alongside product images on cdn.grofers.com. That one host is allowed on Blinkit pages to
// test whether it is the address confirmation; the image CDN stays blocked (text is enough) and so do trackers.
// Unproven until a live run shows the box closing.
const BLINKIT_PAGE_DEPENDENCIES = ['www.zomato.com']
// 7 Oct live flight read: the broker aborted these script/font hosts 12 times.
// Grant only the observed hosts for Google Flights, never wildcard Google egress.
const GOOGLE_FLIGHTS_PAGE_DEPENDENCIES = ['www.gstatic.com','fonts.googleapis.com','fonts.gstatic.com']
// 27 Oct live booking 012d5fb1: Google Flights handed off to airindia.com (followed), but its booking page showed only the
// chatbot greeting for ten waves. The page loads its app from these non-airindia.com hosts (observed in a normal browser).
// Script/asset hosts only; top-level navigation stays limited to FLIGHT_BOOKING_HANDOFF_SITES.
// 27 Oct 07:54 live booking a2b51ab2: the hand-off reached akasaair.com/flight-search, but only its header drew. The page's
// content comes from the Storyblok CMS (api.storyblok.com, app.storyblok.com; observed in a normal browser). Assets only.
const AKASA_BOOKING_DEPENDENCIES = ['api.storyblok.com','app.storyblok.com']
// 27 Oct 10:08 live booking a58a0e36: IndiGo's flight-select-redirection page stayed on "Loading..." while its cookie-consent
// manager (Securiti, observed loading on goindigo.in in a normal browser) was blocked. Script hosts only.
const AIRLINE_CONSENT_DEPENDENCIES = ['cdn-app6.securiti.ai','app.securiti.ai','app6.securiti.ai']
const AIR_INDIA_BOOKING_DEPENDENCIES = ['delivery-p104052-e1069093.adobeaemcloud.com','airindia.scene7.com','assets.adobedtm.com','cdn.cookielaw.org','geolocation.onetrust.com','cdnjs.cloudflare.com','cdn.jsdelivr.net']
// 9 Oct Hugging Face takeover: the sign-up page answered 202 with the provider's AWS WAF
// interstitial, and its token script host was blocked by the sandbox, so the visible human
// check rendered as a blank frame. The token host differs per run (a different region and
// id prefix each time), so an exact host cannot match. Grant only AWS's WAF token domain,
// and only for Hugging Face pages, so the person can see and complete the check. Gogo does
// not solve it or fabricate a token.
// 10 Oct: the takeover frame stayed blank again with only the token domain allowed. A visible AWS
// WAF CAPTCHA loads from other awswaf.com hosts (CAPTCHA SDK and puzzle). Grant AWS's WAF domain,
// still only for Hugging Face pages, so the person can see and solve it themselves.
// 10 Oct run 2c73711f: after submit, Hugging Face showed an hCaptcha whose script (js.hcaptcha.com)
// the allowlist aborted, so the person could not see it. Its password-breach check also failed.
// 22 Oct live: a public instagram.com profile stayed on the blank logo splash in the cloud browser. Instagram's
// scripts, styles and images come from its CDN hosts, which the page allowlist refused, so the page never drew.
const INSTAGRAM_PAGE_DEPENDENCIES = ['instagram.com', 'i.instagram.com', 'static.cdninstagram.com', '*.cdninstagram.com', '*.fbcdn.net']
const HUGGING_FACE_PAGE_DEPENDENCIES = ['*.awswaf.com', 'hcaptcha.com', '*.hcaptcha.com', 'api.pwnedpasswords.com']

// 11 Oct live Playo booking: the broker aborted Playo's own API (api.playo.io), which serves venue
// and slot data, and its image CDN on gumlet, so slots did not load and the takeover showed no
// photos. First-party Playo hosts and its observed image/font hosts only.
// 12 Oct live runs: Send OTP did nothing while apis.google.com and www.google.com were blocked on every
// Playo page. Its phone login needs Google's invisible reCAPTCHA and sign-in services, so those load
// on Playo. Gogo still never solves a visible CAPTCHA: the person takes over for that.
const GOOGLE_PHONE_LOGIN = ['www.google.com','www.gstatic.com','apis.google.com','www.recaptcha.net','identitytoolkit.googleapis.com','securetoken.googleapis.com']
const PLAYO_PAGE_DEPENDENCIES = ['api.playo.io','playo.gumlet.io','playo-website.gumlet.io','playov2.gumlet.io','playo-activities.gumlet.io','fonts.googleapis.com','fonts.gstatic.com',...GOOGLE_PHONE_LOGIN]

export const FLIGHT_BOOKING_HANDOFF_SITES=['goindigo.in','airindia.com','airindia.in','airindiaexpress.com','akasaair.com','spicejet.com','airasia.com','singaporeair.com',
  'emirates.com','qatarairways.com','etihad.com','thaiairways.com','malaysiaairlines.com','flyscoot.com','makemytrip.com','cleartrip.com','goibibo.com',
  // 26 Oct: traveller names go only to airlines and well-known agencies; ly.com, mytrip, gotogate and kiwi were dropped.
  'easemytrip.com','yatra.com','ixigo.com','agoda.com','agoda.net','booking.com','trip.com','expedia.com','expedia.co.in',
  // Google's click-out can pass through its ad redirectors before the airline.
  'googleadservices.com','doubleclick.net','dartsearch.net','clickserve.dartsearch.net']

export function browserPageAllowlist(url:string):Record<string,string[]>{
  const target=browserTargetUrl(url)
  const host=target.hostname.toLowerCase()
  const hosts=[host,`*.${host}`]
  // 3 Oct live cloud page lacked the flight widget. The public DOM loads its
  // booking/remoteEntry.js from a sibling host, not *.www.goindigo.in.
  // The restored live widget then failed its observed airport-search GET on
  // api-prod-skyplus.goindigo.in/bookingwidgetsearchengine/search.
  if(host==='www.goindigo.in'||host==='goindigo.in')hosts.push('app-prod-skyplus6e.goindigo.in','api-prod-skyplus.goindigo.in')
  if(host==='www.amazon.in'||host==='amazon.in')hosts.push(...AMAZON_PAGE_DEPENDENCIES)
  // 3 Oct live Network panel: Zomato images/fonts/videos failed on this exact
  // asset host while same-origin scripts loaded. Do not grant sibling domains.
  // 15 Oct live: zwstatic.zomato.com (45 blocked requests) serves the login panel's scripts.
  // 26 Oct live food comparison: the restaurant menu loads from api.zomato.com / jumbo.zomato.com (6 blocked requests).
  if(host==='www.zomato.com'||host==='zomato.com')hosts.push('b.zmtcdn.com','zwstatic.zomato.com','api.zomato.com','jumbo.zomato.com')
  if(host==='www.flipkart.com'||host==='flipkart.com')hosts.push(...FLIPKART_PAGE_DEPENDENCIES)
  if(host==='www.croma.com'||host==='croma.com')hosts.push(...CROMA_PAGE_DEPENDENCIES)
  if(host==='www.reliancedigital.in'||host==='reliancedigital.in')hosts.push(...RELIANCE_PAGE_DEPENDENCIES)
  if(host==='www.swiggy.com'||host==='swiggy.com')hosts.push(...SWIGGY_PAGE_DEPENDENCIES)
  if(host==='www.zepto.com'||host==='zepto.com')hosts.push(...ZEPTO_PAGE_DEPENDENCIES)
  if(host==='blinkit.com'||host==='www.blinkit.com')hosts.push(...BLINKIT_PAGE_DEPENDENCIES)
  if((host==='www.google.com'||host==='google.com') && /^\/travel\/flights(?:\/|$)/.test(target.pathname))
    hosts.push(...GOOGLE_FLIGHTS_PAGE_DEPENDENCIES)
  // Maps reservation discovery stays on Google; only first-party rendering assets.
  // Do not grant navigation to booking partners in the discovery sandbox.
  if((host==='www.google.com'||host==='google.com') && /^\/maps(?:\/|$)/.test(target.pathname))
    hosts.push('www.gstatic.com','maps.gstatic.com','maps.googleapis.com','fonts.googleapis.com','fonts.gstatic.com')
  // 17 Oct 12:06: on Google Flights' booking page, "Continue to book with IndiGo" opens the airline. A booking
  // follows that one hand-off, so the airlines and Indian agencies Google lists there are reachable from it.
  // 17 Oct 16:52: the managed browser fixes its allowlist from the FIRST url of the run (the search, not
  // /travel/flights/booking), so IndiGo's flight-select-redirection page was refused. Any Google Flights page
  // may hand off to these sites; a fare read still never clicks a result or leaves Google.
  if((host==='www.google.com'||host==='google.com') && /^\/travel\/flights(?:\/|$)/.test(target.pathname))
    {for(const site of FLIGHT_BOOKING_HANDOFF_SITES)hosts.push(site,`*.${site}`);hosts.push(...AIR_INDIA_BOOKING_DEPENDENCIES,...AKASA_BOOKING_DEPENDENCIES,...AIRLINE_CONSENT_DEPENDENCIES)}
  if(host==='www.instagram.com'||host==='instagram.com')hosts.push(...INSTAGRAM_PAGE_DEPENDENCIES)
  if(host==='huggingface.co'||host==='www.huggingface.co')hosts.push(...HUGGING_FACE_PAGE_DEPENDENCIES)
  if(host==='playo.co'||host==='www.playo.co')hosts.push(...PLAYO_PAGE_DEPENDENCIES)
  return Object.fromEntries(hosts.map(name=>[name,[]]))
}
