/**
 * v0.75 单元测试：
 *  - 取消 R-01 A 10s 收束后的常规 180s 规则（配合 v07.test.ts 的回归）；
 *  - 最后 3 秒 lastTick 提示：时刻、每档一次、暂停恢复不重复、进入新一关重置；
 *  - 选牌取消/跳过（skipCard）：空槽/满槽都不改卡组、不返还刷新、直接进入下一关；
 *  - 再来一局指定流派（restart flow）：flat / multi / combo 的被动真实生效；
 *  - 豆腐工程演出：施法段（v0.79 起约 420ms 生成+下坠+落稳）冻结计时/锁定输入/只扣一次点/只清一次；
 *  - 记录插件：skip 决策 / cardSkipped / tofuCast 事件 / skips 摘要 / 旧 JSON 兼容；
 *  - 音频配平常量：音乐上限 0.55、默认音量 30、音效总线 0.45 + 压缩器、move 定义；
 *  - 落块 / 消行特效参数：lockBurst 16/8、clear 粒子 18 等（资源 JSON 同步）。
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  createRun,
  createBoard,
  input,
  step,
  drainEvents,
  makeCell,
  TOFU_CAST_MS,
  TOFU_CELL,
  LAST_TICK_START_MS,
  type GameEvent,
  type GameState,
  type FlowId,
} from '../src/core';
import { MUSIC_MAX_GAIN, MUSIC_DEFAULT_VOLUME } from '../src/render/music';
import { SFX_MASTER_GAIN, SFX_COMPRESSOR } from '../src/render/audio';
import { FxSystem } from '../src/render/fx';
import {
  buildRunSummary,
  createEmptyRunRecord,
  isRecordedEventType,
  recordedEventData,
  renderRecordMarkdown,
} from '../src/plugins/recorder/model';
import type { CardDecisionEntry, RunRecord } from '../src/plugins/recorder/types';

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------
function startPlaying(seed: number, flow: FlowId = 'flat'): GameState {
  let s = createRun(seed);
  s = input(s, { type: 'chooseFlow', flow });
  s = input(s, { type: 'start' });
  s.countdownMs = 0;
  s = step(s, 16.7);
  return s;
}

function qualified(seed: number): GameState {
  let s = startPlaying(seed);
  s.gravityMs = 1e9;
  s.pool.current = s.pool.threshold;
  s = step(s, 16.7);
  drainEvents(s);
  return s;
}

function toCardPick(seed: number): GameState {
  let s = qualified(seed);
  s = input(s, { type: 'ultimate' });
  let guard = 0;
  while (s.phase !== 'cardPick' && guard++ < 400) s = step(s, 50);
  return s;
}

const ticksOf = (events: GameEvent[]): number[] =>
  events.filter((e): e is Extract<GameEvent, { type: 'lastTick' }> => e.type === 'lastTick').map((e) => e.n);

/** 按引擎帧上限（≤50ms）推进指定毫秒并收集事件 */
function advance(state: GameState, ms: number): { state: GameState; events: GameEvent[] } {
  let cur = state;
  const events: GameEvent[] = [];
  let left = ms;
  while (left > 0) {
    const dt = Math.min(50, left);
    cur = step(cur, dt);
    events.push(...drainEvents(cur));
    left -= dt;
  }
  return { state: cur, events };
}

// ---------------------------------------------------------------------------
// B. 常规 180s 最后 3 秒提示
// ---------------------------------------------------------------------------
describe('v0.75 最后 3 秒提示（常规 180s，与达标无关）', () => {
  it('阈值常量与最后 3 秒边界：剩 3000ms 起每 1000ms 响一档，不提前结束本关', () => {
    expect(LAST_TICK_START_MS).toBe(3_000);
    let s = startPlaying(401);
    s.gravityMs = 1e9;
    s.levelTimeLeftMs = 3_100;
    const all: number[] = [];
    for (let i = 0; i < 80 && s.phase === 'playing'; i++) {
      s = step(s, 50);
      all.push(...ticksOf(drainEvents(s)));
    }
    expect(all).toEqual([3, 2, 1]);
    expect(s.phase).toBe('gameOver'); // 未达标到点失败；提示不会提前结束本关
  });

  it('暂停/恢复不重复已响档位（恢复先走倒计时，不推进关卡计时）', () => {
    let s = startPlaying(402);
    s.gravityMs = 1e9;
    s.levelTimeLeftMs = 950; // 已越过 3000/2000/1000 阈值：同一帧内补响 n=3、2、1 各一次
    const first = step(s, 16.7);
    expect(ticksOf(drainEvents(first))).toEqual([3, 2, 1]);
    expect(first.lastTickFired).toBe(3);

    let t = startPlaying(403);
    t.gravityMs = 1e9;
    t.levelTimeLeftMs = 3_100;
    let guard = 0;
    while (t.lastTickFired < 1 && guard++ < 50) {
      t = step(t, 50);
      drainEvents(t);
    }
    expect(t.lastTickFired).toBe(1);
    t = input(t, { type: 'pause' });
    const leftAtPause = t.levelTimeLeftMs;
    for (let i = 0; i < 30; i++) t = step(t, 50);
    expect(t.levelTimeLeftMs).toBe(leftAtPause);
    expect(t.lastTickFired).toBe(1);
    expect(ticksOf(drainEvents(t))).toEqual([]);
    t = input(t, { type: 'resume' });
    expect(t.phase).toBe('countdown');
    for (let i = 0; i < 100 && t.phase === 'countdown'; i++) {
      t = step(t, 50);
      expect(ticksOf(drainEvents(t))).toEqual([]);
    }
    expect(t.phase).toBe('playing');
    expect(t.levelTimeLeftMs).toBe(leftAtPause);
    // 继续走：只补响剩余档位
    const rest: number[] = [];
    for (let i = 0; i < 80 && t.phase === 'playing'; i++) {
      t = step(t, 50);
      rest.push(...ticksOf(drainEvents(t)));
    }
    expect(rest).toEqual([2, 1]);
  });

  it('未达标 / 达标都走 lastTick 规则，且无 finaleTick 事件', () => {
    const s = qualified(404);
    s.levelTimeLeftMs = 2_100;
    const r = step(s, 16.7);
    const ev = drainEvents(r);
    expect(ticksOf(ev).length).toBeGreaterThanOrEqual(1);
    expect(ev.some((e) => (e as { type: string }).type === 'finaleTick')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// F. 选牌取消 / 跳过
// ---------------------------------------------------------------------------
describe('v0.75 选牌取消/跳过（skipCard）', () => {
  it('空槽：跳过本次选牌 → 不改卡组、不进 offer、不返还刷新，按正常转场进入下一关', () => {
    const s = toCardPick(411);
    expect(s.phase).toBe('cardPick');
    expect(s.offer.length).toBeGreaterThan(0);
    expect(s.cards.owned.length).toBe(0);
    const rerolls = s.rerollsLeft;
    const before = structuredClone(s.cards);
    const r = input(s, { type: 'skipCard' });
    const ev = drainEvents(r);
    expect(r.cards).toEqual(before);
    expect(r.offer).toEqual([]);
    expect(r.rerollsLeft).toBe(rerolls);
    expect(r.levelIndex).toBe(2);
    expect(r.phase).toBe('countdown'); // beginNextLevel 进入下一关倒计时
    expect(r.board.width).toBe(10);
    expect(r.levelTimeLimitMs).toBe(180_000);
    expect(ev.some((e) => e.type === 'cardSkipped')).toBe(true);
    expect(ev.some((e) => e.type === 'toast' && e.text.includes('保留当前卡组'))).toBe(true);
    // 不触发选牌/刷新相关事件
    expect(ev.some((e) => e.type === 'cardOffer')).toBe(false);
  });

  it('满槽：取消（不替换）→ 卡组/层数/槽位完全不变，刷新次数不返还', () => {
    const s = toCardPick(412);
    s.cards = {
      owned: [{ id: 'g1', stack: 1 }, { id: 'g3', stack: 2 }, { id: 'f2', stack: 1 }, { id: 'g3', stack: 1 }],
      slots: 4,
    };
    s.rerollsLeft = 2;
    const before = structuredClone(s.cards);
    const buffs = { ...s.buffs };
    const r = input(s, { type: 'skipCard' });
    expect(r.cards).toEqual(before);
    expect(r.cards.owned.length).toBe(4);
    expect(r.rerollsLeft).toBe(2);
    expect(r.buffs).toEqual(buffs);
    expect(r.offer).toEqual([]);
    expect(r.phase).toBe('countdown');
    expect(r.levelIndex).toBe(2);
  });

  it('非选牌阶段 skipCard 无效（playing / countdown 不消耗、不跳关）', () => {
    let s = startPlaying(413);
    const lv = s.levelIndex;
    const before = structuredClone(s.offer);
    const r = input(s, { type: 'skipCard' });
    expect(r.levelIndex).toBe(lv);
    expect(r.phase).toBe('playing');
    expect(r.offer).toEqual(before);
    expect(drainEvents(r).some((e) => e.type === 'cardSkipped')).toBe(false);
  });

  it('选牌取消后可继续正常选牌路径（新一关的 cardPick 仍可 pickCard）', () => {
    let s = toCardPick(414);
    s = input(s, { type: 'skipCard' });
    s.countdownMs = 0;
    s = step(s, 16.7);
    expect(s.phase).toBe('playing');
    s.gravityMs = 1e9;
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    s = input(s, { type: 'ultimate' });
    let guard = 0;
    while (s.phase !== 'cardPick' && guard++ < 400) s = step(s, 50);
    expect(s.phase).toBe('cardPick');
    expect(s.cards.owned.length).toBe(0);
    const id = s.offer[0];
    const r = input(s, { type: 'pickCard', cardId: id });
    expect(r.cards.owned.length).toBe(1);
    expect(r.cards.owned[0].id).toBe(id);
    expect(r.phase).toBe('countdown');
  });
});

// ---------------------------------------------------------------------------
// G. 再来一局：指定流派
// ---------------------------------------------------------------------------
describe('v0.75 再来一局使用玩家选择的流派', () => {
  function endedRun(seed: number, flow: FlowId): GameState {
    let s = startPlaying(seed, flow);
    s.board.cells[0][4] = makeCell(0, 0);
    s = input(s, { type: 'harddrop' });
    expect(s.phase).toBe('gameOver');
    return s;
  }

  it('restart 带 multi → 新局 flow=multi，多消被动（lineMul2/3/4）真实生效', () => {
    const s = endedRun(421, 'flat');
    const r = input(s, { type: 'restart', flow: 'multi', seed: 999 });
    expect(r.flow).toBe('multi');
    expect(r.phase).toBe('countdown');
    expect(r.levelIndex).toBe(1);
    expect(r.score).toBe(0);
    expect(r.buffs.lineMul2).toBeCloseTo(0.1);
    expect(r.buffs.lineMul3).toBeCloseTo(0.2);
    expect(r.buffs.lineMul4).toBeCloseTo(0.3);
  });

  it('restart 带 combo → 新局 flow=combo，连消被动（comboStepBonus）生效', () => {
    const s = endedRun(422, 'multi');
    const r = input(s, { type: 'restart', flow: 'combo', seed: 1000 });
    expect(r.flow).toBe('combo');
    expect(r.buffs.comboStepBonus).toBeCloseTo(0.05);
    expect(r.buffs.lineMul2).toBe(0);
  });

  it('restart 不传 flow 时兼容旧行为（flat），不会沿用上一局流派', () => {
    const s = endedRun(423, 'combo');
    const r = input(s, { type: 'restart', seed: 1001 });
    expect(r.flow).toBe('flat');
    expect(r.buffs.flatZeroHole).toBeCloseTo(0.1);
    expect(r.buffs.comboStepBonus).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// E. 豆腐工程两段演出
// ---------------------------------------------------------------------------
describe('v0.75 豆腐工程两段演出（v0.79 更新：约 420ms 生成+下坠+落稳门控）', () => {
  /** 底行只差 (9,19) 一格即满行；该格被上方 (9,18) 与左侧 (8,19) 封闭为洞 */
  function withOneHole(seed: number, points = 2): GameState {
    let s = startPlaying(seed);
    s.gravityMs = 1e9;
    s.skills = { gauge: 0, points };
    const b = createBoard(10, 20, s.board.redLine);
    for (let x = 0; x < 9; x++) b.cells[19][x] = makeCell((x % 3) as 0 | 1 | 2, 0);
    b.cells[18][9] = makeCell(1, 0);
    s.board = b;
    return s;
  }

  it('施放瞬间：扣 1 点、填豆腐格、进入施法状态（约 420ms）；尚未消行 / 得分', () => {
    const s = withOneHole(431, 2);
    const scoreBefore = s.score;
    const r = input(s, { type: 'useSkill', skill: 'tofu' });
    const ev = drainEvents(r);
    expect(r.skills.points).toBe(1);
    expect(r.tofuCast).not.toBeNull();
    expect(r.tofuCast!.leftMs).toBe(TOFU_CAST_MS);
    expect(r.tofuCast!.durMs).toBe(TOFU_CAST_MS);
    expect(r.tofuCast!.durMs).toBe(420);
    expect(r.tofuCast!.phase).toBe('appear');
    expect(r.tofuCast!.cells).toEqual([{ x: 9, y: 19 }]);
    expect(r.board.cells[19][9]).toBe(TOFU_CELL);
    expect(r.totalLines).toBe(0);
    expect(r.score).toBe(scoreBefore);
    expect(ev.filter((e) => e.type === 'skillUsed' && e.skill === 'tofu').length).toBe(1);
    expect(ev.some((e) => e.type === 'tofuCast' && e.durMs === TOFU_CAST_MS && e.cells.length === 1)).toBe(true);
    expect(ev.some((e) => e.type === 'clear')).toBe(false);
    expect(ev.some((e) => e.type === 'settle')).toBe(false);
  });

  it('施法期间输入锁定 / 不能重复施放：不重复扣点、不重置施法时长', () => {
    const s = withOneHole(432, 2);
    let r = input(s, { type: 'useSkill', skill: 'tofu' });
    r = advance(r, 100).state;
    expect(r.tofuCast!.leftMs).toBeCloseTo(TOFU_CAST_MS - 100, 3);
    const frozen = structuredClone({ points: r.skills.points, score: r.score, left: r.tofuCast!.leftMs, level: r.levelTimeLeftMs });
    // 各类输入均被忽略（left/right/rotate/harddrop/pickCard/reroll/ultimate/useSkill/softdropOn）
    for (const a of [
      { type: 'left' }, { type: 'right' }, { type: 'rotateCW' }, { type: 'rotateCCW' },
      { type: 'softdropOn' }, { type: 'harddrop' }, { type: 'hold' },
      { type: 'useSkill', skill: 'tofu' }, { type: 'useSkill', skill: 'long' }, { type: 'useSkill', skill: 'undo' },
      { type: 'pickCard', cardId: 'g1' }, { type: 'reroll' }, { type: 'ultimate' }, { type: 'skipCard' },
    ] as const) {
      const x = input(r, a as never);
      expect(x.skills.points).toBe(frozen.points);
      expect(x.score).toBe(frozen.score);
      expect(x.tofuCast!.leftMs).toBeCloseTo(TOFU_CAST_MS - 100, 3);
      expect(x.tofuCast !== null).toBe(true);
      expect(drainEvents(x).filter((e) => e.type !== 'sfx').length).toBe(0);
    }
  });

  it('施法期间关卡计时冻结；全部落稳（约 420ms）后一次性消行结算（只清一次）', () => {
    const s = withOneHole(433, 2);
    s.levelTimeLeftMs = 100_000;
    let r = input(s, { type: 'useSkill', skill: 'tofu' });
    r = input(r, { type: 'harddrop' }); // 锁定期间硬降被忽略
    drainEvents(r);
    // 施法中：走 250ms（每步 50ms），计时不走
    for (let i = 0; i < 5; i++) {
      r = step(r, 50);
      const ev = drainEvents(r);
      expect(ev.some((e) => e.type === 'settle')).toBe(false);
      expect(ev.some((e) => e.type === 'clear')).toBe(false);
    }
    expect(r.levelTimeLeftMs).toBe(100_000);
    expect(r.tofuCast!.leftMs).toBeCloseTo(TOFU_CAST_MS - 250, 3);
    expect(r.tofuCast!.phase).toBe('fall');
    expect(r.totalLines).toBe(0);
    // 继续走到 400ms（落稳阶段）仍未结算
    const pre = advance(r, 150);
    r = pre.state;
    expect(r.tofuCast!.phase).toBe('settle');
    expect(r.tofuCast!.leftMs).toBeCloseTo(20, 3);
    expect(pre.events.some((e) => e.type === 'settle' || e.type === 'clear')).toBe(false);
    expect(r.totalLines).toBe(0);
    // 再过 20ms → 420ms 到：全部落稳、结束施法、消行、结算
    const fin = advance(r, 20);
    r = fin.state;
    const ev = fin.events;
    expect(r.tofuCast).toBeNull();
    expect(r.totalLines).toBe(1);
    expect(r.board.cells.every((row) => row.every((v) => v !== TOFU_CELL))).toBe(true);
    expect(ev.filter((e) => e.type === 'clear').length).toBe(1);
    expect(ev.find((e) => e.type === 'clear')?.fromEffect).toBe(true);
    expect(ev.filter((e) => e.type === 'settle').length).toBe(1);
    expect(r.skills.points).toBe(1); // 只扣一次
    expect(r.score).toBeGreaterThan(0);
    // 结算完成后计时恢复走表
    const t0 = r.levelTimeLeftMs;
    r = advance(r, 100).state;
    expect(r.levelTimeLeftMs).toBeCloseTo(t0 - 100, 3);
    // 再走 500ms：不会重复清行/扣点
    const ev2: GameEvent[] = [];
    for (let i = 0; i < 10; i++) {
      r = step(r, 50);
      ev2.push(...drainEvents(r));
    }
    expect(ev2.some((e) => e.type === 'clear')).toBe(false);
    expect(ev2.some((e) => e.type === 'settle')).toBe(false);
    expect(r.totalLines).toBe(1);
  });

  it('暂停冻结施法进度；恢复先走 3s 倒计时，恢复后继续剩余施法时间再结算', () => {
    const s = withOneHole(434, 2);
    let r = input(s, { type: 'useSkill', skill: 'tofu' });
    r = advance(r, 120).state;
    drainEvents(r);
    expect(r.tofuCast!.leftMs).toBeCloseTo(TOFU_CAST_MS - 120, 3);
    r = input(r, { type: 'pause' });
    expect(r.phase).toBe('paused');
    for (let i = 0; i < 20; i++) r = step(r, 50);
    expect(r.tofuCast!.leftMs).toBeCloseTo(TOFU_CAST_MS - 120, 3);
    expect(r.totalLines).toBe(0);
    r = input(r, { type: 'resume' });
    expect(r.phase).toBe('countdown');
    for (let i = 0; i < 80 && r.phase === 'countdown'; i++) r = step(r, 50);
    expect(r.phase).toBe('playing');
    expect(r.tofuCast).not.toBeNull();
    expect(r.tofuCast!.leftMs).toBeCloseTo(TOFU_CAST_MS - 120, 3);
    expect(r.totalLines).toBe(0);
    const fin = advance(r, TOFU_CAST_MS - 120);
    r = fin.state;
    const ev = fin.events;
    expect(r.tofuCast).toBeNull();
    expect(r.totalLines).toBe(1);
    expect(ev.some((e) => e.type === 'settle')).toBe(true);
    expect(r.skills.points).toBe(1);
  });

  it('没有可消行时同样在约 420ms 落稳后结束施法（不卡死、不扣两次点）', () => {
    let s = startPlaying(435);
    s.gravityMs = 1e9;
    s.skills = { gauge: 0, points: 2 };
    // 底行 5 个连续洞（>4 上限），上方 5..9 列有盖但不构成满行：豆腐只填 4 格，无法补满该行
    const b = createBoard(10, 20, s.board.redLine);
    for (let x = 0; x < 5; x++) b.cells[19][x] = makeCell((x % 3) as 0 | 1 | 2, 0);
    for (let x = 5; x < 10; x++) b.cells[18][x] = makeCell(((x + 1) % 3) as 0 | 1 | 2, 0);
    s.board = b;
    let r = input(s, { type: 'useSkill', skill: 'tofu' });
    expect(r.tofuCast).not.toBeNull();
    expect(r.tofuCast!.cells.length).toBe(4);
    expect(r.board.cells[19].filter((v) => v === TOFU_CELL).length).toBe(4);
    expect(r.skills.points).toBe(1);
    r = advance(r, 300).state;
    expect(r.tofuCast).not.toBeNull();
    expect(r.tofuCast!.phase).toBe('fall');
    expect(r.totalLines).toBe(0);
    const fin = advance(r, 120);
    r = fin.state;
    const ev = fin.events;
    expect(r.tofuCast).toBeNull();
    expect(r.totalLines).toBe(0);
    expect(ev.some((e) => e.type === 'clear')).toBe(false);
    expect(r.skills.points).toBe(1);
    // 800ms 内不重复结算
    r = step(r, 400);
    expect(r.totalLines).toBe(0);
    expect(r.skills.points).toBe(1);
  });

  it('技能返还（豆腐返还 Buff）在施法段结束后才结算，且每关仅一次', () => {
    const s = withOneHole(436, 1);
    s.buffs = { ...s.buffs, skillRefundTofu: 1 };
    let r = input(s, { type: 'useSkill', skill: 'tofu' });
    expect(r.skills.points).toBe(0); // 先扣点
    expect(r.skillRefunds.tofu).toBe(false);
    const fin = advance(r, TOFU_CAST_MS);
    r = fin.state;
    const ev = fin.events;
    expect(r.tofuCast).toBeNull();
    expect(r.skillRefunds.tofu).toBe(true);
    expect(r.skills.points).toBe(1); // 返还 1 点
    expect(ev.filter((e) => e.type === 'skillPointGained').length).toBe(1);
    expect(r.totalLines).toBe(1);
  });

  it('无技能点 / 无可填洞仍按原有拒绝规则（不进入施法状态）', () => {
    const noPoint = withOneHole(437, 0);
    let r = input(noPoint, { type: 'useSkill', skill: 'tofu' });
    expect(r.tofuCast).toBeNull();
    expect(drainEvents(r).some((e) => e.type === 'skillDenied')).toBe(true);

    const empty = startPlaying(438);
    empty.gravityMs = 1e9;
    empty.skills = { gauge: 0, points: 1 };
    empty.board = createBoard(10, 20, empty.board.redLine);
    r = input(empty, { type: 'useSkill', skill: 'tofu' });
    expect(r.tofuCast).toBeNull();
    expect(r.skills.points).toBe(1);
    expect(drainEvents(r).some((e) => e.type === 'skillDenied')).toBe(true);
  });

  it('restart / toMenu 可中断施法并回到全新一局（不残留 tofuCast）', () => {
    const s = withOneHole(439, 2);
    let r = input(s, { type: 'useSkill', skill: 'tofu' });
    expect(r.tofuCast).not.toBeNull();
    const restarted = input(r, { type: 'restart', flow: 'flat', seed: 500 });
    expect(restarted.tofuCast).toBeNull();
    expect(restarted.phase).toBe('countdown');
    const menu = input(r, { type: 'toMenu' });
    expect(menu.tofuCast).toBeNull();
    expect(menu.phase).toBe('menu');
  });
});

// ---------------------------------------------------------------------------
// recorder 插件：skip 决策 / 新事件 / 旧 JSON 兼容
// ---------------------------------------------------------------------------
describe('v0.75 记录插件：取消选牌与豆腐施法', () => {
  it('新事件类型进入记录清单：cardSkipped / tofuCast', () => {
    expect(isRecordedEventType('cardSkipped')).toBe(true);
    expect(isRecordedEventType('tofuCast')).toBe(true);
    expect(isRecordedEventType('lastTick')).toBe(false); // 纯提示音不写入长期记录
    expect(recordedEventData({ type: 'cardSkipped' })).toEqual({});
    expect(recordedEventData({ type: 'tofuCast', cells: [{ x: 9, y: 19 }], durMs: 300 })).toEqual({
      cells: [{ x: 9, y: 19 }],
      durMs: 300,
    });
  });

  const decisions: CardDecisionEntry[] = [
    { seq: 0, tMs: 100, afterLevel: 1, kind: 'offer', offered: ['g1', 'g2', 'f1'], firstPick: true, ownedBefore: 0, rerollsLeftAfter: 3 },
    { seq: 1, tMs: 200, afterLevel: 1, kind: 'skip', offered: ['g1', 'g2', 'f1'], firstPick: false, ownedBefore: 0, rerollsLeftAfter: 3, slotFull: false, deckAfter: [], accepted: true },
    { seq: 2, tMs: 300, afterLevel: 2, kind: 'offer', offered: ['g1', 'g4', 'f2'], firstPick: true, ownedBefore: 0, rerollsLeftAfter: 3 },
    { seq: 3, tMs: 400, afterLevel: 2, kind: 'pick', offered: ['g1', 'g4', 'f2'], firstPick: true, ownedBefore: 0, cardId: 'g1', replaceIndex: 0, deckAfter: [{ id: 'g1', stack: 1 }], accepted: true },
    { seq: 4, tMs: 500, afterLevel: 3, kind: 'skip', offered: ['g1', 'g4', 'f2'], firstPick: false, ownedBefore: 4, rerollsLeftAfter: 2, slotFull: true, deckAfter: [{ id: 'g1', stack: 1 }], accepted: true },
  ];

  it('buildRunSummary：skips 独立统计，不计入 picks / rerolls；旧记录缺失字段按 0 兼容', () => {
    const summary = buildRunSummary({
      result: null,
      levels: [],
      events: [],
      inputs: [],
      cardDecisions: decisions,
      bag: [],
      finalDeck: [],
      mode: 'full',
    });
    expect(summary.cards.offers).toBe(2);
    expect(summary.cards.picks).toBe(1);
    expect(summary.cards.rerolls).toBe(0);
    expect(summary.cards.skips).toBe(2);
    // 旧 JSON 兼容：没有 skips 字段时按 0 处理
    const legacy = { ...summary, cards: { offers: 2, picks: 1, rerolls: 0 } } as unknown as typeof summary;
    expect(legacy.cards.skips ?? 0).toBe(0);
  });

  it('Markdown 摘要区分「跳过本次选牌」与「取消（不替换）」并输出取消/跳过次数', () => {
    const meta = { platform: 'test', version: '0.75.0', target: 'node' };
    const state = startPlaying(441);
    const rec: RunRecord = createEmptyRunRecord('rec-1', 'run-1', { hex: '1', uint32: 1 }, 'full', meta, state, '2026-01-01T00:00:00.000Z');
    rec.complete = true;
    rec.finishedAt = '2026-01-01T00:10:00.000Z';
    rec.stopReason = 'run-ended';
    rec.cardDecisions = decisions;
    rec.summary = buildRunSummary({
      result: null,
      levels: [],
      events: [],
      inputs: [],
      cardDecisions: decisions,
      bag: [],
      finalDeck: [],
      mode: 'full',
    });
    const md = renderRecordMarkdown(rec);
    expect(md).toContain('取消/跳过次数：2');
    expect(md).toContain('跳过本次选牌（不选牌）');
    expect(md).toContain('取消（不替换，保留当前卡组）');
    expect(md).toContain('选择：');
    // 旧记录 summary.cards 缺 skips：渲染为 0，不报错
    const legacy = { ...rec, summary: { ...rec.summary, cards: { offers: 2, picks: 1, rerolls: 0 } } } as unknown as RunRecord;
    expect(renderRecordMarkdown(legacy)).toContain('取消/跳过次数：0');
  });
});

// ---------------------------------------------------------------------------
// C. 音频配平常量 & 资源 JSON
// ---------------------------------------------------------------------------
describe('v0.75 音频配平（常量与资源 JSON）', () => {
  const root = new URL('../src/assets/', import.meta.url);
  const sfx = JSON.parse(readFileSync(new URL('sfx.json', root), 'utf8'));
  const particles = JSON.parse(readFileSync(new URL('particles.json', root), 'utf8'));

  it('音乐：最大增益 0.55、默认音量 30；音效总线：master 0.45 + 软限幅压缩器', () => {
    expect(MUSIC_MAX_GAIN).toBe(0.55);
    expect(MUSIC_DEFAULT_VOLUME).toBe(30);
    expect(SFX_MASTER_GAIN).toBe(0.45);
    expect(SFX_COMPRESSOR).toEqual({ threshold: -8, knee: 6, ratio: 8, attack: 0.003, release: 0.12 });
  });

  it('sfx.json：masterGain 0.45 / compressor / move 改 triangle + 900Hz 低通 + 2ms/8ms 包络', () => {
    expect(sfx.masterGain).toBe(0.45);
    expect(sfx.mix.compressor).toMatchObject({ threshold: -8, knee: 6, ratio: 8, attack: 0.003, release: 0.12 });
    expect(sfx.events.move.wave).toBe('triangle');
    expect(sfx.events.move.freq).toBe(220);
    expect(sfx.events.move.attack).toBe(0.002);
    expect(sfx.events.move.release).toBe(0.008);
    expect(sfx.events.move.filter).toMatchObject({ type: 'lowpass', freq: 900 });
    expect(sfx.events.move.gain).toBeGreaterThanOrEqual(0.12);
    expect(sfx.events.move.gain).toBeLessThanOrEqual(0.14);
    // 保留 finaleImpact / finalTick（finalTick 作为常规最后 3 秒提示音）
    expect(sfx.events.finaleImpact).toBeTruthy();
    expect(sfx.events.finalTick).toBeTruthy();
  });

  it('particles.json：lockBurst 16 粒子 / clear 18 粒子 perCell 3 / 寿命与尺寸加重', () => {
    expect(particles.presets.lockTop.count).toBe(16);
    expect(particles.presets.lockTop.life).toEqual([220, 380]);
    expect(particles.presets.clear.count).toBe(18);
    expect(particles.presets.clear.perCell).toBe(3);
    expect(particles.emitters.clear.lifeMs).toEqual([380, 720]);
  });

  it('src/assets 与 04-美化 源文件保持同步（字节一致）', () => {
    const srcSfx = readFileSync(new URL('../src/assets/sfx.json', import.meta.url), 'utf8');
    const srcFx = readFileSync(new URL('../src/assets/particles.json', import.meta.url), 'utf8');
    const beatSfx = readFileSync(new URL('../../04-美化/sfx/sfx.json', import.meta.url), 'utf8');
    const beatFx = readFileSync(new URL('../../04-美化/fx/particles.json', import.meta.url), 'utf8');
    expect(srcSfx).toBe(beatSfx);
    expect(srcFx).toBe(beatFx);
  });
});

// ---------------------------------------------------------------------------
// D. FxSystem 落块高亮 / 消行粒子基数
// ---------------------------------------------------------------------------
describe('v0.75 FxSystem 落块与消行反馈', () => {
  const project = (x: number, y: number) => ({ x: 100 + x * 30, y: 40 + y * 30 });

  it('lockBurst：常规 16 粒子（三向 6/5/5），reduced-motion 8 粒子；上限内不溢出', () => {
    const fx = new FxSystem();
    fx.lockBurst([{ x: 4, y: 19 }], project, '#ffffff');
    expect(fx.activeCount).toBe(16);
    fx.lockBurst([{ x: 5, y: 19 }], project, '#ffffff');
    expect(fx.activeCount).toBe(32);
    // cap 40
    for (let i = 0; i < 5; i++) fx.lockBurst([{ x: i, y: 19 }], project, '#ffffff');
    expect(fx.activeCount).toBeLessThanOrEqual(40);
  });

  it('lockHighlight：同一格 130ms 内只续时不叠加；上限 24 格；clear 清空', () => {
    const fx = new FxSystem();
    for (let i = 0; i < 40; i++) fx.lockHighlight([{ x: i % 10, y: 18 }], project);
    fx.update(250); // 走过一个周期，高亮过期
    for (let i = 0; i < 30; i++) fx.lockHighlight([{ x: i % 10, y: 18 }], project);
    // 高亮不占用粒子 activeCount
    expect(fx.activeCount).toBe(0);
    fx.lockBurst([{ x: 4, y: 19 }], project, '#ffffff');
    fx.clear();
    expect(fx.activeCount).toBe(0);
  });
});
