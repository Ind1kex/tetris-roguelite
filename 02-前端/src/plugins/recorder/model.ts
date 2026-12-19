/**
 * 对局记录插件 —— 纯数据构建层（零 DOM、零计时器、无副作用）
 *
 * 这里负责把「引擎状态 / 事件」翻译成稳定、可读、可长期存档的 JSON：
 *  - 盘面转字符矩阵，避免把内部颜色位编码暴露给 AI；
 *  - 事件只保留规则与结算事实，去掉纯音画事件与可再生的巨型盘面；
 *  - 汇总结果（summary）由记录的同一份数据重新计算，保证导出与展示不会各算一套。
 *
 * 任何字段变更请同时更新 types.ts 的 schema 注释和 tests/recorder.test.ts。
 */
import {
  CARD_POOL,
  COMBO_BASE_STEP,
  FLOW_NAMES,
  FLOW_PASSIVE,
  KEY_CARD_IDS,
  L_BASE,
  L_CAP,
  LEVEL_THRESHOLDS,
  LEVEL_TIME_LIMIT_MS,
  MULTIPLIER_CAP,
  SCHOOL_NAMES,
  SKILL_GAUGE_UNIT,
  SKILL_TARGET,
  SPEED_CAP,
  TAIL_CAP,
  TOFU_CELL,
  ULTIMATE_GAIN_CAP,
  PIECE_TYPES,
  cellSource,
  type Board,
  type BuffSet,
  type CardInstance,
  type FlowId,
  type GameEvent,
  type GameInput,
  type GameState,
  type LevelRecord,
  type PieceState,
  type RunResult,
} from '../../core';
import {
  RECORDER_SCHEMA,
  RECORDER_SCHEMA_VERSION,
  RECORDER_VERSION,
  type BagEntry,
  type BoardSnapshot,
  type CardCatalogEntry,
  type CardDecisionEntry,
  type CardInstanceSnapshot,
  type EventEntry,
  type InputEntry,
  type LevelConfigSnapshot,
  type LevelEndSource,
  type LevelEndSnapshot,
  type LevelInitialSnapshot,
  type LevelRecording,
  type LevelStartSource,
  type LevelSummary,
  type RecorderBuildMeta,
  type RecordMode,
  type RunRecord,
  type RunSummary,
  type RulesSnapshot,
  type SkillCounts,
  type SkillSnapshot,
  type RngSnapshot,
} from './types';

// ---------------------------------------------------------------------------
// 基础快照
// ---------------------------------------------------------------------------

export function snapshotBoard(board: Board): BoardSnapshot {
  const rows: string[] = [];
  for (let y = 0; y < board.height; y++) {
    let row = '';
    for (let x = 0; x < board.width; x++) {
      const v = board.cells[y]?.[x] ?? 0;
      if (v === 0) row += '.';
      else if (v === TOFU_CELL) row += '#';
      else {
        const src = cellSource(v);
        row += PIECE_TYPES[src] ?? '?';
      }
    }
    rows.push(row);
  }
  return { width: board.width, height: board.height, redLine: board.redLine, rows };
}

export function snapshotPiece(piece: PieceState | null): { type: string; rotation: number; x: number; y: number } | null {
  if (!piece) return null;
  return { type: piece.type, rotation: piece.rotation, x: piece.x, y: piece.y };
}

/** 技能槽以 0.1 为单位存储；对外给 0..6 的可读值与原始 tenths 两份口径。 */
export function snapshotSkills(skills: GameState['skills']): SkillSnapshot {
  return { gauge: Math.round(skills.gauge) / 10, gaugeTenths: skills.gauge, points: skills.points };
}

export function snapshotCards(cards: CardInstance[]): CardInstanceSnapshot[] {
  return cards.map((c) => ({ id: c.id, stack: c.stack }));
}

export function snapshotRng(rng: GameState['rng']): RngSnapshot {
  return { seed: rng.seed, bag: rng.bag.map((p) => String(p)) };
}

export function snapshotLevelConfig(state: GameState): LevelConfigSnapshot {
  const cfg = state.levelConfig;
  return {
    level: state.levelIndex,
    thresholdBase: cfg.thresholdBase,
    target: state.pool.threshold,
    timeLimitMs: state.levelTimeLimitMs,
    gravityMs: cfg.gravityMs,
    presetRows: cfg.presetRows,
    debuff: cfg.debuff,
    debuffDesc: cfg.debuffDesc,
    redLine: cfg.redLine,
    theme: cfg.theme,
    heightLine: state.heightLine,
    flow: state.flow,
    buffs: { ...state.buffs },
    tuckAssist: state.tuckAssist,
  };
}

export function snapshotLevelInitial(
  state: GameState,
  source: LevelStartSource,
  tMs: number,
): LevelInitialSnapshot {
  return {
    phase: state.phase,
    capturedAtMs: Math.max(0, Math.round(tMs)),
    source,
    board: snapshotBoard(state.board),
    activePiece: snapshotPiece(state.activePiece),
    nextQueue: state.nextQueue.map((p) => String(p)),
    holdPiece: state.holdPiece ? String(state.holdPiece) : null,
    timeLeftMs: state.levelTimeLeftMs,
    skills: snapshotSkills(state.skills),
    cards: snapshotCards(state.cards.owned),
    rng: snapshotRng(state.rng),
    levelConfig: snapshotLevelConfig(state),
  };
}

export function snapshotLevelEnd(
  state: GameState,
  source: LevelEndSource,
  tMs: number,
): LevelEndSnapshot {
  const rec = [...state.levelHistory].reverse().find((r) => r.level === state.levelIndex) ?? null;
  return {
    phase: state.phase,
    capturedAtMs: Math.max(0, Math.round(tMs)),
    source,
    board: snapshotBoard(state.board),
    activePiece: snapshotPiece(state.activePiece),
    nextQueue: state.nextQueue.map((p) => String(p)),
    holdPiece: state.holdPiece ? String(state.holdPiece) : null,
    timeLeftMs: state.levelTimeLeftMs,
    score: state.score,
    levelScore: rec ? rec.score : null,
    qualified: rec ? rec.qualified : state.qualified,
    skills: snapshotSkills(state.skills),
    cards: snapshotCards(state.cards.owned),
    ultimate: { unlocked: state.ultimate.unlocked, used: state.ultimate.used, gain: state.ultimate.gain },
    levelRecord: rec ? { ...rec } : null,
  };
}

// ---------------------------------------------------------------------------
// 规则、卡池与种子
// ---------------------------------------------------------------------------

export function parseSeed(runId: string): { hex: string | null; uint32: number | null } {
  const m = /^run-([0-9a-f]+)-/i.exec(runId);
  if (!m) return { hex: null, uint32: null };
  const n = Number.parseInt(m[1], 16);
  return { hex: m[1].toLowerCase(), uint32: Number.isFinite(n) ? n >>> 0 : null };
}

export function cardCatalog(): CardCatalogEntry[] {
  return CARD_POOL.map((c) => ({
    id: c.id,
    name: c.name,
    school: c.school,
    schoolName: SCHOOL_NAMES[c.school] ?? String(c.school),
    kind: KEY_CARD_IDS.has(c.id) ? 'key' : c.school === 'general' ? 'general' : 'support',
    desc: c.desc,
    maxStack: c.maxStack,
    effect: { ...c.effect },
  }));
}

export function rulesSnapshot(gameVersion: string): RulesSnapshot {
  return {
    gameVersion,
    levelTimeLimitMs: LEVEL_TIME_LIMIT_MS,
    thresholds: [...LEVEL_THRESHOLDS],
    skillGaugeTarget: SKILL_TARGET,
    skillGaugeUnit: SKILL_GAUGE_UNIT,
    multiplierCap: MULTIPLIER_CAP,
    lineMulBase: [...L_BASE],
    lineMulCap: L_CAP,
    tailCap: TAIL_CAP,
    speedCap: SPEED_CAP,
    ultimateGainCap: ULTIMATE_GAIN_CAP,
    comboBaseStep: COMBO_BASE_STEP,
    flowPassives: {
      flat: { ...FLOW_PASSIVE.flat },
      multi: { ...FLOW_PASSIVE.multi },
      combo: { ...FLOW_PASSIVE.combo },
    },
  };
}

// ---------------------------------------------------------------------------
// 输入 / 事件清洗
// ---------------------------------------------------------------------------

/** 去掉 action.type，仅保留参数；这些字段都是纯 JSON。 */
export function inputPayload(action: GameInput): Record<string, unknown> {
  const { type: _type, ...payload } = action as unknown as { type: string; [k: string]: unknown };
  return payload;
}

/** 只记录规则/结算事件；音画、主题、雨滴与可再生的盘面大对象不会进入长期记录。 */
const RECORDED_EVENT_TYPES = new Set([
  'spawn', 'move', 'rotate', 'softdrop', 'harddrop', 'hold', 'lock',
  'clear', 'chain', 'combo', 'crit', 'multiplier', 'pool', 'qualified',
  'ultimateReady', 'ultimateUsed', 'levelLeaved', 'timeUp', 'timeBonus',
  'levelClear', 'gameOver', 'runClear', 'newHighScore', 'cardOffer',
  'skillPointGained', 'skillUsed', 'skillDenied', 'tailMulChanged', 'flowChosen',
  'cardSkipped', 'tofuCast',
]);

export function isRecordedEventType(type: string): boolean {
  return RECORDED_EVENT_TYPES.has(type);
}

/** 事件 → 精简 JSON 载荷；未在保留清单里的字段不写入长期记录。 */
export function recordedEventData(ev: GameEvent): Record<string, unknown> | undefined {
  switch (ev.type) {
    case 'spawn':
      return { piece: ev.piece.type, rotation: ev.piece.rotation, x: ev.piece.x, y: ev.piece.y };
    case 'move':
      return { dx: ev.dx };
    case 'rotate':
      return { dir: ev.dir };
    case 'hold':
    case 'ultimateReady':
      return {};
    case 'softdrop':
    case 'harddrop':
    case 'lock':
      return { cells: ev.cells.map((c) => ({ x: c.x, y: c.y })) };
    case 'clear':
      // cells 是可再从盘面/操作重建的展示数据，保留行号、连锁与得分即可。
      return { rows: [...ev.rows], chain: ev.chain, gain: ev.gain, fromEffect: ev.fromEffect ?? false };
    case 'chain':
      return { chain: ev.chain };
    case 'combo':
      return { combo: ev.combo };
    case 'crit':
      return { mul: ev.mul };
    case 'multiplier':
      return { parts: { ...ev.parts }, total: ev.total, cap: ev.cap, crit: ev.crit };
    case 'pool':
      return { current: ev.current, threshold: ev.threshold };
    case 'qualified':
      return { score: ev.score, threshold: ev.threshold };
    case 'ultimateUsed':
      return { cells: ev.cells, gain: ev.gain, speedMul: ev.speedMul };
    case 'levelLeaved':
      return { level: ev.level, timeLeftMs: ev.timeLeftMs, bonus: ev.bonus };
    case 'timeUp':
      return { level: ev.level, qualified: ev.qualified };
    case 'timeBonus':
      return { amount: ev.amount, total: ev.total };
    case 'levelClear':
      return { level: ev.level };
    case 'gameOver':
    case 'runClear':
      return { result: { ...ev.result, cards: [...ev.result.cards] } };
    case 'newHighScore':
      return { score: ev.score, previous: ev.previous };
    case 'cardOffer':
      return { cards: [...ev.cards] };
    case 'cardSkipped':
      return {};
    case 'tofuCast':
      return { cells: ev.cells.map((c) => ({ x: c.x, y: c.y })), durMs: ev.durMs };
    case 'skillPointGained':
      return { points: ev.points, gauge: ev.gauge / 10, gaugeTenths: ev.gauge };
    case 'skillUsed':
      return { skill: ev.skill };
    case 'skillDenied':
      return { skill: ev.skill, reason: ev.reason };
    case 'tailMulChanged':
      return { mul: ev.mul };
    case 'flowChosen':
      return { flow: ev.flow };
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

function zeroSkillCounts(): SkillCounts {
  return { long: 0, undo: 0, tofu: 0 };
}

function countSkillEvents(events: EventEntry[], type: 'skillUsed' | 'skillDenied'): SkillCounts {
  const out = zeroSkillCounts();
  for (const ev of events) {
    if (ev.type !== type) continue;
    const skill = ev.data?.skill;
    if (skill === 'long' || skill === 'undo' || skill === 'tofu') out[skill] += 1;
  }
  return out;
}

function countByType(entries: { type: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of entries) out[e.type] = (out[e.type] ?? 0) + 1;
  return out;
}

export function emptySummary(): RunSummary {
  return {
    result: null,
    levels: [],
    finalDeck: [],
    cards: { offers: 0, picks: 0, rerolls: 0, skips: 0 },
    inputs: { total: 0, byType: {} },
    events: { total: 0, byType: {} },
    bag: { spawns: 0, mappingKnown: false },
    skill: { pointsGained: 0, pointsSpent: 0, denials: 0, uses: zeroSkillCounts() },
  };
}

export interface SummaryInput {
  result: RunResult | null;
  levels: LevelRecording[];
  events: EventEntry[];
  inputs: InputEntry[];
  cardDecisions: CardDecisionEntry[];
  bag: BagEntry[];
  finalDeck: CardInstanceSnapshot[];
  mode: RecordMode;
}

/**
 * 从记录本身重新计算摘要。注意：
 *  - 技能点消耗只可能来自成功技能（每次 1 点）；因此「本关获得」可用
 *    end.points - start.points + 成功技能次数 反推，卡牌返还点也计入了 skillPointGained 事件；
 *  - 逐关卡牌选择记录挂在 afterLevel（第 N 关通过后选牌）。
 */
export function buildRunSummary(input: SummaryInput): RunSummary {
  const levels: LevelSummary[] = input.levels.map((lv) => {
    const evs = input.events.filter((e) => e.level === lv.level);
    const end = lv.end;
    const uses = countSkillEvents(evs, 'skillUsed');
    const denials = countSkillEvents(evs, 'skillDenied');
    const useTotal = uses.long + uses.undo + uses.tofu;
    const startPoints = lv.initial.skills.points;
    const endPoints = end?.skills.points ?? startPoints;
    const qualifiedEvent = evs.find((e) => e.type === 'qualified');
    const qualTimeLeft = typeof qualifiedEvent?.timeLeftMs === 'number' ? qualifiedEvent.timeLeftMs : null;
    const levelRecord: LevelRecord | null = end?.levelRecord ?? null;
    return {
      level: lv.level,
      target: lv.target,
      levelScore: end?.levelScore ?? null,
      totalScore: end?.score ?? null,
      qualified: end?.qualified ?? levelRecord?.qualified ?? false,
      endedBy: levelRecord?.endedBy ?? null,
      timeUsedMs: levelRecord?.timeUsedMs ?? (end ? Math.max(0, lv.timeLimitMs - end.timeLeftMs) : null),
      qualifiedAtLevelMs: qualTimeLeft === null ? null : Math.max(0, lv.timeLimitMs - qualTimeLeft),
      skillPointsStart: startPoints,
      skillPointsEnd: endPoints,
      skillGaugeStart: lv.initial.skills.gauge,
      skillGaugeEnd: end?.skills.gauge ?? lv.initial.skills.gauge,
      skillUses: uses,
      skillDenials: denials,
      skillPointsGained: Math.max(0, endPoints - startPoints + useTotal),
      ultimateUsed: end?.ultimate.used ?? false,
      ultimateGain: end?.ultimate.gain ?? 0,
      cardPicks: input.cardDecisions
        .filter((c) => c.kind === 'pick' && c.accepted !== false && c.afterLevel === lv.level && !!c.cardId)
        .map((c) => c.cardId as string),
      spawns: input.bag.filter((b) => b.level === lv.level).length,
    };
  });
  const usesTotal = zeroSkillCounts();
  for (const lv of levels) {
    usesTotal.long += lv.skillUses.long;
    usesTotal.undo += lv.skillUses.undo;
    usesTotal.tofu += lv.skillUses.tofu;
  }
  return {
    result: input.result,
    levels,
    finalDeck: input.finalDeck.map((c) => ({ ...c })),
    cards: {
      offers: input.cardDecisions.filter((c) => c.kind === 'offer').length,
      picks: input.cardDecisions.filter((c) => c.kind === 'pick' && c.accepted !== false).length,
      rerolls: input.cardDecisions.filter((c) => c.kind === 'reroll' && c.accepted !== false).length,
      skips: input.cardDecisions.filter((c) => c.kind === 'skip' && c.accepted !== false).length,
    },
    inputs: { total: input.inputs.length, byType: countByType(input.inputs) },
    events: { total: input.events.length, byType: countByType(input.events) },
    bag: { spawns: input.bag.length, mappingKnown: input.mode === 'full' },
    skill: {
      pointsGained: levels.reduce((n, lv) => n + lv.skillPointsGained, 0),
      pointsSpent: usesTotal.long + usesTotal.undo + usesTotal.tofu,
      denials: levels.reduce((n, lv) => n + lv.skillDenials.long + lv.skillDenials.undo + lv.skillDenials.tofu, 0),
      uses: usesTotal,
    },
  };
}

// ---------------------------------------------------------------------------
// 记录骨架与导出文本
// ---------------------------------------------------------------------------

export function createEmptyRunRecord(
  id: string,
  runId: string,
  seed: { hex: string | null; uint32: number | null },
  mode: RecordMode,
  meta: RecorderBuildMeta,
  state: GameState,
  nowIso: string,
): RunRecord {
  const startedPhase = state.phase;
  return {
    schema: RECORDER_SCHEMA,
    schemaVersion: RECORDER_SCHEMA_VERSION,
    recorderVersion: RECORDER_VERSION,
    id,
    runId,
    seed: seed.hex,
    seedUint32: seed.uint32,
    createdAt: nowIso,
    finishedAt: '',
    mode,
    complete: false,
    stopReason: 'run-ended',
    startedPhase,
    startedLevel: state.levelIndex,
    joinedAt: null,
    game: { ...meta },
    flow: state.flow,
    flowName: FLOW_NAMES[state.flow],
    note: '',
    settings: { tuckAssist: state.tuckAssist, statsEnabled: state.statsEnabled },
    rules: rulesSnapshot(meta.version),
    cardCatalog: cardCatalog(),
    initialQueue: state.nextQueue.map((p) => String(p)),
    levels: [],
    bag: [],
    inputs: [],
    events: [],
    cardDecisions: [],
    finalBoard: null,
    result: null,
    summary: emptySummary(),
  };
}

export interface ExportBundle {
  schema: 'tetris-roguelite.record-bundle';
  schemaVersion: 1;
  exportedAt: string;
  records: RunRecord[];
}

export function createExportBundle(records: RunRecord[]): ExportBundle {
  return {
    schema: 'tetris-roguelite.record-bundle',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    records,
  };
}

export function toJsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function fmt(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : Math.round(n).toLocaleString('en-US');
}

function skillText(counts: SkillCounts): string {
  const parts: string[] = [];
  if (counts.long) parts.push(`长条重构×${counts.long}`);
  if (counts.undo) parts.push(`回退一步×${counts.undo}`);
  if (counts.tofu) parts.push(`豆腐工程×${counts.tofu}`);
  return parts.length ? parts.join('、') : '—';
}

function cardName(catalog: CardCatalogEntry[], id: string): string {
  return catalog.find((c) => c.id === id)?.name ?? id;
}

function deckText(catalog: CardCatalogEntry[], deck: { id: string; stack: number }[]): string {
  if (!deck.length) return '（无）';
  return deck.map((d) => `${cardName(catalog, d.id)}${d.stack > 1 ? `×${d.stack}` : ''}`).join('、');
}

function resultText(record: RunRecord): string {
  if (record.result) {
    const causual: Record<string, string> = {
      cleared: '六关通关',
      topout: '顶出失败',
      timeUpUnqualified: '时间到未达标',
      quit: '退出',
    };
    return `${causual[record.result.cause] ?? record.result.cause} · 总分 ${fmt(record.result.score)} · 到达第 ${record.result.reachedLevel} 关 · 评级 ${record.result.rating || '—'}`;
  }
  if (record.stopReason === 'record-disabled') return '本局记录被主动关闭（部分记录）';
  if (record.stopReason === 'abandoned') return '本局记录随放弃/返回主菜单结束（部分记录）';
  return '对局未正常结束（部分记录）';
}

/** 给人和 AI 都能快速扫读的 Markdown 摘要；完整操作/事件/7-bag 在 JSON 中。 */
export function renderRecordMarkdown(record: RunRecord): string {
  const lines: string[] = [];
  lines.push(`# 方块肉鸽 · 对局记录`);
  lines.push('');
  lines.push(`- 记录：${record.id} ｜ 版本：game ${record.game.version} / recorder ${record.recorderVersion} ｜ 平台：${record.game.platform}/${record.game.target}`);
  lines.push(`- 流派：${record.flowName}（${record.flow}） ｜ 采集方式：${record.mode === 'full' ? '从开局完整采集' : '中途开始（partial）'} ｜ 是否正常结束：${record.complete ? '是' : '否（部分记录）'} ｜ 种子：${record.seed ?? '—'}`);
  lines.push(`- 开始：${record.createdAt} ｜ 结束：${record.finishedAt || '—'} ｜ 结束原因：${record.stopReason}`);
  lines.push(`- 结果：${resultText(record)}`);
  if (record.note.trim()) lines.push(`- 本局备注：${record.note.replace(/\r?\n/g, ' ')}`);
  lines.push('');
  lines.push('## 逐关摘要');
  lines.push('');
  lines.push('| 关 | 阈值 | 本关得分 | 达标 | 用时 | 结束方式 | 技能点 起/止 | 技能槽 起/止 | 技能使用 | 技能拒绝 | 终局使用 |');
  lines.push('|---|---:|---:|:---:|---:|---|---|---|---|---|---|');
  for (const lv of record.summary.levels) {
    lines.push(`| ${lv.level} | ${fmt(lv.target)} | ${fmt(lv.levelScore)} | ${lv.qualified ? '是' : '否'} | ${lv.timeUsedMs === null ? '—' : `${(lv.timeUsedMs / 1000).toFixed(1)}s`} | ${lv.endedBy ?? '—'} | ${lv.skillPointsStart}/${lv.skillPointsEnd} | ${lv.skillGaugeStart.toFixed(1)}/${lv.skillGaugeEnd.toFixed(1)} | ${skillText(lv.skillUses)} | ${skillText(lv.skillDenials)} | ${lv.ultimateUsed ? `是（+${fmt(lv.ultimateGain)}）` : '否'} |`);
  }
  lines.push('');
  lines.push('## 卡牌');
  lines.push('');
  lines.push(`- 最终卡组：${deckText(record.cardCatalog, record.summary.finalDeck)}`);
  lines.push(`- 候选次数：${record.summary.cards.offers} ｜ 选择次数：${record.summary.cards.picks} ｜ 刷新次数：${record.summary.cards.rerolls} ｜ 取消/跳过次数：${record.summary.cards.skips ?? 0}`);
  for (const c of record.cardDecisions) {
    if (c.kind === 'offer') {
      const names = (c.offered ?? []).map((id) => `${cardName(record.cardCatalog, id)}(${id})`).join(' / ');
      lines.push(`- 第 ${c.afterLevel} 关后候选${c.firstPick ? '（首次保底）' : ''}：${names}${c.ownedBefore !== undefined ? `（已有 ${c.ownedBefore} 张）` : ''}`);
    } else if (c.kind === 'reroll') {
      lines.push(`- 第 ${c.afterLevel} 关后刷新：${c.accepted === false ? '未生效' : `剩余 ${c.rerollsLeftAfter ?? '—'} 次`}`);
    } else if (c.kind === 'pick') {
      lines.push(`- 第 ${c.afterLevel} 关后选择：${cardName(record.cardCatalog, c.cardId ?? '?')}（${c.cardId ?? '?'}）${c.accepted === false ? ' · 未生效' : ''}`);
    } else if (c.kind === 'skip') {
      const mode = c.slotFull ? '取消（不替换，保留当前卡组）' : '跳过本次选牌（不选牌）';
      lines.push(`- 第 ${c.afterLevel} 关后${mode}${c.accepted === false ? ' · 未生效' : ''}`);
    }
  }
  lines.push('');
  lines.push('## 7-bag 发放顺序');
  lines.push('');
  if (record.mode === 'full') {
    const bags = new Map<number, string[]>();
    for (const b of record.bag) {
      if (b.bagIndex === null) continue;
      const arr = bags.get(b.bagIndex) ?? [];
      arr.push(b.piece);
      bags.set(b.bagIndex, arr);
    }
    if (bags.size) {
      for (const [idx, arr] of [...bags.entries()].sort((a, b) => a[0] - b[0])) {
        lines.push(`- 第 ${idx + 1} 袋：${arr.join(' ')}${arr.length === 7 ? '' : '（未发完）'}`);
      }
    } else {
      lines.push('（尚无发放记录）');
    }
  } else {
    lines.push(`${record.bag.map((b) => b.piece).join(' ') || '（无）'}（部分记录：袋位映射未知，见 JSON 的 bagIndex/slot=null）`);
  }
  lines.push('');
  lines.push(`- 输入总数：${record.summary.inputs.total} ｜ 事件总数：${record.summary.events.total} ｜ 技能点累计获得：${record.summary.skill.pointsGained} ｜ 成功消耗：${record.summary.skill.pointsSpent} ｜ 拒绝：${record.summary.skill.denials}`);
  lines.push('');
  lines.push('## 逐关初始盘面（`.` 空 / 方块字母 / `#` 豆腐）');
  for (const lv of record.levels) {
    lines.push('');
    lines.push(`### 第 ${lv.level} 关 · 目标 ${fmt(lv.target)} · ${lv.initial.levelConfig.debuffDesc || lv.initial.levelConfig.debuff}`);
    lines.push('```');
    lines.push(...lv.initial.board.rows);
    lines.push('```');
    lines.push(`初始 NEXT：${lv.initial.nextQueue.join(' ')} ｜ 初始 HOLD：${lv.initial.holdPiece ?? '—'}`);
  }
  lines.push('');
  lines.push('> 说明：手动操作、逐事件时间线、RNG 快照与每关终局盘面完整保存在同一文件的 JSON 中，可直接交给 AI 分析。');
  return lines.join('\n');
}

export function renderBundleMarkdown(records: RunRecord[]): string {
  const parts: string[] = [];
  parts.push('# 方块肉鸽 · 对局记录导出');
  parts.push('');
  parts.push(`- 导出时间：${new Date().toISOString()}`);
  parts.push(`- 记录数：${records.length}`);
  parts.push('');
  for (const r of records) {
    parts.push('---');
    parts.push('');
    parts.push(renderRecordMarkdown(r));
    parts.push('');
  }
  return parts.join('\n');
}

export function makeRecordId(runId: string, at: number): string {
  return `${runId}.${at.toString(36)}`;
}
