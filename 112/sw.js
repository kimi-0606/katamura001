/* 現場写真管理ツール - Service Worker
 * 静的アセットをキャッシュしてオフラインでも起動可能にする。
 * 写真データはアプリ側で localStorage に保存されるため SW は不要。
 */
const CACHE = 'genba-photo-v1';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './icon-512-maskable.png',
  './favicon-32.png'
];

// install: プリキャッシュ
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
      .catch(err => console.warn('[SW] precache failed', err))
  );
});

// activate: 古いキャッシュ掃除
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== CACHE).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// fetch: 同一オリジンのGETは cache-first + バックグラウンド更新
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(req).then(cached => {
      const networkFetch = fetch(req).then(res => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy)).catch(()=>{});
        }
        return res;
      }).catch(() => null);

      if (cached) {
        // 裏で最新版を取りに行きつつ即返す (stale-while-revalidate)
        networkFetch;
        return cached;
      }
      // 未キャッシュ → ネット → ダメなら index にフォールバック
      return networkFetch.then(res => res || caches.match('./index.html'));
    })
  );
});

// メッセージで即更新
self.addEventListener('message', event => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
