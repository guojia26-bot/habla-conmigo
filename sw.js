// Habla Service Worker —— 真正的离线可用缓存
const CACHE_NAME = 'habla-v11';
// 高清语音音频缓存（由前端 speakHD/prefetchHD 写入），升级 SW 时保留
const TTS_CACHE = 'habla-tts-v1';
const CORE_ASSETS = ['./', './index.html', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png'];
// 需要一起离线缓存的外部依赖（样式/字体）
const CDN_HOSTS = ['cdn.tailwindcss.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

// 剥离 content-encoding / content-length
// 关键：Cache API 存的是「已解压」的响应体，但头里仍保留 Content-Encoding: br，
// 离线重放时浏览器会二次解码 -> 乱码。必须删掉这两个头。
function stripEncodingHeaders(response) {
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  return headers;
}

// 清洗后再写入缓存，并返回可直接响应给页面的 Response
async function cacheClean(cache, request, response) {
  // 不透明响应（无法读取内容）原样缓存
  if (!response || response.status === 0 || response.type === 'opaque') {
    try { await cache.put(request, response.clone()); } catch (e) {}
    return response;
  }
  const headers = stripEncodingHeaders(response);
  let body = null;
  try { body = await response.blob(); } catch (e) { body = null; }
  const clean = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
  try { await cache.put(request, clean.clone()); } catch (e) {}
  return clean;
}

// 安装：预缓存核心资源（走清洗逻辑）
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(CORE_ASSETS.map(async (url) => {
      try {
        const res = await fetch(new Request(url, { cache: 'reload' }));
        await cacheClean(cache, url, res);
      } catch (e) {}
    }));
    await self.skipWaiting();
  })());
});

// 激活：清理旧版本缓存并立即接管
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== TTS_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 点击通知：聚焦或打开已安装的 App
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      if ('focus' in client) return client.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow('./');
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // 后端接口不缓存，始终走网络
  if (url.pathname.startsWith('/api/')) return;

  const sameOrigin = url.origin === self.location.origin;
  const isCdn = CDN_HOSTS.includes(url.hostname);
  if (!sameOrigin && !isCdn) return;

  // 页面导航：网络优先，离线回退到缓存首页
  if (req.mode === 'navigate' && sameOrigin) {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        const cache = await caches.open(CACHE_NAME);
        return await cacheClean(cache, './index.html', res);
      } catch (e) {
        const cached = (await caches.match('./index.html')) || (await caches.match('./'));
        if (cached) return cached;
        throw e;
      }
    })());
    return;
  }

  // 其它同源资源 / CDN：缓存优先 + 后台更新
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then(async (res) => {
          const cache = await caches.open(CACHE_NAME);
          return await cacheClean(cache, req, res);
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
