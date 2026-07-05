// OrbiS Service Worker
// v2: flushes v1 caches that may hold broken pre-bundled AI worker modules.
const CACHE_NAME = 'orbis-cache-v2';
const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/css/style.css',
  '/js/app.js',
  '/js/geolocation.js',
  '/js/poi-manager.js',
  '/js/icons.js',
  '/js/api/wikipedia.js',
  '/js/api/overpass.js',
  '/js/api/wikidata.js',
  '/js/ui/map-view.js',
  '/js/ui/detail-panel.js',
  '/js/ui/splash-screen.js',
  '/js/ui/poi-list.js',
  '/narrations/index.json',
  '/narrations/pack-firenze.json',
  '/manifest.json',
  '/icons/icon-192x192.png',
  '/icons/icon-512x512.png'
];

// Install — cache static assets
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ASSETS);
    })
  );
  self.skipWaiting();
});

// Activate — clean old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames
          .filter((name) => name !== CACHE_NAME)
          .map((name) => caches.delete(name))
      );
    })
  );
  self.clients.claim();
});

// Fetch — cache-first for static assets, network-first for API calls
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Network-first for API calls — no SW caching here.
  // Wikipedia, Overpass, and Wikidata responses are already managed by the
  // app's two-tier cache (wikidata-radar.js + storage.js) with proper TTLs.
  // Double-caching them in the SW caused quota exhaustion and stale content.
  if (
    url.hostname.includes('wikipedia.org') ||
    url.hostname.includes('overpass-api.de') ||
    url.hostname.includes('wikidata.org')
  ) {
    event.respondWith(
      fetch(event.request).catch(() => caches.match(event.request))
    );
    return;
  }

  // Map tiles from CartoCDN — cache for offline map rendering.
  if (url.hostname.includes('basemaps.cartocdn.com')) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const responseClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, responseClone);
            });
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // Cache-first for static assets
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) {
        return cachedResponse;
      }
      return fetch(event.request).then((response) => {
        if (response.ok) {
          const responseClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseClone);
          });
        }
        return response;
      });
    })
  );
});
