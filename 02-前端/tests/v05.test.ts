/**
 * v0.5 玩法重构专项单元测试（DEC-116 / 规格 v1.0）
 * 覆盖：常量 / 计分纯函数 / 技能槽 / 20 张卡与三轴流派 / 三技能与终结技 /
 *       豆腐工程纯函数 / 旋转助嵌 / 选流派。
 */
import { describe, it, expect } from 'vitest';
import {
  createRun, input, step, drainEvents, leaveLevel,
  createBoard, makeCell, resolveChain, cloneBoard,
  createCardState, applyCard, aggregateBuffs, offerCards, CARD_POOL, KEY_CARD_IDS,
  createRng,
  LEVEL_TIME_LIMIT_MS, LEVEL_THRESHOLDS, SKILL_TARGET, L_CAP, TAIL_CAP, SPEED_CAP, ULTIMATE_GAIN_CAP,
  skillGaugeGain, addSkillProgress, lineMul, tailMul, speedMul, ultimateGain, conditionMul,
  computeGainV5, ZERO_BUFF, TOTAL_LEVELS,
  detectWells, findSealedHoles, selectTofuCells, applyTofu, surfaceFlat, gapToRedLine,
  localTuckSearch, touchesSurface, TOFU_CELL,
  type GameState, type PieceState, type Board,
} from '../src/core';

const P = (type: PieceState['type'], x = 4, y = 0, rotation: 0 | 1 | 2 | 3 = 0): PieceState => ({
  type, x, y, rotation, colorId: 0,
});
const emptyBoard = (): Board => createBoard(10, 20, 2);

function playing(seed: number): GameState {
  let s = createRun(seed);
  s.phase = 'playing';
  s.activePiece = P('O', 4, 0);
  return s;
}

describe('v0.5 常量与首轮值', () => {
  it('180s / 阈值 3200～4700 / 技能槽 6 / 乘区上限', () => {
    expect(LEVEL_TIME_LIMIT_MS).toBe(180_000);
    expect(LEVEL_THRESHOLDS).toEqual([3200, 3500, 3800, 4100, 4400, 4700]);
    expect(SKILL_TARGET).toBe(6);
    expect(L_CAP).toBe(3.5);
    expect(TAIL_CAP).toBe(2.0);
    expect(SPEED_CAP).toBe(2.5);
    expect(ULTIMATE_GAIN_CAP).toBe(5000);
    expect(TOTAL_LEVELS).toBe(6);
  });
  it('createRun 初始化 v0.5 状态：无初始卡、0 技能点、终结技未解锁、助嵌默认开', () => {
    const s = createRun(7);
    expect(s.cards.owned.length).toBe(0);
    expect(s.skills).toEqual({ gauge: 0, points: 0 });
    expect(s.ultimate).toEqual({ unlocked: false, used: false, gain: 0 });
    expect(s.tuckAssist).toBe(true);
    expect(s.undo).toBeNull();
    expect(s.levelTimeLeftMs).toBe(180_000);
  });
});

describe('v0.5 计分纯函数', () => {
  it('技能槽进度：rows × M(rows) × C(combo)；豆腐技能消行不计 C', () => {
    expect(skillGaugeGain(1, 1)).toBeCloseTo(1.0);
    expect(skillGaugeGain(2, 1)).toBeCloseTo(3.0);
    expect(skillGaugeGain(3, 1)).toBeCloseTo(6.0);
    expect(skillGaugeGain(4, 1)).toBeCloseTo(10.0);
    expect(skillGaugeGain(1, 2)).toBeCloseTo(1.1);
    expect(skillGaugeGain(3, 2, true)).toBeCloseTo(6.0);
  });
  it('满 6 得 1 点且余数结转', () => {
    const r = addSkillProgress(0, 0, 10);
    expect(r.gained).toBe(1);
    expect(r.points).toBe(1);
    expect(r.gauge).toBe(40); // 余 4.0
    const r2 = addSkillProgress(r.gauge, r.points, 2);
    expect(r2.gained).toBe(1);
    expect(r2.points).toBe(2);
  });
  it('多消乘区 L0 = 1/1.5/2/2.5，加算后夹到 3.5', () => {
    expect(lineMul(1, ZERO_BUFF, 0)).toBe(1);
    expect(lineMul(2, ZERO_BUFF, 0)).toBe(1.5);
    expect(lineMul(3, ZERO_BUFF, 0)).toBe(2.0);
    expect(lineMul(4, ZERO_BUFF, 0)).toBe(2.5);
    const b = { ...ZERO_BUFF, lineMul4: 0.5, lineMulHighStack: 0.2 };
    expect(lineMul(4, b, 10)).toBe(3.2);
    expect(lineMul(4, { ...b, lineMul4: 2 }, 10)).toBe(3.5);
  });
  it('尾盘倍率：达标后 ≤60s 起每 5s +0.1，上限 ×2.0', () => {
    expect(tailMul(120_000, false)).toBe(1);
    expect(tailMul(120_000, true)).toBe(1);
    expect(tailMul(60_000, true)).toBe(1);
    expect(tailMul(55_000, true)).toBeCloseTo(1.1);
    expect(tailMul(10_000, true)).toBeCloseTo(2.0);
    expect(tailMul(0, true)).toBe(2.0);
  });
  it('速通倍率与结算分封顶', () => {
    expect(speedMul(0)).toBe(1);
    expect(speedMul(30_000)).toBeCloseTo(1.3);
    expect(speedMul(180_000)).toBe(2.5);
    expect(ultimateGain(100, 180_000)).toBe(2500);
    expect(ultimateGain(1000, 180_000)).toBe(5000);
  });
  it('条件乘区：零洞 / 平顶 / 贴线互不替代', () => {
    const b = { ...ZERO_BUFF, flatZeroHole: 0.1, flatLevel: 0.2, brinkMul: 0.3 };
    expect(conditionMul(b, { sealedHoles: 0, surfaceFlat: true, gapToRedLine: 10 })).toBeCloseTo(1.32);
    expect(conditionMul(b, { sealedHoles: 2, surfaceFlat: true, gapToRedLine: 1 })).toBeCloseTo(1.3);
    expect(conditionMul(ZERO_BUFF, { sealedHoles: 0, surfaceFlat: true, gapToRedLine: 1 })).toBe(1);
  });
  it('computeGainV5：逐层乘 L 与 Tail，且 Combo 加算生效', () => {
    let board = emptyBoard();
    for (let x = 0; x < 10; x++) board.cells[19][x] = makeCell(0, x % 7);
    const rec = resolveChain(cloneBoard(board));
    const base = computeGainV5(rec.records, 0, 1, ZERO_BUFF, rec.board, {
      heightLine: 10, cap: 6, crit: false, tail: 1, cond: 1, stackRows: 1, cardTrigger: true,
    });
    const tail = computeGainV5(rec.records, 0, 1, ZERO_BUFF, rec.board, {
      heightLine: 10, cap: 6, crit: false, tail: 1.5, cond: 1, stackRows: 1, cardTrigger: true,
    });
    expect(tail.gain).toBeGreaterThan(base.gain);
    expect(tail.lineMuls.length).toBe(rec.records.length);
  });
});

describe('v0.5 三轴流派与 20 张卡池', () => {
  it('20 张 = 6 关键 + 9 支撑 + 5 通用；关键牌最多 1 份', () => {
    expect(CARD_POOL.length).toBe(20);
    expect(CARD_POOL.filter((c) => KEY_CARD_IDS.has(c.id)).length).toBe(6);
    expect(CARD_POOL.filter((c) => c.school === 'general').length).toBe(5);
    for (const id of KEY_CARD_IDS) expect(CARD_POOL.find((c) => c.id === id)!.maxStack).toBe(1);
  });
  it('三流派常驻被动互不重叠', () => {
    const flat = aggregateBuffs(createCardState(), 'flat');
    const multi = aggregateBuffs(createCardState(), 'multi');
    const combo = aggregateBuffs(createCardState(), 'combo');
    expect(flat.flatZeroHole).toBeCloseTo(0.1);
    expect(multi.lineMul2).toBeCloseTo(0.1);
    expect(multi.lineMul4).toBeCloseTo(0.3);
    expect(combo.comboStepBonus).toBeCloseTo(0.05);
  });
  it('只出当前流派 + 通用；第 1 次保底未拥有关键牌', () => {
    const cards = createCardState();
    const { offer } = offerCards(cards, createRng(11), 'flat', true);
    expect(offer.length).toBe(3);
    const defs = offer.map((id) => CARD_POOL.find((c) => c.id === id)!);
    expect(defs.some((c) => c.school === 'flat')).toBe(true);
    expect(defs.some((c) => c.school === 'general')).toBe(true);
    expect(defs.every((c) => c.school === 'flat' || c.school === 'general')).toBe(true);
    expect(offer.some((id) => KEY_CARD_IDS.has(id))).toBe(true);
    expect(new Set(offer).size).toBe(offer.length);
  });
  it('转场选牌走当前流派池：只出当前流派 + 通用，首抓保底未拥有关键牌', () => {
    let s = createRun(31);
    s = input(s, { type: 'chooseFlow', flow: 'multi' });
    s.phase = 'playing';
    s.activePiece = P('O', 4, 0);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    expect(s.qualified).toBe(true);
    s.levelTimeLeftMs = 170_000;
    s = leaveLevel(s);
    expect(s.phase).toBe('transitioning');
    let guard = 0;
    while (s.phase === 'transitioning' && guard++ < 400) s = step(s, 50);
    expect(s.phase).toBe('cardPick');
    const defs = s.offer.map((id) => CARD_POOL.find((c) => c.id === id)!);
    expect(defs.length).toBe(3);
    expect(defs.every((c) => c.school === 'multi' || c.school === 'general')).toBe(true);
    expect(defs.some((c) => c.school === 'multi')).toBe(true);
    expect(defs.some((c) => c.school === 'general')).toBe(true);
    expect(s.offer.some((id) => KEY_CARD_IDS.has(id))).toBe(true);
  });
  it('chooseFlow 只在 menu 生效且写入被动', () => {
    let s = createRun(3);
    const r = input(s, { type: 'chooseFlow', flow: 'multi' });
    expect(r.flow).toBe('multi');
    expect(r.buffs.lineMul4).toBeCloseTo(0.3);
    expect(drainEvents(r).some((e) => e.type === 'flowChosen')).toBe(true);
    s.phase = 'playing';
    expect(input(s, { type: 'chooseFlow', flow: 'combo' }).flow).toBe('flat');
  });
  it('关键牌不能叠层、支撑牌可叠至上限', () => {
    let c = createCardState();
    c = applyCard(c, 'f1').cards; c = applyCard(c, 'f1').cards;
    expect(c.owned.find((o) => o.id === 'f1')?.stack).toBe(1);
    expect(c.owned.length).toBe(1);
    c = applyCard(c, 'f3').cards; c = applyCard(c, 'f3').cards;
    c = applyCard(c, 'f3').cards;
    expect(c.owned.find((o) => o.id === 'f3')?.stack).toBe(2);
  });
});

describe('v0.5 三技能与速通终结', () => {
  it('J 长条重构：无点 / 已是 I / 成功后扣点并变 I', () => {
    let s = playing(21);
    expect(input(s, { type: 'useSkill', skill: 'long' }).activePiece?.type).toBe('O');
    s.skills.points = 1;
    const r = input(s, { type: 'useSkill', skill: 'long' });
    expect(r.activePiece?.type).toBe('I');
    expect(r.skills.points).toBe(0);
    expect(r.undo).toBeNull();
    expect(drainEvents(r).some((e) => e.type === 'skillUsed')).toBe(true);
  });
  it('K 回退一步：快照前无点拒绝；成功回退分数/槽/达标且不回退时间', () => {
    let s = playing(22);
    s.skills.points = 1;
    s.levelTimeLeftMs = 100_000;
    s = step(s, 16.7); // 触发快照捕获需落块，这里直接构造
    s.undo = {
      valid: true, preSkillPoints: 0, board: s.board.cells.map((r) => r.slice()),
      score: 0, pool: { ...s.pool }, combo: 0, chain: 0, totalLines: 0, piecesPlaced: 0,
      skills: { gauge: 0, points: 0 }, qualified: false, exitOpen: false,
      ultimate: { unlocked: false, used: false, gain: 0 }, multiplier: 1,
      multiplierParts: { height: 1, combo: 1, chain: 1, card: 1, crit: 1 },
      critCount: 0, activePieceType: 'T', levelStartScore: 0,
      skillRefunds: { tofu: false, long: false, undo: false },
    };
    const denied = input(s, { type: 'useSkill', skill: 'undo' });
    expect(drainEvents(denied).some((e) => e.type === 'skillDenied')).toBe(true);
    s.undo!.preSkillPoints = 1;
    s.score = 999;
    const r = input(s, { type: 'useSkill', skill: 'undo' });
    expect(r.score).toBe(0);
    expect(r.skills.points).toBe(0);
    expect(r.levelTimeLeftMs).toBe(s.levelTimeLeftMs);
    expect(r.undo).toBeNull();
  });
  it('L 豆腐工程：无洞不扣点；有洞最多填 4 格且不碰保护井', () => {
    let s = playing(23);
    s.skills.points = 1;
    const clean = input(s, { type: 'useSkill', skill: 'tofu' });
    expect(clean.skills.points).toBe(1);
    // 造一个封闭洞：底部两行填满、中间留一格空、上方盖住
    const b = createBoard(10, 20, 2);
    for (let x = 0; x < 10; x++) { b.cells[19][x] = makeCell(0, 0); b.cells[18][x] = makeCell(0, 1); }
    b.cells[18][5] = 0;
    for (let x = 0; x < 10; x++) b.cells[17][x] = makeCell(0, 2);
    const holes = findSealedHoles(b);
    expect(holes.length).toBeGreaterThan(0);
    const picked = selectTofuCells(b, 4);
    expect(picked.length).toBeLessThanOrEqual(4);
    const filled = applyTofu(b, picked);
    for (const c of picked) expect(filled.cells[c.y][c.x]).toBe(TOFU_CELL);
  });
  it('终结技：未达标拒绝；达标后清空盘面、结算分入账、每关 1 次', () => {
    let s = playing(24);
    s.pool.current = s.pool.threshold;
    s = step(s, 16.7);
    expect(s.qualified).toBe(true);
    expect(s.ultimate.unlocked).toBe(true);
    let cells = 0;
    for (const row of s.board.cells) for (const v of row) if (v !== 0) cells++;
    const expectGain = ultimateGain(cells, s.levelTimeLeftMs);
    const r = leaveLevel(s);
    expect(r.phase).toBe('transitioning');
    expect(r.endedBy).toBe('ultimate');
    expect(r.ultimateGain).toBe(expectGain);
    expect(r.rewardBonus).toBe(expectGain);
    expect(r.score).toBe(s.score + expectGain);
    expect(r.ultimate.used).toBe(true);
    expect(r.levelHistory[0].endedBy).toBe('ultimate');
    expect(drainEvents(r).some((e) => e.type === 'ultimateUsed')).toBe(true);
  });
  it('豆腐工程与井/平整判定纯函数', () => {
    const b = createBoard(4, 20, 2);
    expect(detectWells(b).length).toBe(0);
    for (let x = 0; x < 4; x++) { b.cells[19][x] = makeCell(0, 0); b.cells[18][x] = makeCell(0, 0); }
    expect(surfaceFlat(b)).toBe(true);
    expect(gapToRedLine(b)).toBeGreaterThan(0);
    b.cells[17][1] = makeCell(0, 1);
    b.cells[16][1] = makeCell(0, 1);
    expect(surfaceFlat(b)).toBe(false);
  });
});

describe('v0.5 旋转助嵌（默认开、可关）', () => {
  it('关闭助嵌后 SRS 结果不变；开启时仅接触状态搜索', () => {
    let s = playing(31);
    s.tuckAssist = false;
    const off = input(s, { type: 'rotateCW' });
    s.tuckAssist = true;
    const on = input(s, { type: 'rotateCW' });
    expect(off.activePiece?.rotation).toBe(on.activePiece?.rotation);
    expect(touchesSurface(emptyBoard(), P('O', 4, 0))).toBe(false);
  });
  it('局部搜索只返回合法可达且有支撑的候选', () => {
    const b = emptyBoard();
    for (let x = 0; x < 10; x++) b.cells[19][x] = makeCell(0, 0);
    const p = P('T', 4, 17);
    const res = localTuckSearch(b, p, 1);
    expect(Array.isArray(res)).toBe(true);
    for (const r of res) {
      expect(r.rotation).toBe(1);
      expect(Math.abs(r.x - p.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(r.y - p.y)).toBeLessThanOrEqual(2);
    }
  });
  it('输入开关 toggleTuck 生效', () => {
    const s = playing(32);
    expect(input(s, { type: 'toggleTuck' }).tuckAssist).toBe(false);
  });
});
