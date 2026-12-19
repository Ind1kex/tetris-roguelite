/**
 * 积分池 / Combo / 颜色 CD / 关卡配置 / 实时倍率（X-10、X-15、C-04、C-05）
 * 纯函数，零 DOM。
 *
 * v0.2 变更（DEC-053～056）：4 色 → 3 色（水/火/冰）；
 * `colorEffectPoolBonus` 被积分乘算增益 `COLOR_EFFECT_GAIN_MUL` 取代；
 * 新增三色效果元数据（专属音效 / 粒子预设绑定）与按格计分口径。
 *
 * v0.3 变更（DEC-063～080 / G0.3 签字 / 契约 v1.3）：
 *  - 实时倍率 R = Π(入池因子) 且 R ≤ M；积分 = 基础分 × R（DEC-064/070）
 *  - 双线制：高度加成线把已有 danger 显性化为主倍率（DEC-063）
 *  - 技能 CD 制：满槽停滞、给一次释放权，不再自动触发（DEC-069）
 *  - 新增卡牌驱动暴击与 `rollCrit` 判定入口（DEC-074）
 *  - 效果得分乘释放瞬间 R（DEC-073）；X-10 改倍率增幅约束（DEC-079）
 */
import {
  type BuffSet,
  type ColorId,
  type ColorProgress,
  type HighScoreRecord,
  type LevelConfig,
  type LevelRecord,
  type MultiplierParts,
  type RunResult,
  type ScorePool,
  type ClearRecord,
  ZERO_BUFF,
  cloneHighScore,
} from './types';
import { stackHeight } from './board';
import type { Board } from './types';

export const TOTAL_LEVELS = 6;
export const POOL_BASE = 1500;
/** X-10：池放大系数必须 < buff 强度系数，保留净成长感 */
export const LEVEL_FACTOR = 0.18;
export const COMBO_CAP = 5;
/**
 * v0.2 演算线定值（规格 §2.1 / §9）：12 → 8。
 * v0.3 语义改为「技能 CD 条满槽所需同色格数」（DEC-069），数值沿用 8。
 */
export const COLOR_TARGET = 6;
/** 颜色特效导致的消除积分乘算增益（S-07，区间 10～20%，演算线定值） */
export const COLOR_EFFECT_GAIN_MUL = 1.15;
/** 火爆破直接删除的方块按格计分基础值 */
export const EFFECT_CELL_SCORE = 22;

// ---------------------------------------------------------------------------
// v0.3 实时倍率池常量（DEC-064/070/075，定值由 10,000 局/配置演算复核）
// ---------------------------------------------------------------------------
/** 总倍率上限 M；X-10 新口径下 M < 1 + 1/LEVEL_FACTOR ≈ 6.56，故取 6（DEC-075） */
export const MULTIPLIER_CAP = 6;
/** 高度加成线：棋盘 50% 高度处（y = 10），堆高 > 10 行开始加成，对齐竞品「>10 行」 */
export const HEIGHT_LINE_RATIO = 0.5;
/** 每高出加成线 1 行的高度倍率增量（竞品 256%→364% 参照） */
export const HEIGHT_MUL_STEP = 0.264; // 满板时 1 + 10×0.264 = 3.64，对齐竞品 364%
export const HEIGHT_MUL_CAP = 3.64;
/** 暴击基础倍率（卡牌 critMul 增量叠加在此之上，DEC-074） */
export const CRIT_BASE_MUL = 1.5;
/** 濒死高堆阈值（沿用 v0.2 danger 判定） */
export const HIGH_STACK_RATIO = 0.62;

// ---------------------------------------------------------------------------
// v0.4 限时达标常量（G0.4 签字 / 契约 v1.4 §13 / DEC-090～102）
// 定值方式：演算线（10,000 局/配置 × 6 配置）反推，详见 sim/reports/v0.4-演算验证报告.md
// ---------------------------------------------------------------------------
/**
 * 每关独立限时 T（毫秒）：演算定值 150s（DEC-090/093；6T=15min，加转场/选牌落 15～20min 区间）。
 * 演算复核：v0.4-演算验证报告.md §1。
 */
export const LEVEL_TIME_LIMIT_MS = 180_000;
/**
 * 提前离场时间奖励系数 K：每秒剩余时间折 K 分（DEC-098，演算定值 40）。
 * 约束：留场凹分期望 > 提前离场期望（不诱导「清几次就走」），离场收益亦足够可观。
 * 演算口径（v0.4-演算验证报告.md §3）：基线普通节奏离场/留场 ≈ 0.91～0.95（<1 但保留约九成收益），
 * 全部 36 个（配置 × 关）单元离场期望均严格低于留场期望；K 若 ≥ 55 基线将出现「早走更优」。
 */
/** v0.4 时间奖励系数：v0.5 已由速通终结技取代，仅作留痕，运行时不再使用 */
export const TIME_BONUS_PER_SEC = 40;
/** 倒计时最后警示阈值（HUD 变红 + 脉冲 + 提示音） */
export const TIME_WARN_MS = 10_000;
/**
 * 逐关达标阈值（分数 ≥ 阈值 = 达标开门，DEC-091/093）：演算反推定值。
 * 口径（详见 v0.4-演算验证报告.md §2）：
 *  - 普通节奏（msPerPiece=1800，约 33 块/分）T 内达标率 100%，中位达标用时 ≈ 70～76% T，留 24～30% T 凹分；
 *  - 偏快节奏（1200/1500）达标用时 ≈ 59～77% T；
 *  - 慢节奏（2400，约 25 块/分）L1 约 80%+、L2/L4/L6 约 40% 达标 → 时间压力真实存在。
 */
export const LEVEL_THRESHOLDS: number[] = [
  3200, 3500, 3800, 4100, 4400, 4700,
];

/** 关卡减益表：逐关加压，抵消 buff 堆叠导致的速通（C-05） */
const DEBUFFS: { key: string; desc: string; gravity: number; preset: number }[] = [
  { key: 'none', desc: '无减益 · 熟悉手感', gravity: 1.0, preset: 2 },
  { key: 'haste', desc: '下落速度 +18%', gravity: 0.82, preset: 2 },
  { key: 'heavier', desc: '预置堆叠 +1 行', gravity: 0.78, preset: 3 },
  { key: 'haste2', desc: '下落速度 +30%', gravity: 0.7, preset: 3 },
  { key: 'narrow', desc: '红线上移 1 行', gravity: 0.64, preset: 4 },
  { key: 'final', desc: '下落速度 +42% · 堆叠 +1', gravity: 0.58, preset: 5 },
];

const THEME_BY_LEVEL = ['candy', 'cosmos', 'city', 'candy', 'cosmos', 'city']; // M-02 循环复用
/** v0.2：3 色权重（水/火/冰），逐关偏移让三色都有机会成型 */
const COLOR_WEIGHTS: [number, number, number][] = [
  [1, 1, 1],
  [2, 1, 1],
  [1, 2, 1],
  [1, 1, 2],
  [2, 1, 2],
  [1, 2, 2],
];

export function levelConfig(index: number, buffs: BuffSet = ZERO_BUFF): LevelConfig {
  const i = Math.max(1, Math.min(TOTAL_LEVELS, index));
  const d = DEBUFFS[i - 1];
  const fallback = Math.round(POOL_BASE * (1 + LEVEL_FACTOR * (i - 1)));
  const threshold = LEVEL_THRESHOLDS[i - 1] ?? fallback;
  return {
    index: i,
    thresholdBase: threshold,
    gravityMs: Math.max(120, Math.round(820 * d.gravity * buffs.gravityScale)),
    presetRows: Math.max(0, Math.min(6, d.preset + buffs.presetDelta)),
    debuff: d.key,
    debuffDesc: d.desc,
    colorWeights: [...COLOR_WEIGHTS[i - 1]] as [number, number, number],
    theme: THEME_BY_LEVEL[i - 1],
    // v0.7（C-02）：f1 刀尖舔血「危险区 +1 行」= redLine 行索引 +1（顶出判定提前 1 行）
    redLine: Math.max(1, 2 + (i >= 5 ? 1 : 0) - buffs.redLineShift + buffs.brinkRows),
  };
}

/** v0.3：高度加成线行索引（双线制，红线 redLine 仍为死亡线，互不影响） */
export function heightLineOf(board: Board): number {
  return Math.round(board.height * HEIGHT_LINE_RATIO);
}

/** 卡牌聚合强度系数；必须 > LEVEL_FACTOR 才满足 X-10 旧口径 */
export function buffStrength(buffs: BuffSet): number {
  const v =
    buffs.poolGainMul * buffs.comboMul * (1 + buffs.chainBonus) *
    (1 + buffs.colorGain * 0.1) * (1 + buffs.highStackBonus * 0.25) *
    (1 + buffs.critRate * 0.4) * (1 + buffs.critMul * 0.3);
  return Math.max(1, v);
}

/** X-10 旧口径（字面保留，演算线仍逐关复核，契约 v1.2 留痕） */
export function assertGrowthConstraint(pool: ScorePool): boolean {
  return pool.levelFactor < pool.buffFactor;
}

/**
 * X-10 v0.3 新口径（DEC-079）：总倍率上限增幅 < 卡牌倍率强度系数增幅。
 * - 上限增幅按 LEVEL_FACTOR 折算逐关份额：(M - 1) × LEVEL_FACTOR
 * - 卡牌倍率强度系数：buffStrength(buffs) × (1 + critMul)
 * - 因 M 是全局常数不逐关抬升，M 的上界由该式反推：M < 1 + 1/LEVEL_FACTOR ≈ 6.56
 */
export function assertGrowthConstraintV13(pool: ScorePool, buffs: BuffSet): boolean {
  const capGrowth = (MULTIPLIER_CAP - 1) * pool.levelFactor;
  const cardGrowth = buffStrength(buffs) * (1 + buffs.critMul);
  return capGrowth < cardGrowth;
}

export function createScorePool(index: number, buffs: BuffSet = ZERO_BUFF): ScorePool {
  const cfg = levelConfig(index, buffs);
  return {
    current: 0,
    threshold: cfg.thresholdBase,
    levelFactor: LEVEL_FACTOR,
    buffFactor: buffStrength(buffs),
  };
}

export function createColorProgress(): ColorProgress {
  return { slots: [0, 0, 0], target: COLOR_TARGET, effectsFired: [0, 0, 0] };
}

/** 单次消行基础分（1/2/3/4 行） */
export function lineScore(lines: number): number {
  return [0, 100, 260, 480, 820][Math.min(4, lines)] ?? 820;
}

/** 高度倍率：越过加成线后每高 1 行累加，夹到 HEIGHT_MUL_CAP（DEC-063/070） */
export function heightMultiplier(board: Board, heightLine: number): number {
  const over = Math.max(0, stackHeight(board) - (board.height - heightLine));
  return Math.min(HEIGHT_MUL_CAP, 1 + over * HEIGHT_MUL_STEP);
}

/** 实时倍率 R：各入池因子相乘后夹到上限 M（DEC-064/070/075） */
export function computeMultiplier(parts: MultiplierParts, cap: number = MULTIPLIER_CAP): number {
  const raw = parts.height * parts.combo * parts.chain * parts.card * parts.crit;
  return Math.max(1, Math.min(cap, raw));
}

export interface GainResult {
  base: number;       // 基础分（lineScore 累加）
  gain: number;       // 实际累入积分池的收益
  parts: MultiplierParts;
  total: number;      // 实时倍率 R
  cap: number;
  crit: boolean;
}

/**
 * v0.3 计分（DEC-064/070）：`积分 = 基础分 × R`，R 由高度 / Combo / 连锁 / 卡牌+濒死 / 暴击相乘。
 * `lockScore` 仍为加法（不入倍率池）；`LEVEL_FACTOR` 仍属难度侧。
 */
export function computeGainV3(
  records: ClearRecord[],
  combo: number,
  chainCount: number,
  buffs: BuffSet,
  board: Board,
  ctx: { heightLine: number; cap: number; crit: boolean },
): GainResult {
  const base = records.reduce((a, rec) => a + lineScore(rec.rows.length), 0);
  const comboMul = Math.min(COMBO_CAP, 1 + combo * 0.15 * buffs.comboMul);
  const chainMul = 1 + Math.max(0, chainCount - 1) * (0.5 + buffs.chainBonus);
  const h = stackHeight(board);
  const danger = h >= board.height * HIGH_STACK_RATIO ? 1 + buffs.highStackBonus : 1;
  const parts: MultiplierParts = {
    height: heightMultiplier(board, ctx.heightLine),
    combo: comboMul,
    chain: chainMul,
    card: buffs.poolGainMul * danger,
    crit: ctx.crit ? CRIT_BASE_MUL + buffs.critMul : 1,
  };
  const total = computeMultiplier(parts, ctx.cap);
  return {
    base,
    gain: Math.round(base * total) + buffs.lockScore * records.length,
    parts,
    total,
    cap: ctx.cap,
    crit: ctx.crit,
  };
}

/**
 * v0.1/v0.2 旧计分口径：保留供既有单测与演算线对照，v0.3 引擎改用 `computeGainV3`。
 */
export function computeGain(
  records: ClearRecord[],
  combo: number,
  buffs: BuffSet,
  board: Board,
): number {
  const comboMul = Math.min(COMBO_CAP, 1 + combo * 0.15 * buffs.comboMul);
  let total = 0;
  for (const rec of records) {
    const chainMul = 1 + (rec.chain - 1) * (0.5 + buffs.chainBonus);
    total += lineScore(rec.rows.length) * chainMul * comboMul;
  }
  const h = stackHeight(board);
  const danger = h >= board.height * HIGH_STACK_RATIO ? 1 + buffs.highStackBonus : 1;
  return Math.round(total * buffs.poolGainMul * danger + buffs.lockScore * records.length);
}

/** 积分池累计 + 通关判定（C-04） */
export function advanceScorePool(pool: ScorePool, gain: number): { pool: ScorePool; cleared: boolean } {
  const current = pool.current + gain;
  return {
    pool: { ...pool, current },
    cleared: current >= pool.threshold,
  };
}

export interface ColorAdvance {
  colors: ColorProgress;
  /** v0.3：本次**新满槽**的色（= 获得一次释放权）；不再代表自动触发 */
  triggered: ColorId[];
  /** 满槽停滞浪费的进度（演算口径 DEC-069） */
  stalled: number;
}

/**
 * v0.3 技能 CD 条积蓄（DEC-069）：
 * - 消除对应色时按 `1 + colorGain` 积蓄；
 * - **满槽后无论是否消除都不再积蓄**（停在 target，不回绕），并给出一次释放权；
 * - 释放权由 engine 写入 `pendingRelease`，释放后 `slots[c]` 清零重新积蓄。
 * `advanceColorProgress` 名称保留以兼容契约与既有调用方，语义已由「自动触发」改为「CD 满槽」。
 */
export function advanceColorProgress(
  colors: ColorProgress,
  records: ClearRecord[],
  buffs: BuffSet,
  pending: [boolean, boolean, boolean] = [false, false, false],
): ColorAdvance {
  const slots: [number, number, number] = [...colors.slots] as [number, number, number];
  const effectsFired: [number, number, number] = [...colors.effectsFired] as [number, number, number];
  const triggered: ColorId[] = [];
  const gain = 1 + buffs.colorGain;
  let stalled = 0;
  for (const rec of records) {
    for (const c of rec.cells) {
      if (slots[c.colorId] >= colors.target || pending[c.colorId]) {
        stalled += gain; // 满槽停滞损失（演算口径）
        continue;
      }
      slots[c.colorId] = Math.min(colors.target, slots[c.colorId] + gain);
    }
  }
  for (let i = 0; i < 3; i++) {
    if (slots[i] >= colors.target && !pending[i]) triggered.push(i as ColorId);
  }
  return { colors: { ...colors, slots, effectsFired }, triggered, stalled };
}

/** 颜色效果元数据（v0.2 三色；视听一一绑定，禁止共用通用预设 / F-02/03/08） */
export interface ColorEffectMeta {
  name: string;
  desc: string;
  action: '移' | '删' | '增';
  sfx: string; // 专属音效 id 前缀
  fx: string; // 专属粒子预设
  tint: string; // 专属色调
}
export const COLOR_EFFECTS: Record<ColorId, ColorEffectMeta> = {
  0: { name: '水 · 涌流', desc: '列压实 · 方块随水下沉', action: '移', sfx: 'colorWater', fx: 'waterFlow', tint: '#2f8fff' },
  1: { name: '火 · 熔爆', desc: '十字爆破 · 按落块长宽清场', action: '删', sfx: 'colorFire', fx: 'fireBlast', tint: '#ff5a36' },
  2: { name: '冰 · 结晶', desc: '结晶补空 · 凑成满行', action: '增', sfx: 'colorIce', fx: 'iceCrystal', tint: '#b7f0ff' },
};

/**
 * 火爆破 / 冰补空等特效直接删除或填补的格子按格计积分（DEC-073：乘释放瞬间实时倍率 R）。
 * `COLOR_EFFECT_GAIN_MUL=1.15` 保持独立通道，不进入相乘池（DEC-070）。
 */
export function effectCellGain(cellCount: number, buffs: BuffSet = ZERO_BUFF, multiplier = 1): number {
  return Math.round(cellCount * EFFECT_CELL_SCORE * COLOR_EFFECT_GAIN_MUL * buffs.poolGainMul * multiplier);
}

/** 延迟消行（效果后形成的满行）积分：按行分 × 增益 × 释放瞬间 R（DEC-073） */
export function delayedClearGain(lines: number, buffs: BuffSet = ZERO_BUFF, multiplier = 1): number {
  return Math.round(lineScore(lines) * COLOR_EFFECT_GAIN_MUL * buffs.poolGainMul * multiplier);
}

// ---------------------------------------------------------------------------
// v0.4 限时达标结构纯函数（契约 v1.4 §13.3）
// ---------------------------------------------------------------------------
/** 剩余时间 → 时间奖励分：`floor(ms / 1000) × K`（DEC-098；K 由演算定值） */
export function timeBonus(timeLeftMs: number, k: number = TIME_BONUS_PER_SEC): number {
  return Math.floor(Math.max(0, timeLeftMs) / 1000) * k;
}

/** 6 关逐关达标阈值之和（评级基准） */
export function totalThreshold(): number {
  let s = 0;
  for (let i = 1; i <= TOTAL_LEVELS; i++) s += levelConfig(i).thresholdBase;
  return s;
}

/**
 * 评级（v0.4）：仅 6 关全通关参与评级——总分 / 逐关阈值和 的比值分档；
 * 未通关（顶出 / 时间到未达标）记 '—'，只记录最高总分。
 */
export function computeRating(cause: RunResult['cause'], score: number): string {
  if (cause !== 'cleared') return '—';
  const ratio = score / totalThreshold();
  if (ratio >= 1.5) return 'S';
  if (ratio >= 1.2) return 'A';
  if (ratio >= 1.0) return 'B';
  return 'C';
}

/**
 * 本地最高分合并（DEC-100）：只读成绩记录，不继承任何构筑 / 资源。
 * - 逐关最高分始终更新；
 * - 仅当总分严格高于旧纪录时刷新最佳总分 / 评级 / 用时 / 原因。
 */
export function nextHighScore(
  prev: HighScoreRecord,
  result: RunResult,
  history: LevelRecord[],
  nowIso: string = new Date().toISOString(),
): { record: HighScoreRecord; beaten: boolean } {
  const p = cloneHighScore(prev);
  const bestByLevel = p.bestByLevel.slice();
  for (const rec of history) {
    const i = rec.level - 1;
    if (i >= 0 && i < TOTAL_LEVELS) bestByLevel[i] = Math.max(bestByLevel[i], Math.floor(rec.score));
  }
  const beaten = result.score > p.bestTotal;
  if (!beaten) {
    return { record: { ...p, bestByLevel }, beaten: false };
  }
  return {
    record: {
      bestTotal: result.score,
      bestByLevel,
      bestRating: result.rating,
      bestTimeMs: result.elapsedMs,
      updatedAt: nowIso,
      bestCause: result.cause,
      bestEndedBy: result.endedBy,
    },
    beaten: true,
  };
}


// ---------------------------------------------------------------------------
// v0.5 常量与纯函数（DEC-116 / 规格 v1.0 §3；提案 §4.2、§6.3～6.5、§7.3）
// ---------------------------------------------------------------------------
export const SKILL_TARGET = 6;             // 技能槽满值（每满 6 得 1 点，余数结转）
export const SKILL_GAUGE_UNIT = 10;          // 内部以 0.1 为单位存整数
export const L_BASE = [1.0, 1.5, 2.0, 2.5] as const; // 1/2/3/4+ 行多消乘区
export const L_CAP = 3.5;
export const TAIL_CAP = 2.0;
export const TAIL_START_MS = 60_000;
export const TAIL_STEP_MS = 5_000;
export const SPEED_CAP = 2.5;
export const ULTIMATE_GAIN_CAP = 5000;
export const ULTIMATE_CELL_SCORE = 10;
export const TOFU_MAX_CELLS = 4;
export const COMBO_BASE_STEP = 0.15;

/** 技能槽进度系数：M(rows)=1+0.5×min(max(rows-1,0),3)，C(combo)=1+0.1×min(max(combo-1,0),5) */
export function skillGaugeGain(rows: number, combo: number, fromSkill = false): number {
  const m = 1 + 0.5 * Math.min(Math.max(rows - 1, 0), 3);
  const c = fromSkill ? 1 : 1 + 0.1 * Math.min(Math.max(combo - 1, 0), 5);
  return rows * m * c;
}
/** 把浮点进度折算为 0.1 单位整数，返回 { gauge, points }（满 6 得 1 点、余数结转） */
export function addSkillProgress(gauge: number, points: number, gain: number): { gauge: number; points: number; gained: number } {
  const total = gauge + Math.round(gain * SKILL_GAUGE_UNIT);
  const target = SKILL_TARGET * SKILL_GAUGE_UNIT;
  const gained = Math.floor(total / target);
  return { gauge: total % target, points: points + gained, gained };
}

/** 多消乘区 L：基础 + 流派/卡牌加算，夹到 L_CAP（规格 §3） */
export function lineMul(rows: number, buffs: BuffSet, stackHeightRows: number): number {
  const r = Math.min(4, Math.max(1, rows));
  let v = L_BASE[r - 1];
  if (r === 2) v += buffs.lineMul2;
  if (r === 3) v += buffs.lineMul3;
  if (r === 4) v += buffs.lineMul4;
  if (stackHeightRows >= 10 && r >= 2) v += buffs.lineMulHighStack;
  return Math.min(L_CAP, Math.max(1, v));
}
/** 尾盘倍率：仅达标后、剩余 ≤60s 起每 5s +0.1，上限 ×2.0 */
export function tailMul(timeLeftMs: number, qualified: boolean): number {
  if (!qualified) return 1;
  const steps = Math.floor(Math.max(0, TAIL_START_MS - timeLeftMs) / TAIL_STEP_MS);
  return Math.min(TAIL_CAP, 1 + steps * 0.1);
}
/** 速通倍率：每多 5s +0.05，上限 ×2.5 */
export function speedMul(timeLeftMs: number): number {
  return Math.min(SPEED_CAP, 1 + Math.floor(Math.max(0, timeLeftMs) / TAIL_STEP_MS) * 0.05);
}
/** 速通结算分：min(5000, round(锁定格数 × 10 × SpeedMul)) */
export function ultimateGain(cells: number, timeLeftMs: number): number {
  return Math.min(ULTIMATE_GAIN_CAP, Math.round(cells * ULTIMATE_CELL_SCORE * speedMul(timeLeftMs)));
}
/** 条件乘区：平整流零洞 / 水平仪 / 刀尖舔血（只在「落块消行前」判定） */
export function conditionMul(buffs: BuffSet, opts: { sealedHoles: number; surfaceFlat: boolean; gapToRedLine: number }): number {
  let m = 1;
  if (buffs.flatZeroHole > 0 && opts.sealedHoles === 0) m *= 1 + buffs.flatZeroHole;
  if (buffs.flatLevel > 0 && opts.surfaceFlat && opts.sealedHoles === 0) m *= 1 + buffs.flatLevel;
  if (buffs.brinkMul > 0 && opts.gapToRedLine <= 2) m *= 1 + buffs.brinkMul;
  return m;
}

export interface GainResultV5 extends GainResult {
  lineMuls: number[];
  tail: number;
  cond: number;
  rowBonusTotal: number;
}

/**
 * v0.5 计分（规格 §3）：逐层 round(lineScore(rows) × R × L(rows) × TailMul × Cond) + 落块红利固定分。
 * Cond 为落块消行前的条件乘区（平整流 / 水平仪 / 刀尖舔血）；技能消行传 1。
 */
export function computeGainV5(
  records: ClearRecord[],
  combo: number,
  chainCount: number,
  buffs: BuffSet,
  board: Board,
  ctx: { heightLine: number; cap: number; crit: boolean; tail: number; cond: number; stackRows: number; cardTrigger: boolean },
): GainResultV5 {
  const comboStep = COMBO_BASE_STEP + buffs.comboStepBonus; // 连消流被动 / 续拍 / 连击增幅加算
  const comboMul = Math.min(COMBO_CAP, 1 + combo * comboStep);
  const chainMul = 1 + Math.max(0, chainCount - 1) * (0.5 + buffs.chainBonus);
  const h = stackHeight(board);
  const danger = h >= board.height * HIGH_STACK_RATIO ? 1 + buffs.highStackBonus : 1;
  const parts: MultiplierParts = {
    height: heightMultiplier(board, ctx.heightLine),
    combo: comboMul,
    chain: chainMul,
    card: buffs.poolGainMul * danger,
    crit: ctx.crit ? CRIT_BASE_MUL + buffs.critMul : 1,
  };
  const total = computeMultiplier(parts, ctx.cap);
  const base = records.reduce((a, rec) => a + lineScore(rec.rows.length), 0);
  const r: GainResult = { base, gain: 0, parts, total, cap: ctx.cap, crit: ctx.crit };
  const Ls = records.map((rec) => lineMul(rec.rows.length, buffs, ctx.stackRows));
  let gain = 0;
  for (let i = 0; i < records.length; i++) {
    gain += Math.round(lineScore(records[i].rows.length) * total * Ls[i] * ctx.tail * ctx.cond);
  }
  gain += buffs.lockScore * records.length;
  const rowBonusTotal = ctx.cardTrigger
    ? records.reduce((a, rec) => a + rec.rows.length * buffs.rowBonus, 0)
    : 0;
  return { ...r, gain: gain + rowBonusTotal, lineMuls: Ls, tail: ctx.tail, cond: ctx.cond, rowBonusTotal };
}
