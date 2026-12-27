/* FaceVault service worker: caches the app shell so the UI opens instantly and works offline.
 * API responses and photos are never cached here — they stay private and always fresh. */
const VERSION = 'facevault-shell-v4-sidebar';
const SHELL = [
  '/',
  '/manifest.webmanifest',
  '/favicon.ico',
  '/static/css/app.css',
  '/static/vendor/lucide.min.js',
  '/static/js/api.js',
  '/static/js/ui.js',
  '/static/js/scan.js',
  '/static/js/export-modal.js',
  '/static/js/app.js',
  '/static/js/pages/overview.js',
  '/static/js/pages/photos.js',
  '/static/js/pages/cleanup.js',
  '/static/js/pages/trash.js',
  '/static/js/pages/people.js',
  '/static/js/pages/storage.js',
  '/static/js/pages/settings.js',
  '/static/fonts/manrope-latin.woff2',
  '/static/fonts/instrument-serif-normal.woff2',
  '/static/fonts/instrument-serif-italic.woff2',
  '/static/icons/icon-64.png',
  '/static/icons/icon-192.png',
  '/static/icons/icon-512.png',
  '/static/icons/maskable-512.png',
  '/static/icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // addAll fails as a unit; add individually so one missing file never blocks installation.
    await Promise.all(SHELL.map(async (url) => {
      try {
        const res = await fetch(url, { cache: 'reload', credentials: 'same-origin' });
        if (res.ok) await cache.put(url, res);
      } catch (err) { /* offline install: ignore */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  // Never intercept API calls (auth, photos, streams) or range requests.
  if (url.pathname.startsWith('/api/') || url.pathname === '/api' || req.headers.has('range')) return;

  // App navigations: network first so a rebuilt app shows up immediately; fall back to cached shell.
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok) {
          const cache = await caches.open(VERSION);
          cache.put('/', fresh.clone()).catch(() => {});
        }
        return fresh;
      } catch (err) {
        const cached = await caches.match('/') || await caches.match('/static/index.html');
        if (cached) return cached;
        throw err;
      }
    })());
    return;
  }

  // Static assets: serve from cache instantly, refresh in the background (stale-while-revalidate).
  if (url.pathname.startsWith('/static/') || url.pathname === '/favicon.ico' || url.pathname === '/manifest.webmanifest') {
    event.respondWith((async () => {
      const cache = await caches.open(VERSION);
      const cached = await cache.match(req, { ignoreSearch: true });
      const network = fetch(req).then((res) => {
        if (res && res.ok && res.type === 'basic') cache.put(req, res.clone()).catch(() => {});
        return res;
      }).catch(() => null);
      if (cached) { network.catch(() => {}); return cached; }
      const res = await network;
      return res || new Response('Offline', { status: 503, statusText: 'Offline' });
    })());
  }
});
