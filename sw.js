const CACHE_NAME = 'thekedar-khata-v3';
const ASSETS = [
  '/Thekedar-pro/',
  '/Thekedar-pro/index.html',
  '/Thekedar-pro/styles.css',
  '/Thekedar-pro/manifest.json',
  '/Thekedar-pro/icon.png'
];

// Exact, versioned Firebase SDK files the app needs to open without internet.
// They never change at these URLs, so they are served cache-first.
const SDK_FILES = [
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth-compat.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore-compat.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-functions-compat.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(ASSETS);
      // SDK files are best-effort: a failure here must not block installing.
      await Promise.all(SDK_FILES.map((u) => cache.add(u).catch(() => {})));
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  // Firebase SDK: cache-first (versioned URLs).
  if (SDK_FILES.includes(req.url)) {
    event.respondWith(
      caches.match(req.url).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok || res.type === 'opaque') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req.url, clone));
        }
        return res;
      }))
    );
    return;
  }

  // Everything else from other sites (Firestore, Razorpay, fonts) is not handled here.
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Our own files: network-first, cached copy when offline.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }))
  );
});
