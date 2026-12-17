// AskGogo app service worker (18 Dec 2026): shows notifications. It caches nothing.
// A push carries no content. It wakes this worker, which asks AskGogo what to show using the signed-in session.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let messages = []
    try {
      const res = await fetch('/api/dashboard/push/pending', { credentials: 'same-origin', cache: 'no-store' })
      if (res.ok) messages = (await res.json()).messages || []
    } catch (e) {}
    // The phone requires something to be shown for every push.
    if (!messages.length) messages = [{ title: 'AskGogo', body: 'Gogo has something for you. Tap to open.', url: '/dashboard/chat' }]
    for (const m of messages) {
      await self.registration.showNotification(String(m.title || 'AskGogo').slice(0, 80), {
        body: String(m.body || '').slice(0, 400), icon: '/icons/icon-192.png', badge: '/icons/icon-192.png',
        data: { url: typeof m.url === 'string' && m.url.indexOf('/dashboard') === 0 ? m.url : '/dashboard/chat' },
      })
    }
  })())
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = (event.notification.data && event.notification.data.url) || '/dashboard/chat'
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const c of open) if ('focus' in c) { try { await c.navigate(url) } catch (e) {} return c.focus() }
    return self.clients.openWindow(url)
  })())
})
