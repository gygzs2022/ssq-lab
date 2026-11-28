/* 双色球数据研究站 Service Worker: 网络优先 + 离线兜底 */
const CACHE = "ssq-shell-v1";
const CORE = [
  "/", "/index.html", "/manifest.webmanifest",
  "/assets/styles.css", "/assets/app.js", "/assets/chat.js", "/assets/ai-notes-view.js",
  "/assets/engine.js", "/assets/rule-engine.js",
  "/assets/icon-192.png", "/assets/icon-512.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/")) return; // 接口不缓存
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req);
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    } catch (err) {
      const hit = (await cache.match(req)) || (await cache.match("/index.html"));
      return hit || new Response("离线模式：当前页面未缓存", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
  })());
});
