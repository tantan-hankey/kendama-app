'use strict';

/* =====================================================================
 * ライブラリ（v2）：動画をアプリの中（このスマホの Chrome の中の IndexedDB）にしまう
 * ・「お手本」と「自分」で別々のカテゴリ（技の系統）を持つ。カテゴリの中に動画を入れる
 * ・切り取りの画面の「しまう先」で選んでしまう（trim.js）。「しまわない」も選べる
 * ・一覧の動画を押すと、お手本はお手本の欄、自分は自分の欄に読み込む（切り取りの画面は通らない）
 * ・カテゴリ：作る・名前を変える・消す。動画：名前を変える・別のカテゴリへ移す・ダウンロードに保存・消す
 * ・切り取ってしまうときは、控えを「ダウンロード」にも保存できる（けん玉_お手本_カテゴリ名_日付_時刻.mp4）
 * ・動画は外へ送らない。Chrome の「サイトのデータを削除」をすると、しまった動画も消える
 * ===================================================================== */

const LIB_DB_NAME = 'kendama-v2-library';
const LIB_PREFS_KEY = 'kendama-v2-library-prefs';
const LIB_KIND_LABEL = { otehon: 'お手本', jibun: '自分' };
const LIB_NAME_MAX = 30;           // カテゴリ・動画の名前の長さの上限
const LIB_PENDING_MS = 10 * 60 * 1000; // 「＋ 動画を追加」で選んだしまう先を覚えておく時間
const LIB_THUMB_W = 160;           // 一覧の小さな絵の幅

function libKindOf(slot) {
  return slot === B ? 'otehon' : 'jibun';
}
function libSlotOf(kind) {
  return kind === 'otehon' ? B : A;
}

// ---- 設定（控えを保存するか、前回のしまう先） ----
function readLibPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(LIB_PREFS_KEY) || 'null');
    if (p && typeof p === 'object') {
      return {
        backup: p.backup !== false,
        lastDest: p.lastDest && typeof p.lastDest === 'object' ? p.lastDest : {},
      };
    }
  } catch (e) { /* 読めなければ初期値 */ }
  return { backup: true, lastDest: {} };
}
const libPrefs = readLibPrefs();
function writeLibPrefs() {
  try {
    localStorage.setItem(LIB_PREFS_KEY, JSON.stringify(libPrefs));
  } catch (e) { /* 記録できなくても使える */ }
}

// ---- しまっておく場所（IndexedDB） ----
// cats：カテゴリ { id, kind, name, created }
// vids：動画の情報 { id, kind, catId, name, fileName, type, size, duration, created, thumb }
// blobs：動画そのもの { id, blob }（一覧を出すときに読まなくて済むよう分けている）
let libDbPromise = null;
function libDb() {
  if (!libDbPromise) {
    libDbPromise = new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(LIB_DB_NAME, 1);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('cats')) db.createObjectStore('cats', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('vids')) db.createObjectStore('vids', { keyPath: 'id' }).createIndex('catId', 'catId');
        if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((e) => {
      libDbPromise = null;
      throw e;
    });
  }
  return libDbPromise;
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// 書き込み：全部終わってから resolve（途中で失敗したら全部取り消し）
async function libWrite(stores, fn) {
  const db = await libDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, 'readwrite');
    let result;
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('しまえませんでした'));
    Promise.resolve(fn(t)).then((r) => { result = r; }, (e) => { try { t.abort(); } catch (_) { /* もう終わっている */ } reject(e); });
  });
}

async function libRead(store, fn) {
  const db = await libDb();
  return fn(db.transaction(store, 'readonly').objectStore(store));
}

function libNewId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function libCats(kind) {
  const all = await libRead('cats', (s) => reqP(s.getAll()));
  return all.filter((c) => c.kind === kind).sort((a, b) => a.created - b.created);
}

async function libAllVids() {
  return libRead('vids', (s) => reqP(s.getAll()));
}

async function libVidsIn(catId) {
  const list = await libRead('vids', (s) => reqP(s.index('catId').getAll(catId)));
  return list.sort((a, b) => b.created - a.created); // 新しい順
}

async function libAddCat(kind, name) {
  const cat = { id: libNewId(), kind, name, created: Date.now() };
  await libWrite(['cats'], (t) => { t.objectStore('cats').add(cat); });
  return cat;
}

async function libGetCat(id) {
  return libRead('cats', (s) => reqP(s.get(id)));
}

async function libRenameCat(id, name) {
  await libWrite(['cats'], async (t) => {
    const s = t.objectStore('cats');
    const c = await reqP(s.get(id));
    if (c) { c.name = name; s.put(c); }
  });
}

async function libDeleteCat(id) {
  const vids = await libVidsIn(id);
  await libWrite(['cats', 'vids', 'blobs'], (t) => {
    for (const v of vids) {
      t.objectStore('vids').delete(v.id);
      t.objectStore('blobs').delete(v.id);
    }
    t.objectStore('cats').delete(id);
  });
}

async function libAddVideo(kind, catId, file, duration, flip) {
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const thumb = await makeThumb(file, flip).catch(() => null);
  const vid = {
    id: libNewId(),
    kind,
    catId,
    name: (now.getMonth() + 1) + '月' + now.getDate() + '日 ' + p2(now.getHours()) + ':' + p2(now.getMinutes()),
    fileName: file.name,
    type: file.type || 'video/mp4',
    size: file.size,
    duration: duration || 0,
    flip: flip === true,  // しまったときの左右反転（見え方だけ。この動画の記録がないときに使う）
    created: now.getTime(),
    thumb,
  };
  await libWrite(['vids', 'blobs'], (t) => {
    t.objectStore('blobs').add({ id: vid.id, blob: file });
    t.objectStore('vids').add(vid);
  });
  // 空きが少なくなっても勝手に消されないよう、Chrome に頼んでおく
  try {
    if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
  } catch (e) { /* 頼めなくてもしまえる */ }
  return vid;
}

async function libUpdateVid(id, change) {
  await libWrite(['vids'], async (t) => {
    const s = t.objectStore('vids');
    const v = await reqP(s.get(id));
    if (v) s.put(Object.assign(v, change));
  });
}

async function libDeleteVid(id) {
  await libWrite(['vids', 'blobs'], (t) => {
    t.objectStore('vids').delete(id);
    t.objectStore('blobs').delete(id);
  });
}

async function libGetFile(vid) {
  const rec = await libRead('blobs', (s) => reqP(s.get(vid.id)));
  if (!rec || !rec.blob) throw new Error('動画が見つかりません');
  return new File([rec.blob], vid.fileName, { type: vid.type, lastModified: vid.created });
}

// 一覧に出す小さな絵（動画の最初の方の1コマ）
function makeThumb(file, flip) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (blob, err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      v.removeAttribute('src');
      v.load();
      URL.revokeObjectURL(url);
      if (err) reject(err); else resolve(blob);
    };
    const timer = setTimeout(() => finish(null, new Error('時間切れ')), 8000);
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.addEventListener('loadeddata', () => {
      v.currentTime = Math.min(0.1, (v.duration || 0) / 2);
    }, { once: true });
    v.addEventListener('seeked', () => {
      try {
        const w = LIB_THUMB_W;
        const h = Math.max(1, Math.round(w * (v.videoHeight || 9) / (v.videoWidth || 16)));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const g = c.getContext('2d');
        if (flip) { g.translate(w, 0); g.scale(-1, 1); }
        g.drawImage(v, 0, 0, w, h);
        c.toBlob((b) => finish(b), 'image/jpeg', 0.7);
      } catch (e) {
        finish(null, e);
      }
    }, { once: true });
    v.addEventListener('error', () => finish(null, new Error('読めません')), { once: true });
    v.src = url;
  });
}

// ファイル名に使えない文字を除く
function safeFilePart(s) {
  return String(s).replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '') || 'カテゴリ';
}

// ライブラリにしまうときの控えの名前：けん玉_お手本_カテゴリ名_20261205_153012.mp4
function libFileName(kind, catName) {
  const p2 = (n) => String(n).padStart(2, '0');
  const d = new Date();
  const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  return 'けん玉_' + LIB_KIND_LABEL[kind] + '_' + safeFilePart(catName) + '_' + stamp + '.mp4';
}

// 名前を聞く（空・長すぎは直す）。やめたら null
function askName(message, value) {
  const r = prompt(message, value || '');
  if (r === null) return null;
  const name = r.trim().slice(0, LIB_NAME_MAX);
  return name || null;
}

// 「＋ 動画を追加」で選んだしまう先（次に開く切り取りの画面で使う）
let libPendingDest = null;
function takePendingDest(kind) {
  const p = libPendingDest;
  libPendingDest = null;
  if (p && p.kind === kind && Date.now() - p.at < LIB_PENDING_MS) return p.catId;
  return null;
}

function rememberDest(kind, catId) {
  libPrefs.lastDest[kind] = catId || '';
  writeLibPrefs();
}

// =====================================================================
// ライブラリの画面
// =====================================================================
const libEl = $('lib');
const libList = $('libList');
const lib = {
  kind: 'otehon',
  catId: null,      // 開いているカテゴリ（null＝カテゴリの一覧）
  openMenu: null,   // 「…」を開いている行の id
  urls: [],         // 表示中の小さな絵の URL（描き直すときに片付ける）
  renderId: 0,
};

function openLibrary(kind) {
  if (playing) pauseBoth();
  if (kind) lib.kind = kind;
  lib.catId = null;
  lib.openMenu = null;
  libEl.hidden = false;
  document.body.classList.add('lib-open');
  renderLib();
}

function closeLibrary() {
  libEl.hidden = true;
  document.body.classList.remove('lib-open');
  clearLibUrls();
  libList.textContent = '';
}

function clearLibUrls() {
  for (const u of lib.urls) URL.revokeObjectURL(u);
  lib.urls = [];
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function libButton(text, cls, onClick) {
  const b = el('button', 'btn ' + (cls || ''), text);
  b.addEventListener('click', onClick);
  return b;
}

async function renderLib() {
  const renderId = ++lib.renderId;
  const newUrls = [];   // この描き直しで作った小さな絵の URL
  for (const b of libEl.querySelectorAll('.lib-tab')) b.classList.toggle('on', b.dataset.kind === lib.kind);
  let frag;
  try {
    frag = lib.catId ? await renderCatView(newUrls) : await renderCatList();
  } catch (e) {
    frag = el('p', 'lib-empty', 'ライブラリを開けませんでした（' + ((e && e.message) || e) + '）');
  }
  if (renderId !== lib.renderId) {
    for (const u of newUrls) URL.revokeObjectURL(u);
    return;
  }
  clearLibUrls();
  lib.urls = newUrls;
  libList.textContent = '';
  libList.appendChild(frag);
  updateLibFoot();
}

async function renderCatList() {
  const frag = document.createDocumentFragment();
  const cats = await libCats(lib.kind);
  const vids = await libAllVids();
  frag.appendChild(el('p', 'lib-heading', LIB_KIND_LABEL[lib.kind] + 'のカテゴリ'));
  if (!cats.length) {
    frag.appendChild(el('p', 'lib-empty', 'まだカテゴリがありません。「＋ カテゴリを作る」で技の系統（たとえば「とめけん系」）を作ってください。'));
  }
  for (const c of cats) {
    const count = vids.filter((v) => v.catId === c.id).length;
    const row = el('div', 'lib-row');
    const main = el('button', 'lib-row-main');
    main.appendChild(el('span', 'lib-row-name', '📁 ' + c.name));
    main.appendChild(el('span', 'lib-row-sub', count + '本'));
    main.addEventListener('click', () => { lib.catId = c.id; lib.openMenu = null; renderLib(); });
    row.appendChild(main);
    row.appendChild(libButton('…', 'lib-more', () => { lib.openMenu = lib.openMenu === c.id ? null : c.id; renderLib(); }));
    frag.appendChild(row);
    if (lib.openMenu === c.id) {
      const menu = el('div', 'lib-menu');
      menu.appendChild(libButton('名前を変える', '', async () => {
        const name = askName('カテゴリの新しい名前', c.name);
        if (!name) return;
        await libRenameCat(c.id, name).catch(libError);
        lib.openMenu = null;
        renderLib();
      }));
      menu.appendChild(libButton('消す', 'lib-danger', async () => {
        const msg = count ? '「' + c.name + '」と、中の動画' + count + '本を消します。よろしいですか？' : '「' + c.name + '」を消します。よろしいですか？';
        if (!confirm(msg)) return;
        await libDeleteCat(c.id).catch(libError);
        lib.openMenu = null;
        renderLib();
      }));
      frag.appendChild(menu);
    }
  }
  frag.appendChild(libButton('＋ カテゴリを作る', 'lib-add', async () => {
    const name = askName(LIB_KIND_LABEL[lib.kind] + 'の新しいカテゴリの名前（技の系統など）');
    if (!name) return;
    await libAddCat(lib.kind, name).catch(libError);
    renderLib();
  }));
  return frag;
}

async function renderCatView(urls) {
  const frag = document.createDocumentFragment();
  const cat = await libGetCat(lib.catId);
  if (!cat) { lib.catId = null; return renderCatList(); }
  const vids = await libVidsIn(cat.id);
  const cats = await libCats(lib.kind);
  const head = el('div', 'lib-cat-head');
  head.appendChild(libButton('← カテゴリ一覧', 'lib-back', () => { lib.catId = null; lib.openMenu = null; renderLib(); }));
  head.appendChild(el('span', 'lib-heading', '📁 ' + cat.name));
  frag.appendChild(head);
  if (!vids.length) {
    frag.appendChild(el('p', 'lib-empty', 'まだ動画がありません。下の「＋ 動画を追加」か、動画を選んだあとの切り取りの画面の「しまう先」でしまえます。'));
  }
  for (const v of vids) {
    const row = el('div', 'lib-row');
    const main = el('button', 'lib-row-main lib-vid');
    const img = el('span', 'lib-thumb');
    if (v.thumb) {
      const u = URL.createObjectURL(v.thumb);
      urls.push(u);
      img.style.backgroundImage = 'url("' + u + '")';
    }
    main.appendChild(img);
    const texts = el('span', 'lib-vid-texts');
    texts.appendChild(el('span', 'lib-row-name', v.name));
    texts.appendChild(el('span', 'lib-row-sub', (v.duration ? v.duration.toFixed(1) + '秒・' : '') + (v.size / 1048576).toFixed(1) + 'MB'));
    main.appendChild(texts);
    main.addEventListener('click', () => useLibVideo(v));
    row.appendChild(main);
    row.appendChild(libButton('…', 'lib-more', () => { lib.openMenu = lib.openMenu === v.id ? null : v.id; renderLib(); }));
    frag.appendChild(row);
    if (lib.openMenu === v.id) {
      const menu = el('div', 'lib-menu');
      menu.appendChild(libButton('名前を変える', '', async () => {
        const name = askName('動画の新しい名前', v.name);
        if (!name) return;
        await libUpdateVid(v.id, { name }).catch(libError);
        lib.openMenu = null;
        renderLib();
      }));
      const others = cats.filter((c) => c.id !== cat.id);
      if (others.length) {
        const sel = el('select', 'lib-move');
        sel.appendChild(new Option('別のカテゴリへ移す…', ''));
        for (const c of others) sel.appendChild(new Option(c.name, c.id));
        sel.addEventListener('change', async () => {
          if (!sel.value) return;
          await libUpdateVid(v.id, { catId: sel.value }).catch(libError);
          lib.openMenu = null;
          renderLib();
        });
        menu.appendChild(sel);
      }
      menu.appendChild(libButton('ダウンロードに保存', '', async () => {
        try {
          const f = await libGetFile(v);
          saveToDownloads(f);
          showMessage('「ダウンロード」フォルダに保存しました：' + f.name, 6000);
        } catch (e) { libError(e); }
      }));
      menu.appendChild(libButton('消す', 'lib-danger', async () => {
        if (!confirm('「' + v.name + '」をライブラリから消します。よろしいですか？')) return;
        await libDeleteVid(v.id).catch(libError);
        lib.openMenu = null;
        renderLib();
      }));
      frag.appendChild(menu);
    }
  }
  frag.appendChild(libButton('＋ 動画を追加', 'lib-add', () => {
    // 選んだあと、切り取りの画面で「しまう先」がこのカテゴリになる
    libPendingDest = { kind: lib.kind, catId: cat.id, at: Date.now() };
    const slot = libSlotOf(lib.kind);
    closeLibrary();
    slot.input.click();
  }));
  return frag;
}

async function useLibVideo(v) {
  try {
    const file = await libGetFile(v);
    const slot = libSlotOf(v.kind);
    closeLibrary();
    loadFile(slot, file, { flipIfNew: v.flip === true });
    showMessage('ライブラリから読み込みました：' + v.name, 4000);
  } catch (e) {
    libError(e);
  }
}

function libError(e) {
  alert('うまくいきませんでした（' + ((e && e.message) || e) + '）');
}

async function updateLibFoot() {
  $('libBackup').textContent = '切り取ってしまうとき、控えを「ダウンロード」にも保存：' + (libPrefs.backup ? 'ON' : 'OFF');
  $('libBackup').classList.toggle('on', libPrefs.backup);
  let text = '';
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (est && est.usage !== undefined) text = 'アプリの中で使っている容量：約' + (est.usage / 1048576).toFixed(0) + 'MB';
    }
  } catch (e) { /* 分からなければ出さない */ }
  $('libUsage').textContent = text;
}

for (const b of libEl.querySelectorAll('.lib-tab')) {
  b.addEventListener('click', () => { lib.kind = b.dataset.kind; lib.catId = null; lib.openMenu = null; renderLib(); });
}
$('libClose').addEventListener('click', closeLibrary);
$('btnLibrary').addEventListener('click', () => openLibrary());
$('libBackup').addEventListener('click', () => {
  libPrefs.backup = !libPrefs.backup;
  writeLibPrefs();
  updateLibFoot();
});
