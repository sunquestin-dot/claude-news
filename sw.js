// 朝のニュース PWA Service Worker
// 同一オリジン上の別アプリ（ff14-app 等）のキャッシュに干渉しないよう、
// 固有の接頭辞 "morning-news-" を持つキャッシュだけを管理・削除する。

const CACHE_PREFIX = "morning-news-";
const SHELL_CACHE = `${CACHE_PREFIX}shell-v3`;
const DATA_CACHE = `${CACHE_PREFIX}data-v1`;
const SHELL_ASSETS = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== SHELL_CACHE && key !== DATA_CACHE)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // JSON（briefs/*.json）はネット優先・だめならキャッシュ
  if (url.pathname.includes("/briefs/") && url.pathname.endsWith(".json")) {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(DATA_CACHE).then((cache) => cache.put(request, copy));
            return res;
          }
          return caches.match(request).then((cached) => cached || res);
        })
        .catch(() => caches.match(request).then((cached) => cached || Response.error()))
    );
    return;
  }

  // ページ本体・アイコン等はキャッシュ優先＋バックグラウンド更新（オフライン即表示）
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
          }
          return res;
        })
        .catch(() => cached || Response.error());

      return cached || networkFetch;
    })
  );
});
