'use strict';

/* =====================================================================
 * けん玉 動画比較アプリ v2（ブラウザ版）
 * v1（リポジトリの一番上のフォルダ）を元にした別のアプリ。v1 とは記録も控えも別に持つ。
 * 準備モード：動画ごとにシークバーとコマ送りで技の始まりを探し、開始点を決める。左右反転・音
 * 比較モード：2本の開始点をそろえて同時に再生・コマ送り・速度変更・ループ
 * 両モード共通：動画ごとに2本指で拡大縮小、1本指で表示位置の移動
 * 自分の動画（A）を基準（マスター）にして、お手本（B）のズレを一定間隔で補正する。
 * 画面の並びはお手本が先（上・左）、自分が後（下・右）。
 * ===================================================================== */

// ---- 調整しやすい定数 ----
// 撮影ボタンを出すか（スマホだけ。パソコンの Chrome / Edge はカメラを呼び出せない）
const CAN_CAPTURE = /Android|iPhone|iPad/i.test(navigator.userAgent);
const FRAME = 1 / 60;            // 1コマの長さ（秒）。ズレ表示の「コマ」の単位と、コマ数が調べられなかったときに使う
const FPS_CHOICES = [24, 25, 30, 50, 60, 120, 240]; // 調べたコマ数をこの中の一番近い値にそろえる
const DETECT_FRAMES = 12;        // コマ数を調べるときに数えるコマの数
const DETECT_MAX_MS = 1500;      // コマ数を調べる最大時間
const SPEED_MIN = 1;             // 速度は「0.1倍」単位の整数で持つ（1 = 0.1倍）
const SPEED_MAX = 10;            // 10 = 1.0倍
const SPEED_DEFAULT = 5;         // 0.5倍
const SYNC_INTERVAL_MS = 200;    // ズレ補正の間隔
const HARD_SYNC_SEC = 0.1;       // これより大きくずれたら位置を直接合わせる
const SOFT_SYNC_SEC = FRAME / 2; // これより大きくずれたら速度を微調整して追いつかせる
const SOFT_GAIN = 0.5;           // 微調整の強さ（ズレ1秒あたりの速度補正率）
const SOFT_MAX = 0.1;            // 微調整は元の速度の ±10% まで
const SEEK_WAIT_MAX_MS = 2000;   // 再生前に位置移動の完了を待つ最大時間
const SETTLE_MS = 300;           // 再生開始・位置合わせの直後は最大ズレを記録しない
const HOLD_DELAY_MS = 400;       // 「1コマ」ボタンをこれ以上押し続けたら連続で動かす
const HOLD_REPEAT_MS = 100;      // 連続で動かすときの間隔（0.1秒ごとに1コマ）
const END_EPS = 0.001;           // 区間の終わりに来たとみなす余裕（秒）
const UI_REFRESH_MS = 100;       // シークバーや秒数の表示を書き換える間隔
const ZOOM_MIN = 0.5;            // 拡大縮小の範囲
const ZOOM_MAX = 5;
const PAN_KEEP = 0.25;           // 動画を動かしても、枠と最低この割合は重なるようにする
const WHEEL_ZOOM_RATE = 0.0015;  // マウスホイールでの拡大縮小の強さ
// 実際に画面に出ているコマの時刻が分かるか（Chrome の requestVideoFrameCallback）
const HAS_RVFC = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

// ---- 画面の部品 ----
const $ = (id) => document.getElementById(id);
const btnPlay = $('btnPlay');
const btnRewind = $('btnRewind');
const btnSpeedDown = $('btnSpeedDown');
const btnSpeedUp = $('btnSpeedUp');
const btnDebug = $('btnDebug');
const btnSync = $('btnSync');
const btnToCompare = $('btnToCompare');
const btnToPrep = $('btnToPrep');
const btnStepBack = $('btnStepBack');
const btnStepFwd = $('btnStepFwd');
const btnSetViewStart = $('btnSetViewStart');
const btnSetViewEnd = $('btnSetViewEnd');
const btnViewAll = $('btnViewAll');
const btnLoop = $('btnLoop');
const btnOverlay = $('btnOverlay');
const overlayRow = $('overlayRow');
const overlayOpacityEl = $('overlayOpacity');
const overlayOpacityLabel = $('overlayOpacityLabel');
const btnMoveTarget = $('btnMoveTarget');
const layoutButtons = [...document.querySelectorAll('.btn-layout')]; // 並び方の切り替え（準備・比較の2か所）
const bar = $('bar');
const barHead = $('barHead');
const barLoop = $('barLoop');
const loopInMark = $('loopInMark');
const loopOutMark = $('loopOutMark');
const sectionPosEl = $('sectionPos');
const sectionRangeEl = $('sectionRange');
const loopRangeEl = $('loopRange');
const prepGuide = $('prepGuide');
const speedLabel = $('speedLabel');
const message = $('message');
const debugBox = $('debug');
const dbg = {
  drift: $('dbgDrift'),
  times: $('dbgTimes'),
  max: $('dbgMax'),
  jumps: $('dbgJumps'),
  dropped: $('dbgDropped'),
};

// ---- 状態 ----
let mode = 'prep';               // 'prep'（準備）または 'compare'（比較）
let speed = SPEED_DEFAULT;
let playing = false;
let syncOn = true;
let debugOn = true;
let syncTimer = null;
let maxDrift = 0;
let hardJumps = 0;
let settleUntil = 0;
// 比較画面の範囲（すべて開始点からの経過時間、秒、2本共通）。null は初期値
let viewStart = null;            // 始まり（初期値 0 ＝ 開始点）
let viewEnd = null;              // 終わり（初期値 短い方の動画の終わり）
let loopIn = null;               // ループ始（初期値 始まり）
let loopOut = null;              // ループ終（初期値 終わり）
let loopOn = false;              // ループ再生
let restarting = false;          // 開始点に戻して再生し直している最中
let barDrag = null;              // シークバーでつかんでいるもの：'head'（●）/'in'/'out'（◆）
let messageTimer = null;
// 重ねて表示（比較画面だけ）
let overlayOn = false;           // 自分の上にお手本を重ねる
let overlayOpacity = 0.5;        // お手本の濃さ（0〜1）
let overlayMoveBoth = false;     // 重ねているとき、指で2本いっしょに動かす（false＝お手本だけ）
let slotsMade = false;           // 2本の欄を作り終えたか
let layoutLR = false;            // 縦向きのとき左右に並べる（false＝上下）。横向きではいつも左右
// 比較画面で使う動画：M＝基準、F＝合わせる方（動画1本だけのときは null）。2本なら M＝自分、F＝お手本
let M = null;
let F = null;
let solo = false;                // 動画1本だけで比較している

function makeSlot(id) {
  const root = $(id);
  const q = (sel) => root.querySelector(sel);
  const slot = {
    root,
    video: q('video'),
    input: q('.pick-file input'),
    cameraLabel: q('.pick-camera'),
    cameraInput: q('.pick-camera input'),
    saveBtn: q('.btn-save'),
    nameEl: q('.name'),
    seekEl: q('.seek'),
    timeEl: q('.time'),
    stepBack: q('.step-back'),
    stepFwd: q('.step-fwd'),
    setStartBtn: q('.set-start'),
    startInfo: q('.start-info'),
    startMark: q('.start-mark'),
    screen: q('.screen'),
    flipBtn: q('.btn-flip'),
    soundBtn: q('.btn-sound'),
    resetViewBtn: q('.btn-reset-view'),
    zoom: 1,            // 拡大率
    panX: 0,            // 表示位置の移動量（枠の幅・高さに対する割合）
    panY: 0,
    flip: false,        // 左右反転
    muted: true,        // 音なし（初期は消音）
    url: null,
    ready: false,
    loading: false,     // 読み込み中（選んだが、まだ使えない）
    start: null,       // 開始点（秒）。未設定は null
    frame: FRAME,       // この動画の1コマの長さ（秒）。読み込み時に自動で調べる
    fps: null,          // 調べた1秒あたりのコマ数（分からなければ null）
    loadId: 0,          // 選び直されたときに古い調査を無視するための番号
    seekTarget: null,   // 移動中の行き先（秒）
    pendingSeek: null,  // 移動中に来た次の行き先（最後の1件だけ）
    dragging: false,    // シークバーを指で動かしている最中
    shownTime: 0,       // 実際に画面に出ているコマの時刻（分かる場合）
    key: null,          // 設定の記録に使う、この動画の名札（ファイル名＋サイズ＋長さ）
    recorded: null,     // この欄でいま使っている、撮影した動画（選んだ動画なら null）
    recordedSaved: false, // 撮影した動画をスマホに保存したか
  };
  const v = slot.video;

  slot.input.addEventListener('change', () => loadFile(slot, slot.input, false));
  slot.cameraInput.addEventListener('change', () => loadFile(slot, slot.cameraInput, true));
  slot.cameraLabel.hidden = !CAN_CAPTURE;
  // 撮影した動画を保存しないまま別の動画にしようとしたら、確かめる
  for (const label of [slot.root.querySelector('.pick-file'), slot.cameraLabel]) {
    label.addEventListener('click', (e) => {
      if (hasUnsavedRecording(slot) && !confirm('撮影した動画をまだ保存していません。保存せずに別の動画にしますか？')) e.preventDefault();
    });
  }
  slot.saveBtn.addEventListener('click', () => saveRecording(slot));
  v.addEventListener('ended', () => { if (playing && mode === 'compare') onReachEnd(); });
  v.addEventListener('seeked', () => onSeeked(slot));
  v.addEventListener('timeupdate', () => updatePrepUI(slot));
  v.addEventListener('error', () => {
    if (!slot.url) return;
    slot.ready = false;
    slot.loading = false;
    slot.root.classList.remove('loaded');
    showMessage('この動画は再生できない形式のようです。別の動画を選んでください。');
    updatePrepUI(slot);
    updateButtons();
  });

  // シークバー：なぞった位置へ移動
  slot.seekEl.addEventListener('pointerdown', () => { slot.dragging = true; });
  const endDrag = () => { slot.dragging = false; updatePrepUI(slot); };
  slot.seekEl.addEventListener('pointerup', endDrag);
  slot.seekEl.addEventListener('pointercancel', endDrag);
  slot.seekEl.addEventListener('change', endDrag);
  slot.seekEl.addEventListener('input', () => {
    requestSeek(slot, parseFloat(slot.seekEl.value));
  });

  // コマ送り
  // （押し続けると連続で動く）
  setupHold(slot.stepBack, () => stepFrame(slot, -1));
  setupHold(slot.stepFwd, () => stepFrame(slot, +1));

  // 開始点を決める
  slot.setStartBtn.addEventListener('click', () => {
    if (!slot.ready) return;
    slot.start = intendedTime(slot);
    updatePrepUI(slot);
    updateButtons();
  });

  // 左右反転
  slot.flipBtn.addEventListener('click', () => {
    slot.flip = !slot.flip;
    applyView(slot);
    updateSlotButtons(slot);
  });
  // 音の ON / OFF
  slot.soundBtn.addEventListener('click', () => {
    slot.muted = !slot.muted;
    v.muted = slot.muted;
    updateSlotButtons(slot);
  });
  // 拡大・移動を元に戻す（左右反転はそのまま。重ねて「2本」のときは2本とも）
  slot.resetViewBtn.addEventListener('click', () => {
    for (const t of gestureTargets(slot)) {
      t.zoom = 1;
      t.panX = t.panY = 0;
      applyView(t);
    }
  });

  setupViewGestures(slot);
  watchFrames(slot);
  return slot;
}

const A = makeSlot('slotA'); // 自分（基準）。画面では後（下・右）
const B = makeSlot('slotB'); // お手本。画面では先（上・左）
slotsMade = true;
M = A;
F = B;

// ---- 拡大縮小・表示位置の移動・左右反転 ----
// 表示位置（panX / panY）は「枠の幅・高さに対する割合」で持つ。
// 向きを変えたり、並べる⇔重ねるで枠の大きさが変わっても、同じところが見えるように。
function screenSize(slot) {
  return { w: slot.screen.clientWidth || 1, h: slot.screen.clientHeight || 1 };
}
function panPx(slot) {
  const s = screenSize(slot);
  return { x: slot.panX * s.w, y: slot.panY * s.h };
}
function setPanPx(slot, x, y) {
  const s = screenSize(slot);
  slot.panX = x / s.w;
  slot.panY = y / s.h;
}

function viewChanged(slot) {
  return Math.abs(slot.zoom - 1) > 0.01 || Math.abs(slot.panX) > 0.003 || Math.abs(slot.panY) > 0.003;
}

// 動画の表示を、拡大率・移動量・反転に合わせて変える（再生には一切触らない）
function applyView(slot) {
  const p = panPx(slot);
  slot.video.style.transform =
    'translate(' + p.x + 'px, ' + p.y + 'px) scale(' + slot.zoom + ') scaleX(' + (slot.flip ? -1 : 1) + ')';
  updateResetButtons();
}

// 「元に戻す」は拡大・移動しているときだけ表示。重ねて「2本」のときは、お手本の欄のボタンで2本分
function updateResetButtons() {
  if (!slotsMade) return; // 2本の欄を作っている途中
  const both = overlayOn && !solo && overlayMoveBoth;
  A.resetViewBtn.hidden = !viewChanged(A);
  B.resetViewBtn.hidden = !(viewChanged(B) || (both && viewChanged(A)));
}

// 動画が枠の外へ行きすぎないよう、移動量を収める
function clampPan(slot) {
  const { w, h } = screenSize(slot);
  const z = slot.zoom;
  const maxX = Math.max(0, (z * w + w) / 2 - PAN_KEEP * Math.min(z * w, w));
  const maxY = Math.max(0, (z * h + h) / 2 - PAN_KEEP * Math.min(z * h, h));
  const p = panPx(slot);
  setPanPx(slot, Math.max(-maxX, Math.min(maxX, p.x)), Math.max(-maxY, Math.min(maxY, p.y)));
}

// 枠の中心から見た指の位置
function fromCenter(slot, x, y) {
  const r = slot.screen.getBoundingClientRect();
  return { x: x - (r.left + r.width / 2), y: y - (r.top + r.height / 2) };
}

// 指で動かす動画：ふつうはその動画だけ。比較画面で重ねて「動かす：2本」のときは、お手本と自分の2本
function gestureTargets(slot) {
  if (mode === 'compare' && overlayOn && !solo && overlayMoveBoth && slot === B) return [B, A];
  return [slot];
}

// 操作の始まりの状態を覚えておく
function snapshot(targets) {
  return targets.map((t) => { const p = panPx(t); return { t, zoom: t.zoom, x: p.x, y: p.y }; });
}

// 指を受けている動画（lead）が 拡大率 zLead・移動量 (xLead, yLead) になったとき、
// 一緒に動かす動画にも同じ拡大・移動をかける（重なり具合を保つ）
function moveTargets(snap, zLead, xLead, yLead) {
  const lead = snap[0];
  const k = zLead / lead.zoom;
  for (const s of snap) {
    const z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, s.zoom * k));
    setPanPx(s.t, xLead + k * (s.x - lead.x), yLead + k * (s.y - lead.y));
    s.t.zoom = z;
    clampPan(s.t);
    applyView(s.t);
  }
}

// 指1本で移動、指2本でピンチ（指の真ん中にある部分が指の下に留まる）。マウスホイールでも拡大縮小
function setupViewGestures(slot) {
  const el = slot.screen;
  const pts = new Map(); // 触れている指：pointerId → {x, y}
  let g = null;          // 今の操作の始まりの状態

  const begin = () => {
    const list = [...pts.values()];
    const snap = snapshot(gestureTargets(slot));
    const lead = snap[0];
    if (list.length >= 2) {
      const [p, q] = list;
      const m = fromCenter(slot, (p.x + q.x) / 2, (p.y + q.y) / 2);
      g = {
        type: 'pinch',
        snap,
        dist: Math.max(1, Math.hypot(p.x - q.x, p.y - q.y)),
        // 指の真ん中にある「動画の中の点」（拡大前の座標）
        cx: (m.x - lead.x) / lead.zoom,
        cy: (m.y - lead.y) / lead.zoom,
      };
    } else if (list.length === 1) {
      g = { type: 'pan', snap, x: list[0].x, y: list[0].y };
    } else {
      g = null;
    }
  };

  el.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;           // 「元に戻す」ボタンはそのまま押せるように
    if (!slot.root.classList.contains('loaded')) return;
    e.preventDefault();
    try { el.setPointerCapture(e.pointerId); } catch (err) { /* 何もしない */ }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    begin();
  });

  el.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!g) return;
    const lead = g.snap[0];
    if (g.type === 'pinch' && pts.size >= 2) {
      const [p, q] = [...pts.values()];
      const d = Math.hypot(p.x - q.x, p.y - q.y);
      const z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, lead.zoom * d / g.dist));
      const m = fromCenter(slot, (p.x + q.x) / 2, (p.y + q.y) / 2);
      moveTargets(g.snap, z, m.x - z * g.cx, m.y - z * g.cy);
    } else if (g.type === 'pan') {
      const p = pts.get(e.pointerId);
      moveTargets(g.snap, lead.zoom, lead.x + (p.x - g.x), lead.y + (p.y - g.y));
    }
  });

  const end = (e) => {
    if (!pts.delete(e.pointerId)) return;
    begin(); // 2本→1本になったら、残った指でそのまま移動を続ける
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('contextmenu', (e) => e.preventDefault());

  el.addEventListener('wheel', (e) => {
    if (!slot.root.classList.contains('loaded')) return;
    e.preventDefault();
    const snap = snapshot(gestureTargets(slot));
    const lead = snap[0];
    const m = fromCenter(slot, e.clientX, e.clientY);
    const cx = (m.x - lead.x) / lead.zoom;
    const cy = (m.y - lead.y) / lead.zoom;
    const z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, lead.zoom * Math.exp(-e.deltaY * WHEEL_ZOOM_RATE)));
    moveTargets(snap, z, m.x - z * cx, m.y - z * cy);
  }, { passive: false });
}

// 枠の大きさが変わったら（向きの切り替え、並べる⇔重ねる など）、移動量を収め直して表示し直す
if ('ResizeObserver' in window) {
  const ro = new ResizeObserver(() => {
    for (const s of [A, B]) { clampPan(s); applyView(s); }
  });
  ro.observe(A.screen);
  ro.observe(B.screen);
} else {
  window.addEventListener('resize', () => {
    for (const s of [A, B]) { clampPan(s); applyView(s); }
  });
}

// 反転・音ボタンの表示
function updateSlotButtons(slot) {
  slot.saveBtn.hidden = !hasUnsavedRecording(slot);
  slot.flipBtn.disabled = !slot.ready;
  slot.soundBtn.disabled = !slot.ready;
  slot.flipBtn.classList.toggle('on', slot.flip);
  slot.soundBtn.classList.toggle('on', !slot.muted);
  slot.soundBtn.textContent = slot.muted ? '🔇 音なし' : '🔊 音あり';
}

// ---- 撮影（スマホのカメラアプリを呼び出して撮る） ----
// 撮った動画は、カメラアプリによってはスマホに残らない。そのため欄の「💾 保存」で「ダウンロード」フォルダに保存できるようにする。
// 保存するときの名前を撮影したときに付けておき、あとで保存した動画を選び直しても、設定の記録が戻るようにする。
// パソコン（Windows など）の Chrome / Edge はカメラを呼び出せず、ファイル選びになるので、ボタンを出さない（CAN_CAPTURE）。

function hasUnsavedRecording(slot) {
  return !!slot.recorded && !slot.recordedSaved;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

// 撮影した動画に付ける名前：kendama_otehon_20261204_153012.mp4 のように
function recordingName(slot, file) {
  const d = new Date();
  const stamp = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(file.name || '');
  const t = (file.type || '').toLowerCase();
  const ext = m ? m[1].toLowerCase()
    : t.includes('webm') ? 'webm' : t.includes('3gpp') ? '3gp' : t.includes('quicktime') ? 'mov' : 'mp4';
  return 'kendama_' + (slot === B ? 'otehon' : 'jibun') + '_' + stamp + '.' + ext;
}

function saveRecording(slot) {
  const f = slot.recorded;
  if (!f) return;
  const url = URL.createObjectURL(f);
  const a = document.createElement('a');
  a.href = url;
  a.download = f.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  slot.recordedSaved = true;
  updateSlotButtons(slot);
  showMessage('「ダウンロード」フォルダに保存しました：' + f.name, 6000);
}

// 撮影した動画を保存しないまま閉じようとしたら、ブラウザに確かめてもらう
window.addEventListener('beforeunload', (e) => {
  if ([A, B].some((s) => s && hasUnsavedRecording(s))) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ---- 動画の読み込み ----
function loadFile(slot, input, fromCamera) {
  let file = input.files && input.files[0];
  if (!file) return;
  if (fromCamera) {
    try {
      file = new File([file], recordingName(slot, file), { type: file.type || 'video/mp4', lastModified: Date.now() });
    } catch (e) { /* 名前を付け直せなくても、そのまま使う */ }
  }
  slot.recorded = fromCamera ? file : null;
  slot.recordedSaved = false;
  if (playing) pauseBoth();
  if (slot.url) URL.revokeObjectURL(slot.url);

  const loadId = ++slot.loadId;
  slot.ready = false;
  slot.loading = true;
  slot.key = null; // 前の動画の記録に、初期状態を上書きしないように
  slot.start = null;
  slot.seekTarget = null;
  slot.pendingSeek = null;
  slot.frame = FRAME;
  slot.fps = null;
  // 比較画面の始まり・終わり・ループ範囲は初期値に戻す
  viewStart = viewEnd = loopIn = loopOut = null;
  // この動画の拡大・移動・反転・音も初期状態に戻す
  slot.zoom = 1;
  slot.panX = slot.panY = 0;
  slot.flip = false;
  slot.muted = true;
  slot.video.muted = true;
  applyView(slot);
  updateSlotButtons(slot);
  slot.url = URL.createObjectURL(file);
  slot.nameEl.textContent = file.name;
  slot.root.classList.remove('loaded');
  slot.video.src = slot.url;
  showMessage('');
  updatePrepUI(slot);
  updateButtons();

  slot.video.addEventListener('loadeddata', async () => {
    if (loadId !== slot.loadId) return;
    slot.root.classList.add('loaded', 'detecting');
    slot.timeEl.textContent = 'コマ数を確認中…';
    await detectFrameRate(slot);
    if (loadId !== slot.loadId) return; // 調べている間に別の動画が選ばれた
    slot.root.classList.remove('detecting');
    slot.ready = true;
    slot.loading = false;
    slot.video.playbackRate = speed / 10;
    resetStats();
    // 同じ動画（ファイル名＋サイズ＋長さ）を前にも使っていたら、そのときの設定に戻す
    restoreSettings(slot, videoKey(file, slot.video.duration));
    updatePrepUI(slot);
    updateSlotButtons(slot);
    updateButtons();
  }, { once: true });

  // 同じファイルを選び直しても change が起きるように空にしておく
  input.value = '';
}

function bothReady() {
  return A.ready && B.ready;
}

function bothStartsSet() {
  return bothReady() && A.start !== null && B.start !== null;
}

// 動画が1本だけ（もう片方は空で、読み込み中でもない）なら、その欄。そうでなければ null
function soloSlot() {
  if (A.ready && !B.ready && !B.loading) return A;
  if (B.ready && !A.ready && !A.loading) return B;
  return null;
}

// 比較画面へ進める・比較画面の操作ができる：2本とも開始点が決まっている、または動画1本だけ
function canCompare() {
  return bothStartsSet() || soloSlot() !== null;
}

// 開始点（決めていない1本のときは動画の最初）
function st(slot) {
  return slot.start === null ? 0 : slot.start;
}

// 比較画面で使っている動画
function activeSlots() {
  return F ? [M, F] : [M];
}

// ms を指定すると、その時間がたったらメッセージを消す
function showMessage(text, ms) {
  clearTimeout(messageTimer);
  message.textContent = text;
  if (text && ms) messageTimer = setTimeout(() => { message.textContent = ''; }, ms);
}

function clampTime(slot, t) {
  const d = slot.video.duration;
  return Math.max(0, Math.min(Number.isFinite(d) ? d : t, t));
}

// ---- 位置移動（移動中に次の要求が来たら最後の1件だけ覚えておく） ----
function requestSeek(slot, t) {
  if (!slot.ready) return;
  t = clampTime(slot, t);
  slot.seekTarget = t;
  if (slot.video.seeking) {
    slot.pendingSeek = t;
  } else {
    slot.video.currentTime = t;
  }
  updatePrepUI(slot);
}

function onSeeked(slot) {
  const v = slot.video;
  slot.shownTime = v.currentTime;
  if (slot.pendingSeek !== null) {
    const t = slot.pendingSeek;
    slot.pendingSeek = null;
    if (Math.abs(t - v.currentTime) > 0.0005) {
      v.currentTime = t;
      return;
    }
  }
  slot.seekTarget = null;
  updatePrepUI(slot);
}

// 今いる（または移動中の行き先の）時刻
function intendedTime(slot) {
  return slot.seekTarget !== null ? slot.seekTarget : slot.video.currentTime;
}

// ---- コマ数（1秒あたりのコマ数）を自動で調べる ----
// 動画を見えないようにして一瞬だけ再生し、画面に出たコマの時刻の間隔を測る。
// 調べられなかったときは FRAME（1/60秒）を使う。
function detectFrameRate(slot) {
  const v = slot.video;
  if (!HAS_RVFC) return Promise.resolve();
  return new Promise((resolve) => {
    const times = [];
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      v.removeEventListener('ended', finish);
      v.pause();
      v.muted = slot.muted; // 調べ終わったら音の設定を戻す
      v.currentTime = 0;
      const deltas = [];
      for (let i = 1; i < times.length; i++) {
        const d = times[i] - times[i - 1];
        if (d > 0.001) deltas.push(d);
      }
      if (deltas.length >= 3) {
        // スマホが重くてコマが飛ぶと間隔が2倍になるので、真ん中ではなく短い方から1/4の値を使う
        deltas.sort((x, y) => x - y);
        const typical = deltas[Math.floor(deltas.length / 4)];
        const raw = 1 / typical;
        const fps = FPS_CHOICES.reduce((best, f) => (Math.abs(f - raw) < Math.abs(best - raw) ? f : best));
        slot.fps = fps;
        slot.frame = 1 / fps;
      }
      resolve();
    };
    const onFrame = (_now, meta) => {
      if (finished) return;
      times.push(meta.mediaTime);
      if (times.length > DETECT_FRAMES) finish();
      else v.requestVideoFrameCallback(onFrame);
    };
    const timer = setTimeout(finish, DETECT_MAX_MS);
    v.addEventListener('ended', finish);
    v.playbackRate = 1;
    v.muted = true; // 調べるための一瞬の再生は、必ず音なしで
    v.requestVideoFrameCallback(onFrame);
    const p = v.play();
    if (p && p.catch) p.catch(finish);
  });
}

// ---- コマ送り：次／前のコマの「真ん中」の時刻へ移動 ----
function stepFrame(slot, dir) {
  if (!slot.ready) return;
  const f = slot.frame;
  const idx = Math.floor(intendedTime(slot) / f + 1e-6);
  requestSeek(slot, (idx + dir + 0.5) * f);
}

// ---- 準備モードの表示更新 ----
function updatePrepUI(slot) {
  if (mode !== 'prep') return;
  const v = slot.video;
  const ready = slot.ready;
  const d = v.duration;
  slot.seekEl.disabled = !ready;
  slot.stepBack.disabled = !ready;
  slot.stepFwd.disabled = !ready;
  slot.setStartBtn.disabled = !ready;

  if (!ready || !Number.isFinite(d)) {
    slot.timeEl.textContent = slot.root.classList.contains('detecting') ? 'コマ数を確認中…' : '—';
    slot.seekEl.value = 0;
    slot.startInfo.textContent = '開始点：未設定';
    slot.startInfo.classList.remove('set');
    slot.startMark.hidden = true;
    return;
  }

  const t = intendedTime(slot);
  slot.seekEl.max = d;
  if (!slot.dragging) slot.seekEl.value = t;
  slot.timeEl.textContent = t.toFixed(3) + '秒';

  const fpsText = slot.fps ? '　（' + slot.fps + 'fps）' : '';
  if (slot.start === null) {
    slot.startInfo.textContent = '開始点：未設定' + fpsText;
    slot.startInfo.classList.remove('set');
    slot.startMark.hidden = true;
  } else {
    slot.startInfo.textContent = '開始点：' + slot.start.toFixed(3) + '秒' + fpsText;
    slot.startInfo.classList.add('set');
    slot.startMark.hidden = false;
    // つまみの半径（約8px）ぶん内側にずらして、つまみの中心と印をそろえる
    slot.startMark.style.left = 'calc(8px + (100% - 16px) * ' + (slot.start / d) + ')';
  }
}

function updateButtons() {
  btnToCompare.disabled = !canCompare();
  if (soloSlot()) {
    prepGuide.textContent = '1本だけで比較へ進めます（2本選ぶと見比べられます）';
  } else if (!bothReady()) {
    prepGuide.textContent = '動画を選んでください（1本だけでも使えます）';
  } else if (!bothStartsSet()) {
    prepGuide.textContent = 'それぞれ技の始まりで「ここを開始点に」を押してください';
  } else {
    prepGuide.textContent = '開始点が決まりました。比較へ進めます';
  }
  btnPlay.disabled = !canCompare();
  btnPlay.textContent = playing ? '❚❚ 一時停止' : '▶ 再生';
}

// ---- モード切り替え ----
function setMode(m) {
  mode = m;
  document.body.classList.toggle('mode-prep', m === 'prep');
  document.body.classList.toggle('mode-compare', m === 'compare');
}

btnToCompare.addEventListener('click', () => {
  if (!canCompare()) return;
  // 2本なら 自分が基準・お手本を合わせる。1本ならその1本だけ
  const one = bothStartsSet() ? null : soloSlot();
  solo = one !== null;
  M = solo ? one : A;
  F = solo ? null : B;
  document.body.classList.toggle('solo', solo);
  for (const s of [A, B]) s.root.classList.toggle('unused', !activeSlots().includes(s));
  if (solo) restoreSoloRange();
  updateOverlayUI();
  setMode('compare');
  seekBothTo(0);
  resetStats();
  updateButtons();
  updateCompareUI();
  updateDebug();
});

btnToPrep.addEventListener('click', () => {
  if (playing) pauseBoth();
  setMode('prep');
  // 開始点の位置に表示する（開始点を決めていない1本のときは、今の位置のまま）
  for (const s of activeSlots()) if (s.start !== null) requestSeek(s, s.start);
  updatePrepUI(A);
  updatePrepUI(B);
  updateButtons();
});

// ---- 比較モード：開始点からの経過時間で2本をそろえる ----
function elapsed(slot) {
  return slot.video.currentTime - st(slot);
}

// 今の位置（開始点からの経過時間）。自分の動画が基準。移動中なら行き先で数える
function comparePos() {
  return intendedTime(M) - st(M);
}

// ---- 範囲（すべて開始点からの経過時間、2本共通） ----
// 2本とも映像がある範囲：開始点より前は短い方の頭まで、後ろは短い方の終わりまで
function fullMin() {
  return -Math.min(...activeSlots().map(st));
}
function fullMax() {
  return Math.max(0, Math.min(...activeSlots().map((s) => s.video.duration - st(s))));
}
function minGap() {
  return 2 * M.frame; // ループ範囲・始まり〜終わりは最低2コマ
}
function clampNum(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

// 始まり〜終わり（vs〜ve）とループ範囲（li〜lo）を、必ず正しい並びに収めて返す
function range() {
  const fm = fullMin();
  const fM = fullMax();
  const gap = minGap() - 1e-6; // 小数の計算誤差でちょうど2コマが「足りない」と判定されないように
  let vs = clampNum(viewStart === null ? 0 : viewStart, fm, fM);
  let ve = clampNum(viewEnd === null ? fM : viewEnd, fm, fM);
  if (ve - vs < gap) { vs = clampNum(0, fm, fM); ve = fM; }
  let li = clampNum(loopIn === null ? vs : loopIn, vs, ve);
  let lo = clampNum(loopOut === null ? ve : loopOut, vs, ve);
  if (lo - li < gap) { li = vs; lo = ve; }
  return { vs, ve, li, lo };
}

// 開始点から e 秒の位置へ2本そろえて移動（始まり〜終わりの中に収める）
function seekBothTo(e) {
  const r = range();
  e = clampNum(e, r.vs, r.ve);
  for (const s of activeSlots()) requestSeek(s, st(s) + e);
  updateCompareUI();
}

// 位置移動（続けて来た移動も含めて）が全部終わるまで待つ
function waitSettled(slot) {
  const v = slot.video;
  if (!v.seeking && slot.pendingSeek === null) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      v.removeEventListener('seeked', check);
      resolve();
    };
    const check = () => { if (!v.seeking && slot.pendingSeek === null) done(); };
    const timer = setTimeout(done, SEEK_WAIT_MAX_MS);
    v.addEventListener('seeked', check);
  });
}

async function playBoth() {
  if (!canCompare() || playing) return;
  playing = true;
  updateButtons();
  const slots = activeSlots();

  // 再生を始める位置：ループ ON ならループ範囲の外にいたらループ始から、
  // ループ OFF なら終わり（または動画の最後）で止まっていたら始まりから
  const r = range();
  const pos = comparePos();
  if (loopOn) {
    if (pos < r.li - END_EPS || pos >= r.lo - END_EPS) seekBothTo(r.li);
  } else if (slots.some((s) => s.video.ended) || pos >= r.ve - END_EPS) {
    seekBothTo(r.vs);
  }
  // 動き出す前に、合わせる方（F）を基準（M）と同じ経過時間にそろえる
  if (F) {
    const targetF = st(F) + comparePos();
    if (Math.abs(intendedTime(F) - targetF) > FRAME / 2) requestSeek(F, targetF);
  }
  // 2本とも位置移動が終わってから同時に動かす（動き出しのズレを減らす）
  await Promise.all(slots.map(waitSettled));
  if (!playing) return; // 待っている間に一時停止が押された

  applySpeed();
  for (const s of slots) s.shownTime = s.video.currentTime;
  settleUntil = performance.now() + SETTLE_MS;
  try {
    await Promise.all(slots.map((s) => s.video.play()));
  } catch (e) {
    playing = false;
    A.video.pause();
    B.video.pause();
    updateButtons();
    showMessage('再生を始められませんでした。もう一度「再生」を押してください。');
    return;
  }
  if (!playing) return;
  syncTick(); // 動き出した直後に1回すぐ補正
  startSync();
}

function pauseBoth() {
  playing = false;
  A.video.pause();
  B.video.pause();
  stopSync();
  applySpeed(); // 微調整した速度を元に戻す
  updateButtons();
  updateCompareUI();
  updateDebug();
}

// 再生を続けたまま e の位置に戻す（ループ・再生中の「始まりへ」）
async function restartFrom(e) {
  if (restarting) return;
  restarting = true;
  playing = false;
  A.video.pause();
  B.video.pause();
  stopSync();
  seekBothTo(e);
  try {
    await playBoth();
  } finally {
    restarting = false;
  }
}

// 止まる場所（ループ ON ならループ終、OFF なら終わり）に来たとき
function onReachEnd() {
  if (restarting) return;
  const r = range();
  if (loopOn) {
    restartFrom(r.li);
  } else {
    pauseBoth();
    seekBothTo(r.ve); // 2本ともちょうど終わりの位置にそろえる
  }
}

// 再生中、毎コマ「止まる場所に来たか」を確認する
function checkSectionEnd() {
  if (!playing || restarting || mode !== 'compare') return;
  if (activeSlots().some((s) => s.video.seeking)) return;
  const r = range();
  if (elapsed(M) >=(loopOn ? r.lo : r.ve) - END_EPS) onReachEnd();
}

btnPlay.addEventListener('click', () => {
  if (playing) pauseBoth();
  else playBoth();
});

// 「始まりへ」：ループ ON ならループ始、OFF なら始まりへ
btnRewind.addEventListener('click', () => {
  if (!canCompare()) return;
  const r = range();
  const e = loopOn ? r.li : r.vs;
  if (playing) restartFrom(e);
  else seekBothTo(e);
  resetStats();
  updateDebug();
});

// ---- 連動コマ送り（自分の動画の1コマ単位で2本同時に） ----
function stepBoth(dir) {
  if (!canCompare()) return;
  if (playing) pauseBoth();
  const f = M.frame;
  const idx = Math.floor(intendedTime(M) / f + 1e-6);
  seekBothTo((idx + dir + 0.5) * f - st(M));
}

// 押した瞬間に1回 action。押し続けると連続で action（準備・比較の「1コマ」ボタンで共通）
function setupHold(btn, action) {
  let delayTimer = null;
  let repeatTimer = null;
  const stop = () => {
    clearTimeout(delayTimer);
    clearInterval(repeatTimer);
    delayTimer = repeatTimer = null;
  };
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    stop();
    action();
    delayTimer = setTimeout(() => {
      repeatTimer = setInterval(action, HOLD_REPEAT_MS);
    }, HOLD_DELAY_MS);
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(ev, stop);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}
setupHold(btnStepBack, () => stepBoth(-1));
setupHold(btnStepFwd, () => stepBoth(+1));

// ---- 自作シークバー：上段で今の位置（●）、下段でループ範囲の印（◆）を動かす ----
const barTrack = bar.querySelector('.bar-track');
const barHandles = bar.querySelector('.bar-handles');

// 指の横位置 → 開始点からの経過時間（始まり〜終わりの中）
function posFromX(clientX) {
  const rect = barTrack.getBoundingClientRect();
  const ratio = clampNum((clientX - rect.left) / rect.width, 0, 1);
  const r = range();
  return r.vs + ratio * (r.ve - r.vs);
}

function applyBarDrag(clientX) {
  const e = posFromX(clientX);
  const r = range();
  const gap = minGap();
  if (barDrag === 'in') {
    loopIn = clampNum(e, r.vs, r.lo - gap);
    loopOut = r.lo;
    seekBothTo(loopIn);      // ◆の位置の映像を2本そろって見せる
  } else if (barDrag === 'out') {
    loopOut = clampNum(e, r.li + gap, r.ve);
    loopIn = r.li;
    seekBothTo(loopOut);
  } else {
    seekBothTo(e);
  }
}

bar.addEventListener('pointerdown', (ev) => {
  if (!canCompare()) return;
  ev.preventDefault();
  if (playing) pauseBoth();
  try { bar.setPointerCapture(ev.pointerId); } catch (e) { /* 何もしない */ }
  if (ev.clientY >= barHandles.getBoundingClientRect().top - 2) {
    // 下段：近い方の◆をつかむ
    const r = range();
    const e = posFromX(ev.clientX);
    const dIn = Math.abs(e - r.li);
    const dOut = Math.abs(e - r.lo);
    if (dIn < dOut) barDrag = 'in';
    else if (dOut < dIn) barDrag = 'out';
    else barDrag = e <= r.li ? 'in' : 'out'; // 2つが重なっているときは指のある側
  } else {
    barDrag = 'head';
  }
  loopInMark.classList.toggle('active', barDrag === 'in');
  loopOutMark.classList.toggle('active', barDrag === 'out');
  applyBarDrag(ev.clientX);
});
bar.addEventListener('pointermove', (ev) => {
  if (barDrag) applyBarDrag(ev.clientX);
});
const endBarDrag = () => {
  barDrag = null;
  loopInMark.classList.remove('active');
  loopOutMark.classList.remove('active');
  updateCompareUI();
};
bar.addEventListener('pointerup', endBarDrag);
bar.addEventListener('pointercancel', endBarDrag);
bar.addEventListener('contextmenu', (e) => e.preventDefault());

// ---- 始まり・終わり・ループ ----
btnSetViewStart.addEventListener('click', () => {
  if (!canCompare()) return;
  const r = range();
  const pos = comparePos();
  if (pos > r.ve - minGap()) {
    showMessage('終わりに近すぎます。終わりより前で押してください', 3000);
    return;
  }
  viewStart = pos;
  viewEnd = r.ve;
  loopIn = loopOut = null; // ループ範囲は始まり〜終わり全体に戻す
  showMessage('');
  updateCompareUI();
});

btnSetViewEnd.addEventListener('click', () => {
  if (!canCompare()) return;
  const r = range();
  const pos = comparePos();
  if (pos < r.vs + minGap()) {
    showMessage('始まりに近すぎます。始まりより後ろで押してください', 3000);
    return;
  }
  viewStart = r.vs;
  viewEnd = pos;
  loopIn = loopOut = null;
  showMessage('');
  updateCompareUI();
});

// 全体を表示：2本とも映像がある範囲全部（開始点より前も）
btnViewAll.addEventListener('click', () => {
  if (!canCompare()) return;
  viewStart = fullMin();
  viewEnd = fullMax();
  loopIn = loopOut = null;
  updateCompareUI();
});

btnLoop.addEventListener('click', () => {
  loopOn = !loopOn;
  updateCompareUI();
});

// ---- 重ねて表示（見た目だけの切り替え。再生・同期には触らない） ----
function updateOverlayUI() {
  document.body.classList.toggle('overlay', overlayOn && !solo); // 1本だけのときは重ねない
  document.body.style.setProperty('--overlay-opacity', String(overlayOpacity));
  overlayRow.hidden = !overlayOn;
  btnOverlay.innerHTML = '重ねる<br>' + (overlayOn ? 'ON' : 'OFF');
  btnOverlay.classList.toggle('on', overlayOn);
  overlayOpacityEl.value = String(Math.round(overlayOpacity * 100));
  overlayOpacityLabel.textContent = Math.round(overlayOpacity * 100) + '%';
  btnMoveTarget.innerHTML = '動かす：<br>' + (overlayMoveBoth ? '2本' : 'お手本');
  btnMoveTarget.classList.toggle('on', overlayMoveBoth);
  updateResetButtons();
}

btnOverlay.addEventListener('click', () => {
  overlayOn = !overlayOn;
  updateOverlayUI();
});

overlayOpacityEl.addEventListener('input', () => {
  overlayOpacity = Math.max(0, Math.min(1, parseInt(overlayOpacityEl.value, 10) / 100));
  updateOverlayUI();
});

btnMoveTarget.addEventListener('click', () => {
  overlayMoveBoth = !overlayMoveBoth;
  updateOverlayUI();
});

// ---- 並び方（縦向きのとき 上下 ⇔ 左右）。見た目だけの切り替え。横向きではボタンを隠し、いつも左右 ----
function updateLayoutUI() {
  document.body.classList.toggle('layout-lr', layoutLR);
  for (const b of layoutButtons) {
    b.innerHTML = '並び<br>' + (layoutLR ? '左右' : '上下');
    b.classList.toggle('on', layoutLR);
  }
}

for (const b of layoutButtons) {
  b.addEventListener('click', () => {
    layoutLR = !layoutLR;
    updateLayoutUI();
  });
}

// ---- 比較モードの表示更新 ----
function fmtSec(x, digits) {
  return (x < -0.0005 ? '−' : '') + Math.abs(x).toFixed(digits);
}

function updateCompareUI() {
  if (mode !== 'compare' || !canCompare()) return;
  const r = range();
  const span = r.ve - r.vs || 1;
  const pct = (x) => (clampNum((x - r.vs) / span, 0, 1) * 100) + '%';
  const pos = clampNum(comparePos(), r.vs, r.ve);

  barHead.style.left = pct(pos);
  barLoop.style.left = pct(r.li);
  barLoop.style.width = ((r.lo - r.li) / span * 100) + '%';
  loopInMark.style.left = pct(r.li);
  loopOutMark.style.left = pct(r.lo);
  bar.classList.toggle('loop-on', loopOn);

  sectionPosEl.textContent = fmtSec(pos, 3) + '秒';
  sectionRangeEl.textContent = '始まり ' + fmtSec(r.vs, 2) + ' 〜 終わり ' + fmtSec(r.ve, 2) + '秒';
  loopRangeEl.textContent = 'ループ ' + fmtSec(r.li, 2) + '〜' + fmtSec(r.lo, 2) + '秒';
  loopRangeEl.classList.toggle('on', loopOn);
  btnLoop.innerHTML = 'ループ<br>' + (loopOn ? 'ON' : 'OFF');
  btnLoop.classList.toggle('on', loopOn);
}

// ---- 速度 ----
function applySpeed() {
  const rate = speed / 10;
  A.video.playbackRate = rate;
  B.video.playbackRate = rate;
  speedLabel.textContent = rate.toFixed(1) + '倍';
  btnSpeedDown.disabled = speed <= SPEED_MIN;
  btnSpeedUp.disabled = speed >= SPEED_MAX;
}

btnSpeedDown.addEventListener('click', () => {
  speed = Math.max(SPEED_MIN, speed - 1);
  applySpeed();
});
btnSpeedUp.addEventListener('click', () => {
  speed = Math.min(SPEED_MAX, speed + 1);
  applySpeed();
});

// ---- ズレ補正（A を基準に B を合わせる） ----
function startSync() {
  stopSync();
  syncTimer = setInterval(syncTick, SYNC_INTERVAL_MS);
}

function stopSync() {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = null;
}

function syncTick() {
  if (!playing) return;
  const base = speed / 10;
  if (!F) return; // 動画1本だけ：合わせる相手がいない
  if (!syncOn) {
    B.video.playbackRate = base;
    return;
  }
  // 最後まで来た・位置合わせの途中なら何もしない
  if (B.video.ended || A.video.ended || B.video.seeking || A.video.seeking) return;
  if (A.pendingSeek !== null || B.pendingSeek !== null) return;

  const target = B.start + elapsed(A);
  if (target < 0 || target > B.video.duration) return;
  const drift = B.video.currentTime - target; // ＋なら B が先行
  if (Math.abs(drift) > HARD_SYNC_SEC) {
    // 大きくずれた：位置を直接合わせる
    B.video.currentTime = target;
    B.video.playbackRate = base;
    hardJumps++;
    settleUntil = performance.now() + SETTLE_MS;
  } else if (Math.abs(drift) > SOFT_SYNC_SEC) {
    // 少しずれた：B の速度をわずかに変えて追いつかせる
    const adj = Math.max(-SOFT_MAX, Math.min(SOFT_MAX, -drift * SOFT_GAIN / base));
    B.video.playbackRate = base * (1 + adj);
  } else {
    B.video.playbackRate = base;
  }
}

btnSync.addEventListener('click', () => {
  syncOn = !syncOn;
  btnSync.textContent = 'ズレ補正 ' + (syncOn ? 'ON' : 'OFF');
  btnSync.classList.toggle('off', !syncOn);
  if (!syncOn) B.video.playbackRate = speed / 10;
  resetStats();
});

// ---- ズレ表示 ----
// 実際に画面に出ているコマの時刻を取る（Chrome の requestVideoFrameCallback）
function watchFrames(slot) {
  if (!HAS_RVFC) return;
  const v = slot.video;
  const onFrame = (_now, meta) => {
    slot.shownTime = meta.mediaTime;
    v.requestVideoFrameCallback(onFrame);
  };
  v.requestVideoFrameCallback(onFrame);
}

// 開始点からの経過時間（再生中は画面に出ているコマ、止まっているときは currentTime で）
function shownElapsed(slot) {
  const t = playing && HAS_RVFC ? slot.shownTime : slot.video.currentTime;
  return t - st(slot);
}

function resetStats() {
  maxDrift = 0;
  hardJumps = 0;
}

function droppedText(v) {
  if (!v.getVideoPlaybackQuality) return '—';
  const q = v.getVideoPlaybackQuality();
  return q.droppedVideoFrames + '/' + q.totalVideoFrames;
}

// 表示の書き換えは 0.1秒ごと（スマホの負担を減らす）。最大ズレは毎コマ記録する。
const DEBUG_REFRESH_MS = 100;
let lastDebugDraw = 0;

function trackMaxDrift() {
  if (!playing || mode !== 'compare' || !bothStartsSet()) return;
  if (performance.now() < settleUntil || A.video.seeking || B.video.seeking) return;
  maxDrift = Math.max(maxDrift, Math.abs(shownElapsed(B) - shownElapsed(A)));
}

function updateDebug() {
  if (!debugOn || mode !== 'compare') return;
  if (!bothStartsSet()) {
    dbg.drift.textContent = '—';
    dbg.drift.className = '';
    dbg.times.textContent = '—';
    dbg.max.textContent = '—';
    dbg.jumps.textContent = '0';
    dbg.dropped.textContent = '—';
    return;
  }
  const eA = shownElapsed(A);
  const eB = shownElapsed(B);
  const drift = eB - eA;
  const absDrift = Math.abs(drift);

  const frames = absDrift / FRAME;
  const sign = drift > 0 ? '+' : drift < 0 ? '−' : '±';
  dbg.drift.textContent = sign + Math.round(absDrift * 1000) + 'ms（約' + frames.toFixed(1) + 'コマ）';
  // ±1コマは測り方の誤差の範囲なので緑のまま
  dbg.drift.className = frames < 1.5 ? 'ok' : frames < 3 ? 'warn' : 'bad';
  dbg.times.textContent = eA.toFixed(3) + ' / ' + eB.toFixed(3) + '秒';
  dbg.max.textContent = Math.round(maxDrift * 1000) + 'ms（約' + (maxDrift / FRAME).toFixed(1) + 'コマ）';
  dbg.jumps.textContent = String(hardJumps);
  dbg.dropped.textContent = droppedText(A.video) + ' ・ ' + droppedText(B.video);
}

let lastUiDraw = 0;

// 毎コマ動く見張り役：区間の終わりの確認、最大ズレの記録、表示の書き換え
function debugLoop(now) {
  checkSectionEnd();
  trackMaxDrift();
  if (now - lastDebugDraw >= DEBUG_REFRESH_MS) {
    lastDebugDraw = now;
    updateDebug();
  }
  if (now - lastUiDraw >= UI_REFRESH_MS) {
    lastUiDraw = now;
    updateCompareUI();
  }
  requestAnimationFrame(debugLoop);
}
requestAnimationFrame(debugLoop);

btnDebug.addEventListener('click', () => {
  debugOn = !debugOn;
  debugBox.classList.toggle('hidden', !debugOn);
  btnDebug.textContent = 'ズレ表示 ' + (debugOn ? 'ON' : 'OFF');
  btnDebug.classList.toggle('off', !debugOn);
  updateDebug();
});

// ---- 設定の記録と復元 ----
// このスマホのブラウザの中（localStorage）にだけ記録する。動画そのものは保存しない。
// ・動画ごと：開始点・拡大率・表示位置・左右反転・音、それに最後に使った速度・重ねる（ON/OFF・濃さ・動かす対象）
// ・2本の組み合わせごと：上の速度・重ねるに加えて、始まり／終わり／ループ範囲・ループ ON/OFF
//   （始まりなどは2本の開始点からの時間なので、同じ組み合わせのときだけ戻す）
// ・アプリ全体：並び方（上下／左右）
const STORE_KEY = 'kendama-v2-settings';
const V1_STORE_KEY = 'kendama-settings-v1'; // v1 の記録。v2 の記録がまだないときだけ読んで引き継ぐ（v1 の記録は変えない）
const STORE_MAX = 50;            // 覚えておく動画・組み合わせの数（古いものから忘れる）
const SAVE_INTERVAL_MS = 1000;   // 変わっていたら記録する間隔
const RESTORE_MESSAGE_MS = 4000;

function emptyStore() {
  return { layoutLR: false, videos: {}, pairs: {} };
}

function readStore() {
  try {
    let raw = localStorage.getItem(STORE_KEY);
    if (raw === null) raw = localStorage.getItem(V1_STORE_KEY);
    const s = JSON.parse(raw || 'null');
    if (s && typeof s === 'object') {
      const obj = (x) => (x && typeof x === 'object' ? x : {});
      return { layoutLR: s.layoutLR === true, videos: obj(s.videos), pairs: obj(s.pairs) };
    }
  } catch (e) { /* 読めなければ記録なしとして始める */ }
  return emptyStore();
}

function writeStore() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch (e) { /* 記録できなくてもアプリはそのまま使える */ }
}

const store = readStore();
let lastSavedSig = '';

// 動画の名札：ファイル名＋サイズ＋長さ（1/1000秒単位）
function videoKey(file, duration) {
  return file.name + '|' + file.size + '|' + Math.round((duration || 0) * 1000);
}
function pairKey() {
  return A.key && B.key ? A.key + '||' + B.key : null; // 自分＋お手本の順
}

// 記録から読んだ値を、正しい範囲の数に直す（おかしな値なら def）
function numIn(x, lo, hi, def) {
  return typeof x === 'number' && Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : def;
}
function numOrNull(x) {
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

function sharedSettings() {
  return { speed, overlayOn, overlayOpacity, overlayMoveBoth };
}
function slotSettings(slot) {
  return { start: slot.start, zoom: slot.zoom, panX: slot.panX, panY: slot.panY, flip: slot.flip, muted: slot.muted };
}
function rangeSettings() {
  return { viewStart, viewEnd, loopIn, loopOut, loopOn };
}

// 速度・重ねるの設定を戻す
function applySharedSettings(r) {
  speed = Math.round(numIn(r.speed, SPEED_MIN, SPEED_MAX, speed));
  overlayOn = typeof r.overlayOn === 'boolean' ? r.overlayOn : overlayOn;
  overlayOpacity = numIn(r.overlayOpacity, 0, 1, overlayOpacity);
  overlayMoveBoth = typeof r.overlayMoveBoth === 'boolean' ? r.overlayMoveBoth : overlayMoveBoth;
  applySpeed();
  updateOverlayUI();
}

// 動画を読み込み終えたときに呼ぶ。前の記録があれば、その動画の設定を戻す
function restoreSettings(slot, key) {
  const rec = store.videos[key];
  let restored = false;
  if (rec && typeof rec === 'object') {
    const d = slot.video.duration;
    const start = numOrNull(rec.start);
    slot.start = start !== null && start >= 0 && start <= d ? start : null;
    slot.zoom = numIn(rec.zoom, ZOOM_MIN, ZOOM_MAX, 1);
    slot.panX = numIn(rec.panX, -10, 10, 0);
    slot.panY = numIn(rec.panY, -10, 10, 0);
    slot.flip = rec.flip === true;
    slot.muted = rec.muted !== false;
    slot.video.muted = slot.muted;
    clampPan(slot);
    applyView(slot);
    updateSlotButtons(slot);
    if (slot.start !== null) requestSeek(slot, slot.start); // 開始点の映像を見せる
    restored = slot.start !== null || viewChanged(slot) || slot.flip || !slot.muted;
  }
  slot.key = key; // ここから先の変更をこの動画の記録に書く

  // 2本そろったら、速度・重ねる・始まり／終わり／ループを戻す
  if (bothReady() && A.key && B.key) {
    const pair = store.pairs[pairKey()];
    if (pair && typeof pair === 'object') {
      applySharedSettings(pair);
      viewStart = numOrNull(pair.viewStart);
      viewEnd = numOrNull(pair.viewEnd);
      loopIn = numOrNull(pair.loopIn);
      loopOut = numOrNull(pair.loopOut);
      loopOn = pair.loopOn === true;
      restored = true;
    } else {
      // 初めての組み合わせ：2本の記録のうち新しい方の速度・重ねるを使う
      const recs = [store.videos[A.key], store.videos[B.key]].filter((r) => r && typeof r === 'object');
      recs.sort((x, y) => (y.t || 0) - (x.t || 0));
      if (recs.length) applySharedSettings(recs[0]);
    }
  } else if (rec && typeof rec === 'object') {
    // 1本目：この動画の記録の速度・重ねるを戻す（2本目を読み込めば組み合わせの記録が優先）
    applySharedSettings(rec);
  }
  if (restored) showMessage('前回の設定に戻しました', RESTORE_MESSAGE_MS);
}

// 1本だけで比較へ進んだとき、始まり等がまだ初期値なら、その動画の「1本用」の記録から戻す
function restoreSoloRange() {
  if (viewStart !== null || viewEnd !== null || loopIn !== null || loopOut !== null) return;
  const rec = M.key && store.videos[M.key];
  const r = rec && typeof rec === 'object' && rec.solo;
  if (!r || typeof r !== 'object') return;
  viewStart = numOrNull(r.viewStart);
  viewEnd = numOrNull(r.viewEnd);
  loopIn = numOrNull(r.loopIn);
  loopOut = numOrNull(r.loopOut);
  loopOn = r.loopOn === true;
}

// 古い記録から忘れて、STORE_MAX 件に収める
function trimRecords(map) {
  const keys = Object.keys(map);
  if (keys.length <= STORE_MAX) return;
  const time = (k) => (map[k] && typeof map[k].t === 'number' ? map[k].t : 0);
  keys.sort((x, y) => time(y) - time(x));
  for (const k of keys.slice(STORE_MAX)) delete map[k];
}

// 今の設定が前回記録したときから変わっていたら記録する
function saveSettings() {
  const shared = sharedSettings();
  const items = [];
  for (const s of [A, B]) {
    if (!s.ready || !s.key) continue;
    const rec = Object.assign(slotSettings(s), shared);
    // 1本用の始まり／終わり／ループ：1本で比較しているときだけ書き、ほかのときは前の値を残す
    const old = store.videos[s.key];
    if (mode === 'compare' && solo && s === M) rec.solo = rangeSettings();
    else if (old && typeof old === 'object' && old.solo) rec.solo = old.solo;
    items.push(['videos', s.key, rec]);
  }
  const pk = pairKey();
  if (pk && bothReady()) items.push(['pairs', pk, Object.assign(rangeSettings(), shared)]);
  const sig = JSON.stringify([layoutLR, items]);
  if (sig === lastSavedSig) return;
  lastSavedSig = sig;
  const now = Date.now();
  store.layoutLR = layoutLR;
  for (const [kind, key, rec] of items) {
    rec.t = now;
    store[kind][key] = rec;
  }
  trimRecords(store.videos);
  trimRecords(store.pairs);
  writeStore();
}

setInterval(saveSettings, SAVE_INTERVAL_MS);
// アプリを閉じる・別のアプリに切り替えるときにも記録する
document.addEventListener('visibilitychange', () => { if (document.hidden) saveSettings(); });
window.addEventListener('pagehide', saveSettings);

// ---- ホーム画面に追加（PWA） ----
// 部品の控えを持つ係（sw.js）を登録する。ネットがないときでもホーム画面から開けるように
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    try {
      navigator.serviceWorker.register('./sw.js').catch(() => { /* 登録できなくてもアプリはそのまま使える */ });
    } catch (e) { /* 同上 */ }
  });
}

// Chrome が「追加できる」と知らせてきたときだけ「ホーム画面に追加」ボタンを出す
const btnInstall = $('btnInstall');
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); // Chrome が自分で出す案内の代わりに、このボタンで追加してもらう
  installPrompt = e;
  btnInstall.hidden = false;
});
btnInstall.addEventListener('click', async () => {
  if (!installPrompt) return;
  const p = installPrompt;
  installPrompt = null;
  btnInstall.hidden = true;
  try {
    await p.prompt();
  } catch (e) { /* 何もしない（メニューからも追加できる） */ }
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  btnInstall.hidden = true;
});

// ---- 初期表示 ----
layoutLR = store.layoutLR; // 前回の並び方
setMode('prep');
applySpeed();
updatePrepUI(A);
updatePrepUI(B);
updateButtons();
updateOverlayUI();
updateLayoutUI();
