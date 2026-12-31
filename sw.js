// Network first so updates show at once; the cache only serves when offline.
const CACHE = 'sign-v20';
// Files shared from other apps wait here until the page opens them, then it deletes them.
const SHARED = 'shared-files';
const SHELL = [
  './', 'style.css?v=20', 'app.js?v=20', 'lib/fonts/tajawal.css?v=20',
  'lib/pdf.min.js', 'lib/pdf.worker.min.js', 'lib/pdf-lib.min.js',
  'lib/fonts/tajawal-400-arabic.woff2', 'lib/fonts/tajawal-400-latin.woff2',
  'lib/fonts/tajawal-500-arabic.woff2', 'lib/fonts/tajawal-500-latin.woff2',
  'lib/fonts/tajawal-700-arabic.woff2', 'lib/fonts/tajawal-700-latin.woff2',
  'icons/icon-192.png', 'icons/apple-touch-icon.png', 'manifest.webmanifest',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== SHARED).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function receiveShare(req) {
  const home = new URL('./', self.registration.scope);
  try {
    const files = (await req.formData()).getAll('files').filter((f) => f instanceof File && f.size);
    await caches.delete(SHARED);
    const cache = await caches.open(SHARED);
    await Promise.all(files.map((f, i) => cache.put(new URL(`shared/${i}`, home), new Response(f, {
      headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name) },
    }))));
    home.search = '?shared=1';
  } catch {
    home.search = '?shared=error';
  }
  return Response.redirect(home, 303);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method === 'POST' && req.url === new URL('share-target', self.registration.scope).href) {
    e.respondWith(receiveShare(req));
    return;
  }
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || (req.mode === 'navigate' ? caches.match('./') : Response.error())))
  );
});
