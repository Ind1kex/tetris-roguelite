/**
 * 方块肉鸽 · 规则内核类型定义
 * 零 DOM 依赖：本目录所有模块不得引用 window / document / canvas。
 * 依据：G0契约冻结.md v1.3 §2 / §12 状态数据结构（字段级契约）
 *
 * v0.2 变更（DEC-053～056 / S-01 / S-02）：
 *  - 4 色 → 3 色：水(0) / 火(1) / 冰(2)
 *  - 新增火十字爆破锚块包围盒、双向延迟结算状态机字段
 *  - 新增演示第 0 关状态
 *
 * v0.3 变更（DEC-063～080 / G0.3 签字）：
 *  - 实时倍率池（基础分 × R）、总倍率上限 M、高度加成线（双线制）
 *  - 技能 CD 制：pendingRelease[3]，进度满槽停滞并给一次释放权，J/K/L 手动释放
 *  - 卡牌驱动暴击（新随机源）、X-10 改倍率增幅约束
 *
 * v0.4 变更（DEC-090～103 / G0.4 签字 / 契约 v1.4 §13）：
 *  - 每关独立倒计时 T（仅 playing 走表）；分数 ≥ 阈值 = 达标开门（不清场）
 *  - 提前离场（剩余时间折奖励分 K）；时间到统一结算；顶出永远失败
 *  - 逐关记录、本地最高分（只读成绩，不继承任何构筑）
 */
// ---------------------------------------------------------------------------
// 基础枚举
// ---------------------------------------------------------------------------
export type PieceType = 'I' | 'O' | 'T' | 'S' | 'Z' | 'J' | 'L';
export type ColorId = 0 | 1 | 2; // 水 / 火 / 冰（v0.2 三色，DEC-050 / DEC-053）
export type School = 'complete' | 'chain' | 'multiplier' | 'field' | 'brink' | 'general' | FlowId;
export type Phase =
  | 'menu'
  | 'demo'
  | 'countdown'
  | 'playing'
  | 'clearing'
  | 'transitioning'
  | 'cardPick'
  | 'paused'
  | 'gameOver';

export const PIECE_TYPES: PieceType[] = ['I', 'O', 'T', 'S', 'Z', 'J', 'L'];
export const COLOR_IDS: ColorId[] = [0, 1, 2];

/** 3 色玩法标识色值恒定，主题不得覆盖（M-03） */
export const COLOR_HEX = ['#2f8fff', '#ff5a36', '#b7f0ff'] as const; // 水蓝 / 火橙红 / 冰青白
export const COLOR_NAMES = ['水', '火', '冰'] as const;
/** 三色专属角标形状（F-01 可读性 + F-08 特征美化）：仅换色不足以区分 */
export const COLOR_MARK_SHAPES = ['circle', 'triangle', 'diamond'] as const;

// ---------------------------------------------------------------------------
// 棋盘
// ---------------------------------------------------------------------------
/**
 * cells 每格编码：
 *   0            = 空
 *   低 4 位       = colorId + 1（1..3）
 *   高 4 位       = 骨牌来源索引 + 1（1..7），<< 4
 * 单数组同时承载「空 / 颜色 ID / 方块来源」，符合 G0 §2 契约。
 */
export interface Board {
  width: number;
  height: number;
  cells: number[][];
  redLine: number; // 行索引；任何已锁定方块 y < redLine 视为越线
}

export const CELL_COLOR_MASK = 0x0f;
export const CELL_SOURCE_SHIFT = 4;

export function cellColor(v: number): ColorId {
  return ((v & CELL_COLOR_MASK) - 1) as ColorId;
}
export function cellSource(v: number): number {
  return (v >> CELL_SOURCE_SHIFT) - 1;
}
export function makeCell(colorId: ColorId, sourceIndex: number): number {
  return (colorId + 1) | ((sourceIndex + 1) << CELL_SOURCE_SHIFT);
}

/** 锚块包围盒（供火十字爆破 / 渲染层高亮共用，§3.3） */
export interface Bounds {
  x: number; // 左上角列
  y: number; // 左上角行
  w: number; // 宽（列数）
  h: number; // 高（行数）
}

// ---------------------------------------------------------------------------
// 随机器 / 骨牌
// ---------------------------------------------------------------------------
export interface RngState {
  seed: number; // uint32，xorshift32 状态；种子可复现
  bag: PieceType[]; // 7-bag 剩余
}

export interface PieceState {
  type: PieceType;
  rotation: 0 | 1 | 2 | 3;
  x: number;
  y: number;
  colorId: ColorId; // 每个方块实例随机附色（DEC-029 此部分保留）
}

export interface ClearRecord {
  rows: number[];
  cells: EffectCell[];
  chain: number;
}

// ---------------------------------------------------------------------------
// 积分池 / 颜色进度
// ---------------------------------------------------------------------------
export interface ScorePool {
  current: number;
  threshold: number;
  levelFactor: number; // 池逐关放大系数（X-10：必须 < buffFactor）
  buffFactor: number; // 当前卡牌聚合强度系数
}

/**
 * v0.3 技能 CD 条（DEC-069）：3 色（水/火/冰），每关清零。
 * - 消除同色格时积蓄；满槽后**停滞**（不再积蓄、不回绕），置一次释放权；
 * - 释放后清零重新积蓄，effectsFired 记录释放次数（不再是自动触发次数）。
 */
export interface ColorProgress {
  slots: [number, number, number];
  target: number;
  effectsFired: [number, number, number];
}

/** v0.3 实时倍率分项（DEC-070，HUD 分项显示；相乘后夹到上限 M） */
export interface MultiplierParts {
  height: number; // 高度加成线（显性化的 danger）
  combo: number;  // Combo 倍率
  chain: number;  // 连锁倍率
  card: number;   // 卡牌 poolGainMul + 濒死高堆 highStackBonus
  crit: number;   // 暴击倍率（未暴击 = 1）
}

// ---------------------------------------------------------------------------
// 卡牌
// ---------------------------------------------------------------------------
export interface BuffSet {
  poolGainMul: number; // 积分池获取倍率
  comboMul: number; // Combo 倍率加成
  chainBonus: number; // 连锁额外倍率（每层）
  gravityScale: number; // 下落间隔倍率（<1 更快）
  colorGain: number; // 颜色进度获取加成
  extraHoles: number; // 预置堆叠额外洞数
  presetDelta: number; // 预置堆叠行数增减（负数 = 更少行）
  widthBonus: number; // 场地加宽列数
  redLineShift: number; // 红线下移（更宽容）
  clearSplash: number; // 消行横向溅射格数
  bottomSweep: number; // 底部清道夫行数（每关一次）
  highStackBonus: number; // 濒死高堆收益加成
  lockScore: number; // 每次落块额外积分
  rerollBonus: number; // 刷新次数加成
  critRate: number; // v0.3：暴击率（卡牌 / 能力驱动，DEC-074）
  critMul: number; // v0.3：暴击倍率增量（实际倍率 = 1 + critMul）

  // --- v0.5 卡牌 / 流派字段（v0.5.1 §3～§5） ---
  comboStepBonus: number;      // Combo 每层加成加算（连消流被动 +0.05 / 续拍 +0.10 / 连击增幅 +0.05）
  lineMul2: number;             // 2 行 L 加算
  lineMul3: number;             // 3 行 L 加算
  lineMul4: number;             // 4 行 L 加算（多消流被动 +0.3 / 四行专家 +0.5）
  lineMulHighStack: number;     // 堆高 ≥10 且本次 ≥2 行时 L +0.2（高堆燃料）
  flatZeroHole: number;         // 平整流零洞基准（落块消行前封闭洞=0 时最终倍率 +0.1，即 ×1.1）
  flatLevel: number;            // 水平仪（平整+无洞 → +0.2，即 ×1.2）
  brinkRows: number;            // 刀尖舔血：危险区 +1 行
  brinkMul: number;             // 刀尖舔血：贴线 ≤2 行时最终倍率 +0.3（×1.3）
  skillGaugeFlat: number;       // 平盘蓄能：表面平整时槽 +1
  skillGaugeMulti: number;      // 装填：落块消 ≥2 行槽 +1 / 4 行 +2
  skillGaugeCombo: number;      // 连消充能：连续第 2 次落块消起槽 +1
  skillRefundTofu: number;      // 扶正：每关首次成功豆腐后返 1 点
  skillRefundLong: number;      // 长条预存
  skillRefundUndo: number;      // 回退预演
  noClearShield: number;        // 不灭节拍：每关 2 次断连保护
  rowBonus: number;             // 落块红利：落块消行每行 +60 固定分（不乘 R）
}

export const ZERO_BUFF: BuffSet = {
  poolGainMul: 1,
  comboMul: 1,
  chainBonus: 0,
  gravityScale: 1,
  colorGain: 0,
  extraHoles: 0,
  presetDelta: 0,
  widthBonus: 0,
  redLineShift: 0,
  clearSplash: 0,
  bottomSweep: 0,
  highStackBonus: 0,
  lockScore: 0,
  rerollBonus: 0,
  critRate: 0,
  critMul: 0,
  comboStepBonus: 0,
  lineMul2: 0,
  lineMul3: 0,
  lineMul4: 0,
  lineMulHighStack: 0,
  flatZeroHole: 0,
  flatLevel: 0,
  brinkRows: 0,
  brinkMul: 0,
  skillGaugeFlat: 0,
  skillGaugeMulti: 0,
  skillGaugeCombo: 0,
  skillRefundTofu: 0,
  skillRefundLong: 0,
  skillRefundUndo: 0,
  noClearShield: 0,
  rowBonus: 0,
};

export interface CardDef {
  id: string;
  name: string;
  school: School;
  desc: string;
  effect: Partial<BuffSet>;
  maxStack: number;
}

export interface CardInstance {
  id: string;
  stack: number;
}

export interface CardState {
  owned: CardInstance[];
  slots: number; // 槽位上限（DEC-026），v0.1 = 4
}

// ---------------------------------------------------------------------------
// 关卡 / 主题 / 结果
// ---------------------------------------------------------------------------
export interface LevelConfig {
  index: number;
  thresholdBase: number;
  gravityMs: number;
  presetRows: number;
  debuff: string;
  debuffDesc: string;
  colorWeights: [number, number, number]; // v0.2：3 色权重
  theme: string;
  redLine: number;
}

export interface ThemeState {
  current: string;
  base: string; // 白色基础款：v0.2 起为常驻底层画布（S-08）
  transition: number; // 0..1 主题图层透明度
}

/** v0.4 逐关成绩记录（用于结算页逐关展示与本机最高分） */
export interface LevelRecord {
  level: number;
  score: number; // 本关得分（含时间奖励分）
  timeBonus: number; // 本关时间奖励分（仅提前离场）
  qualified: boolean; // 本关是否曾达标
  timeUsedMs: number; // 本关计时用时（= 限时 - 剩余）
  endedBy: 'ultimate' | 'timeUp' | 'topout' | 'exit';
}

/** v0.4 本机最高分记录（仅本机、不上传、不继承任何构筑 / 资源；DEC-100） */
export interface HighScoreRecord {
  bestTotal: number;
  bestByLevel: number[]; // 6 关逐关最高分
  bestRating: string; // 取得最高分那局的评级
  bestTimeMs: number; // 取得最高分那局的用时
  updatedAt: string; // ISO 时间
  bestCause?: RunResult['cause'];
  bestEndedBy?: 'ultimate' | 'timeUp' | 'exit';
}

export const EMPTY_HIGH_SCORE: HighScoreRecord = {
  bestTotal: 0,
  bestByLevel: [0, 0, 0, 0, 0, 0],
  bestRating: '',
  bestTimeMs: 0,
  updatedAt: '',
};

export function cloneHighScore(h: HighScoreRecord | undefined | null): HighScoreRecord {
  const src = h ?? EMPTY_HIGH_SCORE;
  return {
    bestTotal: src.bestTotal ?? 0,
    bestByLevel: [0, 1, 2, 3, 4, 5].map((i) => src.bestByLevel?.[i] ?? 0),
    bestRating: src.bestRating ?? '',
    bestTimeMs: src.bestTimeMs ?? 0,
    updatedAt: src.updatedAt ?? '',
    bestCause: src.bestCause,
    bestEndedBy: src.bestEndedBy,
  };
}

export interface RunResult {
  reachedLevel: number;
  score: number;
  cards: string[];
  /** cleared = 6 关全部通关；topout = 顶出失败；timeUpUnqualified = 时间到未达标失败；quit = 退出 */
  cause: 'topout' | 'timeUpUnqualified' | 'cleared' | 'quit';
  /** v0.4：最后一关的结束方式（仅本关结束时有值） */
  endedBy?: 'ultimate' | 'timeUp' | 'exit';
  maxCombo: number;
  maxChain: number;
  totalLines: number;
  elapsedMs: number;
  /** v0.4：本局累计时间奖励分（已计入 score） */
  timeBonus: number;
  /** v0.4：是否刷新本地最高分 */
  highScoreBeaten: boolean;
  /** v0.4：评级（通关按总分 / 逐关阈值和分档；未通关为 '—'） */
  rating: string;
  /** v0.4：已通关关数 */
  levelsCleared: number;
  /** v0.4：本局是否使用过提前离场 */
  earlyExited: boolean;
}

export interface RainCell {
  x: number;
  y: number;
  colorId: ColorId;
  delay: number;
}

// ---------------------------------------------------------------------------
// v0.5 新增类型（DEC-116 / 规格 v1.0；颜色资源轴已退出运行时）
// ---------------------------------------------------------------------------
/** 七色由形状固定派生（提案 §3.1）；豆腐为第 8 种材质 */
export const SHAPE_HEX: Record<PieceType, string> = {
  I: '#3fd0e0', // 青
  O: '#ffd94a', // 黄
  T: '#a86cf0', // 紫
  S: '#63d47a', // 绿
  Z: '#ff5b5b', // 红
  J: '#4a7bff', // 蓝
  L: '#ff9a3c', // 橙
};
export const TOFU_HEX = '#f2f2ee';
export const TOFU_PORE_HEX = '#4a4a48';

export type FlowId = 'flat' | 'multi' | 'combo';
export const FLOW_IDS: FlowId[] = ['flat', 'multi', 'combo'];
export const FLOW_NAMES: Record<FlowId, string> = { flat: '平整流', multi: '多消流', combo: '连消流' };

/** 唯一共享技能槽：满 6 得 1 点、余数结转、每关清零（提案 §4.1） */
export interface SkillState {
  gauge: number;   // 以 0.1 为单位的整数，避免浮点误差
  points: number;
}

export interface UltimateState {
  unlocked: boolean;
  used: boolean;
  gain: number;
}

/** 最近一次普通落块前快照（提案 §5.2）：不含时间与 RNG */
export interface UndoTarget {
  valid: boolean;
  preSkillPoints: number;      // 快照前的技能点（K 的支付口径）
  board: number[][];
  score: number;
  pool: ScorePool;
  combo: number;
  chain: number;
  totalLines: number;
  piecesPlaced: number;
  skills: SkillState;
  qualified: boolean;
  exitOpen: boolean;
  ultimate: UltimateState;
  multiplier: number;
  multiplierParts: MultiplierParts;
  critCount: number;
  activePieceType: PieceType | null;
  levelStartScore: number;
  skillRefunds: SkillRefundState;
}

export interface SkillRefundState {
  tofu: boolean;
  long: boolean;
  undo: boolean;
}

// ---------------------------------------------------------------------------
// 事件（供渲染层消费，内核不产生任何副作用）
// ---------------------------------------------------------------------------
/** 颜色效果展现阶段（V-12 三段式，各 ≥120ms） */
export type EffectStage = 'locate' | 'action' | 'result';

export interface EffectCell {
  x: number;
  y: number;
  colorId: ColorId;
}

export type GameEvent =
  | { type: 'spawn'; piece: PieceState }
  | { type: 'move'; dx: number }
  | { type: 'rotate'; dir: number }
  | { type: 'softdrop' | 'harddrop'; cells: { x: number; y: number }[] }
  | { type: 'hold' }
  | { type: 'lock'; cells: { x: number; y: number }[] }
  | { type: 'clear'; rows: number[]; chain: number; cells: EffectCell[]; gain: number; fromEffect?: boolean }
  | { type: 'chain'; chain: number }
  | { type: 'combo'; combo: number }
  | { type: 'colorProgress'; slots: [number, number, number] }
  /** v0.3：实时倍率分项与总值（HUD 常驻，DEC-064/070） */
  | { type: 'multiplier'; parts: MultiplierParts; total: number; cap: number; crit: boolean }
  /** v0.3：CD 满槽 → 获得一次释放权（DEC-069，HUD 高亮脉动） */
  | { type: 'cdFull'; colorId: ColorId }
  /** v0.3：玩家按下 J/K/L 消费释放权，进入 C-14 结算 */
  | { type: 'release'; colorId: ColorId; multiplier: number }
  /** v0.3：暴击判定（卡牌驱动，供专属音画） */
  | { type: 'crit'; mul: number }
  /** v0.2：三色专属效果事件，携带阶段 / 场地格 / 锚块盒，供渲染层一一绑定专属音画 */
  | { type: 'colorEffect'; colorId: ColorId; name: string; stage: EffectStage; cells: EffectCell[]; box: Bounds | null; gain: number }
  /** v0.2：消行后补位下坠补间（F-05）。before = 消行前棋盘快照，渲染层与 state.board 逐列配对做 y 缓动 */
  | { type: 'settle'; rows: number; before: number[][] }
  /** v0.2：因果飞线（N-04）——被消同色格 → 对应色槽 */
  | { type: 'colorFly'; cells: EffectCell[] }
  | { type: 'pool'; current: number; threshold: number }
  /** v0.2：满池临界 / 满池爆发（S-09；v0.4 起池满不再触发通关 / 清场，仅留作历史事件类型） */
  | { type: 'poolBurst'; current: number; threshold: number }
  /** v0.4：达标开门（只触发一次；不结束本关、不清场，DEC-099） */
  | { type: 'qualified'; score: number; threshold: number }
  /** v0.75：常规 180s 计时器最后 3 秒的 3 / 2 / 1 提示（每关各一次；与达标无关、不提前结束本关） */
  | { type: 'lastTick'; n: number }
  /** v0.75：豆腐工程施法开始（先出现生成态，约 300ms 后才做消除判断）；v0.79：总时长约 420ms（生成+下坠+落稳） */
  | { type: 'tofuCast'; cells: { x: number; y: number }[]; durMs: number }
  /** v0.75：卡牌选择被取消/跳过（不加牌、不替换槽位、不返还刷新） */
  | { type: 'cardSkipped' }
  /** v0.4：出口开启（语义独立于 qualified，便于扩展） */
  | { type: 'exitOpened' }
  /** v0.4：达标后提前离场（DEC-091/098） */
  | { type: 'levelLeaved'; level: number; timeLeftMs: number; bonus: number }
  /** v0.4：本关计时归零（qualified=false 即未达标失败，DEC-090/092） */
  | { type: 'timeUp'; level: number; qualified: boolean }
  /** v0.4：时间奖励分入账（DEC-098） */
  | { type: 'timeBonus'; amount: number; total: number }
  /** v0.4：刷新本地最高分（DEC-100，仅本机） */
  | { type: 'newHighScore'; score: number; previous: number }
  | { type: 'levelClear'; level: number }
  | { type: 'rain'; cells: RainCell[] }
  | { type: 'themeShift'; from: string; to: string }
  | { type: 'preset'; rows: number }
  | { type: 'cardOffer'; cards: string[] }
  | { type: 'countdown'; ms: number }
  /** v0.2：演示第 0 关（C-13 / N-05） */
  | { type: 'demoBeat'; step: number; colorId: ColorId; title: string; desc: string }
  | { type: 'demoEnd' }
  | { type: 'gameOver'; result: RunResult }
  | { type: 'runClear'; result: RunResult }
  | { type: 'sfx'; id: string; intensity?: number }
  | { type: 'shake'; power: number }
  | { type: 'toast'; text: string }
  /** v0.5：技能槽/技能点/技能使用与拒绝 */
  | { type: 'skillPointGained'; points: number; gauge: number }
  | { type: 'skillUsed'; skill: 'long' | 'undo' | 'tofu' }
  | { type: 'skillDenied'; skill: 'long' | 'undo' | 'tofu'; reason: string }
  | { type: 'tailMulChanged'; mul: number }
  | { type: 'ultimateReady' }
  | { type: 'ultimateUsed'; cells: number; gain: number; speedMul: number }
  | { type: 'flowChosen'; flow: FlowId };

// ---------------------------------------------------------------------------
// 根状态
// ---------------------------------------------------------------------------

/** clearing 阶段细分（双向延迟 + 三段式效果展现，DEC-056 / V-12） */
export type ClearingPhase =
  | 'none'
  | 'collapse' // 补位下坠补间（F-05）
  | 'effectLocate' // 当前色效果：定位高亮
  | 'effectAction' // 当前色效果：动作（改场地）
  | 'effectResult' // 当前色效果：结果高亮
  | 'delayed'; // 效果播完后的 1 轮延迟消行

/** v0.79：豆腐工程施法阶段（生成显形 → 重力下坠 → 落稳） */
export type TofuCastPhase = 'appear' | 'fall' | 'settle';

export interface GameState {
  runId: string;
  levelIndex: number;
  phase: Phase;
  board: Board;
  activePiece: PieceState | null;
  holdPiece: PieceType | null;
  holdUsed: boolean;
  nextQueue: PieceType[];
  rng: RngState;
  cards: CardState;
  colors: ColorProgress;
  pool: ScorePool;
  theme: ThemeState;
  score: number;
  combo: number;
  chain: number;
  maxCombo: number;
  maxChain: number;
  totalLines: number;
  piecesPlaced: number;
  rerollsLeft: number;
  offer: string[];
  levelConfig: LevelConfig;
  gravityMs: number;
  dropAccum: number;
  lockTimer: number;
  lockResets: number;
  softDrop: boolean;
  countdownMs: number;
  clearingMs: number;
  transitionMs: number;
  transitionStep: number;
  rainCells: RainCell[];
  pausedFrom: Phase;
  elapsedMs: number;
  result: RunResult | null;
  events: GameEvent[];
  statsEnabled: boolean;
  buffs: BuffSet;
  bottomSweepUsed: boolean;

  // --- v0.2 新增：双向延迟结算状态机 ---
  clearingPhase: ClearingPhase;
  stageMs: number; // 当前细分阶段剩余时间
  effectQueue: ColorId[]; // 本次触发、待串行展现的颜色
  effectIndex: number; // 当前展现到第几个
  effectAnchor: Bounds | null; // 锚块包围盒（火十字基准）
  lastLockBounds: Bounds | null; // 最近一次锁定方块包围盒（锚点来源）
  pendingDelayedGain: number; // 延迟消行累计积分（供事件展示）
  demoStep: number; // 演示关进度 0..3
  demoHoldMs: number; // 演示关时停计时
  themeLayer: string; // 当前主题图层（base 底层常驻之上叠加）

  // --- v0.3 新增：得分决策层（G0.3 签字 / 契约 v1.3 §12.1） ---
  pendingRelease: [boolean, boolean, boolean]; // 每色 1 次释放权（CD 制，DEC-069）
  multiplier: number; // 当前实时倍率 R
  multiplierCap: number; // 总倍率上限 M（演算定值 DEC-075）
  multiplierParts: MultiplierParts; // 分项倍率（HUD 显示）
  heightLine: number; // 高度加成线行索引（双线制 DEC-063）
  heightMul: number; // 当前高度倍率
  critRate: number; // 暴击率（由 buffs.critRate 派生，便于 HUD）
  critMul: number; // 暴击倍率增量（由 buffs.critMul 派生）
  lastReleaseMultiplier: number; // 效果得分所乘的释放瞬间 R（DEC-073）
  critCount: number; // 本局暴击触发次数（演算统计）
  releaseCount: number; // 本局手动释放次数（演算统计）
  cdStallLoss: number; // 满槽停滞浪费的颜色进度（演算口径 DEC-069）
  maxMultiplier: number; // 本局最高实时倍率

  // --- v0.4 新增：限时达标结构（G0.4 签字 / 契约 v1.4 §13.1） ---
  levelTimeLimitMs: number; // 本关限时 T（毫秒）
  levelTimeLeftMs: number; // 本关剩余时间；仅 playing 扣减（DEC-097）
  qualified: boolean; // 本关已达标（分数 ≥ 阈值）
  exitOpen: boolean; // 出口已开启
  /** v0.75：常规 180s 计时器最后 3 秒提示音已触发次数（0..3；防暂停恢复重复） */
  lastTickFired: number;
  /**
   * v0.75：豆腐工程施法状态（两段演出）。
   * 非 null 时：输入锁定、关卡计时冻结；leftMs 归零后才执行消除判断/白闪/得分/技能返还。
   * v0.79：扩展为生成 → 重力下坠 → 落稳 三阶段（总约 420ms），全部落稳后才解锁消除判断。
   */
  tofuCast: {
    cells: { x: number; y: number }[];
    leftMs: number;
    durMs: number;
    phase: TofuCastPhase;
  } | null;
  rewardBonus: number; // 本局累计时间奖励分
  endedBy?: 'ultimate' | 'timeUp' | 'exit'; // 本关结束方式（exit 为 v0.4 留痕）
  timeWarned: boolean; // 最后 10s 提示是否已触发
  levelStartScore: number; // 本关开始时的累计总分（用于逐关得分）
  levelHistory: LevelRecord[]; // 已完成关卡的逐关记录
  highScore: HighScoreRecord; // 本机最高分快照（只读成绩，不影响开局；DEC-100）

  // --- v0.5 新增（DEC-116 / 规格 v1.0） ---
  flow: FlowId; // 开局三选一，一局内不可换
  skills: SkillState; // 唯一共享技能槽
  ultimate: UltimateState; // 速通终结技
  undo: UndoTarget | null; // 最近一次落块快照（仅一层）
  tailMul: number; // 当前尾盘倍率（仅达标后生效）
  tuckAssist: boolean; // 旋转助嵌开关，默认开（D-04）
  skillRefunds: SkillRefundState; // 每关技能返还牌是否已使用
  noClearStreakShield: number; // 不灭节拍剩余次数（每关 2 次）
  ultimateGain: number; // 本局累计速通结算分
}
