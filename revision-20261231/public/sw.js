// El nombre lleva el sello de compilación: al republicar, la caché
// vieja se borra en activate y nunca tapa el código nuevo.
const CACHE = 'gba-cooplink-20261229-1720';
const ASSETS = [
  '/', '/index.html', '/styles.css', '/app.js', '/logic.mjs', '/link-client.mjs', '/gamepad.mjs',
  '/emulator.mjs', '/session.mjs', '/game-tools.mjs', '/library.mjs',
  '/cheats-store.mjs', '/cloud-save.mjs', '/qr.mjs', '/game-id.mjs',
 '/settings.mjs', '/savestates.mjs', '/version.mjs', '/coop115.mjs', '/open-join.mjs', '/features114.mjs', '/notifications.mjs',
  '/manifest.webmanifest',
  '/icons/icon-180.png', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png',
];
// Núcleo con cable link: se precachea si ya está compilado; si aún no
// existe, la instalación no debe fallar (se cacheará al primer uso online).
const OPTIONAL_ASSETS = ['/vendor/cooplink/cooplink.mjs', '/vendor/cooplink/cooplink.wasm'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then(async (cache) => {
        // cache:'reload' para que la caché HTTP no cuele el código o
        // el WASM de la compilación anterior en la caché nueva.
        await Promise.all(ASSETS.map((asset) => cache.add(new Request(asset, { cache: 'reload' }))));
        await Promise.allSettled(OPTIONAL_ASSETS.map((asset) => cache.add(new Request(asset, { cache: 'reload' }))));
      })
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  // Código de la app: red primero (una republicación nunca queda
  // tapada por caché); resto: caché primero con respaldo de red.
  const isCode = /\.(?:html|js|mjs|css)$/.test(url.pathname) || url.pathname === '/';
  const fromNetwork = () => fetch(event.request).then((response) => {
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE).then((cache) => cache.put(event.request, copy));
    }
    return response;
  });
  event.respondWith(isCode
    ? fromNetwork().catch(() => caches.match(event.request))
    : caches.match(event.request).then((cached) => cached || fromNetwork()));
});
