/* VRAXTAL VAULT - PWA service worker
 * Static shell cache only. Never cache HTML auth pages or /api.
 */
'use strict';

const APP_VERSION = '143';
const CACHE = 'vraxtal-vault-v' + APP_VERSION;

// Static shell assets - NEVER precache /vault or index.html (session/CSRF)
const PRECACHE = [
  '/manifest.json',
  '/css/style.css?v=' + APP_VERSION,
  '/css/material.css?v=' + APP_VERSION,
  '/css/login.css?v=' + APP_VERSION,
  '/css/material-login.css?v=' + APP_VERSION,
  '/css/appearance.css?v=' + APP_VERSION,
  '/js/appearance.js?v=' + APP_VERSION,
  '/js/vault.js?v=' + APP_VERSION,
  '/js/login.js?v=' + APP_VERSION,
  '/branding/app-icon-192.png?v=' + APP_VERSION,
  '/branding/app-icon-512.png?v=' + APP_VERSION,
  '/branding/app-icon-192-maskable.png?v=' + APP_VERSION,
  '/branding/app-icon-512-maskable.png?v=' + APP_VERSION,
  '/branding/apple-touch-icon.png?v=' + APP_VERSION,
  '/branding/favicon-16.png?v=' + APP_VERSION,
  '/branding/favicon-32.png?v=' + APP_VERSION,
  '/branding/logo-64.webp?v=' + APP_VERSION,
  '/branding/logo-128.webp?v=' + APP_VERSION,
  '/branding/logo-256.webp?v=' + APP_VERSION,
];

function isNavigation(req) {
  return req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(function (cache) {
        // addAll rejects wholesale on a single 404 — cache item-by-item instead
        return Promise.allSettled(
          PRECACHE.map(function (u) {
            return cache.add(u);
          })
        );
      })
      .then(function () {
        return self.skipWaiting();
      })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (keys) {
        return Promise.all(
          keys
            .filter(function (k) {
              return k !== CACHE;
            })
            .map(function (k) {
              return caches.delete(k);
            })
        );
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

self.addEventListener('message', function (event) {
  if (event && event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', function (event) {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // Never intercept API - cookies/errors must stay browser-native
  if (url.pathname.toLowerCase().startsWith('/api/')) return;

  // Navigation / HTML: network-only (auth + session)
  if (
    isNavigation(req) ||
    url.pathname === '/' ||
    url.pathname === '/vault' ||
    url.pathname.startsWith('/drive/') ||
    url.pathname.endsWith('.html')
  ) {
    event.respondWith(
      fetch(req).catch(function () {
        return new Response(
          '<!doctype html><html lang="id"><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
            '<meta name="theme-color" content="#0a0e1a">' +
            '<title>VRAXTAL Vault · Offline</title>' +
            '<body style="margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;' +
            'font-family:ui-monospace,monospace;background:#0a0e1a;color:#c9a227;padding:2rem;text-align:center">' +
            '<div><p style="letter-spacing:0.2em;font-size:14px;margin:0 0 12px">OFFLINE</p>' +
            '<p style="color:#9aa3b8;font-size:12px;line-height:1.5;margin:0 0 20px">' +
            'Vault butuh koneksi. Buka lagi saat online.</p>' +
            '<a href="/" style="color:#e0b83a;font-size:12px;letter-spacing:0.12em">RELOAD LOGIN</a></div></body></html>',
          {
            status: 503,
            headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
          }
        );
      })
    );
    return;
  }

  // Service worker + manifest always network-first (fresh installability)
  if (url.pathname === '/sw.js' || url.pathname === '/manifest.json') {
    event.respondWith(
      fetch(req)
        .then(function (res) {
          return res;
        })
        .catch(function () {
          return caches.match(req);
        })
    );
    return;
  }

  // Versioned assets (?v=) are immutable by convention: cache-first,
  // network only fills misses (saves tunnel RTTs on every page load).
  if (url.search.indexOf('v=') !== -1) {
    event.respondWith(
      caches.match(req).then(function (hit) {
        if (hit) return hit;
        return fetch(req).then(function (res) {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE).then(function (c) {
              c.put(req, copy);
            }).catch(function () {});
          }
          return res;
        });
      })
    );
    return;
  }

  // Static assets: network first, fall back to cache
  event.respondWith(
    fetch(req)
      .then(function (res) {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then(function (c) {
            c.put(req, copy);
          }).catch(function () {});
        }
        return res;
      })
      .catch(function () {
        return caches.match(req).then(function (hit) {
          return (
            hit ||
            new Response('Offline', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            })
          );
        });
      })
  );
});
