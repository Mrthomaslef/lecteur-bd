// Service worker : l'app s'ouvre hors-ligne (les albums sont stockés à part, dans IndexedDB).
const V = 'lbd-v4';
const SHELL = ['./', 'index.html', 'styles.css?v=4', 'app.js?v=3', 'manifest.json', 'assets/icon.svg', 'assets/icon-180.png', 'assets/icon-192.png', 'vendor/pdf.min.mjs', 'vendor/pdf.worker.min.mjs', 'vendor/jszip.min.js', 'panels.js?v=3'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return; // Drive / Google : jamais en cache
  // réseau d'abord (mises à jour immédiates), cache si hors-ligne
  e.respondWith(
    fetch(e.request).then((r) => {
      if (r.ok) { const cp = r.clone(); caches.open(V).then((c) => c.put(e.request, cp)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: false }).then((r) => r || caches.match('index.html')))
  );
});
