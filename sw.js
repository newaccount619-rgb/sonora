/**
 * Sonora service worker — minimal shell cache for offline use.
 *
 * Caches: html, css, js, icons, manifest.
 * The voice model + books live in OPFS / IndexedDB (not touched here).
 */
const CACHE_NAME = 'sonora-v2f-1';
const SHELL_FILES = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './storage.js',
  './epub-parser.js',
  './audio-utils.js',
  './mood.js',
  './player.js',
  './vits-web.js',
  './piper-DeOu3H9E.js',
  './jszip.min.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n))
      );
      await self.clients.claim();
    })()
  );
});

/**
 * Network strategy:
 *   - Same-origin shell: cache-first, fall back to network.
 *   - Cross-origin (CDN for onnxruntime-web, HF for voices, jsdelivr for piper_phonemize):
 *     network-first; if offline, try cache.
 */
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const isSameOrigin = url.origin === self.location.origin;

  if (event.request.method !== 'GET') return;

  if (isSameOrigin) {
    event.respondWith(
      caches.match(event.request).then(cached => {
        if (cached) return cached;
        return fetch(event.request).then(resp => {
          // Opportunistically cache same-origin GETs.
          if (resp.ok && resp.type === 'basic') {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then(c => c.put(event.request, clone));
          }
          return resp;
        });
      })
    );
  } else {
    event.respondWith(
      fetch(event.request)
        .then(resp => {
          if (resp.ok) {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then(c => c.put(event.request, clone));
          }
          return resp;
        })
        .catch(() => caches.match(event.request))
    );
  }
});
