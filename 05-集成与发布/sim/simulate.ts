/**
 * 演算验证线（v0.5 玩法重构 · 全量重跑，DEC-114 重定口径）
 * 硬约束：直接 import `02-前端/src/core/`，绝不另写一套规则。
 *
 * v0.5 口径（规格 v1.0 §3～§7 / 契约 v1.6 §14 / DEC-114）：
 *  - 配置：基线（无卡无被动）+ 三轴流派（flat/multi/combo，常驻被动 + 4 张卡组），共 4 配置；
 *    样本 10,000 局/配置/关 × 6 关；每关终点为「T 到 / 达标后速通终结 / 顶出」；
 *  - 时间模型：AI 每落一块消耗 msPerPiece 的 playing 时间（主口径 1800ms/块 ≈ 33 块/分）；
 *    清行 / 技能消行 / 转场不走表（DEC-097）；另对 1200 / 1500 / 2400 做节奏敏感性复核；
 *  - 技能 AI（DEC-114「AI 是否使用技能」重定口径）：主口径 skillAI=true，有技能点时
 *    轮转使用 L 豆腐工程 / J 长条重构 / K 回退一步，成功才扣点计次；另跑 skillAI=false 对照；
 *  - 双策略对照（只作用于验证侧）：凹分 = 达标后留满 T（尾盘倍率自然生效）；
 *    速通 = 首次达标即 Enter 终结，由首次达标快照（qAtMs / qScore / qCells）推导
 *    离场总分 = 达标时得分 + ultimateGain(qCells, T − 达标用时)；另用 strategy='speed' 实跑校验推导；
 *  - 整局口径：单关独立采样拼整局（同一采样序号 i 的 6 关结果拼成一局）；
 *  - 复核项：180s / 阈值 3200～4700 / R·L·Tail 理论上限 ×42 / 技能点密度（目标每关 2～5 点）/
 *    四消频率 / 尾盘与终结技使用率 / 顶出率 / 时长（DEC-113 试运行 19～21min）。
 *    v0.4 演算结论按 v0.5 §11.3 全部失效，本报告不再引用。
 *
 * 运行：
 *   快速自检：cd 02-前端 && npx tsx ../05-集成与发布/sim/simulate.ts --quick
 *   正式全量：cd 02-前端 && node ../05-集成与发布/sim/run-full.mjs   （多进程分片，默认 12 片）
 */
import { writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  createBoard,
  createRng,
  generatePresetBoard,
  validateBoardSolvable,
  levelConfig,
  createScorePool,
  buffStrength,
  assertGrowthConstraintV13,
  aggregateBuffs,
  applyCard,
  createCardState,
  simulateToLevelEnd,
  TOTAL_LEVELS,
  MULTIPLIER_CAP,
  L_CAP,
  TAIL_CAP,
  SPEED_CAP,
  ULTIMATE_GAIN_CAP,
  SKILL_TARGET,
  HEIGHT_MUL_CAP,
  heightLineOf,
  heightMultiplier,
  makeCell,
  LEVEL_TIME_LIMIT_MS,
  LEVEL_THRESHOLDS,
  totalThreshold,
  ultimateGain,
  speedMul,
  computeRating,
  nextHighScore,
  EMPTY_HIGH_SCORE,
  COUNTDOWN_MS,
  RAIN_MS,
  THEME_SHIFT_MS,
  FLOW_IDS,
  FLOW_NAMES,
  type FlowId,
  type LevelRecord,
  type HighScoreRecord,
  type RunResult,
} from '../../02-前端/src/core/index';

const here = dirname(fileURLToPath(import.meta.url));
const reportDir = resolve(here, 'reports');
const shardDir = resolve(reportDir, '.shards');

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
function arg(name: string, fallback: number): number {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : fallback;
}
const QUICK = argv.includes('--quick');
const RUNS = arg('runs', QUICK ? 240 : 10000);
const SENS_RUNS = arg('sens-runs', QUICK ? 80 : 2000);
/** 主口径节奏：ms/块（普通节奏 ≈ 33 块/分） */
const MAIN_MS = arg('ms', 1800);
/** 敏感性节奏（基线无卡无被动） */
const SENS_MS = [1200, 1500, 1800, 2400].filter((v) => v !== MAIN_MS);
const SEED_BASE = arg('seed', 20261216);
const SHARD = (() => {
  const i = argv.indexOf('--shard');
  if (i < 0 || !argv[i + 1]) return null;
  const [k, n] = argv[i + 1].split('/').map(Number);
  return k >= 0 && n > 0 ? { k, n } : null;
})();
const MERGE = argv.includes('--merge');
const ELAPSED_ARG = arg('elapsed', 0);

const T = LEVEL_TIME_LIMIT_MS;
const MAX_STEPS = QUICK ? 40000 : 200000;

interface ConfigDef { key: string; flow?: FlowId; cards: string[] }
/** 三轴流派卡组：2 张关键牌 + 1 张支撑牌 + 1 张通用牌，贴合 4 槽成型口径 */
const CONFIGS: ConfigDef[] = [
  { key: 'none', cards: [] },
  { key: 'flat', flow: 'flat', cards: ['f1', 'f2', 'f3', 'g3'] },
  { key: 'multi', flow: 'multi', cards: ['m1', 'm2', 'm3', 'g3'] },
  { key: 'combo', flow: 'combo', cards: ['c1', 'c2', 'c3', 'g3'] },
];
const CONFIG_CN: Record<string, string> = { none: '基线（无卡无被动）', flat: '平整流', multi: '多消流', combo: '连消流' };

// ---------------------------------------------------------------------------
// 原始样本（逐样本对齐，可跨进程分片后拼接）
// ---------------------------------------------------------------------------
interface RawCell {
  n: number;
  scores: number[];      // 凹分：留满 T 的本关得分
  qAtMs: number[];       // 首次达标用时（-1 = 未达标）
  qScore: number[];      // 首次达标时本关得分
  qCells: number[];      // 首次达标时已锁定格数（速通结算分推导）
  kind: number[];        // 0 达标 / 1 顶出 / 2 时间到未达标 / 3 步数耗尽
  skillPoints: number[]; // 累计获得技能点
  skillUses: number[];   // 成功使用技能次数
  tailUsed: number[];    // 是否吃到尾盘倍率
  pieces: number;
  lines: number;
  quadClears: number;    // 四行消除次数
  maxMul: number;
  maxLineMul: number;
  maxTailMul: number;
  maxHeightMul: number;
  crit: number;
  qtr: number;
  half: number;
  tq: number;
}
function emptyCell(): RawCell {
  return {
    n: 0, scores: [], qAtMs: [], qScore: [], qCells: [], kind: [], skillPoints: [], skillUses: [], tailUsed: [],
    pieces: 0, lines: 0, quadClears: 0, maxMul: 0, maxLineMul: 0, maxTailMul: 0, maxHeightMul: 0,
    crit: 0, qtr: 0, half: 0, tq: 0,
  };
}
const seedOf = (base: number, i: number): number => (base + Math.imul(i, 7919)) >>> 0;

interface SimCellOpts { flow?: FlowId; skillAI: boolean; strategy?: 'stay' | 'speed' }
function simCell(cards: string[], level: number, ms: number, base: number, indices: number[], opts: SimCellOpts): RawCell {
  const c = emptyCell();
  for (const i of indices) {
    const o = simulateToLevelEnd(seedOf(base, i), cards, {
      level, msPerPiece: ms, maxSteps: MAX_STEPS,
      flow: opts.flow, skillAI: opts.skillAI, strategy: opts.strategy ?? 'stay',
    });
    c.n++;
    c.scores.push(o.score);
    c.qAtMs.push(o.qualified ? o.qualifiedAtMs : -1);
    c.qScore.push(o.qualified ? o.qualifiedScore : 0);
    c.qCells.push(o.qualified ? o.qualifiedCells : 0);
    c.kind.push(o.qualified ? 0 : o.topOut ? 1 : o.failUnqualified ? 2 : 3);
    c.skillPoints.push(o.skillPointsGained);
    c.skillUses.push(o.skillUses);
    c.tailUsed.push(o.maxTailMul > 1 ? 1 : 0);
    c.pieces += o.pieces;
    c.lines += o.lines;
    c.quadClears += o.quadClears;
    c.maxMul += o.maxMultiplier;
    c.maxLineMul += o.maxLineMul;
    c.maxTailMul += o.maxTailMul;
    c.maxHeightMul += o.maxHeightMul;
    c.crit += o.critCount;
    c.qtr += o.scoreAtQuarter;
    c.half += o.scoreAtHalf;
    c.tq += o.scoreAtThreeQuarter;
  }
  return c;
}
function mergeRaw(a: RawCell, b: RawCell): RawCell {
  return {
    n: a.n + b.n,
    scores: a.scores.concat(b.scores),
    qAtMs: a.qAtMs.concat(b.qAtMs),
    qScore: a.qScore.concat(b.qScore),
    qCells: a.qCells.concat(b.qCells),
    kind: a.kind.concat(b.kind),
    skillPoints: a.skillPoints.concat(b.skillPoints),
    skillUses: a.skillUses.concat(b.skillUses),
    tailUsed: a.tailUsed.concat(b.tailUsed),
    pieces: a.pieces + b.pieces,
    lines: a.lines + b.lines,
    quadClears: a.quadClears + b.quadClears,
    maxMul: a.maxMul + b.maxMul,
    maxLineMul: a.maxLineMul + b.maxLineMul,
    maxTailMul: a.maxTailMul + b.maxTailMul,
    maxHeightMul: a.maxHeightMul + b.maxHeightMul,
    crit: a.crit + b.crit,
    qtr: a.qtr + b.qtr,
    half: a.half + b.half,
    tq: a.tq + b.tq,
  };
}

// ---------------------------------------------------------------------------
// 分片计算
// ---------------------------------------------------------------------------
interface Part {
  main: Record<string, RawCell>;   // 主口径（skillAI=true）
  sens: Record<string, RawCell>;   // 节奏敏感性（基线，skillAI=true）
  skillOff: Record<string, RawCell>; // 技能 AI 对照（skillAI=false）
  speed: Record<string, RawCell>;  // 速通策略实跑（基线 L1，校验推导口径）
}
function computePart(k: number, n: number): Part {
  const start = Math.floor((k * RUNS) / n);
  const end = Math.floor(((k + 1) * RUNS) / n);
  const idx: number[] = [];
  for (let i = start; i < end; i++) idx.push(i);
  const sStart = Math.floor((k * SENS_RUNS) / n);
  const sEnd = Math.floor(((k + 1) * SENS_RUNS) / n);
  const sIdx: number[] = [];
  for (let i = sStart; i < sEnd; i++) sIdx.push(i);

  const main: Record<string, RawCell> = {};
  const skillOff: Record<string, RawCell> = {};
  for (let ci = 0; ci < CONFIGS.length; ci++) {
    const cfg = CONFIGS[ci];
    for (let lv = 1; lv <= TOTAL_LEVELS; lv++) {
      const base = SEED_BASE + ci * 1000003 + lv * 1009;
      main[`${ci}:${lv}`] = simCell(cfg.cards, lv, MAIN_MS, base, idx, { flow: cfg.flow, skillAI: true });
      skillOff[`${ci}:${lv}`] = simCell(cfg.cards, lv, MAIN_MS, base + 42000017, sIdx, { flow: cfg.flow, skillAI: false });
    }
  }
  const sens: Record<string, RawCell> = {};
  for (const ms of SENS_MS) {
    for (let lv = 1; lv <= TOTAL_LEVELS; lv++) {
      sens[`${ms}:${lv}`] = simCell([], lv, ms, SEED_BASE + 7000003 + ms * 131 + lv * 1009, sIdx, { skillAI: true });
    }
  }
  const speed: Record<string, RawCell> = {};
  speed['0:1'] = simCell([], 1, MAIN_MS, SEED_BASE + 9100003, sIdx, { skillAI: true, strategy: 'speed' });
  return { main, sens, skillOff, speed };
}

// ---------------------------------------------------------------------------
// 统计工具
// ---------------------------------------------------------------------------
const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
const round = (v: number, d = 0): number => {
  const p = 10 ** d;
  return Math.round(v * p) / p;
};
function quantile(arr: number[], q: number): number {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(q * a.length))];
}
function mean(arr: number[]): number {
  if (!arr.length) return 0;
  let s = 0;
  for (const v of arr) s += v;
  return s / arr.length;
}

interface CellStats {
  n: number;
  qualRate: number;
  topoutRate: number;
  failRate: number;
  stalledRate: number;
  avgScore: number;
  p10: number;
  p50: number;
  p90: number;
  qAtP50s: number;
  qAtP90s: number;
  avgQScore: number;
  avgUltGain: number;
  avgExitTotal: number;
  bonusShare: number;
  exitOverStay: number;
  marginP50: number;
  avgSkillPoints: number;
  avgSkillUses: number;
  tailUseRate: number;
  quadPerRun: number;
  avgPieces: number;
  avgLines: number;
  avgMaxMul: number;
  avgMaxLineMul: number;
  avgMaxTailMul: number;
  avgMaxHeightMul: number;
  avgCrit: number;
}
function cellStats(c: RawCell, threshold: number): CellStats {
  const n = Math.max(1, c.n);
  const qAt: number[] = [];
  const ultGains: number[] = [];
  const exitTotals: number[] = [];
  let topout = 0, fail = 0, stalled = 0;
  for (let i = 0; i < c.n; i++) {
    if (c.kind[i] === 0) {
      qAt.push(c.qAtMs[i]);
      const g = ultimateGain(c.qCells[i], T - c.qAtMs[i]);
      ultGains.push(g);
      exitTotals.push(c.qScore[i] + g);
    } else if (c.kind[i] === 1) topout++;
    else if (c.kind[i] === 2) fail++;
    else stalled++;
  }
  const avgScore = mean(c.scores);
  const avgExitTotal = exitTotals.length ? mean(exitTotals) : 0;
  const avgQScore = c.qScore.length ? mean(c.qScore.filter((_, i) => c.kind[i] === 0)) : 0;
  const avgUltGain = ultGains.length ? mean(ultGains) : 0;
  return {
    n: c.n,
    qualRate: qAt.length / n,
    topoutRate: topout / n,
    failRate: fail / n,
    stalledRate: stalled / n,
    avgScore,
    p10: quantile(c.scores, 0.1),
    p50: quantile(c.scores, 0.5),
    p90: quantile(c.scores, 0.9),
    qAtP50s: quantile(qAt, 0.5) / 1000,
    qAtP90s: quantile(qAt, 0.9) / 1000,
    avgQScore,
    avgUltGain,
    avgExitTotal,
    bonusShare: avgExitTotal > 0 ? avgUltGain / avgExitTotal : 0,
    marginP50: quantile(c.scores.map((s) => s / threshold - 1), 0.5),
    exitOverStay: avgScore > 0 ? avgExitTotal / avgScore : 0,
    avgSkillPoints: mean(c.skillPoints),
    avgSkillUses: mean(c.skillUses),
    tailUseRate: mean(c.tailUsed),
    quadPerRun: c.quadClears / n,
    avgPieces: c.pieces / n,
    avgLines: c.lines / n,
    avgMaxMul: c.maxMul / n,
    avgMaxLineMul: c.maxLineMul / n,
    avgMaxTailMul: c.maxTailMul / n,
    avgMaxHeightMul: c.maxHeightMul / n,
    avgCrit: c.crit / n,
  };
}

interface RunStats {
  runs: number;
  clearRate: number;
  avgLevelsCleared: number;
  stayAvg: number;
  speedAvg: number;
  speedOverStay: number;
  stayTimeS: number;
  speedTimeS: number;
  bonusShare: number;
  avgSkillPointsPerLevel: number;
  avgSkillUsesPerLevel: number;
  hsBeats: number;
  hsBeatsFirst100: number;
  hsBeatsAfter1000: number;
  hsRateFirst100: number;
  hsRateAfter1000: number;
  hsBest: number;
  hsBestRating: string;
  ratingDist: Record<string, number>;
}
function runStats(ci: number, main: Record<string, RawCell>, stats: Record<string, CellStats[]>): RunStats {
  const cells: RawCell[] = [];
  for (let lv = 1; lv <= TOTAL_LEVELS; lv++) cells.push(main[`${ci}:${lv}`]);
  const runs = cells[0].n;
  let cleared = 0, staySum = 0, speedSum = 0, stayTime = 0, speedTime = 0, bonusSum = 0, levelsSum = 0;
  let hs: HighScoreRecord = { ...EMPTY_HIGH_SCORE, bestByLevel: [...EMPTY_HIGH_SCORE.bestByLevel] };
  let beats = 0, beats100 = 0, beatsAfter = 0;
  const ratingDist: Record<string, number> = {};
  const avgLevelMs = T + (RAIN_MS + THEME_SHIFT_MS + COUNTDOWN_MS);
  const key = CONFIGS[ci].key;

  for (let i = 0; i < runs; i++) {
    let stayTotal = 0, speedTotal = 0, usedStay = 0, usedSpeed = 0, bonusThis = 0, lvCleared = 0;
    let runCleared = true;
    let cause: RunResult['cause'] = 'cleared';
    const history: LevelRecord[] = [];
    for (let lv = 1; lv <= TOTAL_LEVELS; lv++) {
      const c = cells[lv - 1];
      const score = c.scores[i];
      const k = c.kind[i];
      stayTotal += score;
      usedStay += avgLevelMs;
      if (k !== 0) {
        runCleared = false;
        cause = k === 1 ? 'topout' : 'timeUpUnqualified';
        speedTotal += score;
        usedSpeed += T + (RAIN_MS + THEME_SHIFT_MS + COUNTDOWN_MS);
        history.push({ level: lv, score, timeBonus: 0, qualified: false, timeUsedMs: T, endedBy: k === 1 ? 'topout' : 'timeUp' });
        break;
      }
      lvCleared++;
      const qAt = c.qAtMs[i];
      const gain = ultimateGain(c.qCells[i], T - qAt);
      speedTotal += c.qScore[i] + gain;
      usedSpeed += qAt + (RAIN_MS + THEME_SHIFT_MS + COUNTDOWN_MS);
      bonusThis += gain;
      history.push({ level: lv, score, timeBonus: gain, qualified: true, timeUsedMs: qAt, endedBy: 'ultimate' });
    }
    if (runCleared) cleared++;
    levelsSum += lvCleared;
    staySum += stayTotal;
    speedSum += speedTotal;
    stayTime += usedStay;
    speedTime += usedSpeed;
    bonusSum += bonusThis;

    const rating = computeRating(cause, stayTotal);
    if (runCleared) ratingDist[rating] = (ratingDist[rating] ?? 0) + 1;
    else ratingDist['—'] = (ratingDist['—'] ?? 0) + 1;
    const result: RunResult = {
      reachedLevel: runCleared ? TOTAL_LEVELS : history.length,
      score: stayTotal,
      cards: [],
      cause,
      endedBy: cause === 'cleared' ? 'timeUp' : cause === 'topout' ? undefined : 'timeUp',
      maxCombo: 0,
      maxChain: 0,
      totalLines: 0,
      elapsedMs: usedStay,
      timeBonus: 0,
      highScoreBeaten: false,
      rating,
      levelsCleared: lvCleared,
      earlyExited: false,
    };
    const res = nextHighScore(hs, result, history, new Date(1_800_000_000_000 + i * 1000).toISOString());
    hs = res.record;
    if (res.beaten) {
      beats++;
      if (i < 100) beats100++;
      if (i >= 1000) beatsAfter++;
    }
  }
  return {
    runs,
    clearRate: cleared / runs,
    avgLevelsCleared: levelsSum / runs,
    stayAvg: staySum / runs,
    speedAvg: speedSum / runs,
    speedOverStay: staySum > 0 ? speedSum / staySum : 0,
    stayTimeS: stayTime / runs / 1000,
    speedTimeS: speedTime / runs / 1000,
    bonusShare: speedSum > 0 ? bonusSum / speedSum : 0,
    avgSkillPointsPerLevel: mean(stats[key].map((c) => c.avgSkillPoints)),
    avgSkillUsesPerLevel: mean(stats[key].map((c) => c.avgSkillUses)),
    hsBeats: beats,
    hsBeatsFirst100: beats100,
    hsBeatsAfter1000: beatsAfter,
    hsRateFirst100: beats100 / Math.min(100, runs),
    hsRateAfter1000: beatsAfter / Math.max(1, runs - 1000),
    hsBest: hs.bestTotal,
    hsBestRating: hs.bestRating,
    ratingDist,
  };
}

function checkGrowthTable(): { level: number; threshold: number; buffFactor: number; v13ok: boolean; capGrowth: number; cardGrowth: number }[] {
  const out: { level: number; threshold: number; buffFactor: number; v13ok: boolean; capGrowth: number; cardGrowth: number }[] = [];
  for (let lv = 1; lv <= TOTAL_LEVELS; lv++) {
    let cards = createCardState();
    const ids = ['c1', 'm1', 'g3', 'f3', 'g4', 'c5'];
    for (let k = 0; k < lv; k++) cards = applyCard(cards, ids[k % ids.length]).cards;
    const buffs = aggregateBuffs(cards, 'flat');
    const pool = createScorePool(lv, buffs);
    pool.buffFactor = buffStrength(buffs);
    out.push({
      level: lv,
      threshold: pool.threshold,
      buffFactor: round(pool.buffFactor, 3),
      v13ok: assertGrowthConstraintV13(pool, buffs),
      capGrowth: round((MULTIPLIER_CAP - 1) * pool.levelFactor, 3),
      cardGrowth: round(buffStrength(buffs) * (1 + buffs.critMul), 3),
    });
  }
  return out;
}
function checkPresetSolvability(): { total: number; passed: number; byLevel: { level: number; rows: number; passed: number }[] } {
  let total = 0, passed = 0;
  const byLevel: { level: number; rows: number; passed: number }[] = [];
  for (let lv = 1; lv <= TOTAL_LEVELS; lv++) {
    const cfg = levelConfig(lv);
    let ok = 0;
    const n = 200;
    for (let i = 0; i < n; i++) {
      const { board } = generatePresetBoard(
        createBoard(10, 20, cfg.redLine),
        { rows: cfg.presetRows, holesPerRow: 2, extraHoles: 0, colorWeights: cfg.colorWeights },
        createRng(SEED_BASE + lv * 100003 + i),
      );
      if (validateBoardSolvable(board, cfg.presetRows)) { ok++; passed++; }
      total++;
    }
    byLevel.push({ level: lv, rows: cfg.presetRows, passed: ok });
  }
  return { total, passed, byLevel };
}
function checkHeightReachability(): { line: number; monotone: boolean; reachesCap: boolean } {
  const b = createBoard();
  const line = heightLineOf(b);
  let prev = 0, monotone = true, reachesCap = false;
  for (let h = 0; h <= b.height; h++) {
    const t = createBoard();
    for (let y = b.height - h; y < b.height; y++) {
      for (let x = 0; x < t.width; x++) t.cells[y][x] = makeCell(0, 0);
    }
    const mul = heightMultiplier(t, line);
    if (mul < prev - 1e-9) monotone = false;
    prev = mul;
    if (mul >= HEIGHT_MUL_CAP - 1e-6) reachesCap = true;
  }
  return { line, monotone, reachesCap };
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------
interface Verdict { [k: string]: boolean }
function buildReport(part: Part, elapsed: number): void {
  const t0Report = Date.now();
  const { main, sens, skillOff, speed } = part;
  const stats: Record<string, CellStats[]> = {};
  for (let ci = 0; ci < CONFIGS.length; ci++) {
    const key = CONFIGS[ci].key;
    stats[key] = [];
    for (let lv = 1; lv <= TOTAL_LEVELS; lv++) stats[key].push(cellStats(main[`${ci}:${lv}`], LEVEL_THRESHOLDS[lv - 1]));
  }
  const sensStats: Record<string, CellStats[]> = {};
  for (const ms of SENS_MS) {
    sensStats[String(ms)] = [];
    for (let lv = 1; lv <= TOTAL_LEVELS; lv++) sensStats[String(ms)].push(cellStats(sens[`${ms}:${lv}`], LEVEL_THRESHOLDS[lv - 1]));
  }
  const skillOffStats: Record<string, CellStats[]> = {};
  for (let ci = 0; ci < CONFIGS.length; ci++) {
    const key = CONFIGS[ci].key;
    skillOffStats[key] = [];
    for (let lv = 1; lv <= TOTAL_LEVELS; lv++) skillOffStats[key].push(cellStats(skillOff[`${ci}:${lv}`], LEVEL_THRESHOLDS[lv - 1]));
  }
  const runStatsBy: Record<string, RunStats> = {};
  for (let ci = 0; ci < CONFIGS.length; ci++) runStatsBy[CONFIGS[ci].key] = runStats(ci, main, stats);

  const base = stats.none;
  const allCells: { key: string; level: number; st: CellStats }[] = [];
  for (const key of Object.keys(stats)) for (let lv = 0; lv < TOTAL_LEVELS; lv++) allCells.push({ key, level: lv + 1, st: stats[key][lv] });

  // ── 判据 ──
  const solvability = checkPresetSolvability();
  const growth = checkGrowthTable();
  const heightReach = checkHeightReachability();

  const avgTopout = mean(allCells.map((c) => c.st.topoutRate));
  const flowClearSpread = Math.max(...FLOW_IDS.map((f) => runStatsBy[f].clearRate)) - Math.min(...FLOW_IDS.map((f) => runStatsBy[f].clearRate));
  const flowQualSpread = Math.max(...FLOW_IDS.map((f) => mean(stats[f].map((c) => c.qualRate)))) - Math.min(...FLOW_IDS.map((f) => mean(stats[f].map((c) => c.qualRate))));

  const avgMaxMultiplier = mean(allCells.map((c) => c.st.avgMaxMul));
  const maxObservedChain = Math.max(...allCells.map((c) => c.st.avgMaxMul * c.st.avgMaxLineMul * c.st.avgMaxTailMul));
  const theoreticalCap = MULTIPLIER_CAP * L_CAP * TAIL_CAP;

  // 时长：6T + 5 次转场（雨+主题切换）+ 6 次倒计时 + 5 次选牌（估算 2～6s/次，人工拍板项）
  const fixedOverheadS = (5 * (RAIN_MS + THEME_SHIFT_MS) + 6 * COUNTDOWN_MS) / 1000;
  const pickLo = 2, pickHi = 6;
  const totalLoMin = (6 * T / 1000 + fixedOverheadS + 5 * pickLo) / 60;
  const totalHiMin = (6 * T / 1000 + fixedOverheadS + 5 * pickHi) / 60;
  const inTrialWindow = totalLoMin >= 19 && totalHiMin <= 21;

  const cadenceOK = base.every((c) => c.qualRate >= 0.95 && c.qAtP50s >= 0.5 * T / 1000 && c.qAtP50s <= 0.8 * T / 1000);
  const slow = sensStats['2400'];
  const slowMeanQual = mean(slow.map((c) => c.qualRate));
  const slowPaceRiskOK = slowMeanQual >= 0.35 && slowMeanQual <= 0.85 && slow[0].qualRate >= 0.7;

  // 速通/凹分平衡：全部单元离场期望 < 留场期望（凹分轴收益更高）
  const ultBalanceOK = allCells.every((c) => c.st.avgExitTotal < c.st.avgScore);
  // 技能 AI 口径有效性：主口径技能使用数 > 0，且与不使用技能的对照读数可区分
  const skillUseAvg = mean(allCells.map((c) => c.st.avgSkillUses));
  const skillOffUseAvg = mean(Object.values(skillOffStats).flat().map((c) => c.avgSkillUses));
  const skillAIOK = skillUseAvg > 0 && skillOffUseAvg === 0;
  // 技能点密度（规格 §11 人工拍板项目标 2～5 点/关）：如实记录，不据此改常量
  const skillDensity = mean(allCells.map((c) => c.st.avgSkillPoints));
  const skillDensityInTarget = skillDensity >= 2 && skillDensity <= 5;
  // 暴击：有暴击卡的配置可观测；基线无卡为 0 属预期
  const critWithCards = mean(allCells.filter((c) => c.key !== 'none').map((c) => c.st.avgCrit));
  const critBaselineOK = critWithCards > 0 && critWithCards < 50;
  // 速通推导口径校验：strategy='speed' 实跑的终结分 vs 快照推导值（同一 L1 基线样本）
  const speedCell = speed['0:1'];
  let speedRealGain = 0;
  for (let i = 0; i < speedCell.n; i++) {
    if (speedCell.kind[i] === 0) speedRealGain += ultimateGain(speedCell.qCells[i], T - speedCell.qAtMs[i]);
  }
  const speedRealAvg = speedCell.n ? speedRealGain / speedCell.n : 0;
  const speedDerivedAvg = cellStats(main['0:1'], LEVEL_THRESHOLDS[0]).avgUltGain;
  const speedDerivationOK = speedRealAvg > 0 && Math.abs(speedRealAvg - speedDerivedAvg) / Math.max(1, speedDerivedAvg) < 0.15;

  const hsOK = Object.values(runStatsBy).every((r) => r.hsBeats > 0 && r.hsBest > 0 && r.hsRateFirst100 > r.hsRateAfter1000);

  const verdict: Verdict = {
    presetSolvabilityOK: solvability.passed === solvability.total,
    growthV13OK: growth.every((g) => g.v13ok),
    deadlockOK: avgTopout < 0.05,
    flowSpreadOK: flowClearSpread < 0.15 && flowQualSpread < 0.15,
    multiplierCapOK: avgMaxMultiplier <= MULTIPLIER_CAP + 1e-6 && maxObservedChain <= theoreticalCap + 1e-6,
    critBaselineOK,
    heightReachOK: heightReach.monotone && heightReach.reachesCap,
    timeBudgetOK: totalHiMin <= 21, // DEC-113 上限硬门槛；19min 下限属试运行/人工拍板项
    thresholdCadenceOK: cadenceOK,
    slowPaceRiskOK,
    ultimateBalanceOK: ultBalanceOK,
    skillAIOK,
    skillDensityInTarget,
    speedDerivationOK,
    highScoreSimOK: hsOK,
  };

  const elapsedAll = round(elapsed + (Date.now() - t0Report) / 1000, 1);
  const generatedAt = new Date().toISOString();

  // JSON
  const json = {
    meta: {
      generatedAt, version: 'v0.5', seedBase: SEED_BASE, runsPerConfig: RUNS, sensRuns: SENS_RUNS,
      mainMsPerPiece: MAIN_MS, sensMsPerPiece: SENS_MS, quick: QUICK, elapsedSec: elapsedAll,
      core: '../../02-前端/src/core/index.ts',
      note: 'DEC-114 重定口径：同一份零 DOM 规则内核产出，未另写规则；主口径 skillAI=true（AI 轮转使用 J/K/L），另跑 skillAI=false 对照；凹分=留满 T（尾盘自然生效），速通=首次达标即 Enter 终结（由 qAtMs/qScore/qCells 快照推导 ultimateGain），strategy=speed 实跑校验；整局=同一采样序号的 6 关结果拼接。',
    },
    constants: {
      T_ms: T, thresholds: LEVEL_THRESHOLDS, totalThreshold: totalThreshold(),
      multiplierCap: MULTIPLIER_CAP, L_CAP, TAIL_CAP, SPEED_CAP, ULTIMATE_GAIN_CAP, SKILL_TARGET,
      theoreticalGainCap: theoreticalCap,
    },
    verdict,
    summary: {
      avgTopoutRate: round(avgTopout, 4),
      flowClearRateSpread: round(flowClearSpread, 4),
      flowQualRateSpread: round(flowQualSpread, 4),
      avgMaxMultiplier: round(avgMaxMultiplier, 3),
      maxObservedChain: round(maxObservedChain, 3),
      theoreticalGainCap: theoreticalCap,
      runDurationMin: { lo: round(totalLoMin, 2), hi: round(totalHiMin, 2) },
      inTrialWindow19to21: inTrialWindow,
      slowPace2400MeanQual: round(slowMeanQual, 4),
      avgSkillPointsPerLevel: round(skillDensity, 2),
      avgSkillUsesPerLevel: round(skillUseAvg, 2),
      skillOffUsesPerLevel: round(skillOffUseAvg, 2),
      tailUseRate: round(mean(allCells.map((c) => c.st.tailUseRate)), 4),
      quadClearsPerRun: round(mean(allCells.map((c) => c.st.quadPerRun)), 2),
      speedRealAvg: round(speedRealAvg, 1),
      speedDerivedAvg: round(speedDerivedAvg, 1),
      exitOverStayRange: [round(Math.min(...allCells.map((c) => c.st.exitOverStay)), 3), round(Math.max(...allCells.map((c) => c.st.exitOverStay)), 3)],
    },
    cells: stats,
    sensCells: sensStats,
    skillOffCells: skillOffStats,
    runs: runStatsBy,
    growthConstraint: growth,
    presetSolvability: solvability,
  };
  mkdirSync(reportDir, { recursive: true });
  const jsonPath = resolve(reportDir, 'v0.5-演算数据.json');
  writeFileSync(jsonPath, JSON.stringify(json, null, 2), 'utf-8');

  // Markdown
  const thRows = LEVEL_THRESHOLDS.map((th, i) => {
    const lv = i + 1;
    const b = base[i];
    const slowLv = slow[i];
    const fast = sensStats['1200'][i];
    return `| ${lv} | ${th} | ${b.avgScore.toFixed(0)} | ${pct(b.qualRate)} | ${b.qAtP50s.toFixed(1)}s（${((b.qAtP50s * 1000) / T * 100).toFixed(0)}% T） | ${pct(fast.qualRate)} / ${fast.qAtP50s.toFixed(0)}s | ${pct(slowLv.qualRate)} / ${slowLv.qAtP50s.toFixed(0)}s | ${pct(b.marginP50)} |`;
  }).join('\n');

  const mainRows = CONFIGS.map((cfg) => stats[cfg.key].map((c, i) => `| ${CONFIG_CN[cfg.key]} | ${i + 1} | ${pct(c.qualRate)} | ${c.qAtP50s.toFixed(1)} / ${c.qAtP90s.toFixed(1)} | ${pct(c.failRate)} | ${pct(c.topoutRate)} | ${c.avgScore.toFixed(0)} | ${pct(c.marginP50)} | ${c.avgSkillPoints.toFixed(2)} | ${c.avgSkillUses.toFixed(2)} | ${pct(c.tailUseRate)} | ${c.quadPerRun.toFixed(2)} | ${c.avgMaxMul.toFixed(2)} / ${c.avgMaxLineMul.toFixed(2)} / ${c.avgMaxTailMul.toFixed(2)} |`).join('\n')).join('\n');

  const runRows = CONFIGS.map((cfg) => {
    const r = runStatsBy[cfg.key];
    return `| ${CONFIG_CN[cfg.key]} | ${cfg.cards.length ? cfg.cards.join('+') : '—'} | ${pct(r.clearRate)} | ${r.avgLevelsCleared.toFixed(2)} | ${r.stayAvg.toFixed(0)} | ${r.speedAvg.toFixed(0)} | ${pct(r.speedOverStay)} | ${r.stayTimeS.toFixed(0)}s / ${r.speedTimeS.toFixed(0)}s | ${pct(r.bonusShare)} | ${r.avgSkillPointsPerLevel.toFixed(2)} / ${r.avgSkillUsesPerLevel.toFixed(2)} | ${r.hsBeats} 次（前100局 ${(r.hsRateFirst100 * 100).toFixed(0)}%/局 → 1000局后 ${(r.hsRateAfter1000 * 100).toFixed(3)}%/局） | ${r.hsBest}（${r.hsBestRating}） |`;
  }).join('\n');

  const kRows = base.map((c, i) => `| ${i + 1} | ${LEVEL_THRESHOLDS[i]} | ${c.qAtP50s.toFixed(1)}s | ${(T / 1000 - c.qAtP50s).toFixed(1)}s | ${c.avgQScore.toFixed(0)} | ${c.avgUltGain.toFixed(0)} | ${c.avgExitTotal.toFixed(0)} | ${c.avgScore.toFixed(0)} | ${pct(c.exitOverStay)} | ${pct(c.bonusShare)} |`).join('\n');

  const kAllCells = allCells.map((c) => c.st.exitOverStay);
  const minRatio = Math.min(...kAllCells), maxRatio = Math.max(...kAllCells);

  const sensRows = SENS_MS.map((ms) => {
    const arr = sensStats[String(ms)];
    return `| ${ms} | ${arr.map((c) => pct(c.qualRate)).join(' / ')} | ${arr.map((c) => c.qAtP50s.toFixed(0)).join(' / ')} | ${arr.map((c) => c.avgScore.toFixed(0)).join(' / ')} | ${arr.map((c) => pct(c.topoutRate)).join(' / ')} |`;
  }).join('\n');

  const skillRows = CONFIGS.map((cfg) => {
    const on = stats[cfg.key], off = skillOffStats[cfg.key];
    return `| ${CONFIG_CN[cfg.key]} | ${mean(on.map((c) => c.avgSkillPoints)).toFixed(2)} | ${mean(on.map((c) => c.avgSkillUses)).toFixed(2)} | ${mean(on.map((c) => c.avgScore)).toFixed(0)} | ${mean(off.map((c) => c.avgSkillPoints)).toFixed(2)} | ${mean(off.map((c) => c.avgSkillUses)).toFixed(2)} | ${mean(off.map((c) => c.avgScore)).toFixed(0)} | ${pct(mean(on.map((c) => c.qualRate)) - mean(off.map((c) => c.qualRate)))} |`;
  }).join('\n');

  const growthRows = growth.map((g) => `| ${g.level} | ${g.threshold} | ${g.buffFactor} | ${g.capGrowth} | ${g.cardGrowth} | ${g.v13ok ? '✅' : '❌'} |`).join('\n');
  const verdictRows = Object.entries(verdict).map(([k, v]) => `| ${VERDICT_CN[k] ?? k} | ${v ? '✅ 通过' : '❌ 未通过'} |`).join('\n');

  const md = `# 演算验证报告 · v0.5（玩法重构 · DEC-114 重定口径 · 全量重跑）

| 项 | 值 |
|---|---|
| 生成时间 | ${generatedAt} |
| 规则来源 | \`02-前端/src/core/index.ts\`（**同一份零 DOM 内核**，未另写规则） |
| 样本 | 主口径每配置每关 ${RUNS} 局 · 4 配置（基线 + 三轴流派）× 6 关 · 种子基 ${SEED_BASE} · ${QUICK ? '快速模式（非正式）' : '完整模式'} |
| 节奏敏感性 | 基线每关 ${SENS_RUNS} 局 × 节奏 ${[MAIN_MS, ...SENS_MS].join(' / ')} ms/块 |
| 技能 AI 对照 | 每配置每关 ${SENS_RUNS} 局 × \`skillAI=false\`（主口径为 \`skillAI=true\`） |
| 时间模型 | AI 每落一块消耗 msPerPiece 的 playing 时间（主口径 **${MAIN_MS} ms/块** ≈ ${(60000 / MAIN_MS).toFixed(0)} 块/分）；清行 / 技能消行 / 转场不走表（DEC-097） |
| AI 策略 | 落点启发式（\`bestPlacement\`）+ 技能轮转 L→J→K（成功才扣点计次）；离场双对照：**凹分**（留满 T，尾盘自然生效）/ **速通**（首次达标即 Enter 终结） |
| 耗时 | ${elapsedAll}s（多进程分片合并） |
| 重跑原因 | DEC-114：v0.4 演算结论按 v0.5 §11.3 全部失效；三技能 / 新倍率 / 三流派 / AI 是否使用技能全部重定口径 |

> 口径说明：本报告「一局」在单关统计中指一次「本关从真实开局打到 T 到 / 顶出」的限时对局；整局统计采用**单关独立采样拼整局**——同一采样序号 i 的 6 关结果拼成一局（第 l 关失败即该局结束）。所有随机源带种子，可复现。
> 复核常量（需求方 v0.5 首轮试玩值，未擅自改动）：\`LEVEL_TIME_LIMIT_MS=${T}\`、\`LEVEL_THRESHOLDS=[${LEVEL_THRESHOLDS.join(', ')}]\`、\`R≤${MULTIPLIER_CAP}\`、\`L≤${L_CAP}\`、\`Tail≤${TAIL_CAP}\`、\`Speed≤${SPEED_CAP}\`、\`ultimateGain≤${ULTIMATE_GAIN_CAP}\`。

---

## 0. 定值复核结论

| 参数 | 现值 | 复核读数（详见 §1～§5） |
|---|---|---|
| 每关限时 \`T\` | **${T / 1000}s** | 6T + 转场 + 选牌估算 = ${totalLoMin.toFixed(1)}～${totalHiMin.toFixed(1)}min；DEC-113 试运行 19～21min 窗口：${inTrialWindow ? '落在窗口内' : '理论墙钟略低于 19min 下限（属人工拍板项，需墙钟实测）'}；上限 ≤21min ${verdict.timeBudgetOK ? '✅' : '❌'} |
| 逐关阈值 \`threshold\` | **[${LEVEL_THRESHOLDS.join(', ')}]** | 主口径基线中位达标用时 ${Math.min(...base.map((c) => c.qAtP50s)).toFixed(0)}～${Math.max(...base.map((c) => c.qAtP50s)).toFixed(0)}s（${Math.min(...base.map((c) => c.qAtP50s * 1000 / T * 100)).toFixed(0)}～${Math.max(...base.map((c) => c.qAtP50s * 1000 / T * 100)).toFixed(0)}% T）；判据「≥95% 达标率且中位 ∈ [50%,80%] T」${verdict.thresholdCadenceOK ? '✅' : '❌ 未通过（如实记录，不放宽门槛）'} |
| 倍率理论上限 | **×${theoreticalCap}** | R≤${MULTIPLIER_CAP} × L≤${L_CAP} × Tail≤${TAIL_CAP}；观测均值链上界 ×${maxObservedChain.toFixed(2)}（远低于理论上限，属 AI 不主动贴险/憋尾盘的策略差异） |
| 技能点密度 | 目标 2～5 点/关 | 主口径均值 **${skillDensity.toFixed(2)} 点/关**、使用 ${skillUseAvg.toFixed(2)} 次/关；${verdict.skillDensityInTarget ? '✅ 落在目标区间' : '❌ 未落在目标区间（规格 §11 人工拍板项，演算只给读数不代替拍板）'} |

---

## 1. 限时达标统计（主口径 ${MAIN_MS}ms/块 · 每配置每关 ${RUNS} 局）

### 1.1 逐关阈值复核

| 关 | 阈值 | 基线凹分均分 | 基线达标率 | 基线达标用时 P50 | 快节奏 1200：达标率 / P50 | 慢节奏 2400：达标率 / P50 | 达标线余量 P50 |
|---|---|---|---|---|---|---|---|
${thRows}

- **达标率** = T 内分数曾 ≥ 阈值的对局占比；**达标线余量** = 留满 T 后最终得分 / 阈值 − 1 的中位数。
- 偏快 / 慢节奏为基线（无卡无被动）敏感性对照，完整表见 §4。

### 1.2 全配置 × 全关明细（主口径 · skillAI=true）

| 配置 | 关 | 达标率 | 达标用时 P50 / P90 | 时间到未达标 | 顶出率 | 凹分均分 | 余量 P50 | 技能点 | 技能使用 | 尾盘使用率 | 四行消除/局 | R / L / Tail 均值上限 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
${mainRows}

**结论：** 主口径基线逐关达标率 ${base.map((c) => pct(c.qualRate)).join(' / ')}；全部 ${allCells.length} 个单元时间到未达标率均值 ${pct(mean(allCells.map((c) => c.st.failRate)))}、顶出率均值 ${pct(avgTopout)}（< 5% 判据 ${verdict.deadlockOK ? '✅' : '❌'}）。

---

## 2. 三轴流派（整局口径）与死局率

| 配置 | 卡组 | 整局通关率 | 平均通过关数 | 凹分均总分 | 速通均总分 | 速通/凹分 | 平均耗时 凹分 / 速通 | 结算分占比（速通） | 技能点/使用（每关均值） | 最高分刷新次数（模拟） | 模拟最高分 |
|---|---|---|---|---|---|---|---|---|---|---|---|
${runRows}

| 判据 | 值 | 门槛 | 判定 |
|---|---|---|---|
| 平均顶出率（全配置 × 全关） | ${pct(avgTopout)} | < 5% | ${verdict.deadlockOK ? '✅' : '❌'} |
| 三流派整局通关率极差 | ${pct(flowClearSpread)} | < 15% | ${verdict.flowSpreadOK ? '✅' : '❌'} |
| 三流派单关达标率极差 | ${pct(flowQualSpread)} | < 15% | ${verdict.flowSpreadOK ? '✅' : '❌'} |
| 最高分刷新模拟 | 各配置刷新率：前 100 局 > 第 1001 局起 | 记录项 | ${verdict.highScoreSimOK ? '✅' : '❌'} |

> 解读：限时达标口径下，强卡组把优势转化为**更早达标 / 更高整局总分**，流派通关率极差收敛到 ${pct(flowClearSpread)}；流派强度差请看「凹分均总分」「速通/凹分」「技能点/使用」列。

---

## 3. 速通（Enter 终结）vs 凹分（留满 T）

### 3.1 基线逐关期望对照

| 关 | 阈值 | 达标用时 P50 | 剩余时间 | 达标时得分 | 速通结算分 | 离场期望总分 | 留场期望总分（凹分） | 离场/留场 | 结算分占比 |
|---|---|---|---|---|---|---|---|---|---|
${kRows}

- 离场期望 = 达标时得分 + \`ultimateGain(锁定格数, 剩余时间)\`（上限 ${ULTIMATE_GAIN_CAP}、Speed≤${SPEED_CAP}）；留场期望 = 留满 T 的凹分均分（含尾盘倍率收益）。
- **全部 ${allCells.length} 个单元**：离场期望 ${verdict.ultimateBalanceOK ? '均严格小于' : '存在不小于'} 留场期望（离场/留场 ∈ [${pct(minRatio)}, ${pct(maxRatio)}]）→ ${verdict.ultimateBalanceOK ? '凹分轴收益更高，不诱导「达标即走」' : '需按 DEC-102 重规划条款复核参数'}。
- 速通推导口径校验：\`strategy='speed'\` 实跑 L1 基线终结分均值 ${speedRealAvg.toFixed(0)}，主口径快照推导 ${speedDerivedAvg.toFixed(0)}，相对偏差 ${speedDerivedAvg > 0 ? pct(Math.abs(speedRealAvg - speedDerivedAvg) / speedDerivedAvg) : '—'} → ${verdict.speedDerivationOK ? '✅ 推导口径有效' : '❌ 推导与实跑偏离'}。

---

## 4. 节奏敏感性（基线无卡 · 每关 ${SENS_RUNS} 局）

| ms/块 | L1 达标率 | L2 | L3 | L4 | L5 | L6 |
|---|---|---|---|---|---|---|
${SENS_MS.map((ms) => `| ${ms} 达标率 | ${sensStats[String(ms)].map((c) => pct(c.qualRate)).join(' | ')} |`).join('\n')}
${SENS_MS.map((ms) => `| ${ms} 达标用时 P50(s) | ${sensStats[String(ms)].map((c) => c.qAtP50s.toFixed(0)).join(' | ')} |`).join('\n')}
${SENS_MS.map((ms) => `| ${ms} 均分 | ${sensStats[String(ms)].map((c) => c.avgScore.toFixed(0)).join(' | ')} |`).join('\n')}

- 2400ms/块（慢节奏约 25 块/分）：各关达标率 ${slow.map((c) => pct(c.qualRate)).join(' / ')}，均值 ${pct(slowMeanQual)}；时间压力判据 ${verdict.slowPaceRiskOK ? '✅' : '❌'}。
${sensRows ? '' : ''}
<details><summary>敏感性明细表</summary>

| ms/块 | L1～L6 达标率 | L1～L6 达标用时 P50(s) | L1～L6 均分 | L1～L6 顶出率 |
|---|---|---|---|---|
${sensRows}

</details>

---

## 5. 技能 AI 对照（DEC-114「AI 是否使用技能」重定口径）

| 配置 | 主口径技能点/关 | 主口径使用/关 | 主口径凹分均分 | 对照技能点/关 | 对照使用/关 | 对照凹分均分 | 达标率差（主−对照） |
|---|---|---|---|---|---|---|---|
${skillRows}

- 主口径 \`skillAI=true\`：有技能点时轮转 L 豆腐工程 → J 长条重构 → K 回退一步，成功才扣点计次；对照 \`skillAI=false\` 完全相同规则但从不使用技能。
- 口径有效性判据（主口径使用 > 0 且对照使用 = 0）：${verdict.skillAIOK ? '✅' : '❌'}；技能点密度 ${skillDensity.toFixed(2)} 点/关（目标 2～5，规格 §11 人工拍板项）。
- 尾盘倍率使用率 ${pct(mean(allCells.map((c) => c.st.tailUseRate)))}；四行消除 ${mean(allCells.map((c) => c.st.quadPerRun)).toFixed(2)} 次/局（供真人试玩并行记录对照）。

---

## 6. 时长核算（DEC-113：19～21min 试运行口径）

| 项 | 值 |
|---|---|
| 每关限时 T | ${T / 1000}s |
| 6T（全程留场凹分，仅 playing 计时） | ${(6 * T) / 60000}min |
| 固定转场开销 | 5 × (${RAIN_MS}ms 方块雨 + ${THEME_SHIFT_MS}ms 主题切换) + 6 × ${COUNTDOWN_MS}ms 倒计时 = ${fixedOverheadS.toFixed(2)}s |
| 选牌人工耗时（估算） | 5 次 × ${pickLo}～${pickHi}s = ${5 * pickLo}～${5 * pickHi}s（人工拍板项） |
| 整局时长（凹分，全程留场） | **${totalLoMin.toFixed(1)}～${totalHiMin.toFixed(1)} min**；DEC-113 上限 ≤21min ${verdict.timeBudgetOK ? '✅' : '❌'}，落在 19～21min 窗口 ${inTrialWindow ? '✅' : '❌（理论值略低于下限，需墙钟实测）'} |
| 整局时长（速通，达标即终结） | 由达标用时决定，主口径基线均值约 ${(runStatsBy.none.speedTimeS / 60).toFixed(1)}min |

> 计时只在 \`playing\` 扣减（DEC-097），暂停 / 倒计时 / 消行演出 / 转场 / 选牌均不走表。19～21min 墙钟实测属人工拍板项，本报告只给理论核算。

---

## 7. 既有判据复核（不因 v0.5 结构变更而放宽）

### 7.1 预置堆叠可解性

生成期校验 **${solvability.passed} / ${solvability.total}** 通过（${pct(solvability.passed / solvability.total)}）：${solvability.byLevel.map((b) => `L${b.level} ${b.passed}/200`).join(' · ')}。判定：${verdict.presetSolvabilityOK ? '✅' : '❌'}

### 7.2 X-10 新口径（DEC-079）

| 关 | 阈值 | buffFactor | 上限增幅 | 卡牌倍率强度 | 新口径 |
|---|---|---|---|---|---|
${growthRows}

### 7.3 倍率与暴击

| 判据 | 值 | 门槛 | 判定 |
|---|---|---|---|
| 平均最高实时倍率 R | ×${avgMaxMultiplier.toFixed(2)} | ≤ ×${MULTIPLIER_CAP} | ${avgMaxMultiplier <= MULTIPLIER_CAP + 1e-6 ? '✅' : '❌'} |
| 观测均值链上界 R×L×Tail | ×${maxObservedChain.toFixed(2)} | ≤ 理论 ×${theoreticalCap} | ${verdict.multiplierCapOK ? '✅' : '❌'} |
| 有暴击卡配置平均暴击次数 / 局 | ${critWithCards.toFixed(2)} | 0 < x < 50 | ${verdict.critBaselineOK ? '✅' : '❌'} |
| 高度倍率单调且满板可达 ×${HEIGHT_MUL_CAP} | ${heightReach.monotone && heightReach.reachesCap ? '是' : '否'} | 可达性 | ${verdict.heightReachOK ? '✅' : '❌'} |

---

## 8. 结论

| 判据 | 判定 |
|---|---|
${verdictRows}

${Object.values(verdict).every(Boolean)
    ? '**本轮 v0.5 演算验证通过**：180s / 阈值 / 倍率上限已复核，可进入真人试玩并行记录。'
    : '**存在未达标项**：如实记录，不放宽门槛；按 DEC-102 重规划条款（新增 DEC → 改规格/契约 → 三线重签 → 复跑）处理，或由需求方在人工拍板项中裁决。'}

### 口径限制（如实记录）
1. AI 为启发式落点 + 技能轮转，**不失误、不主动贴险、不憋尾盘**，顶出率与倍率上界不代表真人上限；技能点密度、四消频率、理论 ×42 与实际上限属规格 §11 人工拍板项。
2. 单关独立采样拼整局，未模拟跨关构筑的真实联动（第 n 关携带 n−1 张卡）；三流派用固定 4 张卡组 + 常驻被动。
3. 选牌耗时、WASD / 0.5s 锁延 + 助嵌手感、集显 60FPS、19～21min 墙钟实测属人工拍板项，不由本报告代替。
4. 达标率与达标用时对 msPerPiece 敏感（见 §4），主口径 1800ms/块为「普通节奏」假设；若实测节奏系统性偏慢，按 DEC-102 复核 T / 阈值。
5. 真人试玩并行记录项（DEC-114）：达标率、技能点获得/使用、终结技与尾盘使用率、四消频率、顶出率——演算只提供对照读数，不代替试玩结论。

---

*报告路径：\`05-集成与发布/sim/reports/v0.5-演算验证报告.md\` · 数据：\`v0.5-演算数据.json\`*
`;

  const mdPath = resolve(reportDir, 'v0.5-演算验证报告.md');
  writeFileSync(mdPath, md, 'utf-8');

  console.log(`[sim] 完成，耗时 ${elapsedAll}s`);
  console.log(`[sim] 主口径：${RUNS} 局/配置/关 · ${MAIN_MS}ms/块 · 4 配置 × 6 关 · skillAI=true`);
  console.log(`[sim] 复核常量：T=${T}ms · thresholds=[${LEVEL_THRESHOLDS.join(', ')}] · 理论上限 ×${theoreticalCap}`);
  console.log(`[sim] 基线达标率 ${base.map((c) => pct(c.qualRate)).join(' / ')} · 达标用时 P50 ${base.map((c) => c.qAtP50s.toFixed(0) + 's').join(' / ')}`);
  console.log(`[sim] 平均顶出率 ${pct(avgTopout)} · 三流派通关率极差 ${pct(flowClearSpread)} · 达标率极差 ${pct(flowQualSpread)}`);
  console.log(`[sim] 技能点 ${skillDensity.toFixed(2)}/关 · 使用 ${skillUseAvg.toFixed(2)}/关 · 尾盘使用率 ${pct(mean(allCells.map((c) => c.st.tailUseRate)))} · 四消 ${mean(allCells.map((c) => c.st.quadPerRun)).toFixed(2)}/局`);
  console.log(`[sim] 离场/留场比 ∈ [${pct(minRatio)}, ${pct(maxRatio)}] · 整局时长 ${totalLoMin.toFixed(1)}～${totalHiMin.toFixed(1)}min`);
  console.log(`[sim] 判定：${JSON.stringify(verdict)}`);
  console.log(`[sim] 报告：${mdPath}`);
  console.log(`[sim] 数据：${jsonPath}`);
}

const VERDICT_CN: Record<string, string> = {
  presetSolvabilityOK: '预置堆叠可解性 100%',
  growthV13OK: 'X-10 新口径（倍率上限增幅 < 卡牌强度增幅）',
  deadlockOK: '平均顶出率 < 5%',
  flowSpreadOK: '三流派极差 < 15%（整局通关率 & 单关达标率）',
  multiplierCapOK: `R ≤ ×${MULTIPLIER_CAP} 且观测链 ≤ 理论 ×${MULTIPLIER_CAP * L_CAP * TAIL_CAP}`,
  critBaselineOK: '暴击可观测且不泛滥（有暴击卡配置 0 < 均值 < 50）',
  heightReachOK: '高度倍率单调且满板可达上限',
  timeBudgetOK: 'DEC-113 试运行上限 ≤ 21min',
  thresholdCadenceOK: '主口径基线逐关达标率 ≥ 95% 且中位达标用时 ∈ [50%, 80%] T',
  slowPaceRiskOK: '慢节奏（2400ms/块）整体达标率 ∈ [35%, 85%] 且 L1 ≥ 70%',
  ultimateBalanceOK: '留场凹分期望 > 速通终结期望（全单元）',
  skillAIOK: '技能 AI 口径有效（主口径使用 > 0，对照 = 0）',
  skillDensityInTarget: '技能点密度落在 2～5 点/关（人工拍板项目标）',
  speedDerivationOK: '速通快照推导与 strategy=speed 实跑一致（相对偏差 < 15%）',
  highScoreSimOK: '最高分刷新模拟：刷新率边际递减（前 100 局 > 第 1001 局起）',
};

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------
const T0 = Date.now();
if (SHARD) {
  mkdirSync(shardDir, { recursive: true });
  const part = computePart(SHARD.k, SHARD.n);
  writeFileSync(resolve(shardDir, `shard-${SHARD.k}.json`), JSON.stringify(part), 'utf-8');
  console.log(`[sim] shard ${SHARD.k}/${SHARD.n} 完成（主样本 ${part.main['0:1'].n} 局/单元，敏感性 ${part.sens[`${SENS_MS[0]}:1`].n} 局/单元，${((Date.now() - T0) / 1000).toFixed(1)}s）`);
  process.exit(0);
}

if (MERGE) {
  if (!existsSync(shardDir)) {
    console.error('[sim] 未找到分片目录，请先运行 node ../05-集成与发布/sim/run-full.mjs');
    process.exit(1);
  }
  const files = readdirSync(shardDir).filter((f) => f.startsWith('shard-') && f.endsWith('.json'));
  if (!files.length) {
    console.error('[sim] 分片目录为空');
    process.exit(1);
  }
  const part: Part = { main: {}, sens: {}, skillOff: {}, speed: {} };
  for (const f of files) {
    const p = JSON.parse(readFileSync(resolve(shardDir, f), 'utf-8')) as Part;
    for (const key of ['main', 'sens', 'skillOff', 'speed'] as const) {
      for (const [k, v] of Object.entries(p[key])) {
        part[key][k] = part[key][k] ? mergeRaw(part[key][k], v) : v;
      }
    }
  }
  console.log(`[sim] 已合并 ${files.length} 个分片（主样本 ${part.main['0:1'].n} 局/配置/关）`);
  if (argv.includes('--clean')) rmSync(shardDir, { recursive: true, force: true });
  buildReport(part, ELAPSED_ARG);
} else {
  console.log(`[sim] 演算验证线启动（v0.5 · DEC-114 重定口径）：复用 02-前端/src/core/（零 DOM 内核）`);
  console.log(`[sim] 配置：每配置每关 ${RUNS} 局 · 主口径 ${MAIN_MS}ms/块 · 敏感性/技能对照 ${SENS_RUNS} 局 · 种子基 ${SEED_BASE} · ${QUICK ? '快速模式' : '完整模式'}`);
  const part = computePart(0, 1);
  buildReport(part, (Date.now() - T0) / 1000);
}
