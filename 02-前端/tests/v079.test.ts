/**
 * v0.79 单元测试（封装前最后一轮表现修订，规则照旧）：
 *  - 音频：仅替换 `crit`（柔和 sine + 低通 + 长包络），其余音效与总线/音乐常量不变；两份 sfx.json 字节一致；
 *  - 抖动：剩余 10s 起轻档（level 1）、≤3s 强档（level 2）、>10s / 非 playing / 暂停归 0；reduced-motion 为 0；
 *  - 豆腐工程重力下坠门控：生成 180ms → 下坠 190ms → 落稳 50ms（总 420ms），落稳前无 clear/settle/得分/返还，
 *    落稳后恰好一次；最终盘面/清行/得分与基线一致；暂停冻结、连按拒绝、restart/toMenu 清理、无行/多行；
 *  - 记录：tofuCast durMs 更新为 420，旧记录 300 仍兼容。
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
  TOFU_APPEAR_MS,
  TOFU_FALL_MS,
  TOFU_SETTLE_MS,
  TOFU_CELL,
  tofuCastPhase,
  type GameEvent,
  type GameState,
} from '../src/core';
import { MUSIC_MAX_GAIN, MUSIC_DEFAULT_VOLUME } from '../src/render/music';
import { SFX_MASTER_GAIN } from '../src/render/audio';
import { FxSystem, lastTicksShakeLevel } from '../src/render/fx';
import { isQualifiedFrameVisible } from '../src/render/renderer';
import { recordedEventData } from '../src/plugins/recorder/model';

function startPlaying(seed: number): GameState {
  let s = createRun(seed);
  s = input(s, { type: 'start' });
  s.countdownMs = 0;
  s = step(s, 16.7);
  return s;
}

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

// ---------------------------------------------------------------------------
// A. 音频：仅替换 crit
// ---------------------------------------------------------------------------
describe('v0.79 音频：crit 改为柔和 sine（其他音效与配平不变）', () => {
  const srcText = readFileSync(new URL('../src/assets/sfx.json', import.meta.url), 'utf8');
  const beatText = readFileSync(new URL('../../04-美化/sfx/sfx.json', import.meta.url), 'utf8');
  const sfx = JSON.parse(srcText);

  it('两份 sfx.json 字节一致，version 递增为 6', () => {
    expect(srcText).toBe(beatText);
    expect(sfx.version).toBe(6);
  });

  it('crit 新参数：sine / 440→659.25Hz / arp [1,1.25,1.5,2] / 0.36s / 0.30 / 20ms 起音 / 140ms 释放 / 1600Hz 低通', () => {
    const c = sfx.events.crit;
    expect(c).toEqual({
      wave: 'sine',
      freq: 440,
      to: 659.25,
      dur: 0.36,
      gain: 0.3,
      arp: [1, 1.25, 1.5, 2],
      attack: 0.02,
      release: 0.14,
      filter: { type: 'lowpass', freq: 1600, q: 0.5 },
    });
    expect(c.wave).not.toBe('square');
    expect(c.wave).not.toBe('sawtooth');
    // 最高基频 = to × max(arp) ≈ 1318.5Hz，在低通截止 1600Hz 以内，无高方波谐波
    expect(c.to * Math.max(...c.arp)).toBeLessThanOrEqual(1600);
    expect(c.freq * Math.max(...c.arp)).toBeLessThanOrEqual(1600);
  });

  it('clear / chain / chainBig / timeWarn / goalBurst / qualified / finaleImpact / finalTick / move 未被改动', () => {
    expect(sfx.events.clear).toEqual({ wave: 'triangle', freq: 520, to: 880, dur: 0.2, gain: 0.34, arp: [1, 1.25, 1.5] });
    expect(sfx.events.chain).toEqual({ wave: 'sawtooth', freq: 440, to: 1200, dur: 0.26, gain: 0.3, arp: [1, 1.33, 1.66, 2] });
    expect(sfx.events.chainBig).toEqual({ wave: 'sawtooth', freq: 560, to: 1560, dur: 0.34, gain: 0.34, arp: [1, 1.33, 1.66, 2, 2.5] });
    expect(sfx.events.timeWarn).toEqual({ wave: 'square', freq: 880, to: 880, dur: 0.09, gain: 0.16, arp: [1, 1.5] });
    expect(sfx.events.goalBurst).toEqual({ wave: 'triangle', freq: 523, to: 1568, dur: 0.55, gain: 0.42, arp: [1, 1.25, 1.5, 2, 2.5] });
    expect(sfx.events.qualified).toEqual({ wave: 'triangle', freq: 659, to: 1318, dur: 0.42, gain: 0.38, arp: [1, 1.25, 1.5, 2] });
    expect(sfx.events.finaleImpact).toEqual({ wave: 'sine', freq: 118, to: 42, dur: 0.3, gain: 0.52, arp: [1, 1.5] });
    expect(sfx.events.finalTick).toEqual({ wave: 'triangle', freq: 660, to: 660, dur: 0.11, gain: 0.26, arp: [1] });
    expect(sfx.events.move).toEqual({ wave: 'triangle', freq: 220, to: 190, dur: 0.035, gain: 0.13, attack: 0.002, release: 0.008, filter: { type: 'lowpass', freq: 900, q: 0.7 } });
    // 不新增「技能点音效」等 id
    expect(Object.keys(sfx.events).length).toBe(39);
    expect(sfx.events.skillPointGained).toBeUndefined();
    // 总线 / 音乐配平不变
    expect(SFX_MASTER_GAIN).toBe(0.45);
    expect(sfx.masterGain).toBe(0.45);
    expect(MUSIC_MAX_GAIN).toBe(0.55);
    expect(MUSIC_DEFAULT_VOLUME).toBe(30);
  });
});

// ---------------------------------------------------------------------------
// C. 抖动阈值：10s 启动、3s 加强
// ---------------------------------------------------------------------------
describe('v0.79 抖动阈值（仅 playing；10s 轻档 / 3s 强档）', () => {
  it('lastTicksShakeLevel：>10s 为 0，10s–3s 为 1，≤3s 为 2；非 playing / 0 归 0', () => {
    expect(lastTicksShakeLevel(true, 180_000)).toBe(0);
    expect(lastTicksShakeLevel(true, 10_001)).toBe(0);
    expect(lastTicksShakeLevel(true, 10_000)).toBe(1);
    expect(lastTicksShakeLevel(true, 6_500)).toBe(1);
    expect(lastTicksShakeLevel(true, 3_001)).toBe(1);
    expect(lastTicksShakeLevel(true, 3_000)).toBe(2);
    expect(lastTicksShakeLevel(true, 1)).toBe(2);
    expect(lastTicksShakeLevel(true, 0)).toBe(0);
    // 暂停 / 选牌 / 结算等非 playing 一律归 0（恢复后按剩余时间继续，不累积）
    expect(lastTicksShakeLevel(false, 2_500)).toBe(0);
    expect(lastTicksShakeLevel(false, 9_000)).toBe(0);
  });

  it('FxSystem：level 1 轻档（≤1.5px）与 level 2 强档（≤3.1px）分档；level 0 归零；shakeState 可读', () => {
    const fx = new FxSystem();
    fx.setLastTicksShake(1);
    fx.update(200);
    const light = fx.boardJitter;
    expect(Math.abs(light.x)).toBeLessThanOrEqual(1.5 + 1e-9);
    expect(Math.abs(light.x)).toBeGreaterThan(0.5);
    expect(fx.shakeState.level).toBe(1);
    fx.setLastTicksShake(2);
    fx.update(200);
    const strong = fx.boardJitter;
    expect(Math.abs(strong.x)).toBeLessThanOrEqual(3.1 + 1e-9);
    expect(Math.abs(strong.x)).toBeGreaterThan(Math.abs(light.x));
    fx.setLastTicksShake(0);
    expect(fx.boardJitter).toEqual({ x: 0, y: 0 });
  });

  it('reduced-motion：两档抖动都为 0（逻辑门控不受影响）', () => {
    const g = globalThis as Record<string, unknown>;
    const had = 'window' in g;
    const prev = g.window;
    g.window = { matchMedia: () => ({ matches: true, addEventListener: () => {} }) };
    try {
      const fx = new FxSystem();
      for (const level of [1, 2] as const) {
        fx.setLastTicksShake(level);
        fx.update(200);
        expect(fx.boardJitter).toEqual({ x: 0, y: 0 });
        expect(fx.shakeState.reducedMotion).toBe(true);
        expect(fx.shakeState.level).toBe(level);
      }
    } finally {
      if (had) g.window = prev;
      else delete g.window;
    }
  });
});

// ---------------------------------------------------------------------------
// D. 豆腐工程：生成 → 重力下坠 → 落稳 门控
// ---------------------------------------------------------------------------
describe('v0.79 豆腐工程：生成 → 重力下坠 → 落稳（总约 420ms 后才消除）', () => {
  it('常量：180 + 190 + 50 = 420ms；tofuCastPhase 阶段边界正确', () => {
    expect(TOFU_APPEAR_MS).toBe(180);
    expect(TOFU_FALL_MS).toBe(190);
    expect(TOFU_SETTLE_MS).toBe(50);
    expect(TOFU_CAST_MS).toBe(420);
    expect(TOFU_CAST_MS).toBeGreaterThanOrEqual(180 + 180 + 50);
    expect(tofuCastPhase(0)).toBe('appear');
    expect(tofuCastPhase(179)).toBe('appear');
    expect(tofuCastPhase(180)).toBe('fall');
    expect(tofuCastPhase(369)).toBe('fall');
    expect(tofuCastPhase(370)).toBe('settle');
    expect(tofuCastPhase(419)).toBe('settle');
  });

  it('阶段推进：施放即 appear → 180ms fall → 370ms settle → 420ms 才结束并结算（落稳前 0 事件）', () => {
    let s = withOneHole(801, 2);
    s.levelTimeLeftMs = 100_000;
    s.buffs = { ...s.buffs, skillRefundTofu: 1 };
    const scoreBefore = s.score;
    let r = input(s, { type: 'useSkill', skill: 'tofu' });
    const ev0 = drainEvents(r);
    expect(r.tofuCast).toEqual({ cells: [{ x: 9, y: 19 }], leftMs: 420, durMs: 420, phase: 'appear' });
    expect(r.skills.points).toBe(1);
    expect(r.board.cells[19][9]).toBe(TOFU_CELL);
    expect(ev0.some((e) => e.type === 'tofuCast' && e.durMs === 420)).toBe(true);

    r = advance(r, 179).state;
    expect(r.tofuCast!.phase).toBe('appear');
    r = advance(r, 1).state;
    expect(r.tofuCast!.phase).toBe('fall');
    r = advance(r, 189).state;
    expect(r.tofuCast!.phase).toBe('fall');
    expect(r.tofuCast!.leftMs).toBeCloseTo(51, 3);
    r = advance(r, 1).state;
    expect(r.tofuCast!.phase).toBe('settle');
    expect(r.tofuCast!.leftMs).toBeCloseTo(50, 3);

    // 370 → 419ms（落稳中但尚未到 420）：仍无 clear / settle / 得分 / 返还；关卡计时冻结
    const late = advance(r, 49);
    r = late.state;
    expect(r.tofuCast!.phase).toBe('settle');
    expect(r.tofuCast!.leftMs).toBeCloseTo(1, 3);
    expect(late.events.some((e) => e.type === 'clear' || e.type === 'settle')).toBe(false);
    expect(r.totalLines).toBe(0);
    expect(r.score).toBe(scoreBefore);
    expect(r.skillRefunds.tofu).toBe(false);
    expect(r.levelTimeLeftMs).toBe(100_000);

    // 420ms 到：全部落稳 → 结束施法、消行一次、得分、返还一次
    const fin = advance(r, 1);
    r = fin.state;
    expect(r.tofuCast).toBeNull();
    expect(r.totalLines).toBe(1);
    expect(r.board.cells.every((row) => row.every((v) => v !== TOFU_CELL))).toBe(true);
    expect(fin.events.filter((e) => e.type === 'clear').length).toBe(1);
    expect(fin.events.filter((e) => e.type === 'settle').length).toBe(1);
    expect(fin.events.filter((e) => e.type === 'skillPointGained').length).toBe(1);
    expect(r.skills.points).toBe(2); // 2 → 扣 1 → 返还 1 = 2
    expect(r.skillRefunds.tofu).toBe(true);
    expect(r.score).toBeGreaterThan(scoreBefore);
  });

  it('下坠阶段中途（300ms，旧版时点）不结算：无 clear/得分/返还', () => {
    let s = withOneHole(802, 2);
    s.buffs = { ...s.buffs, skillRefundTofu: 1 };
    const scoreBefore = s.score;
    let r = input(s, { type: 'useSkill', skill: 'tofu' });
    drainEvents(r);
    const mid = advance(r, 300);
    r = mid.state;
    expect(r.tofuCast).not.toBeNull();
    expect(r.tofuCast!.phase).toBe('fall');
    expect(r.tofuCast!.leftMs).toBeCloseTo(120, 3);
    expect(r.totalLines).toBe(0);
    expect(r.score).toBe(scoreBefore);
    expect(r.board.cells[19][9]).toBe(TOFU_CELL); // 逻辑填格已完成（最终结果不变），仅视觉延后
    expect(mid.events.some((e) => e.type === 'clear' || e.type === 'settle' || e.type === 'skillPointGained' || e.type === 'skillUsed')).toBe(false);
    expect(r.skillRefunds.tofu).toBe(false);
  });

  it('最终盘面/清行/得分与帧率无关（20ms 步进与 50ms 步进结果完全一致）', () => {
    function run(seed: number, dt: number): GameState {
      let s = withOneHole(seed, 2);
      s = input(s, { type: 'useSkill', skill: 'tofu' });
      drainEvents(s);
      let guard = 0;
      while (s.tofuCast && guard++ < 200) s = step(s, dt);
      drainEvents(s);
      return s;
    }
    const a = run(803, 20);
    const b = run(803, 50);
    expect(a.tofuCast).toBeNull();
    expect(b.tofuCast).toBeNull();
    expect(a.totalLines).toBe(1);
    expect(b.totalLines).toBe(1);
    expect(a.score).toBe(b.score);
    expect(a.board.cells).toEqual(b.board.cells);
    expect(a.skills.points).toBe(b.skills.points);
  });

  it('多行：封闭 2 格同时落稳后才清 2 行（只触发一次 clear，2 行同消）', () => {
    let s = startPlaying(804);
    s.gravityMs = 1e9;
    s.skills = { gauge: 0, points: 2 };
    const b = createBoard(10, 20, s.board.redLine);
    for (let x = 0; x < 10; x++) {
      if (x === 4) continue;
      b.cells[19][x] = makeCell((x % 3) as 0 | 1 | 2, 0);
      b.cells[18][x] = makeCell(((x + 1) % 3) as 0 | 1 | 2, 0);
    }
    b.cells[17][4] = makeCell(2, 0);
    s.board = b;
    let r = input(s, { type: 'useSkill', skill: 'tofu' });
    expect(r.tofuCast!.cells.length).toBe(2);
    drainEvents(r);
    const mid = advance(r, 300);
    r = mid.state;
    expect(r.totalLines).toBe(0);
    expect(mid.events.some((e) => e.type === 'clear')).toBe(false);
    const fin = advance(r, 120);
    r = fin.state;
    expect(r.tofuCast).toBeNull();
    expect(r.totalLines).toBe(2);
    expect(fin.events.filter((e) => e.type === 'clear').length).toBe(1);
    const clearEv = fin.events.find((e): e is Extract<GameEvent, { type: 'clear' }> => e.type === 'clear');
    expect(clearEv?.rows).toEqual([18, 19]);
    expect(r.board.cells.every((row) => row.every((v) => v !== TOFU_CELL))).toBe(true);
    // 原 (4,17) 柱块落到最底行；其余清空
    expect(r.board.cells[19][4]).not.toBe(0);
    expect(r.board.cells.slice(0, 19).every((row) => row.every((v) => v === 0))).toBe(true);
  });

  it('无行可消：仍在下坠+落稳（420ms）后正常结束，不产生 clear 事件、技能点只扣一次', () => {
    let s = startPlaying(805);
    s.gravityMs = 1e9;
    s.skills = { gauge: 0, points: 2 };
    const b = createBoard(10, 20, s.board.redLine);
    for (let x = 0; x < 5; x++) b.cells[19][x] = makeCell((x % 3) as 0 | 1 | 2, 0);
    for (let x = 5; x < 10; x++) b.cells[18][x] = makeCell(((x + 1) % 3) as 0 | 1 | 2, 0);
    s.board = b;
    let r = input(s, { type: 'useSkill', skill: 'tofu' });
    expect(r.tofuCast).not.toBeNull();
    drainEvents(r);
    const mid = advance(r, 300);
    r = mid.state;
    expect(r.tofuCast).not.toBeNull();
    expect(r.tofuCast!.leftMs).toBeCloseTo(120, 3);
    expect(mid.events.some((e) => e.type === 'clear')).toBe(false);
    const fin = advance(r, 120);
    r = fin.state;
    expect(r.tofuCast).toBeNull();
    expect(r.totalLines).toBe(0);
    expect(fin.events.some((e) => e.type === 'clear')).toBe(false);
    expect(r.skills.points).toBe(1);
    // 落稳后豆腐格保留在盘面，不重复结算
    expect(r.board.cells.some((row) => row.includes(TOFU_CELL))).toBe(true);
    r = advance(r, 500).state;
    expect(r.totalLines).toBe(0);
    expect(r.skills.points).toBe(1);
  });

  it('连按 / 输入锁定：下坠期间重复 useSkill 不重复扣点、不重置进度、无额外事件', () => {
    let r = withOneHole(806, 2);
    r = input(r, { type: 'useSkill', skill: 'tofu' });
    drainEvents(r);
    r = advance(r, 200).state; // 进入 fall
    const snap = { points: r.skills.points, left: r.tofuCast!.leftMs, score: r.score };
    for (let i = 0; i < 8; i++) {
      const x = input(r, { type: 'useSkill', skill: 'tofu' });
      const x2 = input(x, { type: 'useSkill', skill: 'long' });
      expect(x2.skills.points).toBe(snap.points);
      expect(x2.tofuCast!.leftMs).toBeCloseTo(snap.left, 3);
      expect(x2.score).toBe(snap.score);
      expect(drainEvents(x2).filter((e) => e.type !== 'sfx').length).toBe(0);
    }
  });

  it('暂停冻结在下坠阶段；恢复后只续剩余时间（fall → settle → 420ms 结算）', () => {
    let r = withOneHole(807, 2);
    r = input(r, { type: 'useSkill', skill: 'tofu' });
    drainEvents(r);
    r = advance(r, 220).state;
    expect(r.tofuCast!.phase).toBe('fall');
    const left = r.tofuCast!.leftMs;
    r = input(r, { type: 'pause' });
    for (let i = 0; i < 20; i++) r = step(r, 50);
    expect(r.tofuCast!.leftMs).toBeCloseTo(left, 3);
    expect(r.tofuCast!.phase).toBe('fall');
    expect(r.totalLines).toBe(0);
    r = input(r, { type: 'resume' });
    expect(r.phase).toBe('countdown');
    // 恢复倒计时（3s）期间施法同样冻结
    while (r.phase === 'countdown') r = step(r, 50);
    expect(r.phase).toBe('playing');
    expect(r.tofuCast!.leftMs).toBeCloseTo(left, 3);
    expect(r.totalLines).toBe(0);
    // 续完剩余时间 → 落稳 → 结算一次
    const fin = advance(r, Math.ceil(left));
    r = fin.state;
    expect(r.tofuCast).toBeNull();
    expect(r.totalLines).toBe(1);
    expect(fin.events.filter((e) => e.type === 'clear').length).toBe(1);
    expect(r.skills.points).toBe(1);
  });

  it('restart / toMenu 中断下坠并清理施法状态，不残留延后事件', () => {
    let r = withOneHole(808, 2);
    r = input(r, { type: 'useSkill', skill: 'tofu' });
    drainEvents(r);
    r = advance(r, 220).state;
    expect(r.tofuCast).not.toBeNull();
    const restarted = input(r, { type: 'restart', flow: 'flat', seed: 900 });
    expect(restarted.tofuCast).toBeNull();
    expect(restarted.phase).toBe('countdown');
    const eventsAfterRestart: GameEvent[] = [];
    let t = restarted;
    for (let i = 0; i < 20; i++) {
      t = step(t, 50);
      eventsAfterRestart.push(...drainEvents(t));
    }
    expect(eventsAfterRestart.some((e) => e.type === 'clear' || e.type === 'settle')).toBe(false);
    expect(t.totalLines).toBe(0);

    const menu = input(r, { type: 'toMenu' });
    expect(menu.tofuCast).toBeNull();
    expect(menu.phase).toBe('menu');
  });

  it('记录：tofuCast durMs 更新为 420，旧记录 durMs 300 仍按原值兼容读取', () => {
    expect(recordedEventData({ type: 'tofuCast', cells: [{ x: 9, y: 19 }], durMs: 420 })).toEqual({
      cells: [{ x: 9, y: 19 }],
      durMs: 420,
    });
    expect(recordedEventData({ type: 'tofuCast', cells: [{ x: 9, y: 19 }], durMs: 300 })).toEqual({
      cells: [{ x: 9, y: 19 }],
      durMs: 300,
    });
  });
});

describe('v0.79 彩框常驻修复：达标后跨消行/转场阶段显示，直到下一关重置', () => {
  const phases = ['playing', 'clearing', 'transitioning', 'cardPick', 'paused', 'countdown'] as const;

  it.each(phases)('qualified=true 时 %s 阶段仍显示', (phase) => {
    expect(isQualifiedFrameVisible({ qualified: true, phase })).toBe(true);
  });

  it('未达标时不显示（含 clearing / 最后阶段）', () => {
    expect(isQualifiedFrameVisible({ qualified: false, phase: 'clearing' })).toBe(false);
    expect(isQualifiedFrameVisible({ qualified: false, phase: 'playing' })).toBe(false);
  });

  it('本局结束/主菜单不显示', () => {
    expect(isQualifiedFrameVisible({ qualified: true, phase: 'gameOver' })).toBe(false);
    expect(isQualifiedFrameVisible({ qualified: true, phase: 'menu' })).toBe(false);
  });
});
