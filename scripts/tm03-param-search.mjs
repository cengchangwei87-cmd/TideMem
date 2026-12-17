/**
 * TM-03 修复参数搜索：baseTurns 偏置扫描
 *
 * 在 effAge 中加入 baseTurns 偏置：
 *   effAge = baseTurns + deltaTurns + γ·min(Δdays, D_max) + 1
 *
 * 目标：单次命中后 K=16 轮减半（e^A(16)/e^A(0) ≤ 0.5）
 *       且尽量 ≥ 0.5，即恰好在 16 轮减半，不更快也不更慢。
 */

function computeHalfLife(baseTurns, d = 0.5) {
  // 单命中：e^A(n) = (baseTurns + n + 1)^-d
  // 基线：e^A(0) = (baseTurns + 1)^-d
  // 减半：(baseTurns + n + 1)^-d = 0.5 * (baseTurns + 1)^-d
  // => (baseTurns + n + 1) = 2^(1/d) * (baseTurns + 1)
  const factor = Math.pow(2, 1 / d);
  const halfLifeContinuous = factor * (baseTurns + 1) - baseTurns - 1;
  return halfLifeContinuous;
}

console.log('baseTurns 参数扫描（d=0.5，目标半衰期=16）:');
console.log('baseTurns  连续半衰期（轮）  e^A(16)/e^A(0)');
for (let b = 0; b <= 20; b++) {
  const halfLife = computeHalfLife(b, 0.5);
  // 实际离散验证
  const eA0 = Math.pow(b + 1, -0.5);
  const eA16 = Math.pow(b + 17, -0.5);
  const ratio = eA16 / eA0;
  const marker = (ratio <= 0.5 && ratio > 0.4) ? ' ← 推荐' : (ratio <= 0.5 ? '' : ' （未减半）');
  console.log(`b=${String(b).padStart(2)}  halfLife=${halfLife.toFixed(1).padStart(6)}  ratio=${ratio.toFixed(4)}${marker}`);
}

// 额外：同时扫 d=0.4 的情况
console.log('\n\nd=0.4 下的 baseTurns 扫描:');
for (let b = 0; b <= 20; b++) {
  const eA0 = Math.pow(b + 1, -0.4);
  const eA16 = Math.pow(b + 17, -0.4);
  const ratio = eA16 / eA0;
  const marker = (ratio <= 0.5 && ratio > 0.4) ? ' ← 推荐' : (ratio <= 0.5 ? '' : ' （未减半）');
  console.log(`b=${String(b).padStart(2)}  ratio=${ratio.toFixed(4)}${marker}`);
}

// 推荐值
console.log('\n\n推荐组合（使 e^A(16)/e^A(0) ∈ [0.45, 0.55]，视为"≈16轮减半"):');
const combos = [];
for (let d of [0.3, 0.35, 0.4, 0.45, 0.5]) {
  for (let b = 0; b <= 30; b++) {
    const eA0 = Math.pow(b + 1, -d);
    const eA16 = Math.pow(b + 17, -d);
    const ratio = eA16 / eA0;
    if (ratio >= 0.45 && ratio <= 0.55) {
      combos.push({ d, b, ratio: ratio.toFixed(4) });
    }
  }
}
for (const c of combos) {
  console.log(`d=${c.d}  baseTurns=${c.b}  16轮后比例=${c.ratio}`);
}
