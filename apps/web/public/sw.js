// Shows notifications and opens the page they are about. Nothing else: without a fetch handler or
// a cache, every page still comes from the server, and nobody is left on an old version.

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('push', (event) => {
  let message = {};
  try {
    message = event.data.json();
  } catch {
    // Browsers insist that something is shown for every message.
  }
  event.waitUntil(
    self.registration.showNotification(message.title || 'Family Cloud', {
      body: message.body || 'The server needs a look.',
      icon: message.icon || '/icon-192.png',
      tag: message.tag || 'alerts',
      renotify: true,
      data: { url: message.url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Only ever a page of this site.
  let url = new URL('/', self.location.origin);
  try {
    const asked = new URL(event.notification.data.url || '/', self.location.origin);
    if (asked.origin === url.origin) url = asked;
  } catch {
    // Not an address: the start page.
  }
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      // Never sends an open window elsewhere: it may be in the middle of an upload.
      const there = windows.find((w) => w.url === url.href);
      return there ? there.focus() : self.clients.openWindow(url.href);
    }),
  );
});
