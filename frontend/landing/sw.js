// Minimal offline-first service worker for the Tunakula PWA surfaces.
// Cache-first for the app shell, network fallback; safe no-op if fetch fails.
const CACHE = "tunakula-v1";
self.addEventListener("install", (e) => {
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))),
    ),
  );
  self.clients.claim();
});
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  // Never cache HTML/navigation responses: on authenticated surfaces (e.g.
  // /pro) those can be per-user, and a shared cache would serve one visitor's
  // page to the next on the same device. Documents are network-only.
  if (e.request.mode === "navigate" || e.request.destination === "document") return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(e.request);
      const network = fetch(e.request)
        .then((res) => {
          const cc = res.headers.get("Cache-Control") || "";
          // Only cache same-origin, non-private static assets.
          if (
            res && res.status === 200 && res.type === "basic" &&
            !/no-store|private/i.test(cc)
          ) {
            cache.put(e.request, res.clone());
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    }),
  );
});
