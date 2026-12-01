'use strict';

/* =====================================================================
 * けん玉 動画比較アプリ － 1. 動作確認版
 * 2本の動画を選ぶ → 同時に再生・一時停止 → 速度 0.1〜1.0倍
 * 上（A）を基準（マスター）にして、下（B）のズレを一定間隔で補正する。
 * ===================================================================== */

// ---- 調整しやすい定数 ----
const FRAME = 1 / 60;            // 1コマの長さ（秒）
const SPEED_MIN = 1;             // 速度は「0.1倍」単位の整数で持つ（1 = 0.1倍）
const SPEED_MAX = 10;            // 10 = 1.0倍
const SPEED_DEFAULT = 5;         // 0.5倍
const SYNC_INTERVAL_MS = 200;    // ズレ補正の間隔
const HARD_SYNC_SEC = 0.1;       // これより大きくずれたら位置を直接合わせる
const SOFT_SYNC_SEC = FRAME / 2; // これより大きくずれたら速度を微調整して追いつかせる
const SOFT_GAIN = 0.5;           // 微調整の強さ（ズレ1秒あたりの速度補正率）
const SOFT_MAX = 0.1;            // 微調整は元の速度の ±10% まで

// ---- 画面の部品 ----
const $ = (id) => document.getElementById(id);
const btnPlay = $('btnPlay');
const btnRewind = $('btnRewind');
const btnSpeedDown = $('btnSpeedDown');
const btnSpeedUp = $('btnSpeedUp');
const btnDebug = $('btnDebug');
const btnSync = $('btnSync');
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
let speed = SPEED_DEFAULT;
let playing = false;
let syncOn = true;
let debugOn = true;
let syncTimer = null;
let maxDrift = 0;
let hardJumps = 0;
let settleUntil = 0; // 再生開始・位置合わせの直後は最大ズレを記録しない（表示が追いつくまで）
const SETTLE_MS = 300;

function makeSlot(id) {
  const root = $(id);
  const slot = {
    root,
    video: root.querySelector('video'),
    input: root.querySelector('input[type=file]'),
    nameEl: root.querySelector('.name'),
    url: null,
    ready: false,
    shownTime: 0, // 実際に画面に出ているコマの時刻（分かる場合）
  };
  slot.input.addEventListener('change', () => loadFile(slot));
  slot.video.addEventListener('ended', () => { if (playing) pauseBoth(); });
  slot.video.addEventListener('seeked', () => { slot.shownTime = slot.video.currentTime; });
  slot.video.addEventListener('error', () => {
    if (!slot.url) return;
    slot.ready = false;
    slot.root.classList.remove('loaded');
    showMessage('この動画は再生できない形式のようです。別の動画を選んでください。');
    updatePlayButton();
  });
  watchFrames(slot);
  return slot;
}

const A = makeSlot('slotA'); // 上：自分（基準）
const B = makeSlot('slotB'); // 下：お手本

// ---- 動画の読み込み ----
function loadFile(slot) {
  const file = slot.input.files && slot.input.files[0];
  if (!file) return;
  if (playing) pauseBoth();
  if (slot.url) URL.revokeObjectURL(slot.url);

  slot.ready = false;
  slot.url = URL.createObjectURL(file);
  slot.nameEl.textContent = file.name;
  slot.video.src = slot.url;
  slot.video.playbackRate = speed / 10;
  showMessage('');
  updatePlayButton();

  slot.video.addEventListener('loadeddata', () => {
    slot.ready = true;
    slot.root.classList.add('loaded');
    slot.video.playbackRate = speed / 10;
    resetStats();
    updatePlayButton();
    updateDebug();
  }, { once: true });

  // 同じファイルを選び直しても change が起きるように空にしておく
  slot.input.value = '';
}

function bothReady() {
  return A.ready && B.ready;
}

function updatePlayButton() {
  btnPlay.disabled = !bothReady();
  btnPlay.textContent = playing ? '❚❚ 一時停止' : '▶ 再生';
}

function showMessage(text) {
  message.textContent = text;
}

// ---- 再生・一時停止 ----
async function playBoth() {
  if (!bothReady()) return;
  // どちらかが最後まで来ていたら最初から
  if (A.video.ended || B.video.ended) seekBoth(0);
  // 動き出す前に B を A の位置にそろえる
  if (Math.abs(B.video.currentTime - A.video.currentTime) > FRAME / 2) {
    B.video.currentTime = Math.min(A.video.currentTime, B.video.duration || Infinity);
  }
  applySpeed();
  A.shownTime = A.video.currentTime;
  B.shownTime = B.video.currentTime;
  settleUntil = performance.now() + SETTLE_MS;
  playing = true;
  updatePlayButton();
  try {
    await Promise.all([A.video.play(), B.video.play()]);
  } catch (e) {
    playing = false;
    A.video.pause();
    B.video.pause();
    updatePlayButton();
    showMessage('再生を始められませんでした。もう一度「再生」を押してください。');
    return;
  }
  startSync();
}

function pauseBoth() {
  playing = false;
  A.video.pause();
  B.video.pause();
  stopSync();
  applySpeed(); // 微調整した速度を元に戻す
  updatePlayButton();
  updateDebug();
}

function seekBoth(t) {
  A.video.currentTime = t;
  B.video.currentTime = t;
}

btnPlay.addEventListener('click', () => {
  if (playing) pauseBoth();
  else playBoth();
});

btnRewind.addEventListener('click', () => {
  if (!bothReady()) return;
  seekBoth(0);
  resetStats();
  updateDebug();
});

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
  if (!syncOn) {
    B.video.playbackRate = base;
    return;
  }
  // 最後まで来た・位置合わせの途中なら何もしない
  if (B.video.ended || A.video.ended || B.video.seeking || A.video.seeking) return;

  const drift = B.video.currentTime - A.video.currentTime; // ＋なら B が先行
  if (Math.abs(drift) > HARD_SYNC_SEC) {
    // 大きくずれた：位置を直接合わせる
    B.video.currentTime = A.video.currentTime;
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
  const v = slot.video;
  if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) return;
  const onFrame = (_now, meta) => {
    slot.shownTime = meta.mediaTime;
    v.requestVideoFrameCallback(onFrame);
  };
  v.requestVideoFrameCallback(onFrame);
}

function shownTime(slot) {
  // 再生中は画面に出ているコマの時刻、止まっているときは currentTime
  if (playing && 'requestVideoFrameCallback' in HTMLVideoElement.prototype) {
    return slot.shownTime;
  }
  return slot.video.currentTime;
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
  if (!playing || !bothReady()) return;
  if (performance.now() < settleUntil || A.video.seeking || B.video.seeking) return;
  maxDrift = Math.max(maxDrift, Math.abs(shownTime(B) - shownTime(A)));
}

function updateDebug() {
  if (!debugOn) return;
  if (!bothReady()) {
    dbg.drift.textContent = '—';
    dbg.drift.className = '';
    dbg.times.textContent = '—';
    dbg.max.textContent = '—';
    dbg.jumps.textContent = '0';
    dbg.dropped.textContent = '—';
    return;
  }
  const tA = shownTime(A);
  const tB = shownTime(B);
  const drift = tB - tA;
  const absDrift = Math.abs(drift);

  const frames = absDrift / FRAME;
  const sign = drift > 0 ? '+' : drift < 0 ? '−' : '±';
  dbg.drift.textContent = sign + Math.round(absDrift * 1000) + 'ms（約' + frames.toFixed(1) + 'コマ）';
  // ±1コマは測り方の誤差の範囲なので緑のまま
  dbg.drift.className = frames < 1.5 ? 'ok' : frames < 3 ? 'warn' : 'bad';
  dbg.times.textContent = tA.toFixed(3) + ' / ' + tB.toFixed(3) + '秒';
  dbg.max.textContent = Math.round(maxDrift * 1000) + 'ms（約' + (maxDrift / FRAME).toFixed(1) + 'コマ）';
  dbg.jumps.textContent = String(hardJumps);
  dbg.dropped.textContent = droppedText(A.video) + ' ・ ' + droppedText(B.video);
}

function debugLoop(now) {
  trackMaxDrift();
  if (now - lastDebugDraw >= DEBUG_REFRESH_MS) {
    lastDebugDraw = now;
    updateDebug();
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

// ---- 初期表示 ----
applySpeed();
updatePlayButton();
updateDebug();
