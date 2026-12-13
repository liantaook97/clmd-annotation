const scope = self.registration.scope;
const cachePrefix = "clmd-annotation:" + scope + ":";
const cacheName = cachePrefix + "1d2672f15c0a0ca27799";
const assets = ["./", ...["index.html","icon-192.png","style.css"]].map((path) => new URL(path, scope).href);
const assetUrls = new Set(assets);
const startUrl = new URL("./", scope).href;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll(assets.map((url) => new Request(url, { cache: "reload" })));
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith(cachePrefix) && key !== cacheName)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const cacheKey = request.mode === "navigate" && url.origin + url.pathname === startUrl
    ? startUrl : request.url;
  if (!assetUrls.has(cacheKey)) return;

  event.respondWith((async () => {
    const cached = await caches.match(cacheKey, { cacheName });
    return cached ?? fetch(request);
  })());
});

self.addEventListener("message", (event) => {
  if (event.data !== "offline-status" || !event.ports[0]) return;
  event.waitUntil((async () => {
    const responses = await Promise.all(assets.map((url) => caches.match(url, { cacheName })));
    event.ports[0].postMessage(responses.every(Boolean));
  })());
});

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});
