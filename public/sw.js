/**
 * NYM Board — CSP-Safe Offline Service Worker
 *
 * Design notes:
 * - Relative paths preserve GitHub Pages subpath compatibility.
 * - Never intercepts signaling, API, WebSocket, or cross-origin traffic.
 * - Never reads or transmits URL hash fragments (where #k= E2EE keys live).
 */

const CACHE_PREFIX = 'nym-board-shell-';
const CACHE_VERSION = 'v2';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;

const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon.svg',
  './pwa-192x192.png',
  './pwa-512x512.png',
  './apple-touch-icon.png',
];

function isCacheableStaticRequest(request, url) {
  if (request.method !== 'GET') return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.endsWith('/sw.js')) return false;
  if (url.pathname.includes('/api/')) return false;
  if (url.pathname.endsWith('/health')) return false;
  if (url.pathname.endsWith('/turn-credentials')) return false;
  if (url.pathname === '/ws' || url.pathname.endsWith('/ws') || url.pathname.includes('/ws/')) {
    return false;
  }
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('message', (event) => {
  if (event?.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (!isCacheableStaticRequest(request, url)) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches
              .open(CACHE_NAME)
              .then((cache) => cache.put('./index.html', copy))
              .catch(() => {});
          }
          return response;
        })
        .catch(() =>
          caches
            .match('./index.html')
            .then((cached) => cached || caches.match('./'))
            .then(
              (cached) =>
                cached || new Response('Offline', { status: 503, statusText: 'Offline' }),
            ),
        ),
    );
    return;
  }

  const networkFetch = fetch(request)
    .then((response) => {
      if (response.ok && response.type === 'basic') {
        const copy = response.clone();
        return caches
          .open(CACHE_NAME)
          .then((cache) => cache.put(request, copy))
          .catch(() => {})
          .then(() => response);
      }
      return response;
    })
    .catch(() => null);

  event.waitUntil(networkFetch);
  event.respondWith(
    caches.match(request).then((cachedResponse) => {
      if (cachedResponse) {
        return cachedResponse;
      }
      return networkFetch.then(
        (networkResponse) =>
          networkResponse ||
          new Response('Offline', { status: 503, statusText: 'Offline' }),
      );
    }),
  );
});
