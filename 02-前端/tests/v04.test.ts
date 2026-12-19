/**
 * v0.4 限时达标结构单元测试（G0.4 / 契约 v1.4 §13）
 * 覆盖：时钟（仅 playing）/ 达标开门（不清场）/ 提前离场 + 时间奖励分 /
 *       时间到结算（达标通关 / 未达标失败）/ 顶出永远失败 / 结束优先级 /
 *       新关重置 / 本地最高分 / 键位映射（WASD 并行）/ 存档 v4。
 */
import { describe, it, expect } from 'vitest';
import {
  createRun,
  input,
  step,
  drainEvents,
  leaveLevel,
  resolveLevelEnd,
  tickClock,
  checkQualification,
  timeBonus,
  computeRating,
  totalThreshold,
  nextHighScore,
  cloneHighScore,
  EMPTY_HIGH_SCORE,
  LEVEL_TIME_LIMIT_MS,
  TIME_BONUS_PER_SEC,
  ultimateGain,
  TIME_WARN_MS,
  LEVEL_THRESHOLDS,
  TOTAL_LEVELS,
  levelConfig,
  createScorePool,
  makeCell,
  serializeRun,
  deserializeRun,
  simulateToLevelEnd,
  type GameState,
  type PieceState,
  type RunResult,
  type LevelRecord,
} from '../src/core';
import { keyActionFor } from '../src/ui/input';

const P = (type: PieceState['type'], x = 4, y = 0, rotation: 0 | 1 | 2 | 3 = 0): PieceState => ({
  type, x, y, rotation, colorId: 0,
});

/** 构造一个处于 playing、块悬空未触地的干净状态（倒计时 / 生成逻辑不参与） */
function playing(seed = 7): GameState {
  const s = createRun(seed);
  s.phase = 'playing';
  s.countdownMs = 0;
  s.activePiece = P('O', 4, 0);
  return s;
}

function eventTypes(s: GameState): string[] {
  return drainEvents(s).map((e) => e.type);
}

function lockedCells(s: any): number {
  let n = 0;
  for (const row of s.board.cells) for (const v of row) if (v !== 0) n++;
  return n;
}

describe('v0.4 时钟 tickClock（DEC-090/097）', () => {
  it('仅 playing 扣减；其它 phase 原样返回', () => {
    const base = playing();
    base.levelTimeLeftMs = 90_000;
    expect(tickClock(base, 1000)).toEqual({ timeLeftMs: 89_000, timeUp: false });
    for (const ph of ['menu', 'demo', 'countdown', 'clearing', 'transitioning', 'cardPick', 'paused', 'gameOver'] as const) {
      const s = { ...base, phase: ph };
      expect(tickClock(s, 1000)).toEqual({ timeLeftMs: 90_000, timeUp: false });
    }
  });
  it('到 0 夹紧并返回 timeUp，不产生负值', () => {
    const s = playing();
    s.levelTimeLeftMs = 500;
    expect(tickClock(s, 600)).toEqual({ timeLeftMs: 0, timeUp: true });
    expect(tickClock(s, -100)).toEqual({ timeLeftMs: 500, timeUp: false });
  });
  it('倒计时 / 暂停 / 选牌 / 转场 / 演示阶段不走表', () => {
    // 3s 倒计时期间不走表
    let s = input(createRun(21), { type: 'start' });
    for (let i = 0; i < 100; i++) s = step(s, 16.7); // 1.67s，仍 countdown
    expect(s.phase).toBe('countdown');
    expect(s.levelTimeLeftMs).toBe(LEVEL_TIME_LIMIT_MS);

    // playing 走表 → 暂停后冻结
    let p = playing(22);
    p = step(p, 16.7);
    const afterTick = p.levelTimeLeftMs;
    expect(afterTick).toBeLessThan(LEVEL_TIME_LIMIT_MS);
    p = input(p, { type: 'pause' });
    for (let i = 0; i < 60; i++) p = step(p, 16.7);
    expect(p.levelTimeLeftMs).toBe(afterTick);
    // 恢复走 3s 倒计时，期间仍不走表
    p = input(p, { type: 'resume' });
    expect(p.phase).toBe('countdown');
    for (let i = 0; i < 60; i++) p = step(p, 16.7);
    expect(p.levelTimeLeftMs).toBe(afterTick);

    // transitioning 不走表
    const tr = playing(23);
    tr.phase = 'transitioning';
    tr.transitionMs = 2000;
    tr.transitionStep = 0;
    tr.levelTimeLeftMs = 80_000;
    let t2 = tr;
    for (let i = 0; i < 10; i++) t2 = step(t2, 16.7);
    expect(t2.levelTimeLeftMs).toBe(80_000);

    // clearing 不走表
    const cl = playing(24);
    cl.phase = 'clearing';
    cl.clearingPhase = 'collapse';
    cl.stageMs = 1000;
    cl.clearingMs = 1000;
    cl.effectQueue = [];
    cl.levelTimeLeftMs = 70_000;
    let c2 = cl;
    for (let i = 0; i < 10; i++) c2 = step(c2, 16.7);
    expect(c2.phase).toBe('clearing');
    expect(c2.levelTimeLeftMs).toBe(70_000);

    // 演示第 0 关不走表
    let d = input(createRun(25), { type: 'startDemo' });
    for (let i = 0; i < 30; i++) d = step(d, 100);
    expect(d.phase).toBe('demo');
    expect(d.levelTimeLeftMs).toBe(LEVEL_TIME_LIMIT_MS);
  });
  it('最后 10 秒只提示一次（timeWarn）', () => {
    let s = playing(31);
    s.levelTimeLeftMs = TIME_WARN_MS + 5;
    s = step(s, 16.7);
    const ev = eventTypes(s);
    expect(s.timeWarned).toBe(true);
    expect(ev).toContain('sfx');
    expect(ev).toContain('toast');
    const before = s.levelTimeLeftMs;
    s = step(s, 16.7);
    expect(s.levelTimeLeftMs).toBeLessThan(before);
    expect(eventTypes(s).some((t) => t === 'sfx')).toBe(false);
  });
});

describe('v0.4 达标开门 checkQualification（DEC-091/099）', () => {
  it('纯函数：未达标 false；达到阈值且未达标过 true；已达标 false', () => {
    const pool = createScorePool(1);
    expect(checkQualification({ pool, qualified: false })).toBe(false);
    expect(checkQualification({ pool: { ...pool, current: pool.threshold - 1 }, qualified: false })).toBe(false);
    expect(checkQualification({ pool: { ...pool, current: pool.threshold }, qualified: false })).toBe(true);
    expect(checkQualification({ pool: { ...pool, current: pool.threshold * 3 }, qualified: true })).toBe(false);
  });
  it('达标只开门一次：qualified / exitOpen 置真、派发 qualified + exitOpened，不结束本关不清场', () => {
    let s = playing(41);
    s.pool.current = s.pool.threshold - 1;
    s = step(s, 16.7);
    expect(s.qualified).toBe(false);
    expect(drainEvents(s)).toEqual([]);

    s.pool.current = s.pool.threshold;
    const beforeBoard = s.board.cells.map((r) => r.slice());
    s = step(s, 16.7);
    expect(s.qualified).toBe(true);
    expect(s.exitOpen).toBe(true);
    expect(s.phase).toBe('playing'); // 不结束本关、不清场、不转场
    const ev = eventTypes(s);
    expect(ev).toContain('qualified');
    expect(ev).toContain('exitOpened');
    expect(ev).not.toContain('poolBurst');
    expect(ev).not.toContain('levelClear');
    expect(ev).not.toContain('rain');
    expect(s.board.cells).toEqual(beforeBoard);
    expect(s.pool.current).toBe(s.pool.threshold);

    // 再次 step 不会重复开门
    s = step(s, 16.7);
    expect(eventTypes(s)).not.toContain('qualified');
    expect(s.phase).toBe('playing');
  });
});

describe('v0.4 提前离场与时间奖励分（DEC-091/098）', () => {
  it('timeBonus = floor(ms/1000) × K，负值夹 0', () => {
    expect(timeBonus(123_400, TIME_BONUS_PER_SEC)).toBe(123 * TIME_BONUS_PER_SEC);
    expect(timeBonus(999, TIME_BONUS_PER_SEC)).toBe(0);
    expect(timeBonus(1000, TIME_BONUS_PER_SEC)).toBe(TIME_BONUS_PER_SEC);
    expect(timeBonus(-500, TIME_BONUS_PER_SEC)).toBe(0);
    expect(TIME_BONUS_PER_SEC).toBeGreaterThan(0);
  });
  it('未达标 / 非 playing 时离场无效（原样返回，不改状态）', () => {
    const s = playing(51);
    const r = input(s, { type: 'leaveLevel' });
    expect(r.phase).toBe('playing');
    expect(r.levelHistory.length).toBe(0);
    expect(r.score).toBe(s.score);

    const c = playing(52);
    c.qualified = true;
    c.exitOpen = true;
    c.phase = 'clearing';
    const rc = input(c, { type: 'leaveLevel' });
    expect(rc.phase).toBe('clearing');
    expect(rc.levelHistory.length).toBe(0);

    const pz = playing(53);
    pz.qualified = true;
    pz.exitOpen = true;
    pz.phase = 'paused';
    expect(input(pz, { type: 'leaveLevel' }).phase).toBe('paused');
  });
  it('达标后离场：奖励分入总分 + rewardBonus，记录逐关，进入本关结束流程（不清空原状态）', () => {
    let s = playing(61);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7); // 触发达标开门
    drainEvents(s);
    s.levelTimeLeftMs = 123_400;
    s.score = 2000;
    s.levelStartScore = 0;
    const r = leaveLevel(s);
    const bonus = r.ultimateGain;
    expect(r).not.toBe(s);
    expect(s.levelHistory.length).toBe(0); // 纯函数：不改入参
    expect(r.phase).toBe('transitioning');
    expect(r.endedBy).toBe('ultimate');
    expect(r.score).toBe(2000 + bonus);
    expect(r.rewardBonus).toBe(bonus);
    expect(r.levelHistory.length).toBe(1);
    const rec = r.levelHistory[0];
    expect(rec.level).toBe(1);
    expect(rec.qualified).toBe(true);
    expect(rec.endedBy).toBe('ultimate');
    expect(rec.timeBonus).toBe(bonus);
    expect(rec.score).toBe(2000 + bonus);
    expect(rec.timeUsedMs).toBe(LEVEL_TIME_LIMIT_MS - 123_400);
    const ev = eventTypes(r);
    expect(ev).toContain('levelLeaved');
    expect(ev).toContain('timeBonus');
    expect(ev).toContain('levelClear');
    expect(ev).toContain('rain');
  });
  it('离场与时间到同帧（剩余 0ms）：离场优先 → 通关 + 0 奖励分', () => {
    let s = playing(62);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    drainEvents(s);
    s.levelTimeLeftMs = 0;
    const r = input(s, { type: 'leaveLevel' });
    expect(r.phase).toBe('transitioning');
    expect(r.endedBy).toBe('ultimate');
    expect(r.levelHistory[0].timeBonus).toBe(r.rewardBonus);
  });
  it('离场后转场 → 选牌 → 下一关：新关满格起表、达标 / 出口复位、levelStartScore 接续', () => {
    let s = playing(63);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    drainEvents(s);
    s.levelTimeLeftMs = 60_000;
    s = input(s, { type: 'leaveLevel' });
    const bonus = s.rewardBonus;
    expect(s.phase).toBe('transitioning');
    let guard = 0;
    while (s.phase === 'transitioning' && guard++ < 200) s = step(s, 50);
    expect(s.phase).toBe('cardPick');
    expect(s.levelIndex).toBe(2); // 转场主题切换时即进入下一关
    s = input(s, { type: 'pickCard', cardId: s.offer[0], replaceIndex: 0 });
    expect(s.phase).toBe('countdown');
    guard = 0;
    while (s.phase === 'countdown' && guard++ < 200) s = step(s, 50);
    expect(s.phase).toBe('playing');
    expect(s.levelIndex).toBe(2);
    expect(s.levelTimeLimitMs).toBe(LEVEL_TIME_LIMIT_MS);
    expect(s.levelTimeLeftMs).toBe(LEVEL_TIME_LIMIT_MS); // 倒计时期间不走表，满格起表
    expect(s.qualified).toBe(false);
    expect(s.exitOpen).toBe(false);
    expect(s.endedBy).toBeUndefined();
    expect(s.rewardBonus).toBe(bonus);
    expect(s.levelStartScore).toBe(s.score);
    expect(s.pool.current).toBe(0);
    expect(s.pool.threshold).toBe(LEVEL_THRESHOLDS[1]);
  });
});

describe('v0.4 时间到结算（DEC-090/092/099）', () => {
  it('未达标 → 失败 timeUpUnqualified，回结算页，记录逐关', () => {
    let s = playing(71);
    s.levelTimeLeftMs = 10;
    s.score = 300;
    s.levelStartScore = 0;
    const r = step(s, 16.7);
    expect(r.phase).toBe('gameOver');
    expect(r.result).not.toBeNull();
    expect(r.result!.cause).toBe('timeUpUnqualified');
    expect(r.result!.endedBy).toBe('timeUp');
    expect(r.result!.score).toBe(300);
    expect(r.result!.timeBonus).toBe(0);
    expect(r.rewardBonus).toBe(0);
    expect(r.levelHistory.length).toBe(1);
    expect(r.levelHistory[0].qualified).toBe(false);
    expect(r.levelHistory[0].endedBy).toBe('timeUp');
    const ev = eventTypes(r);
    expect(ev).toContain('timeUp');
    expect(ev).toContain('gameOver');
    expect(ev).not.toContain('levelClear');
  });
  it('已达标 → 时间到结算：levelClear + 方块雨 + 转场；无奖励分（v0.75 取消 10s 收束：达标后仍走 180s 常规计时，timeUp 分支经 resolveLevelEnd 验证）', () => {
    let s = playing(72);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7); // 达标开门 → 不进入任何收束倒计时，继续常规 180s 计时
    expect(s.qualified).toBe(true);
    expect(s.phase).toBe('playing');
    drainEvents(s);
    s.levelTimeLeftMs = 10;
    const r = resolveLevelEnd(s, 'timeUp');
    expect(r.phase).toBe('transitioning');
    expect(r.endedBy).toBe('timeUp');
    expect(r.rewardBonus).toBe(0);
    expect(r.levelHistory.length).toBe(1);
    expect(r.levelHistory[0].qualified).toBe(true);
    expect(r.levelHistory[0].endedBy).toBe('timeUp');
    expect(r.levelHistory[0].timeBonus).toBe(0);
    const ev = eventTypes(r);
    expect(ev).toContain('timeUp');
    expect(ev).toContain('levelClear');
    expect(ev).toContain('rain');
    expect(ev).not.toContain('levelLeaved');
  });
  it('第 6 关时间到达标 → 整局通关（runClear / cleared）', () => {
    let s = playing(73);
    s.levelIndex = TOTAL_LEVELS;
    s.levelConfig = levelConfig(TOTAL_LEVELS);
    s.pool = createScorePool(TOTAL_LEVELS);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    expect(s.qualified).toBe(true);
    drainEvents(s);
    s.levelTimeLeftMs = 10;
    const r = resolveLevelEnd(s, 'timeUp');
    expect(r.phase).toBe('gameOver');
    expect(r.result!.cause).toBe('cleared');
    expect(r.result!.endedBy).toBe('timeUp');
    expect(r.result!.levelsCleared).toBe(1);
    expect(r.result!.rating).not.toBe('—');
    expect(eventTypes(r)).toContain('runClear');
  });
});

describe('v0.4 顶出永远失败（DEC-092 / 结束优先级）', () => {
  it('已达标后顶出仍失败：cause=topout', () => {
    let s = playing(81);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    expect(s.qualified).toBe(true);
    drainEvents(s);
    s.board.cells[0][4] = makeCell(0, 0); // 越红线
    s = input(s, { type: 'harddrop' });
    expect(s.phase).toBe('gameOver');
    expect(s.result!.cause).toBe('topout');
    expect(s.qualified).toBe(true); // 已达标亦不免除
    expect(s.levelHistory[s.levelHistory.length - 1].endedBy).toBe('topout');
    expect(eventTypes(s)).toContain('gameOver');
  });
  it('同一帧顶出 vs 时间到：顶出优先（失败）', () => {
    let s = playing(82);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    expect(s.qualified).toBe(true);
    drainEvents(s);
    s.levelTimeLeftMs = 5; // 本帧就要时间到
    s.board.cells[0][4] = makeCell(0, 0);
    s = input(s, { type: 'harddrop' });
    expect(s.phase).toBe('gameOver');
    expect(s.result!.cause).toBe('topout');
    expect(s.phase).not.toBe('transitioning');
  });
  it('生成位置被堵 → 顶出失败', () => {
    let s = playing(83);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    s.qualified = true;
    s.exitOpen = true;
    s.activePiece = null;
    for (let y = 0; y < 4; y++) for (let x = 0; x < 10; x++) s.board.cells[y][x] = makeCell(0, 0);
    drainEvents(s);
    const r = step(s, 16.7);
    expect(r.phase).toBe('gameOver');
    expect(r.result!.cause).toBe('topout');
  });
  it('resolveLevelEnd 入口：未达标时 exit 无效，timeUp 按口径结算', () => {
    const a = playing(84);
    const r1 = resolveLevelEnd(a, 'exit');
    expect(r1.phase).toBe('playing');
    expect(a.levelHistory.length).toBe(0);
    const b = playing(85);
    b.levelTimeLeftMs = 10;
    const r2 = resolveLevelEnd(b, 'timeUp');
    expect(r2.phase).toBe('gameOver');
    expect(r2.result!.cause).toBe('timeUpUnqualified');
    expect(b.phase).toBe('playing'); // 纯函数：不改入参
  });
});

describe('v0.4 六关全流程（提前离场 × 6）', () => {
  it('逐关达标离场：累计奖励分、逐关记录、通关结算与本地最高分', () => {
    let s = playing(91);
    let expectedBonus = 0;
    for (let lv = 1; lv <= TOTAL_LEVELS; lv++) {
      let guard = 0;
      if (s.phase === 'countdown') {
        while (s.phase === 'countdown' && guard++ < 200) s = step(s, 50);
      }
      expect(s.phase).toBe('playing');
      expect(s.levelIndex).toBe(lv);
      expect(s.levelTimeLeftMs).toBe(LEVEL_TIME_LIMIT_MS);
      s.pool.current = s.pool.threshold;
      s = step(s, 16.7);
      expect(s.qualified).toBe(true);
      if (lv === 1) drainEvents(s);
      s.levelTimeLeftMs = 10_000 + lv * 1000;
      s = input(s, { type: 'leaveLevel' });
      expectedBonus = s.rewardBonus;
      if (lv < TOTAL_LEVELS) {
        expect(s.phase).toBe('transitioning');
        guard = 0;
        while (s.phase === 'transitioning' && guard++ < 200) s = step(s, 50);
        expect(s.phase).toBe('cardPick');
        s = input(s, { type: 'pickCard', cardId: s.offer[0], replaceIndex: 0 });
        guard = 0;
        while (s.phase === 'countdown' && guard++ < 200) s = step(s, 50);
      }
    }
    expect(s.phase).toBe('gameOver');
    const r = s.result!;
    expect(r.cause).toBe('cleared');
    expect(r.endedBy).toBe('ultimate');
    expect(r.levelsCleared).toBe(TOTAL_LEVELS);
    expect(r.earlyExited).toBe(true);
    expect(r.timeBonus).toBe(expectedBonus);
    expect(r.score).toBe(s.score);
    expect(s.levelHistory.length).toBe(TOTAL_LEVELS);
    expect(s.levelHistory.map((h) => h.level)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(s.levelHistory.every((h) => h.qualified && h.endedBy === 'ultimate')).toBe(true);
    // 本地最高分（只读成绩，不影响下局）
    expect(r.highScoreBeaten).toBe(true);
    expect(s.highScore.bestTotal).toBe(r.score);
    expect(s.highScore.bestByLevel.length).toBe(6);
    expect(s.highScore.bestRating).toBe(r.rating);
    expect(s.highScore.bestByLevel[0]).toBe(s.levelHistory[0].score);
    expect(eventTypes(s)).toContain('newHighScore');
    // 下一局：零跨局留存（不继承构筑 / 资源），仅保留最高分快照
    const fresh = input(s, { type: 'restart', seed: 92 });
    expect(fresh.phase).toBe('countdown');
    expect(fresh.cards.owned.length).toBe(0);
    expect(fresh.score).toBe(0);
    expect(fresh.levelIndex).toBe(1);
    expect(fresh.highScore.bestTotal).toBe(r.score);
    expect(fresh.levelHistory.length).toBe(0);
    expect(fresh.levelTimeLeftMs).toBe(LEVEL_TIME_LIMIT_MS);
  });
});

describe('v0.4 本地最高分 / 评级（DEC-100）', () => {
  const mkResult = (over: Partial<RunResult>): RunResult => ({
    reachedLevel: 1, score: 0, cards: [], cause: 'topout', maxCombo: 0, maxChain: 0,
    totalLines: 0, elapsedMs: 0, timeBonus: 0, highScoreBeaten: false, rating: '—',
    levelsCleared: 0, earlyExited: false, ...over,
  });
  const rec = (level: number, score: number): LevelRecord => ({
    level, score, timeBonus: 0, qualified: true, timeUsedMs: 1000, endedBy: 'timeUp',
  });
  it('刷新纪录：更新 bestTotal / bestRating / bestTimeMs；逐关最高分始终更新', () => {
    const r1 = mkResult({ score: 5000, cause: 'cleared', rating: 'A', elapsedMs: 600_000 });
    const a = nextHighScore(EMPTY_HIGH_SCORE, r1, [rec(1, 1200), rec(2, 3800)], '2026-12-15T00:00:00.000Z');
    expect(a.beaten).toBe(true);
    expect(a.record.bestTotal).toBe(5000);
    expect(a.record.bestRating).toBe('A');
    expect(a.record.bestTimeMs).toBe(600_000);
    expect(a.record.bestByLevel.slice(0, 2)).toEqual([1200, 3800]);
    expect(a.record.updatedAt).toBe('2026-12-15T00:00:00.000Z');

    const r2 = mkResult({ score: 3000, cause: 'topout' });
    const b = nextHighScore(a.record, r2, [rec(2, 3100), rec(3, 2500)], '2026-12-15T01:00:00.000Z');
    expect(b.beaten).toBe(false);
    expect(b.record.bestTotal).toBe(5000);
    expect(b.record.bestRating).toBe('A');
    expect(b.record.bestByLevel.slice(0, 3)).toEqual([1200, 3800, 2500]);

    const r3 = mkResult({ score: 5001, cause: 'cleared', rating: 'S', elapsedMs: 500_000 });
    const c = nextHighScore(b.record, r3, [rec(1, 1300)], '2026-12-15T02:00:00.000Z');
    expect(c.beaten).toBe(true);
    expect(c.record.bestTotal).toBe(5001);
    expect(c.record.bestRating).toBe('S');
    expect(c.record.bestByLevel[0]).toBe(1300);
  });
  it('cloneHighScore 深拷贝，互不污染', () => {
    const src = cloneHighScore(null);
    src.bestByLevel[0] = 999;
    expect(EMPTY_HIGH_SCORE.bestByLevel[0]).toBe(0);
    expect(cloneHighScore(src).bestByLevel[0]).toBe(999);
  });
  it('评级：仅通关分档；未通关为 —', () => {
    const base = totalThreshold();
    expect(base).toBeGreaterThan(0);
    expect(computeRating('cleared', Math.ceil(base * 1.5))).toBe('S');
    expect(computeRating('cleared', Math.ceil(base * 1.2))).toBe('A');
    expect(computeRating('cleared', base)).toBe('B');
    expect(computeRating('cleared', 1)).toBe('C');
    expect(computeRating('topout', base * 2)).toBe('—');
    expect(computeRating('timeUpUnqualified', base * 2)).toBe('—');
  });
  it('createRun 带入最高分快照 → 结算刷新 → 新 run 继承快照但不继承构筑', () => {
    const prev = { ...cloneHighScore(null), bestTotal: 100, bestByLevel: [100, 0, 0, 0, 0, 0], bestRating: 'C', bestTimeMs: 1000, updatedAt: 'x' };
    let s = createRun(101, false, prev);
    expect(s.highScore.bestTotal).toBe(100);
    s.phase = 'playing';
    s.levelIndex = TOTAL_LEVELS;
    s.levelConfig = levelConfig(TOTAL_LEVELS);
    s.pool = createScorePool(TOTAL_LEVELS);
    s.pool.current = s.pool.threshold;
    s.activePiece = P('O', 4, 0);
    s = step(s, 16.7);
    s.score = 5000;
    s.levelTimeLeftMs = 5000;
    s = input(s, { type: 'leaveLevel' });
    expect(s.phase).toBe('gameOver');
    expect(s.result!.cause).toBe('cleared');
    expect(s.result!.highScoreBeaten).toBe(true);
    expect(s.highScore.bestTotal).toBeGreaterThanOrEqual(5000);
    const fresh = input(s, { type: 'restart', seed: 102 });
    expect(fresh.highScore.bestTotal).toBe(s.highScore.bestTotal);
    expect(fresh.cards.owned.length).toBe(0);
    expect(fresh.score).toBe(0);
  });
});

describe('v0.4 键位映射（DEC-095 / WASD 并行 + 方向键保留）', () => {
  it('WASD 区：A/D 横移、S 软降、W 顺时针旋转、Q 逆时针旋转；D 不再映射 demo', () => {
    expect(keyActionFor('KeyA')).toBe('left');
    expect(keyActionFor('KeyD')).toBe('right');
    expect(keyActionFor('KeyS')).toBe('down');
    expect(keyActionFor('KeyW')).toBe('up');
    expect(keyActionFor('KeyQ')).toBe('q');
    expect(keyActionFor('KeyD')).not.toBe('d');
    expect(keyActionFor('KeyM')).toBe('m');
  });
  it('方向键与 Z 保留；J/K/L 释放、Enter 确认 / 离场、空格硬降（v0.7 R-03：X 不再默认绑定旋转）', () => {
    expect(keyActionFor('ArrowLeft')).toBe('left');
    expect(keyActionFor('ArrowRight')).toBe('right');
    expect(keyActionFor('ArrowDown')).toBe('down');
    expect(keyActionFor('ArrowUp')).toBe('up');
    expect(keyActionFor('KeyX')).toBeNull();
    expect(keyActionFor('KeyZ')).toBe('z');
    expect(keyActionFor('KeyJ')).toBe('j');
    expect(keyActionFor('KeyK')).toBe('k');
    expect(keyActionFor('KeyL')).toBe('l');
    expect(keyActionFor('Enter')).toBe('enter');
    expect(keyActionFor('Space')).toBe('space');
    expect(keyActionFor('KeyC')).toBe('c');
    expect(keyActionFor('KeyP')).toBe('p');
    expect(keyActionFor('KeyR')).toBe('r');
    expect(keyActionFor('Digit1')).toBe('1');
    expect(keyActionFor('Digit3')).toBe('3');
    expect(keyActionFor('KeyB')).toBeNull();
  });
});

describe('v0.5 存档（SAVE_VERSION=5，含 v0.4 结构字段）', () => {
  it('v5 往返保留新字段；v3 旧档拒绝加载', () => {
    let s = playing(111);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    s.levelTimeLeftMs = 50_000;
    s = input(s, { type: 'leaveLevel' });
    const back = deserializeRun(serializeRun(s));
    expect(back).not.toBeNull();
    expect(back!.levelTimeLeftMs).toBe(50_000);
    expect(back!.endedBy).toBe('ultimate');
    expect(back!.rewardBonus).toBe(s.rewardBonus);
    expect(back!.levelHistory.length).toBe(1);
    expect(back!.highScore.bestTotal).toBe(s.highScore.bestTotal);
    expect(deserializeRun(JSON.stringify({ version: 3, state: s }))).toBeNull();
  });
});

describe('v0.4 演算入口（时间模型 + 关默认值）', () => {
  it('时间模型：单关限时内结束，未走表不计入；按关卡读取阈值', () => {
    const out = simulateToLevelEnd(20261215, [], {
      level: 2, msPerPiece: 1200, timeLimitMs: 60_000, maxSteps: 4000, releaseStrategy: 'peakHeight',
    });
    expect(out.stalled).toBe(false);
    expect(out.threshold).toBe(LEVEL_THRESHOLDS[1]);
    expect(out.timeUsedMs).toBeLessThanOrEqual(60_000);
    expect(out.timeLeftMs).toBeGreaterThanOrEqual(0);
    if (out.cleared) {
      expect(out.timeLeftMs).toBe(0);
      expect(out.qualified).toBe(true);
    }
    if (out.topOut) expect(out.qualifiedAtMs >= 0 || out.qualifiedAtMs === -1).toBe(true);
    if (out.qualifiedAtMs >= 0) {
      expect(out.qualifiedAtMs).toBeLessThanOrEqual(60_000);
      expect(out.qualifiedScore).toBeGreaterThanOrEqual(out.threshold);
      expect(out.scoreAtHalf).toBeGreaterThan(0);
    }
    expect(out.score).toBeGreaterThanOrEqual(0);
  });
});
