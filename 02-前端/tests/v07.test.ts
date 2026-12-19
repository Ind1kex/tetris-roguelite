/**
 * v0.7 单元测试：最终视听呈现配套的规则 / 纯逻辑
 * 覆盖：
 *  - C-01 选牌后关卡参数即时生效（g4 宽度 / g5 预置 / g2、f5 重力 / f1 红线；第 5 次选牌影响第 6 关）；
 *  - C-02 f1 刀尖舔血「危险区 +1 行」→ board.redLine +1 且贴线 ×1.3 条件保持；
 *  - R-01 A 已被 v0.75 取代：达标后仍走 180s 常规计时 / 无自动速通 / Enter 速通终结 /
 *    顶出优先 / 回退不撤销达标态 / 常规最后 3 秒的 lastTick 各一次且暂停恢复不重复；
 *  - 键位纯函数（R-03 / UI-04）：默认映射、两槽位、冲突拒绝、保留键、清空、sanitize / parse / serialize；
 *  - 音频偏好清洗（A-03）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  createRun,
  input,
  step,
  drainEvents,
  makeCell,
  levelConfig,
  conditionMul,
  ZERO_BUFF,
  gapToRedLine,
  createBoard,
  type GameEvent,
  type GameState,
  type Phase,
  type FlowId,
} from '../src/core';
import {
  KEY_ACTIONS,
  KEY_ACTION_MAP,
  applyBinding,
  actionForCode,
  bindingLabel,
  clearBinding,
  defaultBindings,
  findKeyOwner,
  keyLabel,
  normalizeCode,
  parseBindings,
  primaryKeyLabel,
  sanitizeBindings,
  serializeBindings,
  isReservedCode,
  type KeyBindings,
} from '../src/ui/keybinds';
import { DEFAULT_AUDIO_PREFS, sanitizeAudioPrefs } from '../src/platform/bridge';
import { FxSystem } from '../src/render/fx';
import { InputController, type UIAction } from '../src/ui/input';

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------
function startPlaying(seed: number, flow: FlowId = 'flat'): GameState {
  let s = createRun(seed);
  s = input(s, { type: 'chooseFlow', flow });
  s = input(s, { type: 'start' });
  s.countdownMs = 0;
  s = step(s, 16.7); // countdown → playing
  return s;
}

/** 进入 playing 且已达标（收束倒计时启动）；冻结重力避免落块干扰 */
function qualified(seed: number): GameState {
  let s = startPlaying(seed);
  s.gravityMs = 1e9;
  s.pool.current = s.pool.threshold;
  s = step(s, 16.7);
  drainEvents(s);
  return s;
}

function run(s: GameState, ms: number, stopOn?: Phase[]): { state: GameState; events: GameEvent[] } {
  const stops = stopOn ?? ['clearing', 'transitioning', 'cardPick', 'gameOver', 'paused', 'menu'];
  let cur = s;
  const events: GameEvent[] = [];
  let left = ms;
  while (left > 0) {
    const dt = Math.min(50, left);
    cur = step(cur, dt);
    events.push(...drainEvents(cur));
    left -= dt;
    if (stops.includes(cur.phase)) break;
  }
  return { state: cur, events };
}

function toCardPick(seed: number, flow: FlowId = 'flat'): GameState {
  let s = qualified(seed);
  s = input(s, { type: 'ultimate' });
  let guard = 0;
  while (s.phase !== 'cardPick' && guard++ < 200) s = step(s, 50);
  return s;
}

const ticksOf = (events: GameEvent[]): number[] =>
  events.filter((e): e is Extract<GameEvent, { type: 'lastTick' }> => e.type === 'lastTick').map((e) => e.n);

// ---------------------------------------------------------------------------
// C-01 选牌后关卡生成参数即时生效
// ---------------------------------------------------------------------------
describe('v0.7 C-01 选牌后下一关立即使用新 buffs', () => {
  it('g4 拓宽井道：选牌后的下一关棋盘宽度立即 +1', () => {
    const s = toCardPick(101);
    expect(s.phase).toBe('cardPick');
    expect(s.levelIndex).toBe(2); // 转场已推进到即将开始的第 2 关，但盘面尚未生成
    const r = input(s, { type: 'pickCard', cardId: 'g4' });
    expect(r.levelIndex).toBe(2);
    expect(r.board.width).toBe(11);
    expect(r.board.cells[0].length).toBe(11);
    expect(r.phase).toBe('countdown');
  });

  it('g5 轻量预置：下一关预置行数立即 −1', () => {
    const base = levelConfig(2, ZERO_BUFF).presetRows;
    expect(base).toBeGreaterThan(0);
    const s = toCardPick(102);
    const r = input(s, { type: 'pickCard', cardId: 'g5' });
    expect(r.levelIndex).toBe(2);
    expect(r.levelConfig.presetRows).toBe(Math.max(0, base - 1));
    expect(r.board.redLine).toBe(levelConfig(2, r.buffs).redLine);
  });

  it('g2 小幅提速：下一关重力间隔立即变短（下落更快）', () => {
    const base = levelConfig(2, ZERO_BUFF).gravityMs;
    const s = toCardPick(103);
    const r = input(s, { type: 'pickCard', cardId: 'g2' });
    expect(r.levelIndex).toBe(2);
    expect(r.gravityMs).toBeLessThan(base);
    expect(r.gravityMs).toBe(levelConfig(2, r.buffs).gravityMs);
  });

  it('f5 稳固落点：下一关重力间隔立即变长（下落更慢）', () => {
    const base = levelConfig(2, ZERO_BUFF).gravityMs;
    const s = toCardPick(104);
    const r = input(s, { type: 'pickCard', cardId: 'f5' });
    expect(r.levelIndex).toBe(2);
    expect(r.gravityMs).toBeGreaterThan(base);
    expect(r.gravityMs).toBe(levelConfig(2, r.buffs).gravityMs);
  });

  it('f1 刀尖舔血：下一关红线立即 +1 行（board.redLine 与 levelConfig 同源）', () => {
    const baseRed = levelConfig(2, ZERO_BUFF).redLine;
    const s = toCardPick(105);
    const r = input(s, { type: 'pickCard', cardId: 'f1' });
    expect(r.levelIndex).toBe(2);
    expect(r.buffs.brinkRows).toBe(1);
    expect(r.levelConfig.redLine).toBe(baseRed + 1);
    expect(r.board.redLine).toBe(baseRed + 1);
  });

  it('第 5 次选牌（槽满替换）的影响在第 6 关立即生效', () => {
    const s = toCardPick(106);
    // 4 槽已满（均与宽度 / 预置 / 重力 / 红线无关）
    s.cards = { owned: [{ id: 'g1', stack: 1 }, { id: 'g3', stack: 1 }, { id: 'f2', stack: 1 }, { id: 'g3', stack: 1 }], slots: 4 };
    s.levelIndex = 6; // 第 5 关通过后转场已推进到第 6 关
    s.buffs = { ...ZERO_BUFF };
    const base5 = levelConfig(6, ZERO_BUFF);
    const r = input(s, { type: 'pickCard', cardId: 'g4', replaceIndex: 0 });
    expect(r.levelIndex).toBe(6);
    expect(r.cards.owned.some((c) => c.id === 'g4')).toBe(true);
    expect(r.board.width).toBe(10 + r.buffs.widthBonus);
    expect(r.board.width).toBe(11);
    expect(r.levelConfig.index).toBe(6);
    expect(r.board.redLine).toBe(Math.max(1, 2 + 1 + r.buffs.brinkRows));
    expect(base5.redLine).toBe(3); // 第 5 关起红线 2 + 1
  });

  it('选牌前（cardPick 阶段）不提前生成下一关盘面：棋盘与宽度仍为当前关', () => {
    const s = toCardPick(107);
    expect(s.board.width).toBe(10);
    expect(s.levelIndex).toBe(2);
    // 选牌前尚未生成下一关盘面：棋盘仍为空/旧宽，自由落块队列也尚未开始（phase=cardPick）
    expect(s.phase).toBe('cardPick');
  });
});

// ---------------------------------------------------------------------------
// C-02 f1 刀尖舔血
// ---------------------------------------------------------------------------
describe('v0.7 C-02 f1 刀尖舔血：危险区 +1 行', () => {
  it('brinkRows=1 → redLine 行索引 +1（各关一致，且不低于 1）', () => {
    const b = { ...ZERO_BUFF, brinkRows: 1 };
    for (let i = 1; i <= 6; i++) {
      expect(levelConfig(i, b).redLine).toBe(levelConfig(i, ZERO_BUFF).redLine + 1);
      expect(levelConfig(i, b).redLine).toBeGreaterThanOrEqual(1);
    }
    expect(levelConfig(1, ZERO_BUFF).redLine).toBe(2);
    expect(levelConfig(1, b).redLine).toBe(3);
    expect(levelConfig(5, ZERO_BUFF).redLine).toBe(3);
    expect(levelConfig(5, b).redLine).toBe(4);
  });

  it('贴死亡线 ≤2 行条件仍正常：×1.3 仅在 gapToRedLine ≤ 2 时生效', () => {
    const b = { ...ZERO_BUFF, brinkMul: 0.3 };
    const o = { sealedHoles: 0, surfaceFlat: false };
    expect(conditionMul(b, { ...o, gapToRedLine: 2 })).toBeCloseTo(1.3);
    expect(conditionMul(b, { ...o, gapToRedLine: 1 })).toBeCloseTo(1.3);
    expect(conditionMul(b, { ...o, gapToRedLine: 3 })).toBeCloseTo(1);
    expect(conditionMul(ZERO_BUFF, { ...o, gapToRedLine: 0 })).toBeCloseTo(1);
  });

  it('redLine 抬高后 gapToRedLine 同步收紧 1 行（危险区真的早 1 行触发）', () => {
    // y=6 放一格 → 堆高 20-6=14 → gap = 20 - 14 - redLine
    const bLow = createBoard(10, 20, 2);
    bLow.cells[6][0] = makeCell(0, 0);
    const bF1 = createBoard(10, 20, 3);
    bF1.cells[6][0] = makeCell(0, 0);
    expect(gapToRedLine(bLow)).toBe(4);
    expect(gapToRedLine(bF1)).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// v0.75：取消 R-01 A 10s 收束（恢复每关 180s 常规计时）
// ---------------------------------------------------------------------------
describe('v0.75 取消 10s 收束：达标后仍走 180s 常规计时', () => {
  it('首次达标：qualified 只发一次，toast 为“达标！按 Enter 速通终结”，不进入任何收束倒计时', () => {
    let s = startPlaying(201);
    s.gravityMs = 1e9;
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    const ev = drainEvents(s);
    expect(s.qualified).toBe(true);
    expect(s.phase).toBe('playing');
    expect(s.exitOpen).toBe(true);
    expect(s.ultimate.unlocked).toBe(true);
    expect(s.ultimate.used).toBe(false);
    expect((s as unknown as Record<string, unknown>).finaleActive).toBeUndefined();
    expect(ev.filter((e) => e.type === 'qualified').length).toBe(1);
    expect(ev.some((e) => e.type === 'toast' && e.text.includes('达标！按 Enter 速通终结'))).toBe(true);
    expect(ev.some((e) => e.type === 'toast' && e.text.includes('收束'))).toBe(false);
    expect(ev.some((e) => e.type === 'ultimateUsed')).toBe(false);
    // 继续推进：不再重复触发 qualified / toast，计时正常走表
    const r = run(s, 500);
    expect(r.events.filter((e) => e.type === 'qualified').length).toBe(0);
    expect(r.events.filter((e) => e.type === 'toast').length).toBe(0);
    expect(r.state.levelTimeLeftMs).toBeCloseTo(180_000 - 16.7 - 500, 0);
  });

  it('达标后 180s 常规计时继续走表；时间到按达标通关结算（levelClear），不产生自动速通分', () => {
    let s = qualified(202);
    s.levelTimeLeftMs = 400;
    const r = run(s, 800);
    expect(r.state.phase).not.toBe('playing');
    expect(r.state.endedBy).toBe('timeUp');
    expect(r.state.ultimate.used).toBe(false);
    expect(r.state.rewardBonus).toBe(0);
    expect(r.events.some((e) => e.type === 'timeUp' && e.qualified === true)).toBe(true);
    expect(r.events.some((e) => e.type === 'levelClear')).toBe(true);
    expect(r.events.some((e) => e.type === 'ultimateUsed')).toBe(false);
  });

  it('未达标时 180s 时间到仍按原规则失败（timeUp → gameOver）', () => {
    let s = startPlaying(203);
    s.levelTimeLeftMs = 10;
    const r = run(s, 200);
    expect(r.state.phase).toBe('gameOver');
    expect(r.state.result?.cause).toBe('timeUpUnqualified');
    expect(r.state.result?.endedBy).toBe('timeUp');
    expect(r.events.some((e) => e.type === 'timeUp')).toBe(true);
  });

  it('常规最后 3 秒：3 / 2 / 1 各一次（与是否达标无关），到 0 仍按 180s 规则结束', () => {
    const s = startPlaying(204);
    s.levelTimeLeftMs = 3_100;
    s.gravityMs = 1e9;
    const r = run(s, 4_000);
    expect(ticksOf(r.events)).toEqual([3, 2, 1]);
    expect(r.state.lastTickFired).toBe(3);
    expect(r.events.some((e) => e.type === 'levelClear')).toBe(false);
    expect(r.state.phase).toBe('gameOver'); // 未达标时间到失败
  });

  it('达标状态同样在最后 3 秒响 3 / 2 / 1；无中央数字/自动速通（事件里无 ultimateUsed）', () => {
    const s = qualified(205);
    s.levelTimeLeftMs = 3_050;
    const r = run(s, 3_200);
    expect(ticksOf(r.events)).toEqual([3, 2, 1]);
    expect(r.state.phase).toBe('transitioning'); // 到点按达标通关
    expect(r.state.ultimate.used).toBe(false);
    expect(r.state.endedBy).toBe('timeUp');
    expect(r.events.filter((e) => e.type === 'ultimateUsed').length).toBe(0);
    // 结算后不再有 tick
    const after = run(r.state, 1000);
    expect(ticksOf(after.events)).toEqual([]);
  });

  it('tick 时序：3 在剩 ≤3000ms、2 在 ≤2000ms、1 在 ≤1000ms，每档只一次', () => {
    let s = startPlaying(206);
    s.levelTimeLeftMs = 3_200;
    s.gravityMs = 1e9;
    const seen: { n: number; left: number }[] = [];
    for (let i = 0; i < 100 && s.phase === 'playing'; i++) {
      s = step(s, 50);
      for (const e of drainEvents(s)) {
        if (e.type === 'lastTick') seen.push({ n: e.n, left: s.levelTimeLeftMs });
      }
    }
    expect(seen.map((x) => x.n)).toEqual([3, 2, 1]);
    expect(seen[0].left).toBeLessThanOrEqual(3000);
    expect(seen[1].left).toBeLessThanOrEqual(2000);
    expect(seen[2].left).toBeLessThanOrEqual(1000);
  });

  it('暂停冻结关卡计时与 tick；恢复后不重复已响过的档位，也不跳过剩余档位', () => {
    let s = startPlaying(207);
    s.gravityMs = 1e9;
    s.levelTimeLeftMs = 3_100;
    // 推进到剩 2000 以内一点（已触发 n=3、n=2）
    s = run(s, 1_200).state;
    expect(s.lastTickFired).toBe(2);
    s = input(s, { type: 'pause' });
    expect(s.phase).toBe('paused');
    let cur = s;
    for (let i = 0; i < 40; i++) cur = step(cur, 50);
    const pausedEvents = drainEvents(cur);
    expect(cur.levelTimeLeftMs).toBe(s.levelTimeLeftMs);
    expect(cur.lastTickFired).toBe(2);
    expect(ticksOf(pausedEvents)).toEqual([]);
    // 恢复先走 3s 倒计时（不走表、不响铃），随后继续 playing 只补响 n=1
    let r = input(cur, { type: 'resume' });
    expect(r.phase).toBe('countdown');
    const cd = run(r, 2_950, []);
    expect(cd.state.phase).toBe('countdown');
    expect(ticksOf(cd.events)).toEqual([]);
    const rest = run(cd.state, 5_000, []);
    expect(ticksOf(rest.events)).toEqual([1]);
    expect(rest.state.lastTickFired).toBe(3);
  });

  it('进入新一关时 lastTickFired 重置为 0（每关 3/2/1 各自重新计数）', () => {
    let s = qualified(208);
    s = input(s, { type: 'ultimate' });
    expect(s.phase).toBe('transitioning');
    let guard = 0;
    while (s.phase !== 'cardPick' && guard++ < 300) s = step(s, 50);
    expect(s.phase).toBe('cardPick');
    const r = input(s, { type: 'pickCard', cardId: 'g1' });
    expect(r.phase).toBe('countdown');
    expect(r.lastTickFired).toBe(0);
    expect(r.levelTimeLeftMs).toBe(180_000);
  });

  it('Enter 提前速通终结：立即清场结算，不等待 180s；之后不再有 tick', () => {
    let s = qualified(209);
    s = run(s, 2000).state;
    const r = input(s, { type: 'ultimate' });
    const ev = drainEvents(r);
    expect(r.phase).toBe('transitioning');
    expect(r.endedBy).toBe('ultimate');
    expect(r.ultimate.used).toBe(true);
    expect(ev.some((e) => e.type === 'ultimateUsed')).toBe(true);
    const after = run(r, 500);
    expect(ticksOf(after.events)).toEqual([]);
  });

  it('顶出仍按失败优先（已达标亦不豁免）', () => {
    let s = qualified(210);
    s.board.cells[0][4] = makeCell(0, 0); // 越红线
    s = input(s, { type: 'harddrop' });
    expect(s.phase).toBe('gameOver');
    expect(s.result?.cause).toBe('topout');
  });

  it('回退（K）不撤销达标状态（单向锁定）', () => {
    let s = startPlaying(211);
    s.skills = { gauge: 0, points: 2 };
    s = input(s, { type: 'harddrop' }); // 锁定一块 → 生成 undo 快照（preSkillPoints=2）
    expect(s.undo?.valid).toBe(true);
    s.gravityMs = 1e9;
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    expect(s.qualified).toBe(true);
    s = run(s, 500).state;
    const r = input(s, { type: 'useSkill', skill: 'undo' });
    const ev = drainEvents(r);
    expect(ev.some((e) => e.type === 'skillUsed' && e.skill === 'undo')).toBe(true);
    expect(r.qualified).toBe(true);
    expect(r.exitOpen).toBe(true);
    expect(r.ultimate.unlocked).toBe(true);
    expect(r.ultimate.used).toBe(false);
    expect(r.undo).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3.1 键位纯函数（R-03 / UI-04）
// ---------------------------------------------------------------------------
describe('v0.7 键位配置纯函数', () => {
  it('默认映射：17 个操作 × 2 槽；顺时针 W / ↑；X 不再默认绑定', () => {
    const b = defaultBindings();
    expect(KEY_ACTIONS.length).toBe(17);
    expect(Object.keys(b).length).toBe(17);
    for (const a of KEY_ACTIONS) {
      expect(Array.isArray(b[a.id])).toBe(true);
      expect(b[a.id].length).toBe(2);
    }
    expect(b.moveLeft).toEqual(['KeyA', 'ArrowLeft']);
    expect(b.moveRight).toEqual(['KeyD', 'ArrowRight']);
    expect(b.softDrop).toEqual(['KeyS', 'ArrowDown']);
    expect(b.rotateCW).toEqual(['KeyW', 'ArrowUp']);
    expect(b.rotateCCW).toEqual(['KeyQ', 'KeyZ']);
    expect(b.hardDrop).toEqual(['Space', null]);
    expect(b.hold).toEqual(['KeyC', 'ShiftLeft']);
    expect(b.skillLong).toEqual(['KeyJ', null]);
    expect(b.skillUndo).toEqual(['KeyK', null]);
    expect(b.skillTofu).toEqual(['KeyL', null]);
    expect(b.pause).toEqual(['KeyP', null]);
    expect(b.confirm).toEqual(['Enter', null]);
    expect(b.reroll).toEqual(['KeyR', null]);
    expect(b.pick1).toEqual(['Digit1', 'Numpad1']);
    expect(b.pick2).toEqual(['Digit2', 'Numpad2']);
    expect(b.pick3).toEqual(['Digit3', 'Numpad3']);
    expect(b.toggleTuck).toEqual(['KeyM', null]);
    const all = Object.values(b).flat();
    expect(all).not.toContain('KeyX');
    expect(new Set(all.filter(Boolean)).size).toBe(all.filter(Boolean).length);
  });

  it('物理键码查询：actionForCode / findKeyOwner；Esc 不占槽位', () => {
    const b = defaultBindings();
    expect(actionForCode(b, 'KeyA')).toBe('moveLeft');
    expect(actionForCode(b, 'ArrowLeft')).toBe('moveLeft');
    expect(actionForCode(b, 'ShiftRight')).toBe('hold');
    expect(actionForCode(b, 'KeyX')).toBeNull();
    expect(actionForCode(b, 'Escape')).toBeNull();
    expect(findKeyOwner(b, 'KeyW')).toEqual({ action: 'rotateCW', slot: 0 });
    expect(findKeyOwner(b, 'ArrowUp')).toEqual({ action: 'rotateCW', slot: 1 });
    expect(normalizeCode('ShiftRight')).toBe('ShiftLeft');
    expect(isReservedCode('Escape')).toBe(true);
    expect(isReservedCode('KeyX')).toBe(false);
  });

  it('applyBinding：写入空槽成功；同一操作另一槽重复键拒绝；其它操作占用冲突拒绝并给出对象', () => {
    const b = defaultBindings();
    // rotateCW 槽 2 空 → 绑定 X 成功
    const r1 = applyBinding(b, 'rotateCW', 1, 'KeyX');
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.bindings.rotateCW).toEqual(['KeyW', 'KeyX']);
      expect(b.rotateCW).toEqual(['KeyW', 'ArrowUp']); // 不修改入参
      expect(actionForCode(r1.bindings, 'KeyX')).toBe('rotateCW');
    }
    // 同操作另一槽重复：rotateCW 槽 1 绑 X（已在该操作槽 2）
    const next = r1.ok ? r1.bindings : b;
    const dup = applyBinding(next, 'rotateCW', 0, 'KeyX');
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.error).toContain('已使用此键');
      expect(dup.conflict).toEqual({ action: 'rotateCW', slot: 1 });
    }
    // 其它操作已占用：把 A 绑到 right
    const conflict = applyBinding(next, 'moveRight', 1, 'KeyA');
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error).toContain('向左移动');
      expect(conflict.error).toContain('槽 1');
      expect(conflict.conflict).toEqual({ action: 'moveLeft', slot: 0 });
    }
    // 同键同槽 → 幂等成功
    const same = applyBinding(next, 'rotateCW', 1, 'KeyX');
    expect(same.ok).toBe(true);
  });

  it('applyBinding：保留键拒绝；ShiftRight 归一为 ShiftLeft', () => {
    const b = defaultBindings();
    for (const code of ['Escape', 'Tab', 'F5', 'ControlLeft', 'AltLeft', 'MetaLeft']) {
      const r = applyBinding(b, 'skillLong', 1, code);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain('保留键');
    }
    // ShiftRight 归一为 ShiftLeft：与 hold 槽 2 的 ShiftLeft 视为同一键 → 冲突拒绝
    const dupShift = applyBinding(b, 'hardDrop', 1, 'ShiftRight');
    expect(dupShift.ok).toBe(false);
    if (!dupShift.ok) {
      expect(dupShift.error).toContain('暂存');
      expect(dupShift.conflict).toEqual({ action: 'hold', slot: 1 });
    }
    // 清空 hold 槽 2 后可绑定，且存为 ShiftLeft（左右 Shift 同一键组）
    const freed = clearBinding(b, 'hold', 1);
    const r = applyBinding(freed, 'hardDrop', 1, 'ShiftRight');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.bindings.hardDrop).toEqual(['Space', 'ShiftLeft']);
  });

  it('clearBinding：只清空指定槽位；两槽皆空允许（界面保留鼠标兜底）', () => {
    const b = defaultBindings();
    const c = clearBinding(b, 'rotateCCW', 0);
    expect(c.rotateCCW).toEqual([null, 'KeyZ']);
    const c2 = clearBinding(c, 'rotateCCW', 1);
    expect(c2.rotateCCW).toEqual([null, null]);
    expect(bindingLabel(c2, 'rotateCCW')).toBe('未绑定');
    expect(primaryKeyLabel(c, 'rotateCCW')).toBe('Z');
    expect(primaryKeyLabel(b, 'rotateCCW')).toBe('Q');
    expect(primaryKeyLabel(c2, 'rotateCCW')).toBe('—');
  });

  it('键位标签：空格 / ← / A / 1 / Num1 / —', () => {
    expect(keyLabel('Space')).toBe('空格');
    expect(keyLabel('ArrowLeft')).toBe('←');
    expect(keyLabel('KeyA')).toBe('A');
    expect(keyLabel('Digit1')).toBe('1');
    expect(keyLabel('Numpad1')).toBe('Num1');
    expect(keyLabel('Enter')).toBe('Enter');
    expect(keyLabel(null)).toBe('—');
    const b = defaultBindings();
    expect(bindingLabel(b, 'moveLeft')).toBe('A / ←');
    expect(bindingLabel(b, 'hardDrop')).toBe('空格');
    expect(KEY_ACTION_MAP.rotateCW.label).toBe('顺时针旋转');
  });

  it('serialize / parse 往返一致；损坏 / 旧版 / 冲突 / 缺操作 / 保留键 → 回退默认并 recovered', () => {
    const b = defaultBindings();
    const custom = applyBinding(b, 'rotateCW', 1, 'KeyX');
    expect(custom.ok).toBe(true);
    if (!custom.ok) return;
    const raw = serializeBindings(custom.bindings);
    const parsed = parseBindings(raw);
    expect(parsed.recovered).toBe(false);
    expect(parsed.bindings).toEqual(custom.bindings);
    expect(parseBindings(null)).toEqual({ bindings: defaultBindings(), recovered: false });

    const bad1 = parseBindings('{not json');
    expect(bad1.recovered).toBe(true);
    expect(bad1.bindings).toEqual(defaultBindings());

    const old = parseBindings(JSON.stringify({ version: 0, bindings: custom.bindings }));
    expect(old.recovered).toBe(true);
    expect(old.error).toContain('旧版');

    // 重复绑定 → 回退
    const dup = { ...custom.bindings, moveLeft: ['KeyA', 'KeyD'] as [string, string] };
    const sd = sanitizeBindings(dup);
    expect(sd.recovered).toBe(true);
    expect(sd.bindings).toEqual(defaultBindings());

    // 保留键 → 回退
    const resv = { ...custom.bindings, skillLong: ['Escape', null] as [string | null, string | null] };
    expect(sanitizeBindings(resv).recovered).toBe(true);

    // 缺操作 → 回退
    const missing: Record<string, unknown> = { ...custom.bindings };
    delete missing.toggleTuck;
    expect(sanitizeBindings(missing).recovered).toBe(true);

    // 空槽（null）合法
    const empty = { ...custom.bindings, skillTofu: [null, null] as [string | null, string | null] };
    expect(sanitizeBindings(empty).recovered).toBe(false);
    expect((sanitizeBindings(empty).bindings as KeyBindings).skillTofu).toEqual([null, null]);
  });
});

// ---------------------------------------------------------------------------
// 3.2 音频偏好清洗（A-03）
// ---------------------------------------------------------------------------
describe('v0.75 音频偏好（音乐开 / 音量默认 30 / 音效开）', () => {
  it('默认值：音乐开、音量 30、音效开', () => {
    expect(DEFAULT_AUDIO_PREFS).toEqual({ musicOn: true, musicVolume: 30, sfxOn: true });
    expect(sanitizeAudioPrefs(undefined)).toEqual(DEFAULT_AUDIO_PREFS);
    expect(sanitizeAudioPrefs(null)).toEqual(DEFAULT_AUDIO_PREFS);
    expect(sanitizeAudioPrefs('x')).toEqual(DEFAULT_AUDIO_PREFS);
  });

  it('音量夹到 0..100 并取整；非法字段回退默认（已存偏好如 45 保留，不回写默认）', () => {
    expect(sanitizeAudioPrefs({ musicOn: false, musicVolume: 150, sfxOn: false })).toEqual({ musicOn: false, musicVolume: 100, sfxOn: false });
    expect(sanitizeAudioPrefs({ musicOn: true, musicVolume: -20, sfxOn: true }).musicVolume).toBe(0);
    expect(sanitizeAudioPrefs({ musicVolume: 45.6 }).musicVolume).toBe(46);
    expect(sanitizeAudioPrefs({ musicVolume: 45 }).musicVolume).toBe(45);
    expect(sanitizeAudioPrefs({ musicVolume: Number.NaN }).musicVolume).toBe(30);
    expect(sanitizeAudioPrefs({ musicOn: 1, musicVolume: '80', sfxOn: 0 })).toEqual(DEFAULT_AUDIO_PREFS);
  });
});

// ---------------------------------------------------------------------------
// 附：规则回归（确保 v0.7 未改玩法数值）
// ---------------------------------------------------------------------------
describe('v0.7 规则回归', () => {
  it('180s / 阈值 / 槽位常量未被 v0.7 改动', () => {
    const s = startPlaying(301);
    expect(s.levelTimeLimitMs).toBe(180_000);
    expect(s.cards.slots).toBe(4);
    expect(s.skills).toEqual({ gauge: 0, points: 0 });
    expect(s.ultimate).toEqual({ unlocked: false, used: false, gain: 0 });
  });
});

// ---------------------------------------------------------------------------
// v0.7 输入控制器（R-03 / UI-04）：动态键位 / 双槽防双触发 / 表单与屏蔽
// ---------------------------------------------------------------------------
type FakeKeyHandler = (e: unknown) => void;

describe('v0.7 输入控制器：键位映射 / 防双触发 / 屏蔽', () => {
  let listeners: Record<string, FakeKeyHandler[]>;
  let hadWindow: boolean;
  let prevWindow: unknown;
  let ctrl: InputController | null;
  let actions: UIAction[];
  let bindings: KeyBindings;
  let prevented: number;

  const emit = (type: 'keydown' | 'keyup', code: string, extra: Record<string, unknown> = {}): void => {
    const ev = { code, repeat: false, target: null, preventDefault() { prevented += 1; }, ...extra };
    for (const fn of listeners[type] ?? []) fn(ev);
  };

  beforeEach(() => {
    listeners = {};
    hadWindow = 'window' in (globalThis as Record<string, unknown>);
    prevWindow = hadWindow ? (globalThis as Record<string, unknown>).window : undefined;
    const fakeWindow = {
      addEventListener: (t: string, fn: FakeKeyHandler) => { (listeners[t] ??= []).push(fn); },
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    };
    (globalThis as Record<string, unknown>).window = fakeWindow;
    actions = [];
    bindings = defaultBindings();
    prevented = 0;
    ctrl = new InputController({
      dispatch: (a) => actions.push(a),
      unlockAudio: () => {},
      getBindings: () => bindings,
    });
  });

  afterEach(() => {
    ctrl?.setEnabled(false);
    ctrl = null;
    if (hadWindow) (globalThis as Record<string, unknown>).window = prevWindow;
    else delete (globalThis as Record<string, unknown>).window;
  });

  it('默认键位：W / ↑ 顺时针旋转，X 不再默认绑定，Esc 永远触发暂停', () => {
    emit('keydown', 'KeyW');
    emit('keyup', 'KeyW');
    expect(actions).toEqual([{ type: 'rotateCW' }]);
    emit('keydown', 'ArrowUp');
    emit('keyup', 'ArrowUp');
    expect(actions).toEqual([{ type: 'rotateCW' }, { type: 'rotateCW' }]);
    emit('keydown', 'KeyX');
    expect(actions.length).toBe(2);
    emit('keydown', 'ShiftRight'); // 归一为 ShiftLeft：Hold 第二槽
    expect(actions[actions.length - 1]).toEqual({ type: 'hold' });
    emit('keydown', 'Escape');
    expect(actions[actions.length - 1]).toEqual({ type: 'togglePause' });
  });

  it('同一操作双槽同时按住：只触发一次，松开最后一个键才结束持续动作', () => {
    emit('keydown', 'KeyS');
    emit('keydown', 'ArrowDown');
    expect(actions).toEqual([{ type: 'softdropOn' }]);
    emit('keyup', 'KeyS');
    expect(actions).toEqual([{ type: 'softdropOn' }]); // 第二槽仍按住 → 不结束软降
    emit('keyup', 'ArrowDown');
    expect(actions).toEqual([{ type: 'softdropOn' }, { type: 'softdropOff' }]);
  });

  it('按住时的系统重复 keydown 被忽略；双槽移动只触发一次', () => {
    emit('keydown', 'KeyA');
    emit('keydown', 'KeyA', { repeat: true });
    emit('keydown', 'ArrowLeft');
    expect(actions).toEqual([{ type: 'left' }]);
    emit('keyup', 'KeyA');
    emit('keyup', 'ArrowLeft');
    expect(actions).toEqual([{ type: 'left' }]); // 移动类没有 “stop” 事件
    emit('keydown', 'Space');
    expect(actions[actions.length - 1]).toEqual({ type: 'harddrop' });
    expect(prevented).toBeGreaterThan(0); // 空格 / 方向键阻止页面滚动
  });

  it('自定义键位即时生效：X 改绑为顺时针旋转后 W 失效', () => {
    bindings = { ...defaultBindings(), rotateCW: ['KeyX', null] };
    emit('keydown', 'KeyW');
    expect(actions).toEqual([]);
    emit('keydown', 'KeyX');
    expect(actions).toEqual([{ type: 'rotateCW' }]);
  });

  it('表单焦点不拦截输入；禁用后（键位页采集 / 覆盖层）全部屏蔽', () => {
    emit('keydown', 'KeyD', { target: { tagName: 'INPUT' } });
    expect(actions).toEqual([]);
    expect(prevented).toBe(0);
    ctrl?.setEnabled(false);
    emit('keydown', 'KeyD');
    emit('keydown', 'Escape');
    expect(actions).toEqual([]);
    ctrl?.setEnabled(true);
    emit('keydown', 'KeyD');
    expect(actions).toEqual([{ type: 'right' }]);
  });
});

// ---------------------------------------------------------------------------
// v0.7 视觉反馈（V-01 / V-03 / V-04）：收束抖动、达标冲击、prefers-reduced-motion
// ---------------------------------------------------------------------------
describe('v0.75 视觉反馈（FxSystem）：棋盘抖动 / 达标冲击 / reduced-motion', () => {
  it('最后 3 秒棋盘抖动：2 档约为 3.1px 级（仅中央棋盘），关闭后归零', () => {
    const fx = new FxSystem();
    expect(fx.boardJitter).toEqual({ x: 0, y: 0 });
    fx.setLastTicksShake(2);
    fx.update(200);
    const j2 = fx.boardJitter;
    expect(Math.abs(j2.x)).toBeGreaterThan(1.5);
    expect(Math.abs(j2.x)).toBeLessThanOrEqual(3.1 + 1e-9);
    expect(Math.abs(j2.y)).toBeLessThanOrEqual(3.1 * 0.72 + 1e-9);
    // 1 档更弱
    fx.setLastTicksShake(1);
    fx.update(50);
    const j1 = fx.boardJitter;
    expect(Math.abs(j1.x)).toBeLessThanOrEqual(2.0 + 1e-9);
    fx.setLastTicksShake(0);
    expect(fx.boardJitter).toEqual({ x: 0, y: 0 });
  });

  it('达标瞬间冲击：整个舞台短促偏移（≤4.5px），250ms 后归零', () => {
    const fx = new FxSystem();
    fx.impact(250, 4.5);
    const a = fx.stageOffset;
    expect(Math.hypot(a.x, a.y)).toBeGreaterThan(1);
    fx.update(125);
    const b = fx.stageOffset;
    expect(Math.hypot(b.x, b.y)).toBeLessThanOrEqual(4.5 + 1e-9);
    fx.update(130);
    expect(fx.stageOffset).toEqual({ x: 0, y: 0 });
    expect(fx.boardJitter).toEqual({ x: 0, y: 0 });
  });

  it('reduced-motion：无抖动、无冲击位移，落块粒子 16 → 8，落块高亮省略', () => {
    const project = (x: number, y: number) => ({ x: 100 + x * 30, y: 40 + y * 30 });
    const normal = new FxSystem(); // 无 window → 默认非 reduced
    normal.lockBurst([{ x: 4, y: 19 }], project, '#ffffff');
    expect(normal.activeCount).toBe(16);
    normal.lockHighlight([{ x: 4, y: 19 }], project);
    expect(normal.activeCount).toBe(16);

    const g = globalThis as Record<string, unknown>;
    const had = 'window' in g;
    const prev = g.window;
    g.window = { matchMedia: () => ({ matches: true, addEventListener: () => {} }) };
    try {
      const fx = new FxSystem();
      fx.setLastTicksShake(2);
      fx.impact(250, 4.5);
      fx.update(200);
      expect(fx.boardJitter).toEqual({ x: 0, y: 0 });
      expect(fx.stageOffset).toEqual({ x: 0, y: 0 });
      fx.lockBurst([{ x: 4, y: 19 }], project, '#ffffff');
      expect(fx.activeCount).toBe(8);
      fx.lockHighlight([{ x: 4, y: 19 }], project);
      expect(fx.activeCount).toBe(8);
      fx.clear();
      expect(fx.boardJitter).toEqual({ x: 0, y: 0 });
      expect(fx.activeCount).toBe(0);
    } finally {
      if (had) g.window = prev;
      else delete g.window;
    }
  });
});
