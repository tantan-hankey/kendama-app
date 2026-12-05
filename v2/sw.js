'use strict';

/* =====================================================================
 * ホーム画面に追加したアプリ用の service worker
 * ・アプリの部品（画面・見た目・動き・アイコン）の控えを手元に持ち、ネットがないときでも開けるようにする
 * ・ネットにつながっているときは毎回ネットの最新を使い、控えも新しくする（古い版が残らないように）
 * ・動画（スマホの中のファイル）は扱わない・保存しない。外部のサイトにも一切つながない
 * ===================================================================== */

// v2 の控えの名前は「kv2-」で始める。v1 の sw.js は「kendama-」で始まる控えを消すので、それと重ならないように
const CACHE = 'kv2-app-3';   // 控えの名前。部品の並びを変えたら番号を上げる
const FILES = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './trim.js',
  './library.js',
  './vendor/mediabunny.min.mjs',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];
const SCOPE_PATH = new URL('./', self.location).pathname;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'no-cache' }))))
      .then(() => self.skipWaiting())
  );
});

// 古い名前の控えを消す
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('kv2-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // このアプリの部品だけ（動画や、ほかのサイトには手を出さない）
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE_PATH)) return;
  const key = url.origin + url.pathname; // ?… の違いは同じものとして扱う

  event.respondWith((async () => {
    try {
      // ネット優先：途中の古い控え（ブラウザの一時保存）も使わず、毎回確かめる
      const res = await fetch(url.origin + url.pathname + url.search, { cache: 'no-cache', credentials: 'same-origin' });
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(key, copy)).catch(() => {});
      }
      return res;
    } catch (e) {
      // ネットがない：控えを使う
      const hit = await caches.match(key);
      if (hit) return hit;
      if (req.mode === 'navigate') {
        const page = await caches.match(new URL('./index.html', self.location).href) || await caches.match(new URL('./', self.location).href);
        if (page) return page;
      }
      return Response.error();
    }
  })());
});
