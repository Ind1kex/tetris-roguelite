import { describe, expect, it } from 'vitest';
import {
  createBoard,
  createRun,
  drainEvents,
  input as engineInput,
  makeCell,
  step as engineStep,
  type GameInput,
  type GameState,
} from '../src/core';
import { RunRecorder } from '../src/plugins/recorder';
import {
  isRecordedEventType,
  recordedEventData,
  renderRecordMarkdown,
  snapshotBoard,
} from '../src/plugins/recorder/model';
import type { RecorderStatus, RecordStore, RunRecord } from '../src/plugins/recorder/types';

const DT = 1000 / 60;

/** 测试用内存存储；行为与 IndexedDB 接口等价，避免单测依赖真实浏览器存储。 */
function memoryStore(): { store: RecordStore; records: Map<string, RunRecord> } {
  const records = new Map<string, RunRecord>();
  const sorted = (): RunRecord[] => [...records.values()].sort((a, b) =>
    (b.finishedAt || b.createdAt).localeCompare(a.finishedAt || a.createdAt),
  );
  const store: RecordStore = {
    async save(rec) { records.set(rec.id, rec); },
    async all() { return sorted().map((r) => structuredClone(r)); },
    async count() { return records.size; },
    async latest() { const r = sorted()[0]; return r ? structuredClone(r) : null; },
    async get(id) { const r = records.get(id); return r ? structuredClone(r) : null; },
    async updateNote(id, note) {
      const r = records.get(id);
      if (!r) return false;
      r.note = note;
      return true;
    },
    async clear() { records.clear(); },
    async prune(maxRecords) {
      const all = sorted();
      if (all.length <= maxRecords) return 0;
      for (const r of all.slice(maxRecords)) records.delete(r.id);
      return all.length - maxRecords;
    },
  };
  return { store, records };
}

async function stepUntilPlaying(rec: RunRecorder, s: GameState): Promise<GameState> {
  let state = s;
  for (let i = 0; i < 400 && state.phase === 'countdown'; i++) {
    state = engineStep(state, DT);
    const events = drainEvents(state);
    rec.onEvents(events, state);
    rec.observe(state);
  }
  return state;
}

function feedInput(
  rec: RunRecorder,
  state: GameState,
  action: GameInput,
): { state: GameState; events: ReturnType<typeof drainEvents> } {
  const before = state;
  const next = engineInput(state, action);
  const events = drainEvents(next);
  rec.onInput(action, before, next, events);
  return { state: next, events };
}

function fakeMeta() {
  return { platform: 'test', version: '0.6.0', target: 'node' };
}

describe('recorder/board & event model', () => {
  it('把盘面编码为字符矩阵（空 / 七色形状 / 豆腐）', () => {
    const b = createBoard(3, 2, 1);
    b.cells[0][0] = makeCell(0, 0); // I
    b.cells[0][1] = makeCell(2, 6); // L
    b.cells[1][2] = 0x0f; // tofu
    const snap = snapshotBoard(b);
    expect(snap.width).toBe(3);
    expect(snap.height).toBe(2);
    expect(snap.rows).toEqual(['IL.', '..#']);
  });

  it('只保留规则/结算事件，去掉音画与可再生的 clear cells', () => {
    expect(isRecordedEventType('sfx')).toBe(false);
    expect(isRecordedEventType('toast')).toBe(false);
    expect(isRecordedEventType('clear')).toBe(true);
    const data = recordedEventData({
      type: 'clear',
      rows: [18, 19],
      chain: 2,
      cells: [{ x: 0, y: 19, colorId: 0, source: 1 } as never],
      gain: 1234,
      fromEffect: false,
    });
    expect(data).toEqual({ rows: [18, 19], chain: 2, gain: 1234, fromEffect: false });
  });
});

describe('recorder/full run capture', () => {
  it('从开局采集初始盘面、输入、事件、7-bag 并按 toMenu 保存部分记录', async () => {
    const { store } = memoryStore();
    const rec = new RunRecorder({ store, meta: fakeMeta(), initialEnabled: true });
    await rec.init();

    let menu = createRun(0x1234abcd, false);
    menu = engineInput(menu, { type: 'chooseFlow', flow: 'multi' });
    const flowEvents = drainEvents(menu);
    const menuBefore = createRun(0x1234abcd, false);
    rec.onInput({ type: 'chooseFlow', flow: 'multi' }, menuBefore, menu, flowEvents);
    // chooseFlow 在尚未开局时不应产生记录
    expect(await store.count()).toBe(0);

    const startBefore = menu;
    let started = engineInput(menu, { type: 'start' });
    const startEvents = drainEvents(started);
    rec.onInput({ type: 'start' }, startBefore, started, startEvents);

    let state = await stepUntilPlaying(rec, started);
    expect(state.phase).toBe('playing');
    const spawned = state.activePiece?.type;
    expect(spawned).toBeTruthy();

    state = feedInput(rec, state, { type: 'left' }).state;
    state = feedInput(rec, state, { type: 'right' }).state;
    state = feedInput(rec, state, { type: 'rotateCW' }).state;
    state = feedInput(rec, state, { type: 'useSkill', skill: 'long' }).state;
    state = feedInput(rec, state, { type: 'harddrop' }).state;

    const beforeMenu = state;
    const menuAfter = engineInput(state, { type: 'toMenu' });
    const menuEvents = drainEvents(menuAfter);
    rec.onInput({ type: 'toMenu' }, beforeMenu, menuAfter, menuEvents);

    await rec.flushWrites();
    expect(await store.count()).toBe(1);
    const saved = await store.all();
    const run = saved[0];
    expect(run.mode).toBe('full');
    expect(run.complete).toBe(false);
    expect(run.stopReason).toBe('abandoned');
    expect(run.flow).toBe('multi');
    expect(run.seed).toBe('1234abcd');
    expect(run.levels.length).toBe(1);
    expect(run.levels[0].initial.source).toBe('run-start');
    expect(run.levels[0].initial.board.rows.length).toBe(20);
    expect(run.levels[0].initial.nextQueue.length).toBe(7);
    expect(run.levels[0].initial.phase).toBe('countdown');
    expect(run.finalBoard?.rows.length).toBe(20);
    expect(run.inputs.map((i) => i.type)).toEqual(
      expect.arrayContaining(['start', 'left', 'right', 'rotateCW', 'harddrop', 'useSkill', 'toMenu']),
    );
    expect(run.inputs[0].type).toBe('start');
    expect(run.events.some((e) => e.type === 'spawn')).toBe(true);
    expect(run.events.some((e) => e.type === 'skillDenied')).toBe(true);
    expect(run.bag.length).toBeGreaterThanOrEqual(1);
    expect(run.bag[0]).toMatchObject({ spawnIndex: 0, bagIndex: 0, slot: 0 });
    expect(run.summary.bag.mappingKnown).toBe(true);
    expect(run.summary.levels).toHaveLength(1);
    expect(run.summary.inputs.total).toBe(run.inputs.length);
    expect(run.summary.events.total).toBe(run.events.length);
    expect(run.summary.skill.denials).toBeGreaterThanOrEqual(1);
    expect(run.cardCatalog.length).toBe(20);
    expect(run.rules.gameVersion).toBe('0.6.0');
    expect(renderRecordMarkdown(run)).toContain('方块肉鸽 · 对局记录');
    expect(renderRecordMarkdown(run)).toContain('7-bag 发放顺序');
  });

  it('时间到导致 gameOver 时自动完整保存，并带上结果与终局盘面', async () => {
    const { store } = memoryStore();
    const rec = new RunRecorder({ store, meta: fakeMeta(), initialEnabled: true });
    await rec.init();
    let menu = createRun(0x77777777, false);
    menu = engineInput(menu, { type: 'start' });
    const startEvents = drainEvents(menu);
    const rec2 = rec;
    const before = createRun(0x77777777, false);
    rec2.onInput({ type: 'start' }, before, menu, startEvents);
    let state = await stepUntilPlaying(rec2, menu);
    expect(state.phase).toBe('playing');
    // 直接压到时间到之前，避免在单测中逐帧跑满 180 秒。
    state = { ...state, levelTimeLeftMs: 120 };
    for (let i = 0; i < 40 && state.phase !== 'gameOver'; i++) {
      state = engineStep(state, 1000 / 60);
      const events = drainEvents(state);
      rec2.onEvents(events, state);
    }
    expect(state.phase).toBe('gameOver');
    await rec2.flushWrites();
    const saved = await store.all();
    expect(saved).toHaveLength(1);
    const run = saved[0];
    expect(run.complete).toBe(true);
    expect(run.stopReason).toBe('run-ended');
    expect(run.result?.cause).toBe('timeUpUnqualified');
    expect(run.finalBoard?.rows.length).toBe(20);
    expect(run.levels[0].end?.levelRecord?.endedBy).toBe('timeUp');
  });

  it('中途开启记录时标记 partial，关闭时立即保存；之后可补写最近记录备注', async () => {
    const { store } = memoryStore();
    const statuses: RecorderStatus[] = [];
    const rec = new RunRecorder({
      store,
      meta: fakeMeta(),
      initialEnabled: false,
      onStatus: (s) => statuses.push(s),
    });
    await rec.init();

    let state = createRun(0x0f0f0f0f, false);
    const startBefore = state;
    state = engineInput(state, { type: 'start' });
    // 此时尚未开启记录，start/step 不会被采集
    drainEvents(state);
    const dt = 1000 / 60;
    for (let i = 0; i < 400 && state.phase === 'countdown'; i++) {
      state = engineStep(state, dt);
      drainEvents(state);
    }
    expect(state.phase).toBe('playing');
    expect(await store.count()).toBe(0);

    rec.setEnabled(true, state);
    // 输入并补一个操作，证明 partial 段从加入时刻开始
    state = feedInput(rec, state, { type: 'left' }).state;
    state = feedInput(rec, state, { type: 'harddrop' }).state;
    rec.setEnabled(false, state);
    await rec.flushWrites();

    const saved = await store.all();
    expect(saved).toHaveLength(1);
    const run = saved[0];
    expect(run.mode).toBe('partial');
    expect(run.complete).toBe(false);
    expect(run.stopReason).toBe('record-disabled');
    expect(run.joinedAt?.phase).toBe('playing');
    expect(run.levels[0].initial.source).toBe('join');
    expect(run.inputs.some((i) => i.type === 'start')).toBe(false);
    expect(run.bag.length).toBeGreaterThan(0);
    expect(run.bag.every((b) => b.bagIndex === null && b.slot === null)).toBe(true);
    expect(run.summary.bag.mappingKnown).toBe(false);

    const status = rec.getStatus();
    expect(status.enabled).toBe(false);
    expect(status.active).toBe(false);
    expect(status.recordCount).toBe(1);
    expect(status.latestRunId).toBe(run.runId);
    expect(status.latestPartial).toBe(true);
    // 等 status 经异步保存回填后再写备注
    await rec.flushWrites();
    expect(rec.setLatestNote('测试备注', run.runId)).toBe(true);
    await rec.flushWrites();
    const afterNote = await store.get(run.id);
    expect(afterNote?.note).toBe('测试备注');
    // 错误 runId 不应覆盖备注
    expect(rec.setLatestNote('不应写入', 'run-not-this')).toBe(false);
    expect(startBefore.phase).toBe('menu');
    expect(statuses.length).toBeGreaterThan(0);

    // 清空全部记录：存储与状态同步归零，但不改开启偏好（由 app 层负责）。
    expect(await rec.clearAllRecords()).toBe(true);
    expect(await store.count()).toBe(0);
    const cleared = rec.getStatus();
    expect(cleared.recordCount).toBe(0);
    expect(cleared.latestRecordId).toBeNull();
    expect(cleared.latestRunId).toBeNull();
    expect(cleared.latestNote).toBe('');
  });

  it('速通终结 → 选牌 → 下一关：记录选牌决策、关卡初始盘面与跨关 7-bag', async () => {
    const { store } = memoryStore();
    const rec = new RunRecorder({ store, meta: fakeMeta(), initialEnabled: true });
    await rec.init();
    let menu = createRun(0xabcdef01, false);
    const startBefore = menu;
    menu = engineInput(menu, { type: 'start' });
    const startEvents = drainEvents(menu);
    rec.onInput({ type: 'start' }, startBefore, menu, startEvents);
    let state = await stepUntilPlaying(rec, menu);

    // 直接满足速通条件，避免单测为了刷分而堆几千个操作。
    state = {
      ...state,
      qualified: true,
      exitOpen: true,
      ultimate: { ...state.ultimate, unlocked: true, used: false },
    };
    state = feedInput(rec, state, { type: 'ultimate' }).state;
    expect(state.phase).toBe('transitioning');
    for (let i = 0; i < 4000 && state.phase !== 'cardPick'; i++) {
      state = engineStep(state, DT);
      const events = drainEvents(state);
      rec.onEvents(events, state);
      rec.observe(state);
    }
    expect(state.phase).toBe('cardPick');
    expect(state.offer).toHaveLength(3);
    // v1.0.1：刷新一次后选择新候选，用于验证“offer → reroll → offer → pick”的决策顺序。
    state = feedInput(rec, state, { type: 'reroll' }).state;
    expect(state.phase).toBe('cardPick');
    expect(state.offer).toHaveLength(3);
    const offer = [...state.offer];

    const pickBefore = state;
    state = engineInput(state, { type: 'pickCard', cardId: offer[0] });
    const pickEvents = drainEvents(state);
    rec.onInput({ type: 'pickCard', cardId: offer[0] }, pickBefore, state, pickEvents);
    expect(state.phase).toBe('countdown');
    expect(state.levelIndex).toBe(2);

    const quitting = state;
    state = engineInput(state, { type: 'toMenu' });
    const quitEvents = drainEvents(state);
    rec.onInput({ type: 'toMenu' }, quitting, state, quitEvents);
    await rec.flushWrites();
    const saved = await store.all();
    expect(saved).toHaveLength(1);
    const run = saved[0];

    expect(run.levels.length).toBe(2);
    expect(run.levels[0].end?.source).toBe('level-clear');
    expect(run.levels[0].end?.levelRecord?.endedBy).toBe('ultimate');
    expect(run.levels[1].initial.source).toBe('level-start');
    expect(run.levels[1].initial.levelConfig.target).toBe(3500);
    expect(run.levels[1].initial.board.rows.length).toBe(20);
    expect(run.cardDecisions.filter((c) => c.kind === 'offer')).toHaveLength(2);
    expect(run.cardDecisions.map((c) => c.kind)).toEqual(['offer', 'reroll', 'offer', 'pick']);
    expect(run.cardDecisions.find((c) => c.kind === 'offer')).toMatchObject({
      afterLevel: 1,
      ownedBefore: 0,
      firstPick: true,
    });
    expect(run.cardDecisions.find((c) => c.kind === 'pick')).toMatchObject({
      afterLevel: 1,
      cardId: offer[0],
      accepted: true,
    });
    expect(run.events.some((e) => e.type === 'cardOffer')).toBe(true);
    expect(run.bag.length).toBeGreaterThanOrEqual(2);
    expect(run.bag[0]).toMatchObject({ level: 1, bagIndex: 0, slot: 0 });
    expect(run.bag[1]).toMatchObject({ level: 2, bagIndex: 0, slot: 1 });
    expect(run.summary.cards.offers).toBe(2);
    expect(run.summary.cards.picks).toBe(1);
    expect(run.summary.cards.rerolls).toBe(1);
    expect(run.summary.levels.length).toBe(2);
    expect(run.summary.levels[0].endedBy).toBe('ultimate');
  });

  it('长条重构的 I 块不计入 7-bag 抽块，但事件中标记 source=long-skill', async () => {
    const { store } = memoryStore();
    const rec = new RunRecorder({ store, meta: fakeMeta(), initialEnabled: true });
    await rec.init();
    let menu = createRun(0x5a5a5a5a, false);
    const startBefore = menu;
    menu = engineInput(menu, { type: 'start' });
    const startEvents = drainEvents(menu);
    rec.onInput({ type: 'start' }, startBefore, menu, startEvents);
    let state = await stepUntilPlaying(rec, menu);
    // 注入 1 点并使用长条重构：引擎会额外 emit 一个 spawn（活动块变 I），但不应消耗 Next/7-bag。
    state = {
      ...state,
      skills: { ...state.skills, points: 1 },
      activePiece: state.activePiece ? { ...state.activePiece, type: 'T' } : state.activePiece,
    };
    state = feedInput(rec, state, { type: 'useSkill', skill: 'long' }).state;
    expect(state.phase).toBe('playing');
    const quitting = state;
    state = engineInput(state, { type: 'toMenu' });
    const quitEvents = drainEvents(state);
    rec.onInput({ type: 'toMenu' }, quitting, state, quitEvents);
    await rec.flushWrites();
    const saved = await store.all();
    const run = saved[0];

    const longSpawns = run.events.filter((e) => e.type === 'spawn' && e.data?.source === 'long-skill');
    const bagSpawns = run.events.filter((e) => e.type === 'spawn' && e.data?.source === 'bag');
    expect(longSpawns.length).toBeGreaterThanOrEqual(1);
    expect(bagSpawns.length).toBeGreaterThanOrEqual(1);
    // 记录里的 bag 只包含真实袋抽，不包含长条重构生成的活动块。
    expect(run.bag.length).toBe(bagSpawns.length);
    expect(run.bag.length).toBeLessThan(run.events.filter((e) => e.type === 'spawn').length);
    expect(run.summary.bag.spawns).toBe(run.bag.length);
    expect(run.bag.every((b) => b.bagIndex !== null)).toBe(true);
  });

});
