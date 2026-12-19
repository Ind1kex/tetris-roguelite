/**
 * 游戏状态机（零 DOM）
 * 对外只暴露 createRun / step / input 三类纯函数 + 序列化，渲染层与演算线共用同一份。
 * 依据：G0契约冻结.md v1.3 §3 纯函数清单、§4 C-12 转场与颜色效果结算时序、PRD v1.3 §3/§4/§12。
 *
 * v0.3 核心变更（DEC-063～080 / G0.3 签字）：
 *  - 实时倍率池：积分 = 基础分 × R，R = 高度/Combo/连锁/卡牌+濒死/暴击 相乘且 ≤ M
 *  - 双线制：红线仍死亡线，另设高度加成线提供主倍率
 *  - 技能 CD 制：进度满槽停滞并给一次释放权；J/K/L 手动释放 → C-14 结算
 *  - 效果得分乘释放瞬间 R；暴击由卡牌驱动（新随机源）；X-10 改倍率增幅约束
 *
 * v0.2 核心变更（DEC-053～056 / S-01/S-02/S-05）：
 *  - 4 色 → 3 色（水/火/冰），三效果：水列压实(移) / 火十字爆破(删) / 冰结晶补空(增)
 *  - 双向延迟结算状态机：正常消行 → 补位下坠补间 → 颜色效果串行三段 → 1 轮延迟消行 → 积分池检查
 *  - 防循环：效果造成的消除不计颜色进度、不计连锁层数、单次最多 1 轮延迟消行
 *  - 火效果以锚块包围盒 W×H 为基准删除十字带，不受满行约束（B-10 独立通道）
 *  - 效果导致的消除积分 ×1.15 乘算增益
 *  - F-06 软降改固定匀速、每帧最多 1 格，杜绝「瞬移到底」
 *  - 演示第 0 关（C-13）：独立、可跳过、不计入 6 关与时长
 */
import {
  type Board,
  type Bounds,
  type CardState,
  type ColorId,
  type FlowId,
  type EffectCell,
  type GameEvent,
  type GameState,
  type HighScoreRecord,
  type LevelRecord,
  type MultiplierParts,
  type PieceState,
  type PieceType,
  type RainCell,
  type RngState,
  type RunResult,
  type SkillRefundState,
  type TofuCastPhase,
  EMPTY_HIGH_SCORE,
  PIECE_TYPES,
  cloneHighScore,
  makeCell,
} from './types';
import { createRng, nextPieceType, rollCrit } from './rng';
import {
  checkSpawnBlocked,
  checkTopOut,
  clearBottomRows,
  cloneBoard,
  cloneCells,
  collides,
  compactAllColumns,
  createBoard,
  crossBlast,
  fallbackBounds,
  fillOneHole,
  freezeFill,
  generatePresetBoard,
  hardDropDistance,
  lockPiece,
  pieceBounds,
  resolveChain,
  resolveClear,
  splashCells,
  stackHeight,
  startRain,
  tryMove,
  tryRotate,
  waterFlow,
  TOFU_CELL,
  applyTofu,
  countSealedHoles,
  detectWells,
  findSealedHoles,
  gapToRedLine,
  selectTofuCells,
  surfaceFlat,
  localTuckSearch,
  touchesSurface,
} from './board';
import {
  COLOR_EFFECTS,
  CRIT_BASE_MUL,
  COMBO_CAP,
  HIGH_STACK_RATIO,
  LEVEL_TIME_LIMIT_MS,
  MULTIPLIER_CAP,
  TIME_BONUS_PER_SEC,
  TIME_WARN_MS,
  advanceColorProgress,
  advanceScorePool,
  assertGrowthConstraintV13,
  buffStrength,
  computeGainV3,
  computeMultiplier,
  computeRating,
  createColorProgress,
  createScorePool,
  delayedClearGain,
  effectCellGain,
  heightLineOf,
  heightMultiplier,
  levelConfig,
  nextHighScore,
  timeBonus,
  SKILL_TARGET,
  L_CAP,
  TAIL_CAP,
  TOFU_MAX_CELLS,
  addSkillProgress,
  conditionMul,
  computeGainV5,
  lineMul,
  skillGaugeGain,
  speedMul,
  tailMul,
  ultimateGain,
} from './score';
import {
  REROLLS_PER_RUN,
  aggregateBuffs,
  applyCard,
  createCardState,
  offerCards,
  FLOW_PASSIVE,
} from './cards';
import type { BuffSet } from './types';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------
export const LOCK_DELAY_MS = 500;
export const MAX_LOCK_RESETS = 15;
export const COUNTDOWN_MS = 3000;
/** 双向延迟结算各阶段时长（V-12：三段各 ≥120ms；N-06：颜色效果逐段 ≥200ms） */
export const COLLAPSE_MS = 160;   // 补位下坠补间（F-05）
export const FX_LOCATE_MS = 150;  // 效果定位高亮
export const FX_ACTION_MS = 200;  // 效果动作（改场地）
export const FX_RESULT_MS = 150;  // 效果结果高亮
export const DELAYED_MS = 150;    // 延迟消行
export const RAIN_MS = 1100;
export const THEME_SHIFT_MS = 620;
export const PRESET_MS = 420;
export const BASE_GRAVITY_MS = 820;
export const SOFT_DROP_MS = 42;   // F-06：软降固定匀速，每帧最多 1 格
export const DEMO_BEAT_MS = 1800; // V-12：演示时停 ≥1.5s
/**
 * v0.75：豆腐工程施法演出（先显示生成的豆腐，约 300ms 后才执行消除判断/白闪/得分/返还）。
 * v0.79：扩展为「生成显形 → 重力下坠 → 落稳」三阶段门控（动画门控，不改规则与最终结果）：
 *   - 生成/显形 TOFU_APPEAR_MS（约 180ms）：豆腐在上方显形，显示生成光效；
 *   - 重力下坠 TOFU_FALL_MS（约 190ms）：各块错峰加速落到目标格（目标格落稳前不画成已填满）；
 *   - 落稳 TOFU_SETTLE_MS（约 50ms）：全部落地后保持稳定；
 *   - 全部落稳（总约 420ms）后才允许调用 resolveSkillClear / 消除判断。
 * 施法期间输入锁定、关卡计时冻结；暂停/恢复只冻结/继续剩余施法时间，不重复扣点或清行。
 */
export const TOFU_APPEAR_MS = 180;
export const TOFU_FALL_MS = 190;
export const TOFU_SETTLE_MS = 50;
export const TOFU_CAST_MS = TOFU_APPEAR_MS + TOFU_FALL_MS + TOFU_SETTLE_MS;
/** 施法已进行 elapsedMs 时所在阶段（v0.79） */
export function tofuCastPhase(elapsedMs: number): TofuCastPhase {
  if (elapsedMs < TOFU_APPEAR_MS) return 'appear';
  if (elapsedMs < TOFU_APPEAR_MS + TOFU_FALL_MS) return 'fall';
  return 'settle';
}
/** v0.75：常规 180s 计时器最后 3 秒的 3 / 2 / 1 提示阈值（毫秒；与是否达标无关） */
export const LAST_TICK_START_MS = 3_000;

export function createRun(
  seed: number,
  statsEnabled = false,
  highScore: HighScoreRecord = EMPTY_HIGH_SCORE,
  flow: FlowId = 'flat',
): GameState {
  const rng = createRng(seed);
  const cards = createCardState();
  const buffs = aggregateBuffs(cards, flow);
  const cfg = levelConfig(1, buffs);
  const board = createBoard(10 + buffs.widthBonus, 20, cfg.redLine);
  const preset = generatePresetBoard(board, {
    rows: cfg.presetRows,
    holesPerRow: 2,
    extraHoles: 0,
    colorWeights: cfg.colorWeights,
  }, rng);

  const state: GameState = {
    runId: `run-${seed.toString(16)}-${Date.now().toString(16)}`,
    levelIndex: 1,
    phase: 'menu',
    board: preset.board,
    activePiece: null,
    holdPiece: null,
    holdUsed: false,
    nextQueue: [],
    rng: preset.rng,
    cards,
    colors: createColorProgress(),
    pool: createScorePool(1, buffs),
    theme: { current: 'base', base: 'base', transition: 0 },
    score: 0,
    combo: 0,
    chain: 0,
    maxCombo: 0,
    maxChain: 0,
    totalLines: 0,
    piecesPlaced: 0,
    rerollsLeft: REROLLS_PER_RUN,
    offer: [],
    levelConfig: cfg,
    gravityMs: cfg.gravityMs,
    dropAccum: 0,
    lockTimer: 0,
    lockResets: 0,
    softDrop: false,
    countdownMs: COUNTDOWN_MS,
    clearingMs: 0,
    transitionMs: 0,
    transitionStep: 0,
    rainCells: [],
    pausedFrom: 'playing',
    elapsedMs: 0,
    result: null,
    events: [],
    statsEnabled,
    buffs,
    bottomSweepUsed: false,
    // v0.2 新增
    clearingPhase: 'none',
    stageMs: 0,
    effectQueue: [],
    effectIndex: 0,
    effectAnchor: null,
    lastLockBounds: null,
    pendingDelayedGain: 0,
    demoStep: 0,
    demoHoldMs: 0,
    themeLayer: 'base',
    // v0.3 得分决策层
    pendingRelease: [false, false, false],
    multiplier: 1,
    multiplierCap: MULTIPLIER_CAP,
    multiplierParts: { height: 1, combo: 1, chain: 1, card: 1, crit: 1 },
    heightLine: heightLineOf(preset.board),
    heightMul: 1,
    critRate: buffs.critRate,
    critMul: buffs.critMul,
    lastReleaseMultiplier: 1,
    critCount: 0,
    releaseCount: 0,
    cdStallLoss: 0,
    maxMultiplier: 1,
    // v0.4 限时达标结构
    levelTimeLimitMs: LEVEL_TIME_LIMIT_MS,
    levelTimeLeftMs: LEVEL_TIME_LIMIT_MS,
    qualified: false,
    exitOpen: false,
    lastTickFired: 0,
    tofuCast: null,
    rewardBonus: 0,
    endedBy: undefined,
    timeWarned: false,
    levelStartScore: 0,
    levelHistory: [],
    highScore: cloneHighScore(highScore),
    // v0.5（DEC-116 / 规格 v1.0）
    flow,
    skills: { gauge: 0, points: 0 },
    ultimate: { unlocked: false, used: false, gain: 0 },
    undo: null,
    tailMul: 1,
    tuckAssist: true,
    skillRefunds: { tofu: false, long: false, undo: false },
    noClearStreakShield: 0,
    ultimateGain: 0,
  };
  // 预填 Next 队列
  let r = state.rng;
  const queue: PieceType[] = [];
  for (let i = 0; i < 7; i++) {
    const [t, next] = nextPieceType(r);
    r = next;
    queue.push(t);
  }
  state.rng = r;
  state.nextQueue = queue;
  return state;
}

// ---------------------------------------------------------------------------
// 事件工具
// ---------------------------------------------------------------------------
function emit(s: GameState, e: GameEvent): void {
  s.events.push(e);
}
export function drainEvents(s: GameState): GameEvent[] {
  const out = s.events;
  s.events = [];
  return out;
}

/** 浅拷贝状态（内部可变推进，对外仍以「传入状态 → 返回新状态」的纯函数形式呈现） */
function copy(s: GameState): GameState {
  return {
    ...s,
    board: s.board, // 只在需要时 clone
    activePiece: s.activePiece ? { ...s.activePiece } : null,
    nextQueue: s.nextQueue.slice(),
    rng: { seed: s.rng.seed, bag: s.rng.bag.slice() },
    cards: { ...s.cards, owned: s.cards.owned.map((o) => ({ ...o })) },
    colors: { ...s.colors, slots: [...s.colors.slots] as [number, number, number], effectsFired: [...s.colors.effectsFired] as [number, number, number] },
    pool: { ...s.pool },
    // v0.5：技能状态必须深拷贝，保证 input/step 的纯函数语义
    skills: { ...s.skills },
    ultimate: { ...s.ultimate },
    skillRefunds: { ...s.skillRefunds },
    undo: s.undo ? { ...s.undo, board: cloneCells(s.undo.board), skills: { ...s.undo.skills }, pool: { ...s.undo.pool }, ultimate: { ...s.undo.ultimate }, multiplierParts: { ...s.undo.multiplierParts }, skillRefunds: { ...s.undo.skillRefunds } } : null,
    theme: { ...s.theme },
    levelConfig: { ...s.levelConfig, colorWeights: [...s.levelConfig.colorWeights] as [number, number, number] },
    rainCells: s.rainCells.slice(),
    offer: s.offer.slice(),
    effectQueue: s.effectQueue.slice(),
    effectAnchor: s.effectAnchor ? { ...s.effectAnchor } : null,
    lastLockBounds: s.lastLockBounds ? { ...s.lastLockBounds } : null,
    events: [],
    buffs: { ...s.buffs },
    tofuCast: s.tofuCast ? { ...s.tofuCast, cells: s.tofuCast.cells.map((c) => ({ ...c })) } : null,
    result: s.result ? { ...s.result, cards: s.result.cards.slice() } : null,
    // v0.3
    pendingRelease: [...s.pendingRelease] as [boolean, boolean, boolean],
    multiplierParts: { ...s.multiplierParts },
    // v0.4
    levelHistory: s.levelHistory.map((r) => ({ ...r })),
    highScore: cloneHighScore(s.highScore),
  };
}

/** v0.3：释放瞬间重算实时倍率（含卡牌驱动暴击 roll，DEC-073/074） */
function releaseMultiplier(s: GameState): { parts: MultiplierParts; total: number; crit: boolean } {
  const [crit, rng] = rollCrit(s.rng, s.buffs.critRate);
  s.rng = rng;
  const h = stackHeight(s.board);
  const danger = h >= s.board.height * HIGH_STACK_RATIO ? 1 + s.buffs.highStackBonus : 1;
  const parts: MultiplierParts = {
    height: heightMultiplier(s.board, s.heightLine),
    combo: Math.min(COMBO_CAP, 1 + s.combo * 0.15 * s.buffs.comboMul),
    chain: 1 + Math.max(0, s.chain - 1) * (0.5 + s.buffs.chainBonus),
    card: s.buffs.poolGainMul * danger,
    crit: crit ? CRIT_BASE_MUL + s.buffs.critMul : 1,
  };
  return { parts, total: computeMultiplier(parts, s.multiplierCap), crit };
}

/** 把当前倍率分项同步进状态并广播 HUD 事件 */
function publishMultiplier(s: GameState, parts: MultiplierParts, total: number, crit: boolean): void {
  s.multiplier = total;
  s.multiplierParts = parts;
  s.heightMul = parts.height;
  s.maxMultiplier = Math.max(s.maxMultiplier, total);
  if (crit) s.critCount += 1;
  emit(s, { type: 'multiplier', parts: { ...parts }, total, cap: s.multiplierCap, crit });
  if (crit) emit(s, { type: 'crit', mul: parts.crit });
}

// ---------------------------------------------------------------------------
// v0.4 限时达标结构（契约 v1.4 §13.3 / DEC-090～102）
// ---------------------------------------------------------------------------

/** 仅 playing 阶段扣减倒计时；到 0 返回 timeUp 标记（纯函数，不修改入参） */
export function tickClock(state: GameState, dtMs: number): { timeLeftMs: number; timeUp: boolean } {
  if (state.phase !== 'playing') return { timeLeftMs: state.levelTimeLeftMs, timeUp: false };
  const timeLeftMs = Math.max(0, state.levelTimeLeftMs - Math.max(0, dtMs));
  return { timeLeftMs, timeUp: timeLeftMs <= 0 };
}

/** 达标判定纯函数：本关尚未达标且本关得分 ≥ 阈值 → true（只触发一次开门） */
export function checkQualification(state: Pick<GameState, 'pool' | 'qualified'>): boolean {
  return !state.qualified && state.pool.current >= state.pool.threshold;
}

/** v0.5 终结技清场工具：清空全部已锁定格（豆腐格同样清除） */
function countLockedCells(board: Board): number {
  let n = 0;
  for (const row of board.cells) for (const v of row) if (v !== 0) n++;
  return n;
}
function clearLockedCells(s: GameState): void {
  s.board = cloneBoard(s.board);
  for (const row of s.board.cells) for (let x = 0; x < row.length; x++) row[x] = 0;
}

/** 达标开门仪式：置 qualified / exitOpen 并派发一次开门事件；不清场、不结束本关（DEC-099） */
function refreshQualification(s: GameState): boolean {
  if (!checkQualification(s)) return false;
  s.qualified = true;
  s.exitOpen = true;
  emit(s, { type: 'qualified', score: s.score, threshold: s.pool.threshold });
  emit(s, { type: 'exitOpened' });
  emit(s, { type: 'sfx', id: 'qualified' });
  // v0.75：取消 10s 收束 → 恢复 180s 常规计时；达标只解锁 Enter 速通终结（不自动结束本关）
  emit(s, { type: 'toast', text: '达标！按 Enter 速通终结' });
  s.ultimate.unlocked = true;
  s.ultimate.used = false;
  emit(s, { type: 'ultimateReady' });
  return true;
}

function pushLevelRecord(s: GameState, endedBy: LevelRecord['endedBy'], bonus: number): void {
  const rec: LevelRecord = {
    level: s.levelIndex,
    score: s.score - s.levelStartScore,
    timeBonus: bonus,
    qualified: s.qualified,
    timeUsedMs: Math.max(0, s.levelTimeLimitMs - s.levelTimeLeftMs),
    endedBy,
  };
  s.levelHistory.push(rec);
}

/** 顶出：任何时刻越过红线 → 失败（已达标亦不免除，DEC-092） */
function topOut(s: GameState): void {
  if (s.phase === 'gameOver') return;
  s.activePiece = null;
  s.tofuCast = null;
  pushLevelRecord(s, 'topout', 0);
  finishRun(s, 'topout');
}

/** 本关结束统一结算（DEC-092/098/099）：时间到 → 达标通关 / 未达标失败；离场 → 达标通关 + 时间奖励分 */
function applyLevelEnd(s: GameState, cause: 'timeUp' | 'ultimate' | 'exit'): void {
  if (cause === 'ultimate' || cause === 'exit') {
    if (s.phase !== 'playing' || !s.qualified || !s.ultimate.unlocked || s.ultimate.used) return;
    const cells = countLockedCells(s.board);
    const sm = speedMul(s.levelTimeLeftMs);
    const gain = ultimateGain(cells, s.levelTimeLeftMs);
    s.ultimate.used = true;
    s.ultimate.gain = gain;
    s.ultimateGain += gain;
    s.rewardBonus += gain; // 兼容累计结算分字段（v0.5 语义为速通结算分）
    s.score += gain;
    clearLockedCells(s);
    s.endedBy = 'ultimate';
    emit(s, { type: 'ultimateUsed', cells, gain, speedMul: sm });
    emit(s, { type: 'timeBonus', amount: gain, total: s.rewardBonus });
    emit(s, { type: 'levelLeaved', level: s.levelIndex, timeLeftMs: s.levelTimeLeftMs, bonus: gain });
    emit(s, { type: 'sfx', id: 'qualified' });
    emit(s, { type: 'toast', text: `速通终结 · +${gain}` });
    s.activePiece = null;
    s.tofuCast = null;
    pushLevelRecord(s, 'ultimate', gain);
    onLevelClear(s);
    return;
  }
  // timeUp
  s.endedBy = 'timeUp';
  emit(s, { type: 'timeUp', level: s.levelIndex, qualified: s.qualified });
  s.activePiece = null;
  s.tofuCast = null;
  if (!s.qualified) {
    emit(s, { type: 'sfx', id: 'timeUp' });
    pushLevelRecord(s, 'timeUp', 0);
    finishRun(s, 'timeUpUnqualified');
    return;
  }
  pushLevelRecord(s, 'timeUp', 0);
  onLevelClear(s);
}

/** 提前离场（契约 §13.3）：仅 phase==='playing' && qualified 生效；其余情况原样返回 */
/** v0.5：达标后速通终结（沿用旧 API 名以兼容演算/冒烟，语义见规格 §5） */
export function leaveLevel(state: GameState): GameState {
  return input(state, { type: 'ultimate' });
}

/** 时间到 / 离场统一结算入口（契约 §13.3）：按口径结算并返回新状态 */
export function resolveLevelEnd(state: GameState, cause: 'timeUp' | 'ultimate' | 'exit'): GameState {
  const s = copy(state);
  applyLevelEnd(s, cause);
  return s;
}

// ---------------------------------------------------------------------------
// 方块生成
// ---------------------------------------------------------------------------
function spawnPiece(s: GameState): void {
  const type = s.nextQueue.shift() ?? PIECE_TYPES[0];
  let r = s.rng;
  const [t, r1] = nextPieceType(r);
  r = r1;
  s.nextQueue.push(t);
  s.rng = r;
  // v0.5：颜色不再随机附色；七色由形状固定派生（渲染层按 cellSource 取 SHAPE_HEX）
  const colorId = (PIECE_TYPES.indexOf(type) % 3) as ColorId; // 兼容旧字段，运行时不承载玩法
  const piece: PieceState = {
    type,
    rotation: 0,
    x: Math.floor((s.board.width - 4) / 2),
    y: -1,
    colorId,
  };
  if (checkSpawnBlocked(s.board, piece)) {
    topOut(s);
    return;
  }
  s.activePiece = piece;
  s.holdUsed = false;
  s.lockTimer = 0;
  s.lockResets = 0;
  s.dropAccum = 0;
  emit(s, { type: 'spawn', piece: { ...piece } });
}

function resetLockOnSuccess(s: GameState): void {
  if (s.lockTimer > 0 && s.lockResets < MAX_LOCK_RESETS) {
    s.lockTimer = 0;
    s.lockResets += 1;
  }
}

// ---------------------------------------------------------------------------
// 玩家输入（纯函数入口）
// ---------------------------------------------------------------------------
export type GameInput =
  | { type: 'start' | 'startDemo' | 'skipDemo' }
  | { type: 'left' | 'right' | 'softdropOn' | 'softdropOff' | 'harddrop' | 'rotateCW' | 'rotateCCW' | 'hold' }
  | { type: 'pause' | 'resume' }
  /** v0.3：J/K/L 三色手动释放（DEC-067/069） */
  | { type: 'releaseColor'; colorId: ColorId }
  /** v0.4 留痕：达标后提前离场（v0.5 语义由 ultimate 取代） */
  | { type: 'leaveLevel' }
  /** v0.5：开局选流派 / 三技能 / 速通终结 / 旋转助嵌开关 */
  | { type: 'chooseFlow'; flow: FlowId }
  | { type: 'useSkill'; skill: 'long' | 'undo' | 'tofu' }
  | { type: 'ultimate' }
  | { type: 'toggleTuck' }
  | { type: 'pickCard'; cardId: string; replaceIndex?: number }
  /** v0.75：取消/跳过本次选牌（不加牌、不替换槽位、不返还刷新；直接进入下一关） */
  | { type: 'skipCard' }
  | { type: 'reroll' }
  /** v0.75：重新开局可显式指定流派（结算页流派选择层确认后使用） */
  | { type: 'restart'; seed?: number; flow?: FlowId }
  | { type: 'toMenu' };

/** 新建一局并从旧状态继承本机最高分快照（只读成绩，不继承构筑 / 资源；DEC-100） */
function freshRun(from: GameState, seed: number, phase: GameState['phase'] = 'menu', flow?: FlowId): GameState {
  const fresh = createRun(seed, from.statsEnabled, from.highScore, flow ?? 'flat');
  fresh.phase = phase;
  if (phase === 'countdown') {
    fresh.countdownMs = COUNTDOWN_MS;
    fresh.theme = { current: fresh.levelConfig.theme, base: 'base', transition: 1 };
    fresh.themeLayer = fresh.levelConfig.theme;
    emit(fresh, { type: 'themeShift', from: 'base', to: fresh.levelConfig.theme });
  }
  return fresh;
}

export function input(state: GameState, action: GameInput): GameState {
  const s = copy(state);
  // v0.75：豆腐工程施法期间输入锁定（只允许暂停 / 重开 / 回菜单）；不得重复扣点或重复施法
  if (s.tofuCast && action.type !== 'pause' && action.type !== 'resume' && action.type !== 'restart' && action.type !== 'toMenu') {
    return s;
  }
  switch (action.type) {
    case 'start':
      if (s.phase === 'menu' || s.phase === 'gameOver') {
        s.phase = 'countdown';
        s.countdownMs = COUNTDOWN_MS;
        s.theme = { current: s.levelConfig.theme, base: 'base', transition: 1 };
        s.themeLayer = s.levelConfig.theme;
        emit(s, { type: 'themeShift', from: 'base', to: s.levelConfig.theme });
        emit(s, { type: 'sfx', id: 'start' });
      }
      break;
    case 'startDemo': {
      if (s.phase !== 'menu') break;
      // 演示关用独立的一次性 run，绝不污染真实对局（零跨局留存）
      const d = freshRun(s, (Math.random() * 0xffffffff) >>> 0, 'demo');
      d.demoStep = 0;
      d.demoHoldMs = 0;
      d.board = makeDemoBoard(0);
      emit(d, { type: 'sfx', id: 'start' });
      return d;
    }
    case 'skipDemo': {
      if (s.phase !== 'demo') break;
      const fresh = freshRun(s, (Math.random() * 0xffffffff) >>> 0);
      emit(fresh, { type: 'toast', text: '已跳过机制演示' });
      return fresh;
    }
    case 'restart': {
      // v0.75：必须使用调用方显式选择的流派（未传时沿用旧默认 flat，仅作兼容）
      const fresh = freshRun(s, action.seed ?? (Math.random() * 0xffffffff) >>> 0, 'countdown', action.flow);
      return fresh;
    }
    case 'toMenu': {
      const fresh = freshRun(s, (Math.random() * 0xffffffff) >>> 0);
      return fresh;
    }
    case 'pause':
      if (s.phase === 'playing' || s.phase === 'countdown') {
        s.pausedFrom = s.phase;
        s.phase = 'paused';
      }
      break;
    case 'resume':
      if (s.phase === 'paused') {
        s.phase = 'countdown'; // 恢复先走 3s 倒计时（C-11）
        s.countdownMs = COUNTDOWN_MS;
      }
      break;
    case 'left':
    case 'right': {
      if (s.phase !== 'playing' || !s.activePiece) break;
      const moved = tryMove(s.board, s.activePiece, action.type === 'left' ? -1 : 1, 0);
      if (moved) {
        s.activePiece = moved;
        resetLockOnSuccess(s);
        emit(s, { type: 'move', dx: action.type === 'left' ? -1 : 1 });
        emit(s, { type: 'sfx', id: 'move' });
      }
      break;
    }
    case 'softdropOn': s.softDrop = true; break;
    case 'softdropOff': s.softDrop = false; break;
    case 'harddrop': {
      if (s.phase !== 'playing' || !s.activePiece) break;
      const d = hardDropDistance(s.board, s.activePiece);
      const piece = { ...s.activePiece, y: s.activePiece.y + d };
      s.activePiece = piece;
      s.score += d * 2;
      emit(s, { type: 'harddrop', cells: [] });
      emit(s, { type: 'sfx', id: 'harddrop' });
      lockCurrent(s);
      break;
    }
    case 'rotateCW':
    case 'rotateCCW': {
      if (s.phase !== 'playing' || !s.activePiece) break;
      const dir = action.type === 'rotateCW' ? 1 : -1;
      const targetRotation = ((s.activePiece.rotation + dir + 4) % 4) as 0 | 1 | 2 | 3;
      let rotated = tryRotate(s.board, s.activePiece, dir);
      // v0.5 旋转助嵌：仅接触时搜索；SRS 成功时只有更低 ≥1 行才替换（提案 §8.3）
      if (s.tuckAssist && s.activePiece && touchesSurface(s.board, s.activePiece)) {
        const candidates = localTuckSearch(s.board, s.activePiece, targetRotation);
        const deeper = candidates.filter((c) => !rotated || c.y >= rotated.y + 1);
        if (rotated === null && candidates.length > 0) {
          rotated = { ...s.activePiece, ...candidates[0] };
        } else if (rotated && deeper.length > 0) {
          rotated = { ...rotated, ...deeper[0] };
        }
      }
      if (rotated) {
        s.activePiece = rotated;
        resetLockOnSuccess(s);
        emit(s, { type: 'rotate', dir: action.type === 'rotateCW' ? 1 : -1 });
        emit(s, { type: 'sfx', id: 'rotate' });
      }
      break;
    }
    case 'hold': {
      if (s.phase !== 'playing' || !s.activePiece || s.holdUsed) break;
      const cur = s.activePiece.type;
      if (s.holdPiece) {
        const p: PieceState = { ...s.activePiece, type: s.holdPiece, rotation: 0, x: Math.floor((s.board.width - 4) / 2), y: -1 };
        if (collides(s.board, p)) break;
        s.holdPiece = cur;
        s.activePiece = p;
      } else {
        s.holdPiece = cur;
        spawnPiece(s);
      }
      s.holdUsed = true;
      emit(s, { type: 'hold' });
      emit(s, { type: 'sfx', id: 'hold' });
      break;
    }
    case 'releaseColor': {
      // v0.5：三色技能已删除，此分支仅作类型留痕，不再产生任何效果
      break;
    }
    case 'leaveLevel':
    case 'ultimate': {
      if (s.phase !== 'playing' || !s.qualified || s.ultimate.used) break;
      s.undo = null;
      applyLevelEnd(s, 'ultimate');
      break;
    }
    case 'chooseFlow': {
      if (s.phase !== 'menu') break;
      s.flow = action.flow;
      s.buffs = aggregateBuffs(s.cards, s.flow);
      s.critRate = s.buffs.critRate;
      s.critMul = s.buffs.critMul;
      s.noClearStreakShield = s.buffs.noClearShield;
      emit(s, { type: 'flowChosen', flow: s.flow });
      emit(s, { type: 'toast', text: `已选择流派` });
      break;
    }
    case 'toggleTuck': {
      s.tuckAssist = !s.tuckAssist;
      emit(s, { type: 'toast', text: `旋转助嵌：${s.tuckAssist ? '开' : '关'}` });
      break;
    }
    case 'useSkill': {
      if (s.phase !== 'playing') break;
      resolveSkill(s, action.skill);
      break;
    }
    case 'pickCard': {
      if (s.phase !== 'cardPick') break;
      const res = applyCard(s.cards, action.cardId, action.replaceIndex);
      if (res.action === 'rejected') break;
      const beforeBonus = s.buffs.rerollBonus;
      s.cards = res.cards;
      s.buffs = aggregateBuffs(s.cards, s.flow);
      s.critRate = s.buffs.critRate;
      s.critMul = s.buffs.critMul;
      s.rerollsLeft += Math.max(0, s.buffs.rerollBonus - beforeBonus);
      s.offer = [];
      emit(s, { type: 'sfx', id: 'card' });
      emit(s, { type: 'toast', text: `获得增益 · ${res.action === 'replaced' ? '重铸' : '装填'}` });
      // v0.7（C-01）：下一关棋盘/宽度/预置/重力/红线必须在选牌更新 buffs 之后才生成
      prepareNextLevel(s);
      beginNextLevel(s);
      break;
    }
    case 'skipCard': {
      // v0.75：取消/跳过选牌 —— 不改卡槽、不加牌、不刷新、不返还刷新次数；按正常转场进入下一关
      if (s.phase !== 'cardPick') break;
      s.offer = [];
      emit(s, { type: 'cardSkipped' });
      emit(s, { type: 'toast', text: '已取消本次选牌 · 保留当前卡组' });
      prepareNextLevel(s);
      beginNextLevel(s);
      break;
    }
    case 'reroll': {
      if (s.phase !== 'cardPick' || s.rerollsLeft <= 0) break;
      s.rerollsLeft -= 1;
      const o = offerCards(s.cards, s.rng, s.flow, s.cards.owned.length === 0);
      s.offer = o.offer;
      s.rng = o.rng;
      emit(s, { type: 'cardOffer', cards: o.offer.slice() });
      emit(s, { type: 'sfx', id: 'reroll' });
      break;
    }
  }
  return s;
}

// ---------------------------------------------------------------------------
// 锁定 / 正常消行结算（进入双向延迟状态机）
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// v0.5 三技能 / 回退快照（规格 §4）
// ---------------------------------------------------------------------------
function capturePreLockSnapshot(s: GameState): void {
  s.undo = {
    valid: true,
    preSkillPoints: s.skills.points,
    board: cloneCells(s.board.cells),
    score: s.score,
    pool: { ...s.pool },
    combo: s.combo,
    chain: s.chain,
    totalLines: s.totalLines,
    piecesPlaced: s.piecesPlaced,
    skills: { ...s.skills },
    qualified: s.qualified,
    exitOpen: s.exitOpen,
    ultimate: { ...s.ultimate },
    multiplier: s.multiplier,
    multiplierParts: { ...s.multiplierParts },
    critCount: s.critCount,
    activePieceType: s.activePiece?.type ?? null,
    levelStartScore: s.levelStartScore,
    skillRefunds: { ...s.skillRefunds },
  };
}

function denySkill(s: GameState, skill: 'long' | 'undo' | 'tofu', reason: string): void {
  emit(s, { type: 'skillDenied', skill, reason });
  emit(s, { type: 'toast', text: reason });
}

function refundSkillPoint(s: GameState, kind: 'long' | 'tofu' | 'undo'): void {
  const key = kind === 'long' ? 'long' : kind === 'tofu' ? 'tofu' : 'undo';
  const buff = kind === 'long' ? s.buffs.skillRefundLong : kind === 'tofu' ? s.buffs.skillRefundTofu : s.buffs.skillRefundUndo;
  if (buff > 0 && !s.skillRefunds[key]) {
    s.skillRefunds[key] = true;
    s.skills.points += 1;
    emit(s, { type: 'skillPointGained', points: s.skills.points, gauge: s.skills.gauge });
    emit(s, { type: 'toast', text: '技能返还 +1 点' });
  }
}

/** 豆腐工程造成的技能消行：计分计槽，不推进/打断 Combo、不触发落块类卡牌 */
function resolveSkillClear(s: GameState): void {
  const before = cloneCells(s.board.cells);
  const chainRes = resolveChain(s.board);
  s.board = chainRes.board;
  if (chainRes.records.length === 0) return;
  s.totalLines += chainRes.totalRows;
  const tailNow = tailMul(s.levelTimeLeftMs, s.qualified);
  const gainRes = computeGainV5(chainRes.records, s.combo, chainRes.chainCount, s.buffs, s.board, {
    heightLine: s.heightLine, cap: s.multiplierCap, crit: false,
    tail: tailNow, cond: 1, stackRows: stackHeight(s.board), cardTrigger: false,
  });
  publishMultiplier(s, gainRes.parts, gainRes.total, false);
  s.score += gainRes.gain;
  s.pool = advanceScorePool(s.pool, gainRes.gain).pool;
  const pr = addSkillProgress(s.skills.gauge, s.skills.points, skillGaugeGain(chainRes.totalRows, s.combo, true));
  s.skills = { gauge: pr.gauge, points: pr.points };
  if (pr.gained > 0) emit(s, { type: 'skillPointGained', points: s.skills.points, gauge: s.skills.gauge });
  for (const rec of chainRes.records) {
    emit(s, { type: 'clear', rows: rec.rows, chain: rec.chain, cells: rec.cells, gain: gainRes.gain, fromEffect: true });
    emit(s, { type: 'sfx', id: 'clear', intensity: rec.chain });
  }
  emit(s, { type: 'settle', rows: chainRes.totalRows, before });
  emit(s, { type: 'pool', current: s.pool.current, threshold: s.pool.threshold });
  refreshQualification(s);
}

/** 三技能统一入口：成功才扣点；使用后回退历史作废（K 自身除外，见下） */
export function resolveSkill(s: GameState, skill: 'long' | 'undo' | 'tofu'): void {
  if (s.phase !== 'playing' || s.tofuCast) return;
  if (s.skills.points < 1) { denySkill(s, skill, '需要 1 技能点'); return; }
  if (skill === 'long') {
    if (!s.activePiece || s.activePiece.type === 'I') { denySkill(s, skill, '当前已是 I 或无活动块'); return; }
    const p: PieceState = { ...s.activePiece, type: 'I', rotation: 0, x: Math.floor((s.board.width - 4) / 2), y: -1 };
    if (collides(s.board, p)) { denySkill(s, skill, '长条无法生成'); return; }
    s.skills.points -= 1;
    s.activePiece = p;
    s.lockTimer = 0; s.lockResets = 0;
    s.undo = null;
    emit(s, { type: 'skillUsed', skill });
    emit(s, { type: 'spawn', piece: { ...p } });
    refundSkillPoint(s, 'long');
    return;
  }
  if (skill === 'undo') {
    const u = s.undo;
    if (!u || !u.valid || u.preSkillPoints < 1) { denySkill(s, skill, '回退前没有可支付技能点'); return; }
    // v0.7（R-01 A）：达标状态是不可回退的单向状态，避免回退到未达标破坏终局流程
    const lockedQualified = s.qualified;
    const lockedUltimate = { ...s.ultimate };
    s.board = { ...s.board, cells: cloneCells(u.board) };
    s.score = u.score; s.pool = { ...u.pool };
    s.combo = u.combo; s.chain = u.chain; s.totalLines = u.totalLines; s.piecesPlaced = u.piecesPlaced;
    s.qualified = u.qualified; s.exitOpen = u.exitOpen; s.ultimate = { ...u.ultimate };
    if (lockedQualified) {
      s.qualified = true;
      s.exitOpen = true;
      s.ultimate = lockedUltimate;
    }
    s.multiplier = u.multiplier; s.multiplierParts = { ...u.multiplierParts };
    s.critCount = u.critCount; s.levelStartScore = u.levelStartScore;
    s.skillRefunds = { ...u.skillRefunds };
    s.skills = { ...u.skills, points: u.preSkillPoints - 1 };
    s.tailMul = tailMul(s.levelTimeLeftMs, s.qualified);
    s.undo = null; // 只保留一层，不能连按
    emit(s, { type: 'skillUsed', skill });
    // 同一块从顶部、旋转 0 重新下落
    if (u.activePieceType) {
      const p: PieceState = { type: u.activePieceType, rotation: 0, x: Math.floor((s.board.width - 4) / 2), y: -1, colorId: (PIECE_TYPES.indexOf(u.activePieceType) % 3) as ColorId };
      if (!collides(s.board, p)) { s.activePiece = p; s.lockTimer = 0; s.lockResets = 0; }
      else spawnPiece(s);
    } else spawnPiece(s);
    refundSkillPoint(s, 'undo');
    return;
  }
  // tofu 豆腐工程（v0.75 两段演出；v0.79 生成 → 重力下坠 → 落稳 门控）
  // 第一步：扣点 / 锁输入 / 填格并冻结关卡计时；约 420ms（生成 180 + 下坠 190 + 落稳 50）后才做消除判断（见 finishTofuCast）
  // 注意：逻辑填格仍一次完成（selectTofuCells / applyTofu 不变），下坠只是视觉/时序门控，最终盘面与清行结果与 v0.75 完全一致。
  const cells = selectTofuCells(s.board, TOFU_MAX_CELLS);
  const wells = detectWells(s.board);
  if (cells.length === 0) { denySkill(s, skill, wells.length > 0 ? '没有可填的洞（已保护竖井）' : '没有可填的洞'); return; }
  s.board = applyTofu(s.board, cells);
  s.skills.points -= 1;
  s.undo = null;
  s.tofuCast = { cells: cells.map((c) => ({ ...c })), leftMs: TOFU_CAST_MS, durMs: TOFU_CAST_MS, phase: 'appear' };
  emit(s, { type: 'skillUsed', skill });
  emit(s, { type: 'tofuCast', cells: cells.map((c) => ({ ...c })), durMs: TOFU_CAST_MS });
  emit(s, { type: 'toast', text: `豆腐工程 · 生成 ${cells.length} 格${wells.length ? ` · 已保护 ${wells.length} 口竖井` : ''}` });
}

/** v0.79：豆腐工程施法最终段 —— 生成 + 重力下坠 + 落稳（总约 420ms）全部完成后才执行原有消除判断/白闪/得分/技能返还 */
function finishTofuCast(s: GameState): void {
  if (!s.tofuCast) return;
  s.tofuCast = null;
  resolveSkillClear(s);
  refundSkillPoint(s, 'tofu');
}

function lockCurrent(s: GameState): void {
  if (!s.activePiece) return;
  const piece = s.activePiece;
  const srcIndex = PIECE_TYPES.indexOf(piece.type);
  // 锚块包围盒：使该色进度满的那次消行中最后一枚落块（§3.3）
  const bounds = pieceBounds(piece, s.board);
  s.lastLockBounds = bounds;

  // v0.5：落块前快照（K 回退一步；不含时间与 RNG）
  capturePreLockSnapshot(s);
  // 落块消行前的盘面条件（平整流 / 水平仪 / 刀尖舔血）
  const condNow = conditionMul(s.buffs, {
    sealedHoles: countSealedHoles(s.board),
    surfaceFlat: surfaceFlat(s.board),
    gapToRedLine: gapToRedLine(s.board),
  });
  const stackRowsNow = stackHeight(s.board);
  const tailNow = tailMul(s.levelTimeLeftMs, s.qualified);

  const locked = lockPiece(s.board, piece, srcIndex);
  s.board = locked.board;
  s.activePiece = null;
  s.piecesPlaced += 1;
  emit(s, { type: 'lock', cells: locked.cells });
  emit(s, { type: 'sfx', id: 'lock' });

  if (checkTopOut(s.board)) {
    topOut(s);
    return;
  }

  // 补全流：每 8 枚方块补一个空位
  if (s.piecesPlaced % 8 === 0 && s.cards.owned.some((c) => c.id === 'a2')) {
    const f = fillOneHole(s.board, s.rng);
    s.board = f.board;
    s.rng = f.rng;
  }
  // 底部清道夫（每关一次）
  if (!s.bottomSweepUsed && s.buffs.bottomSweep > 0) {
    s.board = clearBottomRows(s.board, Math.round(s.buffs.bottomSweep));
    s.bottomSweepUsed = true;
    emit(s, { type: 'toast', text: '底部清道夫触发' });
  }

  // 消行前棋盘快照（供渲染层做下坠补间，F-05）
  const beforeCells = cloneCells(s.board.cells);

  const chainRes = resolveChain(s.board);
  s.board = chainRes.board;
  // 横向溅射后再结算一次连锁
  if (s.buffs.clearSplash > 0 && chainRes.records.length > 0) {
    const rows = chainRes.records.flatMap((r) => r.rows);
    s.board = splashCells(s.board, rows, Math.round(s.buffs.clearSplash));
    const extra = resolveChain(s.board);
    s.board = extra.board;
    chainRes.records.push(...extra.records);
    chainRes.totalRows += extra.totalRows;
  }

  if (chainRes.records.length === 0) {
    if (s.noClearStreakShield > 0 && s.combo >= 1) {
      s.noClearStreakShield -= 1; // 不灭节拍：一次不消行落块不清零 Combo
      emit(s, { type: 'toast', text: '不灭节拍 · 连消保留' });
    } else {
      s.combo = 0;
    }
    s.chain = 0;
    spawnPiece(s);
    return;
  }

  s.combo = Math.min(999, s.combo + 1);
  s.chain = chainRes.chainCount;
  s.maxCombo = Math.max(s.maxCombo, s.combo);
  s.maxChain = Math.max(s.maxChain, s.chain);
  s.totalLines += chainRes.totalRows;

  // v0.3 实时倍率池（DEC-064/070/074）：积分 = 基础分 × R，暴击由卡牌驱动 roll
  const [crit, rngAfterCrit] = rollCrit(s.rng, s.buffs.critRate);
  s.rng = rngAfterCrit;
  const gainRes = computeGainV5(chainRes.records, s.combo, chainRes.chainCount, s.buffs, s.board, {
    heightLine: s.heightLine,
    cap: s.multiplierCap,
    crit,
    tail: tailNow,
    cond: condNow,
    stackRows: stackRowsNow,
    cardTrigger: true, // 落块消行：触发卡牌条件
  });
  publishMultiplier(s, gainRes.parts, gainRes.total, gainRes.crit);
  const gain = gainRes.gain;
  s.score += gain;
  const poolRes = advanceScorePool(s.pool, gain);
  s.pool = poolRes.pool;
  s.pool.buffFactor = buffStrength(s.buffs);

  // v0.5 唯一共享技能槽（提案 §4.2）：rows × M(rows) × C(combo)，豆腐技能消行不计 C
  let gaugeGain = skillGaugeGain(chainRes.totalRows, s.combo, false);
  if (s.buffs.skillGaugeFlat > 0 && surfaceFlat(s.board)) gaugeGain += s.buffs.skillGaugeFlat;
  if (s.buffs.skillGaugeMulti > 0 && chainRes.totalRows >= 2) {
    gaugeGain += chainRes.totalRows >= 4 ? s.buffs.skillGaugeMulti * 2 : s.buffs.skillGaugeMulti;
  }
  if (s.buffs.skillGaugeCombo > 0 && s.combo >= 2) gaugeGain += s.buffs.skillGaugeCombo;
  const pr = addSkillProgress(s.skills.gauge, s.skills.points, gaugeGain);
  s.skills = { gauge: pr.gauge, points: pr.points };
  if (pr.gained > 0) {
    emit(s, { type: 'skillPointGained', points: s.skills.points, gauge: s.skills.gauge });
    emit(s, { type: 'toast', text: `技能点 +${pr.gained}` });
  }

  // 事件：消行 / 连锁 / Combo / 颜色进度 / 积分池 / 因果飞线 / 补位下坠补间
  const allCells: EffectCell[] = [];
  for (const rec of chainRes.records) {
    emit(s, { type: 'clear', rows: rec.rows, chain: rec.chain, cells: rec.cells, gain });
    allCells.push(...rec.cells);
    emit(s, { type: 'sfx', id: rec.chain > 1 ? 'chain' : 'clear', intensity: rec.chain });
    emit(s, { type: 'shake', power: Math.min(1, 0.25 + rec.chain * 0.18) });
  }
  if (chainRes.chainCount > 1) emit(s, { type: 'chain', chain: chainRes.chainCount });
  if (s.combo > 1) emit(s, { type: 'combo', combo: s.combo });
  emit(s, { type: 'skillPointGained', points: s.skills.points, gauge: s.skills.gauge });
  emit(s, { type: 'colorFly', cells: allCells.slice() });
  emit(s, { type: 'settle', rows: chainRes.totalRows, before: beforeCells });
  emit(s, { type: 'pool', current: s.pool.current, threshold: s.pool.threshold });
  if (!assertGrowthConstraintV13(s.pool, s.buffs)) {
    emit(s, { type: 'toast', text: '数值校验：倍率增幅约束异常' });
  }
  // v0.4：分数 ≥ 阈值 → 达标开门（只开门，不清场、不结束本关；DEC-099）
  refreshQualification(s);

  // v0.3：落块结算只走「补位下坠补间 → 1 轮延迟消行」；
  // 颜色效果不再自动入队，改由玩家按 J/K/L 手动释放后进入 C-14（DEC-069）
  s.effectQueue = [];
  s.effectIndex = 0;
  s.effectAnchor = bounds ?? fallbackBounds(s.board);
  s.clearingPhase = 'collapse';
  s.stageMs = COLLAPSE_MS;
  s.clearingMs = COLLAPSE_MS;
  s.phase = 'clearing';
}

/** 推进双向延迟结算状态机（step 在 clearing 阶段逐帧调用） */
function advanceClearing(s: GameState, dt: number): void {
  s.stageMs -= dt;
  s.clearingMs = Math.max(0, s.stageMs);
  if (s.stageMs > 0) return;

  switch (s.clearingPhase) {
    case 'collapse': {
      // 补位下坠补间结束 → 队列有颜色则开始第一个效果的定位段
      if (s.effectQueue.length > 0) {
        startEffectStage(s);
      } else {
        enterDelayed(s);
      }
      break;
    }
    case 'effectLocate': {
      // 定位段结束 → 动作段（真正改场地）
      s.clearingPhase = 'effectAction';
      s.stageMs = FX_ACTION_MS;
      applyOneColorEffect(s, currentColor(s));
      break;
    }
    case 'effectAction': {
      // 动作段结束 → 结果高亮段
      s.clearingPhase = 'effectResult';
      s.stageMs = FX_RESULT_MS;
      const c = currentColor(s);
      emit(s, { type: 'colorEffect', colorId: c, name: COLOR_EFFECTS[c].name, stage: 'result', cells: [], box: s.effectAnchor, gain: 0 });
      emit(s, { type: 'sfx', id: `${COLOR_EFFECTS[c].sfx}_result` });
      break;
    }
    case 'effectResult': {
      // 本色结束 → 下一个色，或进入延迟消行
      s.effectIndex += 1;
      if (s.effectIndex < s.effectQueue.length) {
        startEffectStage(s);
      } else {
        enterDelayed(s);
      }
      break;
    }
    case 'delayed': {
      finishClearing(s);
      break;
    }
    case 'none':
      finishClearing(s);
      break;
  }
  s.clearingMs = Math.max(0, s.stageMs);
}

function currentColor(s: GameState): ColorId {
  return s.effectQueue[Math.min(s.effectIndex, s.effectQueue.length - 1)] ?? 0;
}

function startEffectStage(s: GameState): void {
  const c = currentColor(s);
  s.clearingPhase = 'effectLocate';
  s.stageMs = FX_LOCATE_MS;
  // 定位高亮：渲染层据 box / cells 画十字或列或目标位
  emit(s, { type: 'colorEffect', colorId: c, name: COLOR_EFFECTS[c].name, stage: 'locate', cells: [], box: s.effectAnchor, gain: 0 });
  emit(s, { type: 'sfx', id: `${COLOR_EFFECTS[c].sfx}_locate` });
  emit(s, { type: 'toast', text: `${COLOR_EFFECTS[c].name} · ${COLOR_EFFECTS[c].desc}` });
}

/** 执行单个颜色效果：改场地 + 按格计积分（×1.15）+ 发专属动作事件 */
function applyOneColorEffect(s: GameState, c: ColorId): void {
  const box: Bounds = s.effectAnchor ?? fallbackBounds(s.board);
  let cells: EffectCell[] = [];
  let gain = 0;
  switch (c) {
    case 0: { // 水 · 涌流：列压实 + 削峰填谷（只移动不增删）
      const res = waterFlow(s.board, Math.max(1, box.w));
      s.board = res.board;
      cells = res.moves.map((m) => ({ x: m.x, y: m.toY, colorId: 0 }));
      break;
    }
    case 1: { // 火 · 熔爆：以锚块 W×H 为基准的十字爆破（删，不受满行约束）
      const res = crossBlast(s.board, box);
      s.board = res.board;
      cells = res.cells;
      gain = effectCellGain(cells.length, s.buffs, s.lastReleaseMultiplier); // DEC-073
      break;
    }
    case 2: { // 冰 · 结晶：自底向上补空（增）
      const res = freezeFill(s.board, s.rng, 1, box);
      s.board = res.board;
      s.rng = res.rng;
      cells = res.cells;
      break;
    }
  }
  if (gain > 0) {
    s.score += gain;
    s.pool = advanceScorePool(s.pool, gain).pool;
    refreshQualification(s); // v0.4：效果得分也可能触发达标开门
  }
  emit(s, { type: 'colorEffect', colorId: c, name: COLOR_EFFECTS[c].name, stage: 'action', cells, box, gain });
  emit(s, { type: 'sfx', id: `${COLOR_EFFECTS[c].sfx}_action`, intensity: c === 1 ? 1.4 : 1 });
  if (c === 1) emit(s, { type: 'shake', power: 0.7 });
  if (gain > 0) emit(s, { type: 'pool', current: s.pool.current, threshold: s.pool.threshold });
}

/** 进入延迟消行：先压实列（火删后可能悬空），再只做 1 轮满行消除（S-05 防循环） */
function enterDelayed(s: GameState): void {
  s.clearingPhase = 'delayed';
  s.stageMs = DELAYED_MS;

  // 压实（消除火爆破造成的悬空方块），只移动不增删
  const compacted = compactAllColumns(s.board);
  s.board = compacted.board;

  // 1 轮延迟消行：不计颜色进度、不计连锁层数、不计 Combo
  const before = cloneCells(s.board.cells);
  const res = resolveClear(s.board);
  s.board = res.board;
  if (res.rows.length > 0) {
    const gain = delayedClearGain(res.rows.length, s.buffs, s.lastReleaseMultiplier); // DEC-073
    s.score += gain;
    s.pool = advanceScorePool(s.pool, gain).pool;
    refreshQualification(s); // v0.4：延迟消行得分也可能触发达标开门
    s.totalLines += res.rows.length;
    s.pendingDelayedGain = gain;
    emit(s, { type: 'clear', rows: res.rows, chain: 1, cells: res.cells, gain, fromEffect: true });
    emit(s, { type: 'colorFly', cells: res.cells.slice() });
    emit(s, { type: 'settle', rows: res.rows.length, before });
    emit(s, { type: 'pool', current: s.pool.current, threshold: s.pool.threshold });
    emit(s, { type: 'sfx', id: 'clear', intensity: 1.2 });
  }
}

/** 结算收尾：积分池检查 → 过关转场 / 生成新方块 */
function finishClearing(s: GameState): void {
  s.clearingPhase = 'none';
  s.stageMs = 0;
  s.clearingMs = 0;
  s.effectQueue = [];
  s.effectIndex = 0;
  s.effectAnchor = null;
  s.pendingDelayedGain = 0;
  s.lastReleaseMultiplier = 1; // 释放瞬时倍率用完即清

  // v0.4（DEC-099）：池满不再通关 / 清场；达标只是开门，由时间到 / 提前离场统一结算（applyLevelEnd）
  s.phase = 'playing';
  // 手动释放不吞当前方块；若效果改写场地导致重叠则重新生成
  if (s.activePiece && collides(s.board, s.activePiece)) {
    s.activePiece = null;
    spawnPiece(s);
  } else if (!s.activePiece) {
    spawnPiece(s);
  }
  if (s.phase === 'playing') refreshQualification(s);
}

// ---------------------------------------------------------------------------
// 过关 / 转场（C-12：白色基础款为常驻底层画布，主题图层叠加切换 S-08）
// ---------------------------------------------------------------------------
function onLevelClear(s: GameState): void {
  emit(s, { type: 'levelClear', level: s.levelIndex });
  emit(s, { type: 'sfx', id: 'levelClear' });
  if (s.levelIndex >= 6) {
    finishRun(s, 'cleared');
    return;
  }
  s.phase = 'transitioning';
  s.transitionStep = 0;
  s.transitionMs = RAIN_MS;
  const rain = startRain(s.board, s.rng);
  s.rainCells = rain.cells;
  s.rng = rain.rng;
  emit(s, { type: 'rain', cells: rain.cells.slice() });
}

function advanceTransition(s: GameState, dt: number): void {
  s.transitionMs -= dt;
  if (s.transitionMs > 0) return;
  switch (s.transitionStep) {
    case 0: // 方块雨结束 → 清空棋盘；底层画布常驻（不再「收束为 base」）
      s.board = createBoard(s.board.width, s.board.height, s.board.redLine);
      s.rainCells = [];
      s.transitionStep = 1;
      s.transitionMs = THEME_SHIFT_MS;
      break;
    case 1: { // 主题图层叠加切换（v0.7 C-01：下一关棋盘/预置/参数延迟到选牌之后生成）
      const prevTheme = s.themeLayer;
      const nextLevel = s.levelIndex + 1;
      const cfg = levelConfig(nextLevel, s.buffs); // 仅用于主题 / 减益预览；选牌后会按新 buffs 重算
      s.levelIndex = nextLevel;
      s.levelConfig = cfg;
      s.theme = { ...s.theme, current: cfg.theme, transition: 1 };
      s.themeLayer = cfg.theme;
      emit(s, { type: 'themeShift', from: prevTheme, to: cfg.theme });
      s.transitionStep = 2;
      s.transitionMs = PRESET_MS;
      break;
    }
    case 2: { // 弹出三选一（v0.5.1 §6.2：只出当前流派牌 + 通用牌；首次未拥有卡牌时保底关键牌）
      const o = offerCards(s.cards, s.rng, s.flow, s.cards.owned.length === 0);
      s.offer = o.offer;
      s.rng = o.rng;
      s.phase = 'cardPick';
      emit(s, { type: 'cardOffer', cards: o.offer.slice() });
      emit(s, { type: 'sfx', id: 'cardOffer' });
      break;
    }
  }
}

/**
 * v0.7（C-01）：在选牌结果写入 buffs 之后，才按最终 buffs 生成下一关配置与盘面。
 *  - 选牌在 offer 之后不再消耗 rng，因此预置/首块不因「选了哪张牌」被重新随机；
 *  - 触及宽度（g4）/预置（g5）/重力（g2、f5）/红线（f1）的牌对即将开始的这一关立即生效。
 */
function prepareNextLevel(s: GameState): void {
  const cfg = levelConfig(s.levelIndex, s.buffs);
  const newBoard = createBoard(10 + s.buffs.widthBonus, 20, cfg.redLine);
  const preset = generatePresetBoard(newBoard, {
    rows: cfg.presetRows,
    holesPerRow: 2,
    extraHoles: 0,
    colorWeights: cfg.colorWeights,
  }, s.rng);
  s.board = preset.board;
  s.rng = preset.rng;
  s.levelConfig = cfg;
  s.gravityMs = cfg.gravityMs;
  s.pool = createScorePool(s.levelIndex, s.buffs);
  s.colors = createColorProgress();
  s.pendingRelease = [false, false, false];
  s.heightLine = heightLineOf(s.board);
  s.multiplier = 1;
  s.multiplierParts = { height: 1, combo: 1, chain: 1, card: 1, crit: 1 };
  s.heightMul = 1;
  s.lastReleaseMultiplier = 1;
  s.combo = 0;
  s.chain = 0;
  s.bottomSweepUsed = false;
  s.lockTimer = 0;
  s.lockResets = 0;
  s.dropAccum = 0;
  s.softDrop = false;
  // v0.4 / v0.75：新关满格起表、清空达标 / 最后 3 秒提示 / 施法 / 结束状态（仅 playing 走表，DEC-097）
  s.levelTimeLimitMs = LEVEL_TIME_LIMIT_MS;
  s.levelTimeLeftMs = LEVEL_TIME_LIMIT_MS;
  s.qualified = false;
  s.exitOpen = false;
  s.lastTickFired = 0;
  s.tofuCast = null;
  s.endedBy = undefined;
  s.timeWarned = false;
  s.levelStartScore = s.score;
  s.theme = { ...s.theme, current: cfg.theme, transition: 1 };
  s.themeLayer = cfg.theme;
  emit(s, { type: 'preset', rows: cfg.presetRows });
  emit(s, { type: 'toast', text: `第 ${s.levelIndex} 关 · ${cfg.debuffDesc}` });
}

function beginNextLevel(s: GameState): void {
  // v0.5：技能槽/点每关清零、终结技复位、回退历史作废、尾盘归 1
  s.skills = { gauge: 0, points: 0 };
  s.ultimate = { unlocked: false, used: false, gain: 0 };
  s.undo = null;
  s.tailMul = 1;
  s.skillRefunds = { tofu: false, long: false, undo: false };
  s.noClearStreakShield = s.buffs.noClearShield;
  s.phase = 'countdown';
  s.countdownMs = COUNTDOWN_MS;
  emit(s, { type: 'countdown', ms: COUNTDOWN_MS });
  spawnPiece(s);
}

function finishRun(s: GameState, cause: RunResult['cause']): void {
  const prevBest = s.highScore.bestTotal;
  const beaten = s.score > prevBest && s.score > 0;
  const rating = computeRating(cause, s.score);
  const levelsCleared = s.levelHistory.filter(
    (r) => r.qualified && (r.endedBy === 'ultimate' || r.endedBy === 'timeUp' || r.endedBy === 'exit'),
  ).length;
  const result: RunResult = {
    reachedLevel: s.levelIndex,
    score: s.score,
    cards: s.cards.owned.map((c) => c.id),
    cause,
    endedBy: s.endedBy,
    maxCombo: s.maxCombo,
    maxChain: s.maxChain,
    totalLines: s.totalLines,
    elapsedMs: s.elapsedMs,
    timeBonus: s.rewardBonus,
    highScoreBeaten: beaten,
    rating,
    levelsCleared,
    earlyExited: s.levelHistory.some((r) => r.endedBy === 'ultimate'),
  };
  s.result = result;
  // v0.4 本机最高分（DEC-100）：只读成绩记录，下一次 createRun 仅作快照展示，不影响开局
  s.highScore = nextHighScore(s.highScore, result, s.levelHistory).record;
  s.phase = 'gameOver';
  s.activePiece = null;
  s.tofuCast = null;
  emit(s, { type: cause === 'cleared' ? 'runClear' : 'gameOver', result: { ...result } });
  if (beaten) emit(s, { type: 'newHighScore', score: result.score, previous: prevBest });
  emit(s, { type: 'sfx', id: cause === 'cleared' ? 'win' : 'gameOver' });
}

// ---------------------------------------------------------------------------
// 演示第 0 关（C-13 / N-05）
// ---------------------------------------------------------------------------
const DEMO_INFO: { colorId: ColorId; title: string; desc: string }[] = [
  { colorId: 0, title: '水 · 涌流', desc: '消除【水】色方块攒满 CD → 按 J 释放：整列方块随水下沉、削峰填谷（只移不增删）' },
  { colorId: 1, title: '火 · 熔爆', desc: '攒满 CD 后按 K 释放：以锚块长宽为基准十字爆破，不受「满行才消除」限制' },
  { colorId: 2, title: '冰 · 结晶', desc: '攒满 CD 后按 L 释放：自底向上结晶补空 → 凑成满行后延迟消除' },
  { colorId: 0, title: '限时达标 · 开门与离场', desc: '每关限时 2:30 不计时演示 · 达标开门 → Enter 离场拿时间分 / 留场凹分 · 时间到结算 · 顶出仍失败' },
];

/** 生成演示棋盘（三关各一种形态，仅供展示，不参与真实对局） */
function makeDemoBoard(step: number): Board {
  const b = createBoard();
  for (let y = 13; y < 20; y++) {
    for (let x = 0; x < 10; x++) {
      // 底部留洞：step2 冰便于结晶补空
      if (step === 2 && y >= 17 && (x === 3 || x === 4 || x === 7)) continue;
      // step0 水制造高低差：右半部分更高
      if (step === 0 && y < 16 && x >= 6) continue;
      // 每行至少留一个洞，避免整行直接消除
      if ((x + y) % 5 === 0 && y >= 15) continue;
      b.cells[y][x] = makeCell(((x + y) % 3) as ColorId, (x + y) % 7);
    }
  }
  return b;
}

/** 演示节拍：设置棋盘、触发一次对应颜色效果、发大字解读 */
function runDemoBeat(s: GameState, step: number): void {
  const info = DEMO_INFO[Math.min(step, DEMO_INFO.length - 1)];
  s.board = makeDemoBoard(step >= 3 ? 0 : step);
  if (step >= 3) {
    // v0.4 第 4 拍：限时达标 / 开门 / 离场 / 新键位 / 锁延可视化（纯文案演示，不改棋盘规则）
    emit(s, { type: 'demoBeat', step, colorId: info.colorId, title: info.title, desc: info.desc });
    return;
  }
  const box: Bounds = { x: 4, y: 15, w: 2, h: 3 };
  let cells: EffectCell[] = [];
  if (info.colorId === 0) {
    const res = waterFlow(s.board, 3);
    s.board = res.board;
    cells = res.moves.map((m) => ({ x: m.x, y: m.toY, colorId: 0 }));
  } else if (info.colorId === 1) {
    const res = crossBlast(s.board, box);
    s.board = res.board;
    cells = res.cells;
  } else {
    const res = freezeFill(s.board, s.rng, 3, box);
    s.board = res.board;
    s.rng = res.rng;
    cells = res.cells;
  }
  emit(s, {
    type: 'demoBeat', step, colorId: info.colorId, title: info.title, desc: info.desc,
  });
  emit(s, { type: 'colorEffect', colorId: info.colorId, name: info.title, stage: 'action', cells, box, gain: 0 });
  emit(s, { type: 'sfx', id: `${COLOR_EFFECTS[info.colorId].sfx}_action` });
  emit(s, { type: 'shake', power: info.colorId === 1 ? 0.6 : 0.25 });
}

// ---------------------------------------------------------------------------
// 帧推进（固定步长，渲染层以 60Hz 调用）
// ---------------------------------------------------------------------------
export function step(state: GameState, dtMs: number): GameState {
  const s = copy(state);
  const dt = Math.min(50, Math.max(0, dtMs));
  s.elapsedMs += dt;

  switch (s.phase) {
    case 'menu':
    case 'gameOver':
    case 'paused':
    case 'cardPick':
      return s;

    case 'demo': {
      s.demoHoldMs -= dt;
      if (s.demoHoldMs <= 0) {
        if (s.demoStep < DEMO_INFO.length) {
          runDemoBeat(s, s.demoStep);
          s.demoStep += 1;
          s.demoHoldMs = DEMO_BEAT_MS;
        } else {
          // 演示结束 → 回主菜单（独立新 run，零跨局留存；保留本机最高分快照）
          emit(s, { type: 'demoEnd' });
          const fresh = freshRun(s, (Math.random() * 0xffffffff) >>> 0);
          emit(fresh, { type: 'toast', text: '机制演示结束 · 可开始游戏' });
          return fresh;
        }
      }
      break;
    }

    case 'countdown':
      s.countdownMs -= dt;
      if (s.countdownMs <= 0) {
        s.phase = 'playing';
        s.countdownMs = 0;
        if (!s.activePiece) spawnPiece(s);
        emit(s, { type: 'sfx', id: 'go' });
      }
      break;

    case 'clearing':
      advanceClearing(s, dt);
      break;

    case 'transitioning':
      advanceTransition(s, dt);
      break;

    case 'playing': {
      // v0.75：豆腐工程施法段 —— 只推进施法进度，输入已锁定、关卡计时/重力全部冻结；
      // v0.79：按剩余时间更新阶段（生成 → 下坠 → 落稳），全部落稳（leftMs 归零）后才结算消除
      if (s.tofuCast) {
        s.tofuCast.leftMs = Math.max(0, s.tofuCast.leftMs - dt);
        const elapsed = s.tofuCast.durMs - s.tofuCast.leftMs;
        s.tofuCast.phase = tofuCastPhase(elapsed);
        if (s.tofuCast.leftMs <= 0) finishTofuCast(s);
        break;
      }
      if (!s.activePiece) { spawnPiece(s); break; }
      const gravity = s.gravityMs;
      s.dropAccum += dt;
      if (s.softDrop) {
        // F-06：软降固定匀速，每帧最多 1 格，杜绝一帧多格「瞬移到底」
        if (s.dropAccum >= SOFT_DROP_MS) {
          s.dropAccum -= SOFT_DROP_MS;
          const moved = tryMove(s.board, s.activePiece, 0, 1);
          if (moved) {
            s.activePiece = moved;
            s.score += 1;
            s.lockTimer = 0;
          }
        }
      } else {
        let guard = 0;
        while (s.dropAccum >= gravity && guard++ < 24) {
          s.dropAccum -= gravity;
          const moved = tryMove(s.board, s.activePiece, 0, 1);
          if (moved) {
            s.activePiece = moved;
            s.lockTimer = 0;
          } else {
            break;
          }
        }
      }
      // 锁延：到达底部后 0.5s 锁定，移动/旋转可重置（上限 15 次）
      const grounded = collides(s.board, { ...s.activePiece, y: s.activePiece.y + 1 });
      if (grounded) {
        s.lockTimer += dt;
        if (s.lockTimer >= LOCK_DELAY_MS) lockCurrent(s);
      } else {
        s.lockTimer = 0;
      }
      // 本帧已因锁定 / 顶出离开 playing（clearing / gameOver）则不走表；
      // 同帧顶出与时间到 → 顶出优先（DEC-092）
      if (s.phase !== 'playing') break;
      // v0.75：取消 10s 收束 —— 无论是否已达标，每关都走 180s 常规计时（仅 playing 走表，DEC-097）
      const tick = tickClock(s, dt);
      if (!s.timeWarned && s.levelTimeLeftMs > TIME_WARN_MS && tick.timeLeftMs <= TIME_WARN_MS && tick.timeLeftMs > 0) {
        s.timeWarned = true;
        emit(s, { type: 'sfx', id: 'timeWarn' });
        emit(s, { type: 'toast', text: '最后 10 秒！' });
      }
      s.levelTimeLeftMs = tick.timeLeftMs;
      // v0.75：常规最后 3 秒的 3 / 2 / 1 提示（每关每档只响一次；暂停恢复不重复；与达标无关、不提前结束本关）
      while (
        s.lastTickFired < 3 &&
        s.levelTimeLeftMs > 0 &&
        s.levelTimeLeftMs <= LAST_TICK_START_MS - s.lastTickFired * 1000
      ) {
        s.lastTickFired += 1;
        emit(s, { type: 'lastTick', n: 4 - s.lastTickFired });
      }
      if (tick.timeUp) {
        applyLevelEnd(s, 'timeUp');
        break;
      }
      refreshQualification(s);
      // v0.5 尾盘倍率：状态字段与计分侧同源（规格 §5），HUD 读此字段；变化时派发一次事件
      const tm = tailMul(s.levelTimeLeftMs, s.qualified);
      if (tm !== s.tailMul) {
        s.tailMul = tm;
        emit(s, { type: 'tailMulChanged', mul: tm });
      }
      break;
    }
  }
  return s;
}

/** 幽灵落点（B-07），供渲染层调用 */
export function ghostPiece(s: GameState): PieceState | null {
  if (!s.activePiece) return null;
  const d = hardDropDistance(s.board, s.activePiece);
  return { ...s.activePiece, y: s.activePiece.y + d };
}

// ---------------------------------------------------------------------------
// 存档（D-11：本机文件，无网络）
// ---------------------------------------------------------------------------
const SAVE_VERSION = 5; // v0.5：三轴流派 / 共享技能槽 / 终结技 / 七色形状身份（契约 v1.6 §14）
export function serializeRun(s: GameState): string {
  return JSON.stringify({ version: SAVE_VERSION, state: s });
}
export function deserializeRun(raw: string): GameState | null {
  try {
    const parsed = JSON.parse(raw) as { version: number; state: GameState };
    if (parsed.version !== SAVE_VERSION || !parsed.state?.board?.cells) return null;
    return { ...parsed.state, events: [] };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 演算线辅助：无渲染地跑完一关（供蒙特卡洛使用）
// ---------------------------------------------------------------------------
export interface SimOutcome {
  cleared: boolean; // 本关通关（时间到且已达标）
  topOut: boolean;
  failUnqualified: boolean; // 时间到未达标失败
  stalled: boolean; // 步数耗尽仍未结束
  steps: number;
  pieces: number;
  lines: number;
  score: number; // 本关得分（单关模拟，= 累计总分）
  maxCombo: number;
  maxChain: number;
  colorEffects: number; // v0.2：单关颜色效果触发次数（可感知阈值用）
  colorEffectsByColor: [number, number, number]; // v0.2：水/火/冰各自触发次数（可感知阈值定值）
  // v0.3 演算口径（DEC-072/075）
  maxMultiplier: number;
  maxHeightMul: number;
  critCount: number;
  releaseCount: number;
  cdStallLoss: number;
  // v0.4 限时达标口径（DEC-090～098）
  qualified: boolean; // 本关是否曾达标
  qualifiedAtMs: number; // 首次达标用时（未达标 = -1）
  qualifiedScore: number; // 首次达标时本关得分（未达标 = 0）
  timeUsedMs: number; // 本关结束时计时用时
  timeLeftMs: number; // 本关结束时剩余时间
  threshold: number; // 本关达标阈值
  scoreAtQuarter: number; // 计时 25% 时本关得分（定值采样，未到该点取最终分）
  scoreAtHalf: number; // 计时 50% 时本关得分
  scoreAtThreeQuarter: number; // 计时 75% 时本关得分
  // v0.5 演算口径（DEC-114）
  qualifiedCells: number; // 首次达标时的已锁定格数（速通结算分推导用）
  skillPointsGained: number; // 本关累计获得的技能点
  skillUses: number; // 本关 AI 成功使用技能次数
  skillUsesByKind: [number, number, number]; // long / undo / tofu
  maxLineMul: number; // 观测到的最高多消乘区 L
  maxTailMul: number; // 观测到的最高尾盘倍率
  quadClears: number; // 四行消除次数（DEC-114 真人试玩并行记录对照）
  ultimateUsed: boolean; // 是否走了速通终结技（strategy='speed'）
  ultimateGain: number; // 速通结算分（strategy='speed' 时 > 0）
}

/** 演算侧 AI 释放策略（DEC-072，v0.4 留痕；v0.5 三色技能已删除，仍保留类型兼容） */
export type ReleaseStrategy = 'peakHeight' | 'immediate';

/** v0.5 演算入口参数（只作用于验证侧；DEC-114 重定口径） */
export interface SimOptions {
  /** 起始关卡（默认 1；按该关真实开局口径：配置 / 预置堆叠 / 阈值 / 颜色权重） */
  level?: number;
  /** AI 每落一块消耗的 playing 时间（毫秒；时间模型，默认 1200ms/块） */
  msPerPiece?: number;
  /** 步数保险上限 */
  maxSteps?: number;
  /** v0.4 释放策略留痕（v0.5 不产生效果） */
  releaseStrategy?: ReleaseStrategy;
  /** 单关限时覆盖（默认 LEVEL_TIME_LIMIT_MS；定值扫描用） */
  timeLimitMs?: number;
  /** 单关达标阈值覆盖（默认 LEVEL_THRESHOLDS；定值扫描用，只作用于验证侧） */
  threshold?: number;
  /** v0.5 流派常驻被动（不传 = 无被动基线） */
  flow?: FlowId;
  /** v0.5 演算侧 AI 是否使用三技能（默认 false，只作用于验证侧） */
  skillAI?: boolean;
  /** v0.5 终局策略：凹分留满 T（stay，默认） / 首次达标即速通终结（speed） */
  strategy?: 'stay' | 'speed';
}

/**
 * 简单启发式 AI：优先低堆叠 / 少洞 / 消行。
 * v0.5 演算口径（DEC-114）：
 *  - 每落一块消耗 `msPerPiece` 的 playing 时间（模拟真人思考 + 移动 + 硬降）；
 *    清行 / 技能消行 / 转场动画期间不走表（DEC-097）；时间到走内核 `applyLevelEnd('timeUp')` 统一结算；
 *  - `flow` 决定是否带流派常驻被动；`skillAI` 决定 AI 是否使用 J/K/L 三技能（轮转，成功才计次）；
 *  - 默认凹分策略（达标后留满 T，尾盘倍率自然生效）；`strategy='speed'` 时首次达标即走真实终结技；
 *  - 演算线另用首次达标快照（qualifiedAtMs / qualifiedScore / qualifiedCells）推导速通期望，不另写规则。
 */
export function simulateToLevelEnd(
  seed: number,
  schoolCards: string[],
  options: SimOptions = {},
): SimOutcome {
  const level = Math.max(1, Math.min(6, options.level ?? 1));
  const msPerPiece = Math.max(50, options.msPerPiece ?? 1200);
  const maxSteps = options.maxSteps ?? 200000;
  const limitMs = Math.max(1000, options.timeLimitMs ?? LEVEL_TIME_LIMIT_MS);
  const flow = options.flow;
  const skillAI = options.skillAI ?? false;
  const speedStrategy = options.strategy === 'speed';
  void options.releaseStrategy; // v0.4 释放策略留痕，v0.5 不产生效果

  let s = createRun(seed, true, EMPTY_HIGH_SCORE);
  s.phase = 'playing';
  s.countdownMs = 0;
  for (const id of schoolCards) {
    const res = applyCard(s.cards, id);
    s.cards = res.cards;
  }
  s.flow = flow ?? 'flat';
  s.buffs = aggregateBuffs(s.cards, flow);
  s.critRate = s.buffs.critRate;
  s.critMul = s.buffs.critMul;
  s.noClearStreakShield = s.buffs.noClearShield;

  // v0.5：按指定关卡的真实开局口径初始化（关卡配置 / 预置堆叠 / 阈值 / 限时 / 颜色权重）
  const cfg = levelConfig(level, s.buffs);
  s.levelIndex = level;
  s.levelConfig = cfg;
  s.gravityMs = cfg.gravityMs;
  s.pool = createScorePool(level, s.buffs);
  if (options.threshold !== undefined) s.pool.threshold = Math.max(1, options.threshold);
  s.colors = createColorProgress();
  s.pendingRelease = [false, false, false];
  const baseBoard = createBoard(10 + s.buffs.widthBonus, 20, cfg.redLine);
  const preset = generatePresetBoard(baseBoard, {
    rows: cfg.presetRows,
    holesPerRow: 2,
    extraHoles: 0,
    colorWeights: cfg.colorWeights,
  }, s.rng);
  s.board = preset.board;
  s.rng = preset.rng;
  s.heightLine = heightLineOf(s.board);
  s.levelTimeLimitMs = limitMs;
  s.levelTimeLeftMs = limitMs;
  s.levelStartScore = 0;
  s.score = 0;
  s.rewardBonus = 0;
  s.qualified = false;
  s.exitOpen = false;
  s.lastTickFired = 0;
  s.tofuCast = null;
  s.endedBy = undefined;
  s.timeWarned = false;
  s.multiplier = 1;
  s.heightMul = 1;
  s.lastReleaseMultiplier = 1;
  s.levelHistory = [];
  spawnPiece(s);

  let steps = 0;
  let colorEffects = 0;
  let maxMultiplier = 1;
  let maxHeightMul = 1;
  let qualifiedAtMs = -1;
  let qualifiedScore = 0;
  let qualifiedCells = 0;
  let skillPointsGained = 0;
  let skillUses = 0;
  const skillUsesByKind: [number, number, number] = [0, 0, 0]; // long / undo / tofu
  let maxLineMul = 1;
  let maxTailMul = 1;
  let quadClears = 0;
  let ultimateUsed = false;
  let ultimateGainValue = 0;
  let skillCursor = 0;
  let lastSkillStep = 0;
  let countedPoints = 0; // 技能点差分基准（消耗后随状态下调）
  const byColor: [number, number, number] = [0, 0, 0];
  const marks = [limitMs * 0.25, limitMs * 0.5, limitMs * 0.75];
  const markFlags = [false, false, false];
  const markScores = [0, 0, 0];

  const countCells = (): number => {
    let n = 0;
    for (const row of s.board.cells) for (const v of row) if (v !== 0) n++;
    return n;
  };
  const drain = (): void => {
    for (const e of drainEvents(s)) {
      if (e.type === 'colorEffect' && e.stage === 'action') { colorEffects++; byColor[e.colorId]++; }
      else if (e.type === 'skillPointGained' && e.points > countedPoints) {
        skillPointsGained += e.points - countedPoints;
        countedPoints = e.points;
      }
      else if (e.type === 'ultimateUsed') { ultimateUsed = true; ultimateGainValue = e.gain; }
      else if (e.type === 'clear' && e.rows?.length) {
        maxLineMul = Math.max(maxLineMul, lineMul(e.rows.length, s.buffs, stackHeight(s.board)));
        if (e.rows.length === 4) quadClears++;
      }
    }
    if (countedPoints > s.skills.points) countedPoints = s.skills.points;
  };
  const markQualified = (): void => {
    if (qualifiedAtMs < 0 && s.qualified) {
      qualifiedAtMs = Math.max(0, s.levelTimeLimitMs - s.levelTimeLeftMs);
      qualifiedScore = s.score - s.levelStartScore;
      qualifiedCells = countCells();
    }
  };
  const recordMarks = (): void => {
    const used = Math.max(0, s.levelTimeLimitMs - s.levelTimeLeftMs);
    for (let i = 0; i < 3; i++) {
      if (!markFlags[i] && used >= marks[i]) {
        markFlags[i] = true;
        markScores[i] = s.score - s.levelStartScore;
      }
    }
  };

  while (steps++ < maxSteps) {
    drain();
    markQualified();
    recordMarks();
    // v0.5 速通策略：首次达标后回到 playing 即走真实终结技（清场 + 速通结算分）
    if (speedStrategy && qualifiedAtMs >= 0 && !ultimateUsed && s.phase === 'playing') {
      s = input(s, { type: 'ultimate' });
      drain();
      markQualified();
      recordMarks();
    }
    if (s.phase === 'gameOver' || s.phase === 'transitioning' || s.phase === 'cardPick') break;
    maxMultiplier = Math.max(maxMultiplier, s.multiplier);
    const hm = heightMultiplier(s.board, s.heightLine);
    maxHeightMul = Math.max(maxHeightMul, hm);
    maxTailMul = Math.max(maxTailMul, tailMul(s.levelTimeLeftMs, s.qualified));

    if (s.phase === 'playing' && s.tofuCast) {
      // v0.75：豆腐施法段（约 300ms）只推进生成态，不消耗 msPerPiece 的 playing 时间
      s = step(s, 16.7);
      drain();
      markQualified();
      recordMarks();
      continue;
    }
    if (s.phase === 'playing' && s.activePiece) {
      // v0.5 演算侧技能 AI：有技能点时轮转使用 J/K/L，成功才扣点计次；拒绝则本轮继续落块
      if (skillAI && s.skills.points >= 1 && steps - lastSkillStep > 1) {
        const order: ('long' | 'undo' | 'tofu')[] = ['tofu', 'long', 'undo'];
        const skill = order[skillCursor++ % 3];
        const before = s.skills.points;
        s = input(s, { type: 'useSkill', skill });
        lastSkillStep = steps;
        if (s.skills.points < before) {
          skillUses++;
          skillUsesByKind[skill === 'long' ? 0 : skill === 'undo' ? 1 : 2]++;
        }
        drain();
        markQualified();
        recordMarks();
        if (s.phase !== 'playing') continue;
        if (s.tofuCast) continue; // v0.75：豆腐施法段由循环顶部的施法分支推进
      }
      // 时间模型：每落一块消耗 msPerPiece 的 playing 时间（仅 playing 走表，DEC-097）
      const tick = tickClock(s, msPerPiece);
      s.levelTimeLeftMs = tick.timeLeftMs;
      markQualified();
      recordMarks();
      if (tick.timeUp) {
        applyLevelEnd(s, 'timeUp'); // 时间到统一结算：达标通关 / 未达标失败
        drain();
        markQualified();
        recordMarks();
        continue; // 若通关则 phase = transitioning/gameOver，下一轮退出
      }
      refreshQualification(s);
      markQualified();
      recordMarks();
      const best = bestPlacement(s);
      const cur = s.activePiece;
      if (best && cur) {
        s.activePiece = { ...cur, rotation: best.rotation, x: best.x };
        s = input(s, { type: 'harddrop' });
      } else {
        s = step(s, 16.7);
      }
      drain();
      markQualified();
      continue;
    }
    // 非 playing（clearing / countdown / transitioning）：只推进动画，不走表
    s = step(s, 16.7);
    drain();
    markQualified();
  }

  let cleared = false;
  let topOut = false;
  let failUnqualified = false;
  if (s.result) {
    if (s.result.cause === 'cleared') cleared = true;
    else if (s.result.cause === 'topout') topOut = true;
    else if (s.result.cause === 'timeUpUnqualified') failUnqualified = true;
  } else if (s.phase === 'transitioning') {
    cleared = true;
  }
  const stalled = !cleared && !topOut && !failUnqualified;
  const finalScore = s.score - s.levelStartScore;
  for (let i = 0; i < 3; i++) if (!markFlags[i]) markScores[i] = finalScore;
  return {
    cleared,
    topOut,
    failUnqualified,
    stalled,
    steps,
    pieces: s.piecesPlaced,
    lines: s.totalLines,
    score: finalScore,
    maxCombo: s.maxCombo,
    maxChain: s.maxChain,
    colorEffects,
    colorEffectsByColor: [...byColor] as [number, number, number],
    maxMultiplier,
    maxHeightMul,
    critCount: s.critCount,
    releaseCount: s.releaseCount,
    cdStallLoss: s.cdStallLoss,
    qualified: qualifiedAtMs >= 0,
    qualifiedAtMs,
    qualifiedScore,
    timeUsedMs: Math.max(0, s.levelTimeLimitMs - s.levelTimeLeftMs),
    timeLeftMs: Math.max(0, s.levelTimeLeftMs),
    threshold: s.pool.threshold,
    scoreAtQuarter: markScores[0],
    scoreAtHalf: markScores[1],
    scoreAtThreeQuarter: markScores[2],
    qualifiedCells,
    skillPointsGained,
    skillUses,
    skillUsesByKind: [...skillUsesByKind] as [number, number, number],
    maxLineMul,
    maxTailMul,
    quadClears,
    ultimateUsed,
    ultimateGain: ultimateGainValue,
  };
}

/** 启发式最优落点（演算线与端到端冒烟共用，避免另写一套策略） */
export function bestPlacement(s: GameState): { rotation: 0 | 1 | 2 | 3; x: number } | null {
  if (!s.activePiece) return null;
  let best: { rotation: 0 | 1 | 2 | 3; x: number; score: number } | null = null;
  const type = s.activePiece.type;
  for (let rot = 0; rot < 4; rot++) {
    for (let x = -2; x < s.board.width; x++) {
      const p: PieceState = { ...s.activePiece!, rotation: rot as 0 | 1 | 2 | 3, x, y: -1 };
      if (collides(s.board, p)) continue;
      const d = hardDropDistance(s.board, p);
      const landed = { ...p, y: p.y + d };
      const locked = lockPiece(s.board, landed, PIECE_TYPES.indexOf(type));
      const chain = resolveChain(locked.board);
      const holes = countHoles(locked.board);
      const height = stackHeight(locked.board);
      const bump = bumpiness(locked.board);
      const score =
        chain.totalRows * 90 - holes * 26 - height * 3.2 - bump * 1.4 + chain.chainCount * 40;
      if (!best || score > best.score) best = { rotation: rot as 0 | 1 | 2 | 3, x, score };
    }
  }
  return best ? { rotation: best.rotation, x: best.x } : null;
}

function countHoles(b: Board): number {
  let n = 0;
  for (let x = 0; x < b.width; x++) {
    let seen = false;
    for (let y = 0; y < b.height; y++) {
      if (b.cells[y][x] !== 0) seen = true;
      else if (seen) n++;
    }
  }
  return n;
}
function bumpiness(b: Board): number {
  const heights: number[] = [];
  for (let x = 0; x < b.width; x++) {
    let h = 0;
    for (let y = 0; y < b.height; y++) if (b.cells[y][x] !== 0) { h = b.height - y; break; }
    heights.push(h);
  }
  let n = 0;
  for (let i = 1; i < heights.length; i++) n += Math.abs(heights[i] - heights[i - 1]);
  return n;
}
