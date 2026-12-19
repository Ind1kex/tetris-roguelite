/**
 * 对局记录插件 —— 采集与持久化编排
 *
 * 接入方式（app 层，见 main.ts）：
 *   1. dispatch(): state = engineInput(...); const events = drainEvents(state);
 *      recorder.onInput(action, before, state, events); consumeEvents(events);
 *   2. frame(): state = engineStep(...); const events = drainEvents(state);
 *      recorder.onEvents(events, state); consumeEvents(events);
 *   3. 每次渲染前后可调用 recorder.observe(state)（轻量，不会逐帧序列化状态）。
 *
 * 设计取舍：
 *  - 本类不改变 GameState/GameInput/GameEvent，所有采集都是"旁路"；
 *  - 只有在用户主动开启时才创建记录；关闭时立即结束当前段并保存，标记 stopReason；
 *  - 只有在 run 结束（gameOver）或主动停止时才写 IndexedDB，避免高频写入影响 60 FPS；
 *  - 任何一条记录在 UI 上出现之前，先写入存储；导出从存储或内存最新记录取。
 */
import type { GameEvent, GameInput, GameState } from '../../core';
import { downloadTextFile, safeFileToken } from './export';
import {
  buildRunSummary,
  createEmptyRunRecord,
  createExportBundle,
  inputPayload,
  isRecordedEventType,
  makeRecordId,
  parseSeed,
  recordedEventData,
  renderBundleMarkdown,
  renderRecordMarkdown,
  snapshotBoard,
  snapshotCards,
  snapshotLevelEnd,
  snapshotLevelInitial,
  toJsonText,
} from './model';
import {
  RECORDER_MAX_RECORDS,
  type BagEntry,
  type CardDecisionEntry,
  type EventEntry,
  type InputEntry,
  type LevelEndSource,
  type LevelRecording,
  type RecorderBuildMeta,
  type RecorderError,
  type RecorderStatus,
  type RecordMode,
  type RecordStore,
  type RunRecord,
} from './types';

export interface RecorderOptions {
  store: RecordStore;
  meta?: RecorderBuildMeta;
  initialEnabled?: boolean;
  onStatus?: (status: RecorderStatus) => void;
  onError?: (error: RecorderError) => void;
  now?: () => number;
  maxRecords?: number;
}

interface CurrentCapture {
  record: RunRecord;
  t0: number;
  levelStarts: Set<number>;
  nextInput: number;
  nextEvent: number;
  nextCard: number;
}

const DEFAULT_META: RecorderBuildMeta = { platform: 'browser', version: '0.79.0', target: 'web' };

function activeRunPhase(phase: GameState['phase']): boolean {
  return phase !== 'menu' && phase !== 'gameOver' && phase !== 'demo';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class RunRecorder {
  private readonly store: RecordStore;
  private readonly now: () => number;
  private readonly onStatus?: (status: RecorderStatus) => void;
  private readonly onError?: (error: RecorderError) => void;
  private readonly maxRecords: number;

  private meta: RecorderBuildMeta;
  private enabled: boolean;
  private current: CurrentCapture | null = null;
  private latest: RunRecord | null = null;
  private status: RecorderStatus;
  /** 所有保存/备注写入串联，保证导出读取到的是最新次序，且不让错误打断后续写入。 */
  private writeChain: Promise<void> = Promise.resolve();
  private initialized = false;

  constructor(opts: RecorderOptions) {
    this.store = opts.store;
    this.now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.onStatus = opts.onStatus;
    this.onError = opts.onError;
    this.maxRecords = opts.maxRecords ?? RECORDER_MAX_RECORDS;
    this.meta = opts.meta ? { ...opts.meta } : { ...DEFAULT_META };
    this.enabled = !!opts.initialEnabled;
    this.status = {
      enabled: this.enabled,
      active: false,
      partial: false,
      recordCount: 0,
      latestRecordId: null,
      latestRunId: null,
      latestPartial: false,
      latestNote: '',
    };
  }

  getStatus(): RecorderStatus {
    // enabled/active/partial 始终从运行态推导，避免开关后旧 status 快照没同步。
    return {
      ...this.status,
      enabled: this.enabled,
      active: this.current !== null,
      partial: this.current?.record.mode === 'partial',
    };
  }

  isRecording(): boolean {
    return this.current !== null;
  }

  /** 异步加载本机记录数量与最近一条；不阻断游戏主循环，失败只提示不崩溃。 */
  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    try {
      const [count, latest] = await Promise.all([this.store.count(), this.store.latest()]);
      this.latest = latest;
      this.status = {
        ...this.status,
        recordCount: count,
        latestRecordId: latest?.id ?? null,
        latestRunId: latest?.runId ?? null,
        latestPartial: latest ? latest.mode === 'partial' || !latest.complete : false,
        latestNote: latest?.note ?? '',
      };
    } catch (err) {
      this.report('storage-unavailable', `读取本机记录失败：${errorMessage(err)}`);
    }
    this.emitStatus();
  }

  /** 由 app 层注入平台与版本元信息；若当前记录已开始，则同步更新。 */
  setBuildMeta(meta: RecorderBuildMeta): void {
    this.meta = { ...meta };
    if (this.current) {
      this.current.record.game = { ...meta };
      this.current.record.rules.gameVersion = meta.version;
    }
  }

  /**
   * 主动开关。开启：若正在局内且当前没有记录，则从此刻起记录（partial）。
   * 关闭：若正在局内，立即结束并保存当前段落（stopReason=record-disabled），保留数据可导出。
   */
  setEnabled(enabled: boolean, state: GameState): void {
    if (this.enabled === enabled) {
      if (enabled && !this.current && activeRunPhase(state.phase)) {
        this.beginFromState(state, 'partial', 'toggle-on');
      }
      return;
    }
    this.enabled = enabled;
    // 偏好写入由 main 负责调用 storage.writeRecorderEnabled，本类只维护运行态，
    // 避免插件直接依赖 localStorage 而让纯 Node 单测难以使用。
    if (enabled) {
      if (!this.current && activeRunPhase(state.phase)) {
        this.beginFromState(state, 'partial', 'toggle-on');
      }
    } else if (this.current) {
      this.finalizeCurrent(state, 'record-disabled', false);
    }
    this.emitStatus();
  }

  // -------------------------------------------------------------------------
  // 接入点：dispatch / frame
  // -------------------------------------------------------------------------

  /**
   * 用户语义输入（app 层在每次 dispatch 调用）。
   * events 必须是对应这唯一一次 engineInput 的 drainEvents 结果；不要与 onEvents 重复传入。
   */
  onInput(action: GameInput, before: GameState, after: GameState, events: GameEvent[]): void {
    const startsRun = action.type === 'start' || action.type === 'restart';

    if (startsRun) {
      // 上一段若因异常仍存在，先收尾；新一局从 countdown 起记录（full）。
      if (this.current) this.finalizeCurrent(before, 'new-run', false);
      if (this.enabled && after.phase === 'countdown') {
        this.beginFromState(after, 'full', action.type === 'restart' ? 'restart' : 'start');
      }
    }

    if (action.type === 'toMenu') {
      if (this.current) {
        // 返回主菜单会立刻产生新的 menu run；旧记录必须用 before（暂停/局内）状态收尾。
        this.logInput(action, before, events);
        this.finalizeCurrent(before, 'abandoned', false);
      }
      return;
    }

    if (!this.current && this.enabled && activeRunPhase(after.phase)) {
      // 兜底：例如游戏已开局后插件才恢复/用户在其他入口打开。正常 start 已在上面处理。
      this.beginFromState(after, 'partial', 'state-resume');
    }
    if (!this.current) return;

    this.logInput(action, before, events);
    // v1.0.1：先记用户卡牌决策，再记事件；reroll 的“决策动作 → 新候选 offer”顺序才正确。
    this.logCardDecisionFromInput(action, before, after);
    this.logEvents(events, after);
    this.captureLevelInitialIfNeeded(after);
    if (events.some((e) => e.type === 'levelClear')) {
      this.captureLevelEndIfNeeded(after, 'level-clear');
    }
    if (after.phase === 'gameOver') this.finalizeCurrent(after, 'run-ended', true);
  }

  /**
   * 引擎步进产生的事件（app 层在每帧 drainEvents 后调用）。
   * 不在 UI 帧里做全量状态序列化，只有开新关/结算时才抓盘面。
   */
  onEvents(events: GameEvent[], state: GameState): void {
    if (!this.current && this.enabled && activeRunPhase(state.phase)) {
      this.beginFromState(state, 'partial', 'state-resume');
    }
    if (!this.current) return;
    this.logEvents(events, state);
    this.captureLevelInitialIfNeeded(state);
    if (events.some((e) => e.type === 'levelClear')) {
      this.captureLevelEndIfNeeded(state, 'level-clear');
    }
    if (state.phase === 'gameOver') this.finalizeCurrent(state, 'run-ended', true);
  }

  /**
   * 每帧轻量观察：仅做 phase/levelIndex/current 判断；不读取盘面内容。
   * 用于捕获 miss 的自动开局、关卡起点以及时间到/顶出产生的 gameOver。
   */
  observe(state: GameState): void {
    if (!this.current) {
      if (this.enabled && activeRunPhase(state.phase)) this.beginFromState(state, 'partial', 'state-resume');
      return;
    }
    this.captureLevelInitialIfNeeded(state);
    if (state.phase === 'gameOver') this.finalizeCurrent(state, 'run-ended', true);
  }

  // -------------------------------------------------------------------------
  // 备注与导出
  // -------------------------------------------------------------------------

  /** 仅允许修改最近一条记录（通常就是当前结算页）的备注。 */
  setLatestNote(note: string, runId?: string): boolean {
    const rec = this.latest;
    if (!rec) return false;
    if (runId && rec.runId !== runId) return false;
    const text = String(note ?? '').slice(0, 300);
    if (rec.note === text) return true;
    const updated = { ...rec, note: text };
    this.latest = updated;
    // 不触发 onStatus：备注输入框在打字，重绘会打断输入法；HUD 自己维护当前输入值。
    this.status = { ...this.status, latestNote: text };
    const id = updated.id;
    this.writeChain = this.writeChain
      .then(async () => {
        const ok = await this.store.updateNote(id, text);
        if (!ok) throw new Error('记录不存在或已被清理');
      })
      .catch((err) => {
        this.report('note-failed', `保存备注失败：${errorMessage(err)}`);
      });
    return true;
  }

  /** 等待已排队的保存/备注写入结束；测试与导出前可用，不阻塞正常游戏流程。 */
  async flushWrites(): Promise<void> {
    await this.writeChain;
  }

  /** 下载最近一条记录为 JSON（bundles array 形式，便于以后合并多局）。 */
  async exportLatestJson(): Promise<boolean> {
    return this.exportLatest('json');
  }

  async exportLatestMarkdown(): Promise<boolean> {
    return this.exportLatest('markdown');
  }

  async exportAllJson(): Promise<boolean> {
    return this.exportAll('json');
  }

  async exportAllMarkdown(): Promise<boolean> {
    return this.exportAll('markdown');
  }

  private async exportLatest(format: 'json' | 'markdown'): Promise<boolean> {
    try {
      await this.writeChain;
      const rec = this.latest ?? (await this.store.latest());
      if (!rec) throw new Error('还没有可导出的记录');
      if (format === 'json') {
        const text = toJsonText(createExportBundle([rec]));
        downloadTextFile(
          `tetris-roguelite-run-${safeFileToken(rec.id)}.json`,
          text,
          'application/json',
        );
      } else {
        downloadTextFile(
          `tetris-roguelite-run-${safeFileToken(rec.id)}.md`,
          renderRecordMarkdown(rec),
          'text/markdown',
        );
      }
      return true;
    } catch (err) {
      this.report('export-failed', `导出本局记录失败：${errorMessage(err)}`);
      return false;
    }
  }

  /** 清空全部本机记录（主菜单二次确认后调用）；不清除开启偏好。 */
  clearAllRecords(): Promise<boolean> {
    return new Promise((resolve) => {
      this.writeChain = this.writeChain
        .then(async () => {
          await this.store.clear();
          this.latest = null;
          this.status = {
            ...this.status,
            recordCount: 0,
            latestRecordId: null,
            latestRunId: null,
            latestPartial: false,
            latestNote: '',
          };
          this.emitStatus();
        })
        .then(() => resolve(true))
        .catch((err) => {
          this.report('clear-failed', `清空记录失败：${errorMessage(err)}`);
          resolve(false);
        });
    });
  }

  private async exportAll(format: 'json' | 'markdown'): Promise<boolean> {
    try {
      await this.writeChain;
      const records = await this.store.all();
      if (!records.length) throw new Error('还没有可导出的记录');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      if (format === 'json') {
        downloadTextFile(
          `tetris-roguelite-records-${stamp}.json`,
          toJsonText(createExportBundle(records)),
          'application/json',
        );
      } else {
        downloadTextFile(
          `tetris-roguelite-records-${stamp}.md`,
          renderBundleMarkdown(records),
          'text/markdown',
        );
      }
      return true;
    } catch (err) {
      this.report('export-failed', `导出全部记录失败：${errorMessage(err)}`);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // 记录生命周期
  // -------------------------------------------------------------------------

  private elapsedMs(): number {
    return Math.max(0, Math.round(this.now() - (this.current?.t0 ?? this.now())));
  }

  private beginFromState(state: GameState, mode: RecordMode, reason: string): void {
    if (this.current) return;
    const t0 = this.now();
    const id = makeRecordId(state.runId, Date.now());
    const seed = parseSeed(state.runId);
    const rec = createEmptyRunRecord(
      id,
      state.runId,
      seed,
      mode,
      { ...this.meta },
      state,
      new Date().toISOString(),
    );
    if (mode === 'partial') {
      rec.joinedAt = {
        level: state.levelIndex,
        phase: state.phase,
        timeLeftMs: state.levelTimeLeftMs,
        reason,
      };
    }
    this.current = {
      record: rec,
      t0,
      levelStarts: new Set<number>(),
      nextInput: 1,
      nextEvent: 1,
      nextCard: 1,
    };
    // 立刻写第一关/加入时所在关的初始盘面。full 是从 countdown 开始，partial 从加入时刻开始；
    // 若状态仍在非 countdown/playing（极少见），后续 observe 会补上。
    this.captureLevelInitialIfNeeded(state, mode === 'partial' ? 'join' : undefined);
    this.emitStatus();
  }

  private finalizeCurrent(
    stateForEnd: GameState,
    stopReason: RunRecord['stopReason'],
    complete: boolean,
  ): void {
    const cap = this.current;
    if (!cap) return;
    const rec = cap.record;

    // 补齐最后一段关卡终局（顶出/时间到未达标/主动放弃时可能没有 levelClear 事件）。
    const source: LevelEndSource =
      stopReason === 'run-ended' ? 'run-end' : 'record-stop';
    this.captureLevelEndIfNeeded(stateForEnd, source);
    if (!rec.levels.length) {
      // 极少数异常（记录开始时正在转场且未抓到初态）：至少记录当前盘面，避免空记录。
      const sourceInitial = this.captureLevelInitialIfNeeded(stateForEnd, 'join');
      if (sourceInitial) this.captureLevelEndIfNeeded(stateForEnd, source);
    }

    const result = stateForEnd.result ? { ...stateForEnd.result, cards: [...stateForEnd.result.cards] } : null;
    rec.result = result;
    rec.finalBoard = snapshotBoard(stateForEnd.board);
    rec.complete = complete;
    rec.stopReason = stopReason;
    rec.finishedAt = new Date().toISOString();
    rec.summary = buildRunSummary({
      result,
      levels: rec.levels,
      events: rec.events,
      inputs: rec.inputs,
      cardDecisions: rec.cardDecisions,
      bag: rec.bag,
      finalDeck: snapshotCards(stateForEnd.cards.owned),
      mode: rec.mode,
    });
    this.current = null;
    this.status = { ...this.status, active: false, partial: false };
    this.emitStatus();
    this.queuePersist(rec);
  }

  private queuePersist(rec: RunRecord): void {
    this.writeChain = this.writeChain
      .then(async () => {
        await this.store.save(rec);
        await this.store.prune(this.maxRecords);
        const count = await this.store.count();
        this.latest = rec;
        this.status = {
          ...this.status,
          recordCount: count,
          latestRecordId: rec.id,
          latestRunId: rec.runId,
          latestPartial: rec.mode === 'partial' || !rec.complete,
          latestNote: rec.note,
        };
        this.emitStatus();
      })
      .catch((err) => {
        this.report('save-failed', `保存对局记录失败：${errorMessage(err)}`);
      });
  }

  // -------------------------------------------------------------------------
  // 采集细节
  // -------------------------------------------------------------------------

  private logInput(action: GameInput, before: GameState, events: GameEvent[]): void {
    const cap = this.current;
    if (!cap) return;
    const entry: InputEntry = {
      seq: cap.nextInput++,
      tMs: this.elapsedMs(),
      level: before.levelIndex,
      phase: before.phase,
      type: action.type,
      payload: inputPayload(action),
      timeLeftMs: before.levelTimeLeftMs,
      activeType: before.activePiece?.type ?? null,
      effects: [...new Set(events.filter((e) => isRecordedEventType(e.type)).map((e) => e.type))],
    };
    cap.record.inputs.push(entry);
  }

  private logEvents(events: GameEvent[], stateAfter: GameState): void {
    const cap = this.current;
    if (!cap) return;
    // v1.0.1：长条重构为了更新活动块，也会 emit 一个 spawn 事件；它不是从 Next 抽出的袋块。
    // 记录器不能把它计入 7-bag，否则之后所有 bagIndex/slot 都会错位。
    let longSkillSpawnPending = false;
    for (const ev of events) {
      if (!isRecordedEventType(ev.type)) continue;
      const tMs = this.elapsedMs();
      const level = stateAfter.levelIndex;
      const timeLeftMs = stateAfter.levelTimeLeftMs;
      const data = recordedEventData(ev);
      let isLongSkillSpawn = false;
      if (ev.type === 'skillUsed' && ev.skill === 'long') {
        longSkillSpawnPending = true;
      } else if (ev.type === 'spawn') {
        isLongSkillSpawn = longSkillSpawnPending;
        longSkillSpawnPending = false;
        if (data) data.source = isLongSkillSpawn ? 'long-skill' : 'bag';
      } else if (longSkillSpawnPending) {
        // 当前已知长条重构的序列一定是 skillUsed → spawn；若中间先出现其他可记录事件，
        // 说明后续 spawn 不再能确认来自长条重构，宁可继续按真实抽袋处理，避免吞掉真袋块。
        longSkillSpawnPending = false;
      }
      const entry: EventEntry = {
        seq: cap.nextEvent++,
        tMs,
        level,
        timeLeftMs,
        type: ev.type,
        ...(data ? { data } : {}),
      };
      cap.record.events.push(entry);
      if (ev.type === 'spawn' && !isLongSkillSpawn) {
        const spawnIndex = cap.record.bag.length;
        const bagIndex = cap.record.mode === 'full' ? Math.floor(spawnIndex / 7) : null;
        const bagEntry: BagEntry = {
          spawnIndex,
          bagIndex,
          slot: bagIndex === null ? null : spawnIndex % 7,
          piece: ev.piece.type,
          level,
          timeLeftMs,
          tMs,
        };
        cap.record.bag.push(bagEntry);
      }
      if (ev.type === 'cardOffer') {
        const ownedBefore = stateAfter.cards.owned.length;
        const afterLevel = Math.max(1, stateAfter.levelIndex - 1);
        const decision: CardDecisionEntry = {
          seq: cap.nextCard++,
          tMs,
          afterLevel,
          kind: 'offer',
          offered: [...ev.cards],
          firstPick: ownedBefore === 0,
          ownedBefore,
          rerollsLeftAfter: stateAfter.rerollsLeft,
        };
        cap.record.cardDecisions.push(decision);
      }
    }
  }

  private logCardDecisionFromInput(action: GameInput, before: GameState, after: GameState): void {
    const cap = this.current;
    if (!cap) return;
    if (action.type === 'pickCard') {
      const accepted = after.phase !== 'cardPick';
      const decision: CardDecisionEntry = {
        seq: cap.nextCard++,
        tMs: this.elapsedMs(),
        afterLevel: Math.max(1, before.levelIndex - 1),
        kind: 'pick',
        offered: [...before.offer],
        firstPick: before.cards.owned.length === 0,
        ownedBefore: before.cards.owned.length,
        cardId: action.cardId,
        replaceIndex: action.replaceIndex,
        deckAfter: snapshotCards(after.cards.owned),
        accepted,
      };
      cap.record.cardDecisions.push(decision);
    } else if (action.type === 'skipCard') {
      // v0.75：取消/跳过选牌 —— 独立 kind:'skip'，不计入 picks，也不影响卡槽
      const accepted = after.phase !== 'cardPick';
      const decision: CardDecisionEntry = {
        seq: cap.nextCard++,
        tMs: this.elapsedMs(),
        afterLevel: Math.max(1, before.levelIndex - 1),
        kind: 'skip',
        offered: [...before.offer],
        firstPick: false,
        ownedBefore: before.cards.owned.length,
        rerollsLeftAfter: after.rerollsLeft,
        slotFull: before.cards.owned.length >= before.cards.slots,
        deckAfter: snapshotCards(after.cards.owned),
        accepted,
      };
      cap.record.cardDecisions.push(decision);
    } else if (action.type === 'reroll') {
      const accepted = after.rerollsLeft < before.rerollsLeft;
      const decision: CardDecisionEntry = {
        seq: cap.nextCard++,
        tMs: this.elapsedMs(),
        afterLevel: Math.max(1, before.levelIndex - 1),
        kind: 'reroll',
        offered: [...before.offer],
        ownedBefore: before.cards.owned.length,
        rerollsLeftAfter: after.rerollsLeft,
        accepted,
      };
      cap.record.cardDecisions.push(decision);
    }
  }

  /**
   * 抓取每关初始盘面。full 记录在第 1 关 countdown 抓 run-start，后续关卡在 countdown/playing 抓 level-start；
   * partial 记录加入时强制抓 join。已抓过的关卡不会重复写。
   */
  private captureLevelInitialIfNeeded(
    state: GameState,
    forceSource?: LevelRecording['initial']['source'],
  ): boolean {
    const cap = this.current;
    if (!cap) return false;
    if (!forceSource && !activeRunPhase(state.phase)) return false;
    if (cap.levelStarts.has(state.levelIndex)) return false;
    if (!forceSource && state.phase !== 'countdown' && state.phase !== 'playing') return false;

    const source = forceSource ?? (
      cap.record.mode === 'full' && state.levelIndex === 1 && cap.record.levels.length === 0
        ? 'run-start'
        : 'level-start'
    );
    const lv: LevelRecording = {
      level: state.levelIndex,
      target: state.pool.threshold,
      timeLimitMs: state.levelTimeLimitMs,
      initial: snapshotLevelInitial(state, source, this.elapsedMs()),
      end: null,
    };
    cap.record.levels.push(lv);
    cap.levelStarts.add(state.levelIndex);
    return true;
  }

  private captureLevelEndIfNeeded(state: GameState, source: LevelEndSource): void {
    const cap = this.current;
    if (!cap) return;
    const lv = cap.record.levels.find((l) => l.level === state.levelIndex);
    if (!lv || lv.end) return;
    lv.end = snapshotLevelEnd(state, source, this.elapsedMs());
  }

  private emitStatus(): void {
    if (!this.onStatus) return;
    try {
      this.onStatus(this.getStatus());
    } catch {
      // UI 回调失败不能影响采集。
    }
  }

  private report(code: RecorderError['code'], message: string): void {
    try {
      this.onError?.({ code, message });
    } catch {
      // 同样不反向影响采集。
    }
  }
}
