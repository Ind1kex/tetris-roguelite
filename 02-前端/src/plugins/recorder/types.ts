/**
 * 对局记录插件 —— 数据契约（recorder v1.0，挂载于 game 0.6.0）
 *
 * 设计原则（与《记录插件-v1.0-设计与协同说明》一致）：
 * 1. 只读采集：插件只观察 GameState / GameInput / GameEvent，不改规则、数值与随机数；
 * 2. 本机优先：数据保存在浏览器 IndexedDB；只有用户点击导出才生成文件，不联网；
 * 3. AI 可读：盘面以字符矩阵（I/O/T/S/Z/J/L/#）保存，同时保留原始事件与操作时间线；
 * 4. 可部分采集：中途开/关记录时用 partial / stopReason / joinedAt 明确标记，避免把缺失数据误当完整。
 *
 * 修改数据字段时必须同步：
 *   - src/plugins/recorder/model.ts 的构建/摘要逻辑
 *   - tests/recorder.test.ts
 *   - 记录插件相关说明文档
 */
import type {
  Board,
  BuffSet,
  CardInstance,
  FlowId,
  GameEvent,
  GameInput,
  GameState,
  LevelConfig,
  LevelRecord,
  PieceState,
  RunResult,
} from '../../core';

export const RECORDER_VERSION = '1.0.1';
export const RECORDER_SCHEMA = 'tetris-roguelite.run-record';
export const RECORDER_SCHEMA_VERSION = 1;
export const RECORDER_MAX_RECORDS = 50;

/** 构建元信息：由 app 层从 platform/bridge.getBuildMeta() 注入，插件不自行探测平台。 */
export interface RecorderBuildMeta {
  platform: string;
  version: string;
  target: string;
}

/** 盘面快照：rows 为 20 行字符串，自顶向下；'.' 空、'I/O/T/S/Z/J/L' 为方块、'#' 为豆腐。 */
export interface BoardSnapshot {
  width: number;
  height: number;
  redLine: number;
  rows: string[];
}

export interface PieceSnapshot {
  type: string;
  rotation: number;
  x: number;
  y: number;
}

export interface CardInstanceSnapshot {
  id: string;
  stack: number;
}

/** 技能槽原始值以 0.1 为单位；对外同时给出 0..6 的 gauge 与 raw 值，便于人/AI 核对。 */
export interface SkillSnapshot {
  gauge: number;
  gaugeTenths: number;
  points: number;
}

export interface RngSnapshot {
  seed: number;
  /** 当前 7-bag 袋内剩余方块（按 RNG 袋顺序，未洗牌）。 */
  bag: string[];
}

export interface LevelConfigSnapshot {
  level: number;
  thresholdBase: number;
  target: number;
  timeLimitMs: number;
  gravityMs: number;
  presetRows: number;
  debuff: string;
  debuffDesc: string;
  redLine: number;
  theme: string;
  heightLine: number;
  flow: FlowId;
  buffs: BuffSet;
  tuckAssist: boolean;
}

export type LevelStartSource = 'run-start' | 'level-start' | 'join';

export interface LevelInitialSnapshot {
  phase: GameState['phase'];
  capturedAtMs: number;
  source: LevelStartSource;
  board: BoardSnapshot;
  activePiece: PieceSnapshot | null;
  nextQueue: string[];
  holdPiece: string | null;
  timeLeftMs: number;
  skills: SkillSnapshot;
  cards: CardInstanceSnapshot[];
  rng: RngSnapshot;
  levelConfig: LevelConfigSnapshot;
}

export type LevelEndSource = 'level-clear' | 'run-end' | 'record-stop';

export interface LevelEndSnapshot {
  phase: GameState['phase'];
  capturedAtMs: number;
  source: LevelEndSource;
  board: BoardSnapshot;
  activePiece: PieceSnapshot | null;
  nextQueue: string[];
  holdPiece: string | null;
  timeLeftMs: number;
  score: number;
  levelScore: number | null;
  qualified: boolean;
  skills: SkillSnapshot;
  cards: CardInstanceSnapshot[];
  ultimate: { unlocked: boolean; used: boolean; gain: number };
  levelRecord: LevelRecord | null;
}

export interface LevelRecording {
  level: number;
  target: number;
  timeLimitMs: number;
  initial: LevelInitialSnapshot;
  end: LevelEndSnapshot | null;
}

/** 7-bag 实际发放记录；spawnIndex 自本记录起点开始计数，bagIndex/slot 仅在完整记录中可确定。 */
export interface BagEntry {
  spawnIndex: number;
  bagIndex: number | null;
  slot: number | null;
  piece: string;
  level: number;
  timeLeftMs: number;
  tMs: number;
}

/** 用户语义操作，不做逐帧按键采集；键盘自动重复也保留为独立条目，统计时可聚合。 */
export interface InputEntry {
  seq: number;
  tMs: number;
  level: number;
  phase: string;
  type: string;
  payload?: Record<string, unknown>;
  timeLeftMs: number;
  activeType: string | null;
  /** 本次 input 派生出的引擎事件类型（用于判断操作是否生效，例如 move/rotate 未成功时为空）。 */
  effects: string[];
}

/**
 * 引擎事件（去除纯音画/可再生的巨型盘面数据，保留规则与结算事实）。
 * v1.0.1：`spawn` 的 data.source 标记来源：`bag` 为 Next 抽袋，`long-skill` 为长条重构把活动块变为 I；
 * 后者只是活动块替换，不计入 RunRecord.bag 的 7-bag 序列。
 */
export interface EventEntry {
  seq: number;
  tMs: number;
  level: number;
  timeLeftMs: number;
  type: string;
  data?: Record<string, unknown>;
}

export type CardDecisionKind = 'offer' | 'reroll' | 'pick' | 'skip';

export interface CardDecisionEntry {
  seq: number;
  tMs: number;
  afterLevel: number;
  kind: CardDecisionKind;
  offered?: string[];
  firstPick?: boolean;
  ownedBefore?: number;
  rerollsLeftAfter?: number;
  cardId?: string;
  replaceIndex?: number;
  deckAfter?: CardInstanceSnapshot[];
  /** v0.75：取消/跳过选牌时记录当时卡槽是否已满（区分「取消（不替换）」与「跳过本次选牌」） */
  slotFull?: boolean;
  accepted?: boolean;
}

export interface CardCatalogEntry {
  id: string;
  name: string;
  school: string;
  schoolName: string;
  kind: 'key' | 'support' | 'general';
  desc: string;
  maxStack: number;
  effect: Partial<BuffSet>;
}

export interface RulesSnapshot {
  gameVersion: string;
  levelTimeLimitMs: number;
  thresholds: number[];
  skillGaugeTarget: number;
  skillGaugeUnit: number;
  multiplierCap: number;
  lineMulBase: number[];
  lineMulCap: number;
  tailCap: number;
  speedCap: number;
  ultimateGainCap: number;
  comboBaseStep: number;
  flowPassives: Partial<Record<FlowId, Partial<BuffSet>>>;
}

export interface RunSettingsSnapshot {
  tuckAssist: boolean;
  statsEnabled: boolean;
}

export interface JoinedAtSnapshot {
  level: number;
  phase: string;
  timeLeftMs: number;
  reason: string;
}

export type SkillCounts = { long: number; undo: number; tofu: number };

export interface LevelSummary {
  level: number;
  target: number;
  levelScore: number | null;
  totalScore: number | null;
  qualified: boolean;
  endedBy: LevelRecord['endedBy'] | null;
  timeUsedMs: number | null;
  qualifiedAtLevelMs: number | null;
  skillPointsStart: number;
  skillPointsEnd: number;
  skillGaugeStart: number;
  skillGaugeEnd: number;
  skillUses: SkillCounts;
  skillDenials: SkillCounts;
  skillPointsGained: number;
  ultimateUsed: boolean;
  ultimateGain: number;
  cardPicks: string[];
  spawns: number;
}

export interface RunSummary {
  result: RunResult | null;
  levels: LevelSummary[];
  finalDeck: CardInstanceSnapshot[];
  cards: {
    offers: number;
    picks: number;
    rerolls: number;
    /** v0.75：取消/跳过选牌次数（旧记录 JSON 可能缺此字段，读取时按 0 处理） */
    skips?: number;
  };
  inputs: {
    total: number;
    byType: Record<string, number>;
  };
  events: {
    total: number;
    byType: Record<string, number>;
  };
  bag: {
    spawns: number;
    mappingKnown: boolean;
  };
  skill: {
    pointsGained: number;
    pointsSpent: number;
    denials: number;
    uses: SkillCounts;
  };
}

export type RecordMode = 'full' | 'partial';
export type RecordStopReason = 'run-ended' | 'record-disabled' | 'abandoned' | 'new-run' | 'error';

/**
 * 一条对局记录。id 与 runId 分离：一次 run 在中途关闭/重开记录时可能产生多段记录，
 * runId 用于关联同一局，id 用于本机存储与删除。
 */
export interface RunRecord {
  schema: typeof RECORDER_SCHEMA;
  schemaVersion: number;
  recorderVersion: string;
  id: string;
  runId: string;
  seed: string | null;
  seedUint32: number | null;
  createdAt: string;
  finishedAt: string;
  /** full = 本局从开局起采集；partial = 中途加入。与 complete（是否到达 gameOver）独立。 */
  mode: RecordMode;
  /** true 仅表示本段记录正常到达 gameOver；中途关记录/放弃/被新局截断为 false。 */
  complete: boolean;
  stopReason: RecordStopReason;
  startedPhase: string;
  startedLevel: number;
  joinedAt: JoinedAtSnapshot | null;
  game: RecorderBuildMeta;
  flow: FlowId;
  flowName: string;
  note: string;
  settings: RunSettingsSnapshot;
  rules: RulesSnapshot;
  cardCatalog: CardCatalogEntry[];
  initialQueue: string[];
  levels: LevelRecording[];
  bag: BagEntry[];
  inputs: InputEntry[];
  events: EventEntry[];
  cardDecisions: CardDecisionEntry[];
  finalBoard: BoardSnapshot | null;
  result: RunResult | null;
  summary: RunSummary;
}

/** 给 HUD 用的最小状态；不包含任何对局内容，避免 UI 层持有大对象。 */
export interface RecorderStatus {
  enabled: boolean;
  active: boolean;
  partial: boolean;
  recordCount: number;
  latestRecordId: string | null;
  latestRunId: string | null;
  latestPartial: boolean;
  latestNote: string;
}

export interface RecorderError {
  code: 'storage-unavailable' | 'save-failed' | 'export-failed' | 'note-failed' | 'clear-failed';
  message: string;
}

/** 存储层接口：IndexedDB 与（不可用时的）localStorage 实现共用；便于测试注入内存实现。 */
export interface RecordStore {
  save(record: RunRecord): Promise<void>;
  all(): Promise<RunRecord[]>;
  count(): Promise<number>;
  latest(): Promise<RunRecord | null>;
  get(id: string): Promise<RunRecord | null>;
  updateNote(id: string, note: string): Promise<boolean>;
  clear(): Promise<void>;
  prune(maxRecords: number): Promise<number>;
}

/** 输入事件入口：供 model / tests 直接使用，避免测试依赖 DOM。 */
export interface RecorderInputContext {
  action: GameInput;
  before: GameState;
  after: GameState;
  events: GameEvent[];
}

/** 便于从 core 类型构造盘面快照的窄类型。 */
export type RecorderBoard = Board;
export type RecorderPiece = PieceState;
export type RecorderLevelConfig = LevelConfig;
export type RecorderCard = CardInstance;
