// Keeps the app itself available offline (the trip data lives in localStorage).
// Network first, so a new version is used as soon as it is published: each
// file is fetched fresh (revalidated past the browser's HTTP cache, which
// GitHub Pages lets keep files for 10 minutes) and the saved copy is used only
// when there is no answer within 4 s or no signal at all.
const CACHE = 'next-stop-0.1.3';
const SHELL = [
  './', 'index.html', 'style.css', 'js/app.js', 'js/geo.js', 'js/data.js',
  'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png',
];
const NETWORK_WAIT_MS = 4000;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('next-stop-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(async cache => {
    // By URL: a navigation request cannot be re-sent with new options.
    const fresh = fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(res => {
      if (res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    }).catch(() => null);
    const slow = new Promise(res => setTimeout(() => res('slow'), NETWORK_WAIT_MS));
    const first = await Promise.race([fresh, slow]);
    if (first && first !== 'slow') return first;
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    return (await fresh) || new Response('Offline', { status: 503 });
  }));
});
