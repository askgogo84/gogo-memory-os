import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { redactBrowserSensitiveText } from '../lib/agent/secure-browser-redaction'
import { browserPageAllowlist, PUBLIC_RESERVATION_READ_ROUTES, RESERVEX_PUBLIC_DATA_HOST, reservationPublicReadScope } from '../lib/agent/browser-page-network'
import { COMMERCE_BROWSER_DAEMON } from '../lib/agent/persistent-commerce-browser'

const computer=readFileSync(new URL('../lib/agent/secure-computer.ts',import.meta.url),'utf8')
const ticket=readFileSync(new URL('../lib/agent/secure-ticket-reader.ts',import.meta.url),'utf8')
const bootstrap=readFileSync(new URL('../lib/agent/secure-browser-bootstrap.ts',import.meta.url),'utf8')
const browser=readFileSync(new URL('../lib/agent/browser-command.ts',import.meta.url),'utf8')
const handoff=readFileSync(new URL('../lib/agent/browser-handoff.ts',import.meta.url),'utf8')
const runRoute=readFileSync(new URL('../app/api/agent/run/route.ts',import.meta.url),'utf8')
const execRoute=readFileSync(new URL('../app/api/agent/runs/[id]/execute/route.ts',import.meta.url),'utf8')

// Secure Computer is an isolated Vercel Sandbox, keyed by a one-way user hash.
assert.match(computer,/Sandbox\.getOrCreate/)
assert.match(bootstrap,/createHash\('sha256'\)/)
assert.match(bootstrap,/gogo-browser-\$\{SANDBOX_GENERATION\}-\$\{digest\}/)
assert.match(computer,/persistent:true/)

// India launch defaults each per-user secure browser microVM to Mumbai while
// keeping an explicit environment override for later regional expansion.
assert.match(computer,/GOGO_SANDBOX_REGION/)
assert.match(computer,/\|\| 'bom1'/)
assert.match(computer,/region:SANDBOX_REGION/)

// Setup egress is explicit, then policy is replaced with the requested target
// family before user browser work runs.
assert.match(computer,/acquireBrowserOwnerLock\(sandbox\)/)
assert.match(computer,/updateNetworkPolicy\(\{allow\}/)

// Both browser surfaces share the ONE proven bootstrap and never drift.
assert.match(computer,/ensureBrowserRuntime\(sandbox[,)]/)
assert.match(computer,/SANDBOX_WORKDIR/)
assert.match(computer,/path:\`\$\{SANDBOX_WORKDIR\}\/gogo-browser\.js\`/)
assert.match(computer,/cd \$\{SANDBOX_WORKDIR\} && node gogo-browser\.js/)
assert.match(ticket,/ensureBrowserRuntime\(sandbox[,)]/)
assert.match(ticket,/acquireBrowserOwnerLock\(sandbox\)/)

// --- Vercel Sandbox bootstrap invariants ---
// 1. Supported image form, NOT the deprecated runtime:'node24'.
assert.match(bootstrap,/vercel\/sandbox\/node:24/)
assert.doesNotMatch(computer,/runtime:\s*'node24'/)
assert.doesNotMatch(ticket,/runtime:\s*'node24'/)
// 2. Use the managed image's canonical workspace/profile path.
assert.match(bootstrap,/\/home\/vercel-sandbox/)
assert.match(bootstrap,/browser-profile/)
assert.doesNotMatch(computer,/\/vercel\/sandbox/)
assert.doesNotMatch(ticket,/\/vercel\/sandbox/)
// 3. Chromium binary installed as the sandbox user WITHOUT --with-deps; OS libs
//    installed separately as root with whichever package manager the image has.
assert.match(bootstrap,/npx playwright install chromium/)
assert.doesNotMatch(bootstrap,/install --with-deps/)
assert.match(bootstrap,/sudo:\s*true/)
assert.match(bootstrap,/command -v apt-get/)
assert.match(bootstrap,/npx playwright install-deps chromium/)
assert.match(bootstrap,/command -v dnf/)
assert.match(bootstrap,/dnf install -y --skip-broken/)
assert.match(bootstrap,/command -v yum/)
// 4. apt must go over HTTPS when that path is used.
assert.match(bootstrap,/https:\/\/archive\.ubuntu\.com/)
assert.match(bootstrap,/apt-get update/)
// 5. Setup egress covers npm, Playwright/browser redirects, Ubuntu apt repos,
//    and Amazon Linux package repositories used by dnf-based sandboxes.
assert.match(bootstrap,/registry\.npmjs\.org/)
assert.match(bootstrap,/cdn\.playwright\.dev/)
assert.match(bootstrap,/storage\.googleapis\.com/)
assert.match(bootstrap,/archive\.ubuntu\.com/)
assert.match(bootstrap,/security\.ubuntu\.com/)
assert.match(bootstrap,/cdn\.amazonlinux\.com/)
assert.match(bootstrap,/amazonaws\.com/)
// 6. Pinned Playwright version lives in the shared bootstrap.
assert.match(bootstrap,/playwright@\$\{PLAYWRIGHT_VERSION\}/)
assert.match(bootstrap,/PLAYWRIGHT_VERSION = '1\.63\.0'/)
// 7. Readiness requires a real Chromium launch, not only a binary-on-disk check.
assert.match(bootstrap,/chromium\.launch\(\{headless:true\}\)/)
assert.match(bootstrap,/chromium_launch_probe_failed/)
assert.match(bootstrap,/updateNetworkPolicy\(\{allow:\{\.\.\.BROWSER_SETUP_NETWORK.allow,\.\.\.extraHosts\}\}/)

// Real Chromium/Playwright is installed inside the microVM, not in the Next.js
// function process. Browser code is a fixed script; the LLM only proposes a small
// allowlisted action JSON sequence.
assert.match(computer,/MAX_ACTIONS = 12/)
assert.match(computer,/Allowed action kinds: goto, click, fill, select, check, wait, submit/)
assert.doesNotMatch(computer,/\beval\s*\(/)

// Draft mode physically skips submit controls, and the action planner is told not
// to invent credentials/secrets.
assert.match(computer,/payload\.mode!==['"]execute['"]/)
assert.match(computer,/Never invent passwords, OTPs, card numbers or secret values/)
assert.match(computer,/if\(payload\.mode!==['"]execute['"]\).*status:'skipped'/s)

// External submit/booking/purchase requests are represented as one-shot approvals.
assert.match(browser,/approvalAction\?:'submit_form'\|'booking'\|'purchase'/)
assert.match(browser,/agent_approvals/)
assert.match(browser,/evaluateAgentExecutionPolicy/)
assert.match(browser,/eq\('status','approved'\)/)
assert.match(browser,/executeApprovedBrowserCommand/)

// Full page text and filled values are deliberately not persisted to Activity.
// The returned pageText is only sent to the requesting surface, while Activity
// records contain host/action-count or bounded error metadata.
assert.match(browser,/text:`\$\{result\.summary\}[\s\S]*safe\(result\.pageText,1800\)/)
assert.match(browser,/activity\(tg,params\.runId,'run_completed',result\.summary,\{host:new URL\(sourceUrl\|\|params\.command\.url\)\.hostname,action_count:result\.actions\.length\}\)/)
assert.doesNotMatch(browser,/metadata_json:\{[^}]*pageText/s)
assert.doesNotMatch(browser,/activity\([^\n]*form[sVv]alue/s)

// Signed provider/booking URLs and opaque payloads must never survive the
// Secure Computer logging/model boundary. Host/path and query parameter names
// may remain useful for diagnostics, but every value and fragment is removed.
const signed='Browser failed at https://in.bookmyshow.com/booking/ticket?token=super-secret-abc&signature=deadbeef#receipt'
const redacted=redactBrowserSensitiveText(signed)
assert.match(redacted,/https:\/\/in\.bookmyshow\.com\/booking\/ticket/)
assert.match(redacted,/token=/)
assert.match(redacted,/signature=/)
assert.doesNotMatch(redacted,/super-secret-abc/)
assert.doesNotMatch(redacted,/deadbeef/)
assert.doesNotMatch(redacted,/receipt/)

const labelledFirst='https://example.com/callback?password=first-secret&signature=LEAKME&otp=123456#receipt'
const labelledFirstRedacted=redactBrowserSensitiveText(labelledFirst)
assert.match(labelledFirstRedacted,/https:\/\/example\.com\/callback/)
assert.match(labelledFirstRedacted,/password=/)
assert.match(labelledFirstRedacted,/signature=/)
assert.match(labelledFirstRedacted,/otp=/)
assert.doesNotMatch(labelledFirstRedacted,/first-secret/)
assert.doesNotMatch(labelledFirstRedacted,/LEAKME/)
assert.doesNotMatch(labelledFirstRedacted,/123456/)
assert.doesNotMatch(labelledFirstRedacted,/receipt/)

const opaque='eyJ1cmwiOiJodHRwczovL2V4YW1wbGUuY29tLz90b2tlbj1zZWNyZXQiLCJtb2RlIjoiZXhlY3V0ZSJ9'.repeat(2)
assert.equal(redactBrowserSensitiveText(opaque),'[sensitive token withheld]')

// Current-main wiring: redact before truncation, sanitize model-facing links/forms,
// sanitize returned URLs/form actions, and never log raw stacks at the boundary.
assert.match(computer,/redactBrowserSensitiveText/)
assert.match(computer,/const normalized=String\(value\?\?''\)[\s\S]*redactBrowserSensitiveText\(normalized\)\.slice\(0,max\)/)
assert.match(computer,/links:\(page\.links\|\|\[\]\)[\s\S]*href:safeText/s)
assert.match(computer,/forms:\(page\.forms\|\|\[\]\)[\s\S]*action:safeText/s)
assert.match(computer,/SECURE_BROWSER_PLAN_FAILED:',safeText/)
assert.match(computer,/const safeError=params\.googleDiningDiscovery\?'google_dining_read_failed':safeText\(error\?\.message\|\|error,1000\)/)
assert.match(computer,/SECURE_BROWSER_FAILED:',safeError/)
assert.doesNotMatch(computer,/SECURE_BROWSER_FAILED:', error\?\.stack/)
assert.match(computer,/url:safeText\(page\.url\|\|target,1200\)/)
assert.match(computer,/forms:Array\.isArray\(page\.forms\)\?page\.forms\.slice\(0,12\)\.map/)

// Both new and approved-run APIs route secure browser plans explicitly.
assert.match(runRoute,/tryRunBrowserCommand/)
assert.match(execRoute,/planType === 'secure_browser'/)
assert.match(execRoute,/executeApprovedBrowserCommand/)

// --- ONE sandbox identity for every browser surface ---
// secure-computer.ts, secure-ticket-reader.ts and browser-handoff.ts each built
// their own name from the same digest but with different prefixes: the first two
// used gogo-browser-<digest>, the handoff used gogo-browser-v2-<digest>. Both
// microVMs were live for one user. Human takeover therefore ran in a DIFFERENT
// sandbox from the agent's browser, so "return control and resume the same
// session" could not work by construction; and a sandbox created under an older
// image was resumed forever with the wrong home directory, failing every
// `cd /home/vercel-sandbox`. The name is built in the shared bootstrap ONLY.
assert.match(bootstrap,/export function browserSandboxNameFor/)
assert.match(bootstrap,/SANDBOX_GENERATION/)
for(const [label,src] of [['secure-computer',computer],['secure-ticket-reader',ticket],['browser-handoff',handoff]] as Array<[string,string]>){
  assert.match(src,/browserSandboxNameFor/,label+' must use the shared sandbox name helper')
  assert.doesNotMatch(src,/gogo-browser-/,label+' must not build its own sandbox name')
}

// Every creator declares the takeover port. getOrCreate will not add a port to a
// sandbox created without one, so a surface that omits it locks the handoff
// server out of the shared microVM.
assert.match(computer,/ports:BROWSER_PORTS/)
assert.match(ticket,/ports: BROWSER_PORTS/)
assert.match(handoff,/ports:\[BROWSER_HANDOFF_PORT\]|ports:BROWSER_PORTS/)

const installReservationFence=runInNewContext(PUBLIC_RESERVATION_READ_ROUTES+'\ninstallPublicReservationReadRoutes',{URL})
const restaurantPage='https://bookings.example.test/public/venue'
let handleRequest:((route:any)=>Promise<void>)|undefined
let handleSocket:((socket:any)=>void)|undefined
await installReservationFence({
  route:async(_pattern:string,handler:typeof handleRequest)=>{handleRequest=handler},
  routeWebSocket:async(_pattern:string,handler:typeof handleSocket)=>{handleSocket=handler},
},restaurantPage,['bookings.example.test','assets.example.test'])
assert.ok(handleRequest)
let closed=false
handleSocket?.({close(){closed=true}})
assert.equal(closed,true)
async function checkFencedRequest(input:{url:string;document?:boolean;method?:string;status?:number},expected:string[]){
  const calls:string[]=[]
  await handleRequest!({
    request:()=>({url:()=>input.url,method:()=>input.method||'GET',isNavigationRequest:()=>input.document||false,resourceType:()=>input.document?'document':'fetch'}),
    fetch:async(options:{maxRedirects:number})=>{
      assert.equal(options.maxRedirects,0)
      calls.push('fetch')
      return {status:()=>input.status||200,dispose:async()=>{}}
    },
    fulfill:async()=>{calls.push('fulfill')},
    abort:async()=>{calls.push('abort')},
  })
  assert.deepEqual(calls,expected)
}
await checkFencedRequest({url:restaurantPage,document:true},['fetch','fulfill'])
await checkFencedRequest({url:restaurantPage,document:true,status:302},['fetch','abort'])
await checkFencedRequest({url:'https://bookings.example.test/manage/fixture',document:true},['abort'])
await checkFencedRequest({url:'https://bookings.example.test/api/manage/fixture'},['abort'])
await checkFencedRequest({url:restaurantPage+'?view=other',document:true},['abort'])
await checkFencedRequest({url:'https://assets.example.test/styles.css'},['fetch','fulfill'])
await checkFencedRequest({url:'https://assets.example.test/styles.css',status:307},['fetch','abort'])
await checkFencedRequest({url:restaurantPage,method:'POST'},['abort'])
const venueId='00000000-0000-0000-0000-000000000001'
const reserveXEntry='https://reservex.explorex.co.in/r/'+venueId
const scope=reservationPublicReadScope(reserveXEntry)
assert.ok(scope.hosts.includes(RESERVEX_PUBLIC_DATA_HOST))
assert.ok(!(RESERVEX_PUBLIC_DATA_HOST in browserPageAllowlist(reserveXEntry)))
await installReservationFence({
  route:async(_pattern:string,handler:typeof handleRequest)=>{handleRequest=handler},
  routeWebSocket:async()=>{},
},scope.entryUrl,scope.hosts)
const reserveXData='https://'+RESERVEX_PUBLIC_DATA_HOST+'/rest/v1/'
const scopedService=reserveXData+'service_periods?select=*&restaurant_id=eq.'+venueId
await checkFencedRequest({url:scopedService},['fetch','fulfill'])
await checkFencedRequest({url:scopedService,document:true},['abort'])
await checkFencedRequest({url:scopedService,status:301},['fetch','abort'])
await checkFencedRequest({url:scopedService.replace(/0001$/,'0002')},['abort'])
await checkFencedRequest({url:scopedService+'&or=(restaurant_id.is.null)'},['abort'])
await checkFencedRequest({url:scopedService.replace('service_periods','reservations')},['abort'])
await checkFencedRequest({url:scopedService,method:'POST'},['abort'])
assert.ok(COMMERCE_BROWSER_DAEMON.indexOf('if(scope)await installPublicReservationReadRoutes(context')<
  COMMERCE_BROWSER_DAEMON.indexOf('/commerce-browser-config'))
assert.match(computer,/if\(!reservationPublicRead\)managed=await ensureManagedBrowser/)
assert.match(COMMERCE_BROWSER_DAEMON,/serviceWorkers:'block',acceptDownloads:false/)
assert.match(computer,/ensurePersistentCommerceBrowser\(sandbox,targetUrl,reservationPublicRead\)/)
assert.match(computer,/reusePage:params.keepAlive===true\|\|Boolean\(first.managed\)\|\|Boolean\(reservationPublicRead\)/)
console.log('agent secure browser verification passed')
