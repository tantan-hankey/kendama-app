'use strict';

/* =====================================================================
 * 切り取りの画面（v2）
 * 動画を撮る・選ぶと、欄に読み込む前にこの画面を出す。
 * ・シークバーと「1コマ」ボタンで位置を探し、「ここを始めに」「ここを終わりに」で使う部分を決める
 * ・「✂ 切り取って保存」：その部分だけの短い動画（mp4）を作り、「ダウンロード」フォルダに保存して、欄に読み込む
 * ・「切り取らずに使う」：これまで通り、そのまま欄に読み込む
 * ・「やめる」：何も読み込まない
 * 短い動画を作るのには、借りた部品 mediabunny（vendor/）を使う。押したときだけ読み込む。
 * 画質を保つため、できるときは作り直さずにそのまま写す。始めの位置が動画の区切りから離れているときは、
 * 部品が作り直す（画質は少し落ちるが、始めの位置はぴったり）。作り直せない機種では、少し前の区切りから写す。
 * 動画はスマホの中だけで扱い、外へは送らない。
 * ===================================================================== */

const TRIM_COPY_TOLERANCE = 0.03;  // 始めの位置がこの秒数以内で区切りと合えば、作り直さずに写す（音の区切りも、このくらいのずれなら写す）
const TRIM_MIN_FRAMES = 2;         // 切り取る長さの最小（コマ数）

const trimEl = $('trim');
const trimVideo = $('trimVideo');
const trimSeek = $('trimSeek');
const trimRangeBar = $('trimRangeBar');
const trimTime = $('trimTime');
const trimRangeText = $('trimRangeText');
const trimPlayBtn = $('trimPlay');
const trimSaveBtn = $('trimSave');
const trimBusyEl = $('trimBusy');
const trimBusyText = $('trimBusyText');
const trimFlipBtn = $('trimFlip');

const trim = {
  slot: null,        // 読み込む先の欄
  file: null,        // 撮った・選んだ動画
  url: null,
  ready: false,
  inT: 0,            // 始め（秒）
  outT: null,        // 終わり（秒）
  // コマ数を調べる仕組み（detectFrameRate）を、欄と同じ形で使うための入れ物
  probe: { video: trimVideo, muted: true, fps: null, frame: FRAME },
  conv: null,        // 切り取り中の処理
  busy: false,
  playing: false,
  seeking: false,
  pendingSeek: null,
  loadId: 0,
  flip: false,        // 左右反転（見え方だけ。欄に読み込むときにその欄の「⇆ 反転」にする）
};

function trimFrame() {
  return trim.probe.frame || FRAME;
}

function trimDuration() {
  const d = trimVideo.duration;
  return Number.isFinite(d) ? d : 0;
}

// ---- 開く・閉じる ----
function openTrim(slot, file) {
  const loadId = ++trim.loadId;
  trim.slot = slot;
  trim.file = file;
  trim.ready = false;
  trim.inT = 0;
  trim.outT = null;
  trim.probe.fps = null;
  trim.probe.frame = FRAME;
  trim.playing = false;
  trim.pendingSeek = null;
  trim.seeking = false;
  setTrimFlip(false);
  if (trim.url) URL.revokeObjectURL(trim.url);
  trim.url = URL.createObjectURL(file);
  $('trimTitle').textContent = '切り取り（' + (slot === B ? 'お手本' : '自分') + '）';
  trimEl.hidden = false;
  document.body.classList.add('trimming');
  setTrimBusy(false);
  trimTime.textContent = '読み込み中…';
  updateTrimUI();
  trimVideo.src = trim.url;
  fillTrimDest(libKindOf(slot), takePendingDest(libKindOf(slot)));
  trimVideo.addEventListener('loadeddata', async () => {
    if (loadId !== trim.loadId) return;
    trimTime.textContent = 'コマ数を確認中…';
    await detectFrameRate(trim.probe);
    if (loadId !== trim.loadId) return;
    trim.ready = true;
    trim.outT = trimDuration();
    // 前にもこの動画を使っていたら、そのときの左右反転から始める
    try {
      const rec = store.videos[findVideoKey(file, trimDuration())];
      setTrimFlip(!!(rec && rec.flip === true));
    } catch (e) { /* 記録が読めなければ反転なし */ }
    trimVideo.currentTime = 0;
    updateTrimUI();
  }, { once: true });
  // 部品は時間がかかることがあるので、画面を開いたときに先に読み込み始めておく
  loadMediabunny().catch(() => { /* 押したときにもう一度試す */ });
}

function setTrimFlip(on) {
  trim.flip = on;
  trimVideo.classList.toggle('flipped', on);
  trimFlipBtn.classList.toggle('on', on);
  trimFlipBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  updateTrimUI();
}

function closeTrim() {
  trim.loadId++;
  trim.ready = false;
  trimVideo.pause();
  trimVideo.removeAttribute('src');
  trimVideo.load();
  if (trim.url) URL.revokeObjectURL(trim.url);
  trim.url = null;
  trim.file = null;
  trim.slot = null;
  trimEl.hidden = true;
  document.body.classList.remove('trimming');
}

trimVideo.addEventListener('error', () => {
  if (!trim.url || trimEl.hidden) return;
  closeTrim();
  showMessage('この動画は再生できない形式のようです。別の動画を選んでください。');
});

// ---- 位置の移動（移動中に次の要求が来たら最後の1件だけ覚えておく） ----
function trimSeekTo(t) {
  const d = trimDuration();
  t = clampNum(t, 0, d);
  if (trim.seeking) { trim.pendingSeek = t; return; }
  trim.seeking = true;
  trimVideo.currentTime = t;
}
trimVideo.addEventListener('seeked', () => {
  trim.seeking = false;
  if (trim.pendingSeek !== null) {
    const t = trim.pendingSeek;
    trim.pendingSeek = null;
    trimSeekTo(t);
  }
  updateTrimUI();
});
trimVideo.addEventListener('timeupdate', updateTrimUI);

// 今いるコマの番号
function trimFrameIndex() {
  return Math.floor(trimVideo.currentTime / trimFrame() + 1e-6);
}

function trimStep(dir) {
  if (!trim.ready || trim.busy) return;
  stopTrimPlay();
  const f = trimFrame();
  const base = trim.pendingSeek !== null ? trim.pendingSeek : trimVideo.currentTime;
  const idx = Math.floor(base / f + 1e-6);
  trimSeekTo((idx + dir + 0.5) * f);
}

// ---- 範囲を再生（始め〜終わりを1回） ----
function stopTrimPlay() {
  if (!trim.playing) return;
  trim.playing = false;
  trimVideo.pause();
  updateTrimUI();
}

function watchTrimEnd() {
  if (!trim.playing) return;
  if (trimVideo.currentTime >= trim.outT - 0.001 || trimVideo.ended) {
    stopTrimPlay();
    return;
  }
  if (HAS_RVFC) trimVideo.requestVideoFrameCallback(watchTrimEnd);
  else setTimeout(watchTrimEnd, 30);
}

function toggleTrimPlay() {
  if (!trim.ready || trim.busy) return;
  if (trim.playing) { stopTrimPlay(); return; }
  const t = trimVideo.currentTime;
  if (t < trim.inT || t >= trim.outT - trimFrame()) trimVideo.currentTime = trim.inT;
  trim.playing = true;
  trimVideo.playbackRate = 1;
  const p = trimVideo.play();
  if (p && p.catch) p.catch(() => { trim.playing = false; updateTrimUI(); });
  watchTrimEnd();
  updateTrimUI();
}
trimVideo.addEventListener('ended', stopTrimPlay);

// ---- 始め・終わりを決める ----
function setTrimIn() {
  if (!trim.ready || trim.busy) return;
  stopTrimPlay();
  const f = trimFrame();
  // 最後のコマで押しても、少なくとも TRIM_MIN_FRAMES コマは残す
  trim.inT = Math.max(0, Math.min(trimFrameIndex() * f, trimDuration() - f * TRIM_MIN_FRAMES));
  if (trim.outT - trim.inT < f * TRIM_MIN_FRAMES) trim.outT = trimDuration(); // 終わりより後なら、終わりを最後に戻す
  updateTrimUI();
}

function setTrimOut() {
  if (!trim.ready || trim.busy) return;
  stopTrimPlay();
  const f = trimFrame();
  trim.outT = Math.min(trimDuration(), (trimFrameIndex() + 1) * f); // 今のコマまで含める
  if (trim.outT - trim.inT < f * TRIM_MIN_FRAMES) trim.inT = 0;     // 始めより前なら、始めを最初に戻す
  updateTrimUI();
}

function trimChanged() {
  if (!trim.ready) return false;
  return trim.inT > 0.001 || trim.outT < trimDuration() - 0.001;
}

// ---- 表示 ----
function updateTrimUI() {
  const d = trimDuration();
  const ready = trim.ready && d > 0;
  const busy = trim.busy;
  for (const id of ['trimBack', 'trimFwd', 'trimSetIn', 'trimSetOut', 'trimPlay']) $(id).disabled = !ready || busy;
  trimSeek.disabled = !ready || busy;
  $('trimWhole').disabled = !ready || busy;
  trimDest.disabled = busy;
  trimFlipBtn.disabled = busy;
  $('trimCancel').disabled = busy;
  trimSaveBtn.disabled = !ready || busy || !(trimChanged() || trim.flip);
  // 反転 ON なら、反転した動画を作る（切り取らなくても押せる）
  const saveLabel = trim.flip ? (trimChanged() ? '✂ 切り取って<br>反転して保存' : '⇆ 反転して保存') : '✂ 切り取って保存';
  if (trimSaveBtn.dataset.label !== saveLabel) {
    trimSaveBtn.dataset.label = saveLabel;
    trimSaveBtn.innerHTML = saveLabel;
  }
  trimPlayBtn.textContent = trim.playing ? '■ 止める' : '▶ 再生';
  if (!ready) {
    trimRangeText.textContent = '—';
    trimRangeBar.style.left = '0%';
    trimRangeBar.style.width = '100%';
    return;
  }
  const t = trimVideo.currentTime;
  if (!trim.dragging) trimSeek.value = String(t / d);
  trimTime.textContent = t.toFixed(3) + '秒';
  $('trimTitle').textContent = '切り取り（' + (trim.slot === B ? 'お手本' : '自分') + (trim.probe.fps ? '・' + trim.probe.fps + 'fps' : '') + '）';
  trimRangeText.textContent = trim.inT.toFixed(2) + '〜' + trim.outT.toFixed(2) + '秒（' + (trim.outT - trim.inT).toFixed(2) + '秒）';
  trimRangeBar.style.left = (trim.inT / d * 100) + '%';
  trimRangeBar.style.width = ((trim.outT - trim.inT) / d * 100) + '%';
}

// ---- 短い動画を作る ----
let mediabunnyPromise = null;
function loadMediabunny() {
  if (!mediabunnyPromise) {
    mediabunnyPromise = import('./vendor/mediabunny.min.mjs').catch((e) => {
      mediabunnyPromise = null; // 次に押したときにもう一度試す
      throw e;
    });
  }
  return mediabunnyPromise;
}

function setTrimBusy(on, text) {
  trim.busy = on;
  trimBusyEl.hidden = !on;
  if (text) trimBusyText.textContent = text;
  updateTrimUI();
}

// 保存するときの名前：kendama_otehon_20261205_153012.mp4 のように
function trimFileName(slot) {
  const p2 = (n) => String(n).padStart(2, '0');
  const d = new Date();
  const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  return 'kendama_' + (slot === B ? 'otehon' : 'jibun') + '_' + stamp + '.mp4';
}

// 切り取りの準備。動画が使えないときは null
// flip：左右反転した動画を作る（必ず作り直す。向きの情報も映像に焼き込んで、どのアプリで見ても反転して見えるようにする）
async function makeTrimConversion(mb, copy, flip) {
  const input = new mb.Input({ source: new mb.BlobSource(trim.file), formats: mb.ALL_FORMATS });
  const output = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new mb.BufferTarget() });
  const conv = await mb.Conversion.init({
    input,
    output,
    trim: { start: trim.inT, end: trim.outT },
    copy,
    video: flip ? { flip: true, forceTranscode: true, allowRotationMetadata: false, allowTransformationMetadata: false } : undefined,
    showWarnings: false,
  });
  const hasVideo = conv.utilizedTracks.some((t) => t.isVideoTrack());
  if (!conv.isValid || !hasVideo) return null;
  const hasAudio = conv.utilizedTracks.some((t) => t.isAudioTrack());
  const lostAudio = conv.discardedTracks.some((d) => d.track.isAudioTrack());
  return { conv, output, hasAudio, lostAudio };
}

// ---- しまう先（ライブラリ。library.js） ----
const trimDest = $('trimDest');
let trimDestPrev = '';

async function fillTrimDest(kind, preset) {
  const loadId = trim.loadId;
  let cats = [];
  try {
    cats = await libCats(kind);
  } catch (e) { /* ライブラリが使えないときは「しまわない」だけ */ }
  if (loadId !== trim.loadId) return;
  trimDest.textContent = '';
  trimDest.appendChild(new Option('しまわない', ''));
  for (const c of cats) trimDest.appendChild(new Option('📁 ' + c.name, c.id));
  trimDest.appendChild(new Option('＋ 新しいカテゴリを作る…', '__new'));
  // 「＋ 動画を追加」で選んだカテゴリ、なければ前回のしまう先
  const want = preset || libPrefs.lastDest[kind] || '';
  trimDest.value = cats.some((c) => c.id === want) ? want : '';
  trimDestPrev = trimDest.value;
  $('trimDestKind').textContent = LIB_KIND_LABEL[kind] + 'の';
}

trimDest.addEventListener('change', async () => {
  if (trimDest.value !== '__new') { trimDestPrev = trimDest.value; return; }
  const kind = libKindOf(trim.slot);
  const name = askName(LIB_KIND_LABEL[kind] + 'の新しいカテゴリの名前（技の系統など）');
  if (!name) { trimDest.value = trimDestPrev; return; }
  try {
    const cat = await libAddCat(kind, name);
    await fillTrimDest(kind, cat.id);
  } catch (e) {
    trimDest.value = trimDestPrev;
    libError(e);
  }
});

// 選んでいるしまう先のカテゴリ（しまわないなら null）
async function currentTrimDest() {
  const id = trimDest.value;
  if (!id || id === '__new') return null;
  try {
    return await libGetCat(id);
  } catch (e) {
    return null;
  }
}

async function runTrim() {
  if (!(trimChanged() || trim.flip) || trim.busy) return;
  if (trim.outT - trim.inT < trimFrame() * TRIM_MIN_FRAMES / 2) return; // 範囲が空
  stopTrimPlay();
  const slot = trim.slot;
  const loadId = trim.loadId;
  const flip = trim.flip;
  const doing = flip ? (trimChanged() ? '切り取って反転中… ' : '反転中… ') : '切り取り中… ';
  setTrimBusy(true, '準備中…');
  let job = null;
  let approx = false;
  try {
    const mb = await loadMediabunny();
    if (flip) {
      // 反転：部品が作り直す（作り直せない機種ではできない）
      job = await makeTrimConversion(mb, { boundaryTolerance: TRIM_COPY_TOLERANCE, shiftTolerance: TRIM_COPY_TOLERANCE }, true);
      if (!job) throw new Error('この機種では反転した動画を作れませんでした。「⇆ 反転」を OFF にすると切り取れます');
    } else {
      // 1) 画質そのまま写すか、必要なら部品が作り直す（始めの位置はぴったり）
      job = await makeTrimConversion(mb, { boundaryTolerance: TRIM_COPY_TOLERANCE, shiftTolerance: TRIM_COPY_TOLERANCE });
      // 2) 作り直せない機種：少し前の区切りから、画質そのまま写す
      if (!job) {
        job = await makeTrimConversion(mb, { mode: 'forced' });
        approx = true;
      }
    }
    if (!job) throw new Error('この動画は切り取れませんでした');
    if (loadId !== trim.loadId) return;
    trim.conv = job.conv;
    job.conv.onProgress = (p) => {
      if (loadId === trim.loadId) trimBusyText.textContent = doing + Math.round(p * 100) + '%';
    };
    trimBusyText.textContent = doing + '0%';
    await job.conv.execute();
    trim.conv = null;
    if (loadId !== trim.loadId) return;
    const kind = libKindOf(slot);
    const dest = await currentTrimDest();
    rememberDest(kind, dest && dest.id);
    const name = dest ? libFileName(kind, dest.name) : trimFileName(slot);
    const out = new File([job.output.target.buffer], name, { type: 'video/mp4', lastModified: Date.now() });
    let msg;
    if (dest) {
      trimBusyText.textContent = 'ライブラリにしまっています…';
      await libAddVideo(kind, dest.id, out, trim.outT - trim.inT, false); // 動画そのものが反転済み
      if (loadId !== trim.loadId) return;
      msg = 'ライブラリの「' + dest.name + '」にしまいました';
      if (libPrefs.backup) {
        saveToDownloads(out);
        msg += '。控えを「ダウンロード」にも保存しました：' + name;
      }
    } else {
      saveToDownloads(out);
      msg = (flip ? '反転した' : '切り取った') + '動画を「ダウンロード」フォルダに保存しました：' + name;
    }
    closeTrim();
    loadFile(slot, out, { flip: false }); // 動画そのものが反転済みなので、見え方の反転はしない
    if (approx) msg += '（この機種では、始めが少し前からになりました）';
    if (job.lostAudio) msg += '（音は入れられませんでした）';
    showMessage(msg, 8000);
  } catch (e) {
    trim.conv = null;
    if (loadId !== trim.loadId) return;
    setTrimBusy(false);
    if (e && e.name === 'ConversionCanceledError') return;
    showMessage((flip ? '作れませんでした' : '切り取れませんでした') + '。「切り取らずに使う」で読み込めます。（' + ((e && e.message) || e) + '）', 10000);
  }
}

function saveToDownloads(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---- ボタン ----
setupHold($('trimBack'), () => trimStep(-1));
setupHold($('trimFwd'), () => trimStep(+1));
trimPlayBtn.addEventListener('click', toggleTrimPlay);
$('trimSetIn').addEventListener('click', setTrimIn);
trimFlipBtn.addEventListener('click', () => setTrimFlip(!trim.flip));
$('trimSetOut').addEventListener('click', setTrimOut);
trimSaveBtn.addEventListener('click', runTrim);
$('trimWhole').addEventListener('click', async () => {
  if (!trim.ready || trim.busy) return;
  stopTrimPlay();
  const slot = trim.slot;
  const file = trim.file;
  const flip = trim.flip;
  const kind = libKindOf(slot);
  const dest = await currentTrimDest();
  rememberDest(kind, dest && dest.id);
  if (dest) {
    // 元の動画はスマホに残っているので、控えは保存しない
    const loadId = trim.loadId;
    setTrimBusy(true, 'ライブラリにしまっています…');
    try {
      await libAddVideo(kind, dest.id, file, trimDuration(), flip);
    } catch (e) {
      if (loadId !== trim.loadId) return;
      setTrimBusy(false);
      libError(e);
      return;
    }
    if (loadId !== trim.loadId) return;
    showMessage('ライブラリの「' + dest.name + '」にしまいました', 5000);
  }
  closeTrim();
  loadFile(slot, file, { flip });
});
$('trimCancel').addEventListener('click', () => {
  if (trim.busy) return;
  closeTrim();
});
$('trimAbort').addEventListener('click', () => {
  if (trim.conv) trim.conv.cancel().catch(() => {});
});

trimSeek.addEventListener('pointerdown', () => { trim.dragging = true; stopTrimPlay(); });
trimSeek.addEventListener('input', () => {
  stopTrimPlay();
  trimSeekTo(Number(trimSeek.value) * trimDuration());
});
for (const ev of ['pointerup', 'pointercancel', 'change']) trimSeek.addEventListener(ev, () => { trim.dragging = false; });
