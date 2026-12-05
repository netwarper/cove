/* Service worker for the zero-knowledge (E2E) client.
 *
 * Caches the app SHELL (HTML/CSS/JS/icons) so the app can launch with no
 * network — the actual notes are read from the client's IndexedDB blob cache
 * (public/js/e2e-cache.js), decrypted in the browser. API requests are NEVER
 * cached: they must reach the live server when online, and simply fail when
 * offline (the app then falls back to its local cache). No note data is stored
 * here; the SW only serves static assets.
 *
 * Scope is '/', which in E2E mode is the zero-knowledge client (the server
 * serves e2e.html at '/'). A given instance is either classic or E2E, so this
 * does not coexist with the classic sw.js on the same deployment. */
'use strict';

const CACHE = 'cove-e2e-shell-v2';
// Must list EVERY script e2e.html loads, so a first-launch-offline still boots
// (network-first also backfills the cache on any online load, but the precache
// shouldn't depend on that). Keep in sync with the <script> tags in e2e.html.
const SHELL = [
  '/', '/e2e.html',
  '/js/e2e-crypto.js', '/js/e2e-tasks.js', '/js/e2e-export.js', '/js/e2e-viewer.js',
  '/js/e2e-drive-client.js', '/js/e2e-cache.js', '/js/e2e-merge.js', '/js/e2e-webauthn.js', '/js/e2e-app.js',
  '/manifest.webmanifest', '/icon.svg',
  '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  // addAll fails the whole install if any asset 404s, so add best-effort.
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/')) return; // live server only
  if (url.origin !== self.location.origin) return;                            // don't touch cross-origin (e.g. Drive)
  // Network-first so an online launch gets the freshest shell; fall back to the
  // cached shell (then '/') when offline.
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request).then((cached) => cached || caches.match('/')))
  );
});
