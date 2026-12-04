// けん玉 動画比較 v2（アプリ版）
// 段階1：動作確認版。2本を選んで同時に再生し、速度を 0.1〜1.0 倍で切り替えるだけ。
// 自分（A）が基準。お手本（B）を一定間隔でズレ補正する（v1 と同じ考え方）。

import 'dart:async';
import 'dart:io';

import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:video_player/video_player.dart';

import 'sync.dart';

void main() {
  runApp(const KendamaApp());
}

class KendamaApp extends StatelessWidget {
  const KendamaApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'けん玉比較 v2',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        brightness: Brightness.dark,
        colorScheme: ColorScheme.fromSeed(
          seedColor: const Color(0xFF2F7DE1),
          brightness: Brightness.dark,
        ),
        scaffoldBackgroundColor: const Color(0xFF111111),
      ),
      home: const ComparePage(),
    );
  }
}

/// 動画1本ぶんの欄
class Slot {
  Slot(this.label, this.color);
  final String label;
  final Color color;
  VideoPlayerController? controller;
  String? name;
  bool loading = false;

  bool get ready => controller?.value.isInitialized ?? false;
}

class ComparePage extends StatefulWidget {
  const ComparePage({super.key});

  @override
  State<ComparePage> createState() => _ComparePageState();
}

class _ComparePageState extends State<ComparePage> {
  // 並びはお手本が先（縦持ち＝上、横持ち＝左）、自分が後
  final Slot b = Slot('お手本', const Color(0xFF2F7DE1));
  final Slot a = Slot('自分', const Color(0xFFF08A24));

  double speed = 0.5;
  bool playing = false;
  bool showDebug = false;

  Timer? _syncTimer;
  bool _syncBusy = false;
  int forcedFixes = 0;
  double lastDiffMs = 0;
  double lastRateB = 0;
  final Stopwatch _clock = Stopwatch()..start();

  /// いま再生の基準になる欄（自分があれば自分、なければお手本）
  Slot? get master => a.ready ? a : (b.ready ? b : null);

  /// 基準に合わせる欄（2本あるときだけ）
  Slot? get follower => (a.ready && b.ready) ? b : null;

  @override
  void dispose() {
    _syncTimer?.cancel();
    a.controller?.dispose();
    b.controller?.dispose();
    super.dispose();
  }

  Future<void> _pick(Slot slot) async {
    if (slot.loading) return;
    await _pause();
    final XFile? file;
    try {
      file = await ImagePicker().pickVideo(source: ImageSource.gallery);
    } catch (e) {
      _toast('動画を開けませんでした');
      return;
    }
    if (file == null) return;
    setState(() => slot.loading = true);
    final old = slot.controller;
    slot.controller = null;
    await old?.dispose();
    final c = VideoPlayerController.file(
      File(file.path),
      videoPlayerOptions: VideoPlayerOptions(mixWithOthers: true),
    );
    try {
      await c.initialize();
      await c.setVolume(0); // 初期は消音
      c.addListener(_onVideoEvent);
      slot.controller = c;
      slot.name = file.name;
      // 2本とも最初に戻す
      await _seekAll(Duration.zero);
    } catch (e) {
      await c.dispose();
      _toast('この動画は再生できませんでした');
    }
    if (mounted) setState(() => slot.loading = false);
  }

  void _onVideoEvent() {
    final m = master?.controller;
    if (m == null) return;
    // 基準の動画が終わったら2本とも止める
    if (playing && m.value.isCompleted) {
      _pause();
    }
  }

  Future<void> _seekAll(Duration t) async {
    final futures = <Future<void>>[];
    for (final s in [a, b]) {
      if (s.ready) futures.add(s.controller!.seekTo(t));
    }
    await Future.wait(futures);
  }

  Future<void> _play() async {
    final m = master;
    if (m == null) return;
    final mc = m.controller!;
    // 終わりまで来ていたら最初から
    if (mc.value.position >= mc.value.duration - const Duration(milliseconds: 50)) {
      await _seekAll(Duration.zero);
    } else {
      final f = follower;
      if (f != null) {
        final pos = await mc.position ?? Duration.zero;
        await f.controller!.seekTo(pos);
      }
    }
    lastRateB = speed;
    final futures = <Future<void>>[];
    for (final s in [a, b]) {
      if (!s.ready) continue;
      futures.add(s.controller!.setPlaybackSpeed(speed));
    }
    await Future.wait(futures);
    // 2本同時に再生
    await Future.wait([
      for (final s in [a, b])
        if (s.ready) s.controller!.play(),
    ]);
    setState(() => playing = true);
    _syncTimer?.cancel();
    _syncTimer = Timer.periodic(syncInterval, (_) => _syncTick());
  }

  Future<void> _pause() async {
    _syncTimer?.cancel();
    _syncTimer = null;
    await Future.wait([
      for (final s in [a, b])
        if (s.ready) s.controller!.pause(),
    ]);
    if (mounted) setState(() => playing = false);
  }

  Future<void> _toStart() async {
    final wasPlaying = playing;
    await _pause();
    await _seekAll(Duration.zero);
    if (wasPlaying) await _play();
  }

  Future<void> _syncTick() async {
    final m = master, f = follower;
    if (!playing || m == null || f == null || _syncBusy) return;
    _syncBusy = true;
    try {
      // 2本の位置を読む。読んだ時刻の差も考える
      final t0 = _clock.elapsedMicroseconds;
      final pm = await m.controller!.position;
      final t1 = _clock.elapsedMicroseconds;
      final pf = await f.controller!.position;
      final t2 = _clock.elapsedMicroseconds;
      if (pm == null || pf == null || !playing) return;
      final readGapSec = ((t1 + t2) / 2 - (t0 + t1) / 2) / 1e6;
      final diffSec = followerDiffSec(
        masterPosSec: pm.inMicroseconds / 1e6,
        followerPosSec: pf.inMicroseconds / 1e6,
        readGapSec: readGapSec,
        speed: speed,
      );
      lastDiffMs = diffSec * 1000;
      final fc = f.controller!;
      // お手本が先に終わっていたら何もしない
      if (pf >= fc.value.duration) return;
      final action = decideCorrection(diffSec: diffSec, speed: speed);
      if (action.seek) {
        forcedFixes++;
        final target = pm + Duration(microseconds: ((readGapSec + 0.03) * speed * 1e6).round());
        await fc.seekTo(target);
        lastRateB = speed;
        await fc.setPlaybackSpeed(speed);
      } else if ((action.rate - lastRateB).abs() > 0.004) {
        lastRateB = action.rate;
        await fc.setPlaybackSpeed(action.rate);
      }
      if (showDebug && mounted) setState(() {});
    } finally {
      _syncBusy = false;
    }
  }

  Future<void> _changeSpeed(int step) async {
    final next = ((speed * 10).round() + step).clamp(1, 10) / 10;
    if (next == speed) return;
    setState(() => speed = next);
    if (playing) {
      lastRateB = speed;
      await Future.wait([
        for (final s in [a, b])
          if (s.ready) s.controller!.setPlaybackSpeed(speed),
      ]);
    }
  }

  void _toast(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(msg), duration: const Duration(seconds: 2)));
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: SafeArea(
        child: Column(
          children: [
            Expanded(
              child: OrientationBuilder(
                builder: (context, orientation) {
                  final children = [
                    Expanded(child: _slotView(b)),
                    const SizedBox(width: 2, height: 2),
                    Expanded(child: _slotView(a)),
                  ];
                  return orientation == Orientation.portrait
                      ? Column(children: children)
                      : Row(children: children);
                },
              ),
            ),
            if (showDebug) _debugBar(),
            _controls(),
          ],
        ),
      ),
    );
  }

  Widget _slotView(Slot s) {
    final c = s.controller;
    return Container(
      color: Colors.black,
      child: Stack(
        fit: StackFit.expand,
        children: [
          if (s.ready)
            Center(
              child: AspectRatio(
                aspectRatio: c!.value.aspectRatio,
                child: VideoPlayer(c),
              ),
            ),
          if (s.loading) const Center(child: CircularProgressIndicator()),
          if (!s.ready && !s.loading)
            Center(
              child: FilledButton.icon(
                style: FilledButton.styleFrom(
                  backgroundColor: s.color,
                  padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 16),
                ),
                onPressed: () => _pick(s),
                icon: const Icon(Icons.video_library),
                label: Text('${s.label}の動画を選ぶ', style: const TextStyle(fontSize: 16)),
              ),
            ),
          Positioned(
            left: 6,
            top: 6,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
              decoration: BoxDecoration(
                color: s.color.withValues(alpha: 0.85),
                borderRadius: BorderRadius.circular(6),
              ),
              child: Text(s.label, style: const TextStyle(fontWeight: FontWeight.bold)),
            ),
          ),
          if (s.ready)
            Positioned(
              right: 6,
              top: 6,
              child: OutlinedButton(
                style: OutlinedButton.styleFrom(
                  backgroundColor: Colors.black54,
                  visualDensity: VisualDensity.compact,
                ),
                onPressed: () => _pick(s),
                child: const Text('選び直す'),
              ),
            ),
        ],
      ),
    );
  }

  Widget _debugBar() {
    final f = follower;
    final text = f == null
        ? 'ズレ表示：2本選ぶと出ます'
        : 'ズレ ${lastDiffMs.toStringAsFixed(0)}ms（お手本が先なら＋）'
            '　強制補正 $forcedFixes回　お手本の速度 ${lastRateB.toStringAsFixed(3)}';
    return Container(
      width: double.infinity,
      color: const Color(0xFF332200),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      child: Text(text, style: const TextStyle(fontSize: 12, fontFeatures: [FontFeature.tabularFigures()])),
    );
  }

  Widget _controls() {
    final canPlay = master != null;
    return Container(
      color: const Color(0xFF1C1C1C),
      padding: const EdgeInsets.fromLTRB(8, 8, 8, 10),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceEvenly,
        children: [
          _roundButton(
            icon: Icons.skip_previous,
            label: '最初へ',
            onPressed: canPlay ? _toStart : null,
          ),
          _roundButton(
            icon: Icons.remove,
            label: '遅く',
            onPressed: speed > 0.1 ? () => _changeSpeed(-1) : null,
          ),
          SizedBox(
            width: 56,
            child: Text(
              '${speed.toStringAsFixed(1)}倍',
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 18, fontWeight: FontWeight.bold),
            ),
          ),
          _roundButton(
            icon: Icons.add,
            label: '速く',
            onPressed: speed < 1.0 ? () => _changeSpeed(1) : null,
          ),
          SizedBox(
            width: 72,
            height: 72,
            child: FilledButton(
              style: FilledButton.styleFrom(shape: const CircleBorder(), padding: EdgeInsets.zero),
              onPressed: canPlay ? (playing ? _pause : _play) : null,
              child: Icon(playing ? Icons.pause : Icons.play_arrow, size: 44),
            ),
          ),
          _roundButton(
            icon: Icons.bug_report_outlined,
            label: 'ズレ表示',
            selected: showDebug,
            onPressed: () => setState(() => showDebug = !showDebug),
          ),
        ],
      ),
    );
  }

  Widget _roundButton({
    required IconData icon,
    required String label,
    VoidCallback? onPressed,
    bool selected = false,
  }) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        IconButton.filledTonal(
          isSelected: selected,
          iconSize: 26,
          onPressed: onPressed,
          icon: Icon(icon),
        ),
        Text(label, style: const TextStyle(fontSize: 11)),
      ],
    );
  }
}
