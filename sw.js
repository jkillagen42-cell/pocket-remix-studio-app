/* Pocket Remix Studio service worker: app-shell cache for offline use. */
const CACHE = 'pocket-remix-v11';
const OFFLINE_URL = new URL('./index.html', self.location.href).href;
const SCOPE_URL = new URL('./', self.location.href).href;
const APP_SHELL = [
  './',
  './index.html',
  './css/app.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/ios-bridge.js',
  './js/audio-engine.js',
  './js/effects-rack.js',
  './js/bitcrusher-worklet.js',
  './js/pitch-shifter-worklet.js',
  './js/beat-detector.js',
  './js/stem-separator.js',
  './js/demo-song.js',
  './js/library.js',
  './js/live-input.js',
  './js/spotify.js',
  './js/server-client.js',
  './js/cache-utils.js',
  './js/midi-profiles.js',
  './js/midi-sampler.js',
  './js/midi-engine.js',
  './js/desktop-bridge.js',
  './js/ui-utils.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Never cache the optional local AI server's API.
  if (url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(OFFLINE_URL, copy)).catch(() => {});
          return response;
        })
        .catch(() => caches.match(OFFLINE_URL).then((r) => r || caches.match(SCOPE_URL)))
    );
    return;
  }

  // Network-first so a fresh publish is picked up immediately; fall back to
  // the cached app shell when offline.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});
