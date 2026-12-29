// Runs in the background, also while the app is closed, to show notifications.
// It deliberately does not cache anything: the app needs its server anyway.

addEventListener('install', () => skipWaiting());
addEventListener('activate', (event) => event.waitUntil(clients.claim()));

addEventListener('push', (event) => {
  const { title, body, channel_id, tag } = event.data.json();
  // Always show it. Browsers withdraw the permission from apps that stay silent.
  event.waitUntil(
    registration.showNotification(title, {
      body,
      icon: '/icon-192.png',
      badge: '/badge.png',
      // One notification per channel: a new message replaces the one before. Reminders stay.
      tag,
      renotify: true,
      data: channel_id,
    }),
  );
});

addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(open(event.notification.data));
});

async function open(channel) {
  const [window] = await clients.matchAll({ type: 'window' });
  if (!window) return clients.openWindow(`/#channel=${channel}`);
  window.postMessage({ channel });
  return window.focus();
}
