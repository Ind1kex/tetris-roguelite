/**
 * v0.4 定值探测工具（演算线辅助，不产出正式报告）：
 * 扫描 T / 阈值 / K 的候选空间，打印各关得分分布、达标率、达标用时与离场收益，
 * 用于决定回填内核的 LEVEL_TIME_LIMIT_MS / LEVEL_THRESHOLDS / TIME_BONUS_PER_SEC。
 *
 * 运行：cd 02-前端 && npx tsx ../05-集成与发布/sim/calibrate.ts [--runs 400] [--ms 1200]
 */
import {
  simulateToLevelEnd,
  loadoutForSchool,
  type School,
  type SimOutcome,
} from '../../02-前端/src/core/index';

const argv = process.argv.slice(2);
function arg(name: string, fallback: number): number {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : fallback;
}
const RUNS = arg('runs', 400);
const MS = arg('ms', 1200);
const T = arg('t', 150000);
const SEED = arg('seed', 20261215);
const ONLY = argv.includes('--school') ? argv[argv.indexOf('--school') + 1] : '';
const QUIET = argv.includes('--quiet');

const SCHOOLS: (School | 'none')[] = ['none', 'complete', 'chain', 'multiplier', 'field', 'brink'];
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
function quantile(arr: number[], q: number): number {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(q * a.length))];
}
for (const school of SCHOOLS) {
  if (ONLY && school !== ONLY) continue;
  const cards = school === 'none' ? [] : loadoutForSchool(school, 4);
  if (!QUIET) console.log(`\n=== ${school} · runs=${RUNS} · msPerPiece=${MS} · T=${T}ms ===`);
  if (!QUIET) console.log('lv | qual% | topout% | fail% | stall% | scoreP10/P50/P90 | qAt(s) P50/P90 | qScoreP50 | score@25/50/75% mean | pieces mean');
  for (let lv = 1; lv <= 6; lv++) {
    const outs: SimOutcome[] = [];
    for (let i = 0; i < RUNS; i++) {
      outs.push(simulateToLevelEnd((SEED + lv * 1009 + i * 7919) >>> 0, cards, { level: lv, msPerPiece: MS, timeLimitMs: T }));
    }
    const q = outs.filter((o) => o.qualified);
    const scores = outs.map((o) => o.score);
    const qAt = q.map((o) => o.qualifiedAtMs / 1000);
    const qScore = q.map((o) => o.qualifiedScore);
    const mean = (f: (o: SimOutcome) => number) => outs.reduce((a, o) => a + f(o), 0) / outs.length;
    console.log(
      `${lv} | ${pct(q.length / RUNS)} | ${pct(outs.filter((o) => o.topOut).length / RUNS)} | ${pct(outs.filter((o) => o.failUnqualified).length / RUNS)} | ${pct(outs.filter((o) => o.stalled).length / RUNS)} | ` +
      `${Math.round(quantile(scores, 0.1))}/${Math.round(quantile(scores, 0.5))}/${Math.round(quantile(scores, 0.9))} | ` +
      `${quantile(qAt, 0.5).toFixed(1)}/${quantile(qAt, 0.9).toFixed(1)} | ${Math.round(quantile(qScore, 0.5))} | ` +
      `${Math.round(mean((o) => o.scoreAtQuarter))}/${Math.round(mean((o) => o.scoreAtHalf))}/${Math.round(mean((o) => o.scoreAtThreeQuarter))} | ${mean((o) => o.pieces).toFixed(1)}`,
    );
  }
}
