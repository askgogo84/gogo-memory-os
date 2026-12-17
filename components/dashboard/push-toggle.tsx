'use client'

import { useEffect, useState } from 'react'

type State = 'checking' | 'unsupported' | 'unavailable' | 'off' | 'on' | 'blocked' | 'working' | 'error'

function keyBytes(base64url: string) {
  const raw = atob(base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

// Notifications on this device (18 Dec): reminders and alerts ring the phone from the installed app, without WhatsApp.
export function PushToggle() {
  const [state, setState] = useState<State>('checking')
  const [publicKey, setPublicKey] = useState('')

  useEffect(() => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) { setState('unsupported'); return }
    let alive = true
    ;(async () => {
      try {
        const data = await fetch('/api/dashboard/push/subscribe', { cache: 'no-store' }).then((r) => r.json())
        if (!alive) return
        if (!data?.publicKey) { setState('unavailable'); return }
        setPublicKey(String(data.publicKey))
        if (Notification.permission === 'denied') { setState('blocked'); return }
        const reg = await navigator.serviceWorker.getRegistration('/')
        const sub = reg ? await reg.pushManager.getSubscription() : null
        if (alive) setState(sub && Notification.permission === 'granted' ? 'on' : 'off')
      } catch { if (alive) setState('error') }
    })()
    return () => { alive = false }
  }, [])

  async function turnOn() {
    if (state === 'working' || !publicKey) return
    setState('working')
    try {
      const permission = await Notification.requestPermission()
      if (permission !== 'granted') { setState(permission === 'denied' ? 'blocked' : 'off'); return }
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })
      await navigator.serviceWorker.ready
      const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }))
      const res = await fetch('/api/dashboard/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) })
      setState(res.ok ? 'on' : 'error')
    } catch { setState('error') }
  }

  if (state === 'checking') return <span className="text-[14px] text-[#6a6a6a]">Checking…</span>
  if (state === 'on') return <span className="inline-flex items-center gap-2 text-[14px] text-[#7fb069]"><span className="h-2 w-2 rounded-full bg-[#7fb069]" />On for this device</span>
  if (state === 'unsupported') return <span className="text-[14px] leading-5 text-[#9a9a9a]">Not available in this browser. On iPhone, add AskGogo to your Home Screen first.</span>
  if (state === 'unavailable') return <span className="text-[14px] text-[#9a9a9a]">Coming soon</span>
  if (state === 'blocked') return <span className="text-[14px] leading-5 text-[#9a9a9a]">Blocked in this browser’s settings. Allow notifications for AskGogo, then come back.</span>
  return <div className="flex flex-col items-start gap-1 sm:items-end">
    <button type="button" onClick={turnOn} disabled={state === 'working'} className="min-h-11 rounded-[8px] bg-[#2fb8a6] px-4 text-[14px] font-semibold text-[#0b0b0b] disabled:opacity-50">{state === 'working' ? 'Turning on…' : 'Turn on'}</button>
    {state === 'error' && <span className="text-[13px] text-[#d96c5f]">That didn’t work. Please try again.</span>}
  </div>
}
