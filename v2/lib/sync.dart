// 2本の同期の計算（画面とは切り離して、試しやすくしてある）

/// ズレ補正をする間隔
const Duration syncInterval = Duration(milliseconds: 200);

/// これより大きくずれたら、位置を直接合わせる（秒）
const double hardSyncSec = 0.1;

/// これより小さいズレは気にしない（秒）
const double deadZoneSec = 0.015;

/// 速度の微調整の幅（±10%）
const double maxRateAdjust = 0.1;

/// お手本（合わせる方）が基準よりどれだけ先にいるか（秒、先なら＋）。
/// readGapSec：基準を読んでから合わせる方を読むまでにかかった時間。
double followerDiffSec({
  required double masterPosSec,
  required double followerPosSec,
  required double readGapSec,
  required double speed,
}) {
  final expected = masterPosSec + readGapSec * speed;
  return followerPosSec - expected;
}

class Correction {
  const Correction.seek()
      : seek = true,
        rate = 0;
  const Correction.rate(this.rate) : seek = false;
  final bool seek;
  final double rate;
}

/// ズレに応じて、位置を直接合わせるか、速度を少し変えるかを決める
Correction decideCorrection({required double diffSec, required double speed}) {
  if (diffSec.abs() > hardSyncSec) return const Correction.seek();
  if (diffSec.abs() < deadZoneSec) return Correction.rate(speed);
  // 0.5秒で追いつくくらいの速さで寄せる（ただし ±10% まで）
  var adjust = -diffSec * 2;
  if (adjust > maxRateAdjust) adjust = maxRateAdjust;
  if (adjust < -maxRateAdjust) adjust = -maxRateAdjust;
  return Correction.rate(speed * (1 + adjust));
}
