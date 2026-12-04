// Serve offline field pages and their static assets through the browser's service worker.
const CACHE_PREFIX = 'src-field-';
const CACHE_NAME = 'src-field-v13';
const OFFLINE_PAGE = '/field/offline/offline.html';
const OFFLINE_ROUTES = new Map([
  ['/field/new-visit', '/field/offline/new-visit.html'],
  ['/field/business-report', '/field/offline/business-report.html'],
  ['/field/sync-conflict', '/field/offline/sync-conflict.html'],
  ['/field/sync-status', '/field/offline/sync-status.html'],
]);
const OFFLINE_ASSETS = [
  OFFLINE_PAGE,
  ...OFFLINE_ROUTES.values(),
  '/field/offline/styles.css',
  '/css/typography.css',
  '/css/field-workspace.css',
  '/brand/island-sunrise-icon.png',
  '/field/field-db.mjs',
  '/field/field-sync.mjs',
  '/field/field-app.mjs',
];

// Save the fallback pages and assets before the worker starts handling requests.
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(OFFLINE_ASSETS.map(path =>
      new Request(new URL(path, self.location.origin), { cache: 'reload', credentials: 'omit' })));
    await self.skipWaiting();
  })());
});

// Remove old field caches when the new cache version is ready.
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

// Handle field navigation and known assets. Use a fallback page when navigation loses its network connection.
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (OFFLINE_ASSETS.includes(url.pathname)) {
    event.respondWith(caches.match(url.pathname, { cacheName: CACHE_NAME })
      .then(response => response || fetch(request)));
    return;
  }
  if (!url.pathname.startsWith('/field/') || request.mode !== 'navigate') return;

  // Keep authenticated pages and server responses out of Cache Storage.
  event.respondWith(fetch(request).catch(async () => {
    const path = url.pathname.replace(/\/$/, '');
    const fallback = OFFLINE_ROUTES.get(path) || OFFLINE_PAGE;
    return (await caches.match(fallback, { cacheName: CACHE_NAME })) || Response.error();
  }));
});
