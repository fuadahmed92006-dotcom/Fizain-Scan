self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = {
        notification: {
          title: 'Fizain Scan',
          body: event.data.text(),
        },
      };
    }
  }

  const notification = (payload && payload.notification) || {};
  const data = (payload && payload.data) || {};
  const title = notification.title || data.title || 'Fizain Scan';
  const body =
    notification.body || data.body || 'Your scan project updated across your devices.';
  const tag =
    notification.tag ||
    (data.scanId ? `fizain-scan-${data.scanId}` : 'fizain-scan-update');

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      renotify: true,
      data: {
        link: (payload && payload.fcmOptions && payload.fcmOptions.link) || '/',
        scanId: data.scanId || '',
        pickupCode: data.pickupCode || '',
        eventType: data.eventType || 'saved',
      },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl =
    (event.notification.data && event.notification.data.link) || '/';

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if ('focus' in client) {
            return client.focus();
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
        return undefined;
      })
  );
});
