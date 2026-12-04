import 'package:flutter_test/flutter_test.dart';
import 'package:kendama_compare/main.dart';
import 'package:kendama_compare/sync.dart';

void main() {
  testWidgets('最初の画面に動画を選ぶボタンが2つ出る', (tester) async {
    await tester.pumpWidget(const KendamaApp());
    expect(find.text('お手本の動画を選ぶ'), findsOneWidget);
    expect(find.text('自分の動画を選ぶ'), findsOneWidget);
    expect(find.text('0.5倍'), findsOneWidget);
  });

  group('同期の計算', () {
    test('読む時刻の差を考えてズレを出す', () {
      final d = followerDiffSec(masterPosSec: 1.0, followerPosSec: 1.01, readGapSec: 0.02, speed: 0.5);
      expect(d, closeTo(0.0, 1e-9));
    });
    test('大きくずれたら位置を合わせる', () {
      expect(decideCorrection(diffSec: 0.2, speed: 0.5).seek, isTrue);
      expect(decideCorrection(diffSec: -0.2, speed: 0.5).seek, isTrue);
    });
    test('小さなズレは無視', () {
      final c = decideCorrection(diffSec: 0.01, speed: 0.5);
      expect(c.seek, isFalse);
      expect(c.rate, 0.5);
    });
    test('お手本が先なら遅く、後なら速く（±10%まで）', () {
      expect(decideCorrection(diffSec: 0.03, speed: 1.0).rate, closeTo(0.94, 1e-9));
      expect(decideCorrection(diffSec: -0.08, speed: 1.0).rate, closeTo(1.1, 1e-9));
    });
  });
}
