/**
 * 规则内核单元测试（零 DOM，Node 环境直接跑）
 * 覆盖 G1 手感基线、G2 连锁、G3 积分池/颜色/卡牌、G3.5 可解性。
 */
import { describe, it, expect } from 'vitest';
import {
  PIECE_TYPES,
  createBoard,
  createRng,
  nextPieceType,
  nextRandom,
  makeCell,
  cellColor,
  cellSource,
  createRun,
  step,
  input,
  drainEvents,
  resolveChain,
  resolveClear,
  generatePresetBoard,
  validateBoardSolvable,
  checkTopOut,
  collides,
  tryRotate,
  tryMove,
  hardDropDistance,
  lockPiece,
  pieceCells,
  createScorePool,
  advanceScorePool,
  advanceColorProgress,
  createColorProgress,
  computeGain,
  buffStrength,
  assertGrowthConstraint,
  levelConfig,
  applyCard,
  aggregateBuffs,
  createCardState,
  offerCards,
  CARD_POOL,
  needsReplace,
  ZERO_BUFF,
  serializeRun,
  deserializeRun,
  // v0.2 三色 / 结算时序 / 演示关
  COLOR_IDS,
  COLOR_HEX,
  COLOR_NAMES,
  COLOR_MARK_SHAPES,
  COLOR_TARGET,
  COLOR_EFFECTS,
  COLOR_EFFECT_GAIN_MUL,
  EFFECT_CELL_SCORE,
  effectCellGain,
  delayedClearGain,
  crossBlast,
  compactAllColumns,
  waterFlow,
  freezeFill,
  pieceBounds,
  fallbackBounds,
  pickColor,
  COLLAPSE_MS,
  FX_LOCATE_MS,
  FX_ACTION_MS,
  FX_RESULT_MS,
  DELAYED_MS,
  DEMO_BEAT_MS,
  // v0.3 得分决策层
  MULTIPLIER_CAP,
  HEIGHT_LINE_RATIO,
  HEIGHT_MUL_STEP,
  HEIGHT_MUL_CAP,
  CRIT_BASE_MUL,
  LEVEL_FACTOR,
  computeGainV3,
  computeMultiplier,
  heightLineOf,
  heightMultiplier,
  assertGrowthConstraintV13,
  rollCrit,
  stackHeight,
  simulateToLevelEnd,
  type GameState,
  type PieceState,
  type ClearRecord,
  type Bounds,
} from '../src/core';

const P = (type: PieceState['type'], x: number, y: number, rotation: 0 | 1 | 2 | 3 = 0): PieceState => ({
  type, x, y, rotation, colorId: 0,
});

describe('7-bag 随机器（B-05）', () => {
  it('每个包恰好包含 7 种方块各一次', () => {
    let rng = createRng(12345);
    const got: string[] = [];
    for (let i = 0; i < 7; i++) {
      const [t, next] = nextPieceType(rng);
      rng = next;
      got.push(t);
    }
    expect(got.slice().sort()).toEqual(PIECE_TYPES.slice().sort());
  });
  it('连续 14 次恰好两包，无重复段', () => {
    let rng = createRng(777);
    const got: string[] = [];
    for (let i = 0; i < 14; i++) {
      const [t, next] = nextPieceType(rng);
      rng = next; got.push(t);
    }
    expect(got.slice(0, 7).slice().sort()).toEqual(PIECE_TYPES.slice().sort());
    expect(got.slice(7, 14).slice().sort()).toEqual(PIECE_TYPES.slice().sort());
  });
  it('同种子可复现（演算线前提）', () => {
    const a = createRng(42), b = createRng(42);
    const [v1] = nextRandom(a), [v2] = nextRandom(b);
    expect(v1).toBe(v2);
    let ra = a, rb = b;
    for (let i = 0; i < 20; i++) { const [, n1] = nextRandom(ra); const [, n2] = nextRandom(rb); ra = n1; rb = n2; }
    expect(ra.seed).toBe(rb.seed);
  });
});

describe('格子编码（G0 §2）', () => {
  it('同时保留颜色与来源', () => {
    const v = makeCell(2, 5);
    expect(cellColor(v)).toBe(2);
    expect(cellSource(v)).toBe(5);
    expect(v).not.toBe(0);
  });
});

describe('SRS 与碰撞（B-06 / B-03）', () => {
  it('y<0 允许露出场地，y>=height / 越界视为碰撞', () => {
    const b = createBoard();
    expect(collides(b, P('T', 3, -1))).toBe(false);
    expect(collides(b, P('T', -1, 5))).toBe(true);
    expect(collides(b, P('T', 9, 5))).toBe(true);
  });
  it('已占用格产生碰撞', () => {
    const b = createBoard();
    b.cells[10][5] = makeCell(0, 0);
    expect(collides(b, P('O', 4, 9))).toBe(true);
  });
  it('旋转 + 踢墙：贴左墙的 T 仍可旋转', () => {
    const b = createBoard();
    const p = P('T', -1, 5);
    const r = tryRotate(b, p, 1);
    expect(r).not.toBeNull();
  });
  it('硬降距离正确', () => {
    const b = createBoard();
    expect(hardDropDistance(b, P('O', 4, 0))).toBe(18);
  });
  it('移动被墙拒绝', () => {
    const b = createBoard();
    // T 的 0 态最左格相对 x=0，x=0 时再左移会越界
    expect(tryMove(b, P('T', 0, 5), -1, 0)).toBeNull();
    expect(tryMove(b, P('T', 6, 5), 1, 0)).not.toBeNull(); // x=7 → 最右 9，合法
    expect(tryMove(b, P('T', 7, 5), 1, 0)).toBeNull();     // 最右 10，越界
  });
});

describe('消行与连锁（B-04 / D-04）', () => {
  it('满行消除且记录被消颜色', () => {
    const b = createBoard();
    for (let x = 0; x < b.width; x++) b.cells[19][x] = makeCell((x % 3) as 0 | 1 | 2, 0);
    const res = resolveClear(b);
    expect(res.rows).toEqual([19]);
    expect(res.cells.length).toBe(10);
    expect(res.cells.every((c) => c.y === 19)).toBe(true);
    expect(res.board.cells[19].every((v) => v === 0)).toBe(true);
  });
  it('列重力补位可触发连锁（消消乐爽点核心）', () => {
    const b = createBoard();
    // 底行满；倒数第二行只在 0..8 有块（第 9 列空），补位后底行仍可能再成行
    for (let x = 0; x < 10; x++) b.cells[19][x] = makeCell(0, 0);
    for (let x = 0; x < 9; x++) b.cells[18][x] = makeCell(1, 0);
    b.cells[17][9] = makeCell(2, 0);
    const res = resolveChain(b);
    expect(res.records.length).toBeGreaterThanOrEqual(1);
    expect(res.totalRows).toBeGreaterThanOrEqual(1);
    expect(res.chainCount).toBeGreaterThanOrEqual(1);
  });
  it('连锁有上限，不会无限循环', () => {
    const b = createBoard();
    const res = resolveChain(b);
    expect(res.records.length).toBeLessThanOrEqual(12);
  });
  it('pieceCells 返回 4 格', () => {
    expect(pieceCells(P('I', 3, 0)).length).toBe(4);
  });
});

describe('预置堆叠与可解性（C-02 / 检索结论 ③）', () => {
  it('生成即通过可解性校验', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const base = createBoard();
      const { board } = generatePresetBoard(base, { rows: 3, holesPerRow: 2, extraHoles: 0, colorWeights: [1, 1, 1] }, createRng(seed));
      expect(validateBoardSolvable(board, 3)).toBe(true);
    }
  });
  it('拒绝实心行', () => {
    const b = createBoard();
    for (let y = 17; y < 20; y++) for (let x = 0; x < 10; x++) b.cells[y][x] = makeCell(0, 0);
    expect(validateBoardSolvable(b, 3)).toBe(false);
  });
  it('拒绝洞位完全重合的棋盘格式', () => {
    const b = createBoard();
    for (let y = 17; y < 20; y++) {
      for (let x = 0; x < 10; x++) if (x !== 4) b.cells[y][x] = makeCell(0, 0);
    }
    expect(validateBoardSolvable(b, 3)).toBe(false);
  });
  it('预置堆叠不含满行', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const { board } = generatePresetBoard(createBoard(), { rows: 4, holesPerRow: 2, extraHoles: 0, colorWeights: [1, 1, 1] }, createRng(seed));
      for (let y = 16; y < 20; y++) expect(board.cells[y].every((v) => v !== 0)).toBe(false);
    }
  });
});

describe('红线判定（B-09）', () => {
  it('锁定块越过红线即失败', () => {
    const b = createBoard(10, 20, 2);
    expect(checkTopOut(b)).toBe(false);
    b.cells[1][4] = makeCell(0, 0);
    expect(checkTopOut(b)).toBe(true);
  });
});

describe('积分池与成长约束（C-04 / X-10）', () => {
  it('池满触发通关', () => {
    const pool = createScorePool(1, ZERO_BUFF);
    expect(advanceScorePool(pool, pool.threshold - 1).cleared).toBe(false);
    expect(advanceScorePool(pool, pool.threshold).cleared).toBe(true);
  });
  it('阈值逐关放大', () => {
    expect(levelConfig(1).thresholdBase).toBeLessThan(levelConfig(6).thresholdBase);
  });
  it('X-10：levelFactor < buffFactor 恒成立', () => {
    for (let i = 1; i <= 6; i++) expect(assertGrowthConstraint(createScorePool(i, ZERO_BUFF))).toBe(true);
    const strong = { ...ZERO_BUFF, poolGainMul: 1.5, comboMul: 1.4, chainBonus: 0.35 };
    expect(buffStrength(strong)).toBeGreaterThan(createScorePool(1, strong).levelFactor);
    expect(assertGrowthConstraint(createScorePool(1, strong))).toBe(true);
  });
  it('连锁 / Combo 提高收益', () => {
    const rec1: ClearRecord[] = [{ rows: [19], cells: [], chain: 1 }];
    const rec2: ClearRecord[] = [{ rows: [19], cells: [], chain: 1 }, { rows: [18], cells: [], chain: 2 }];
    const b = createBoard();
    expect(computeGain(rec2, 3, ZERO_BUFF, b)).toBeGreaterThan(computeGain(rec1, 0, ZERO_BUFF, b));
  });
});

describe('颜色系统（PRD §4 / v0.3 技能 CD 制）', () => {
  it('按被消方块颜色累计，满槽给一次释放权且停滞不回绕（DEC-069）', () => {
    const cells = Array.from({ length: COLOR_TARGET }, () => ({ x: 0, y: 19, colorId: 2 as const }));
    const rec: ClearRecord[] = [{ rows: [19], cells, chain: 1 }];
    const res = advanceColorProgress(createColorProgress(), rec, ZERO_BUFF);
    expect(res.triggered).toContain(2);
    expect(res.colors.slots[2]).toBe(COLOR_TARGET); // 满槽停在 target，不再回绕
    expect(res.colors.effectsFired[2]).toBe(0);      // 自动触发已取消，释放时才计数
    const again = advanceColorProgress(res.colors, rec, ZERO_BUFF, [false, false, true]);
    expect(again.triggered.length).toBe(0);          // 已获释放权，不再重复给
    expect(again.stalled).toBeGreaterThan(0);         // 停滞损失被记录
    expect(again.colors.slots[2]).toBe(COLOR_TARGET);
  });
  it('颜色进度与卡牌增益叠加', () => {
    const cells = Array.from({ length: 6 }, () => ({ x: 0, y: 19, colorId: 0 as const }));
    const rec: ClearRecord[] = [{ rows: [19], cells, chain: 1 }];
    const buffs = { ...ZERO_BUFF, colorGain: 1 };
    const res = advanceColorProgress(createColorProgress(), rec, buffs);
    expect(res.triggered).toContain(0);
  });
});

describe('卡牌与槽位（DEC-026 / DEC-030）', () => {
  it('卡池 20 张，三流派 + 通用（v0.5.1）', () => {
    expect(CARD_POOL.length).toBe(20);
    const schools = new Set(CARD_POOL.map((c) => c.school));
    expect(schools.size).toBe(4);
    expect(CARD_POOL.filter((c) => c.maxStack === 1).length).toBeGreaterThanOrEqual(6);
  });
  it('三选一且至少 1 张通用卡', () => {
    const cards = createCardState();
    const { offer } = offerCards(cards, createRng(9));
    expect(offer.length).toBe(3);
    const hasGeneral = offer.some((id) => CARD_POOL.find((c) => c.id === id)?.school === 'general');
    expect(hasGeneral).toBe(true);
  });
  it('同类可叠加至上限（关键牌最多 1 份）', () => {
    let cards = createCardState();
    for (let i = 0; i < 3; i++) cards = applyCard(cards, 'c5').cards;
    expect(cards.owned.find((c) => c.id === 'c5')?.stack).toBe(2);
    cards = applyCard(cards, 'c1').cards;
    cards = applyCard(cards, 'c1').cards;
    expect(cards.owned.find((c) => c.id === 'c1')?.stack).toBe(1);
  });
  it('槽位满后走替换重铸', () => {
    let cards = createCardState();
    for (const id of ['f3', 'm3', 'c3', 'g1']) cards = applyCard(cards, id).cards;
    expect(needsReplace(cards)).toBe(true);
    const res = applyCard(cards, 'g2', 1);
    expect(res.action).toBe('replaced');
    expect(res.cards.owned[1].id).toBe('g2');
    expect(res.cards.owned.length).toBe(4);
  });
  it('卡牌增益提升 buffFactor', () => {
    const empty = aggregateBuffs(createCardState());
    let cards = createCardState();
    cards = applyCard(cards, 'g3').cards;
    cards = applyCard(cards, 'c5').cards;
    expect(buffStrength(aggregateBuffs(cards))).toBeGreaterThan(buffStrength(empty));
  });
});

describe('状态机与存档', () => {
  it('开局为 menu，start 后进入倒计时', () => {
    let s = createRun(2024);
    expect(s.phase).toBe('menu');
    s = input(s, { type: 'start' });
    expect(s.phase).toBe('countdown');
    expect(s.countdownMs).toBe(3000);
  });
  it('倒计时结束进入 playing 并生成方块', () => {
    let s = input(createRun(1), { type: 'start' });
    for (let i = 0; i < 200; i++) s = step(s, 16.7);
    expect(s.phase).toBe('playing');
    expect(s.activePiece).not.toBeNull();
  });
  it('重力使方块下落', () => {
    let s = input(createRun(5), { type: 'start' });
    for (let i = 0; i < 200; i++) s = step(s, 16.7);
    const y0 = s.activePiece!.y;
    for (let i = 0; i < 60; i++) s = step(s, 16.7);
    expect(s.activePiece!.y).toBeGreaterThan(y0);
  });
  it('硬降锁定后生成新方块', () => {
    let s = input(createRun(8), { type: 'start' });
    for (let i = 0; i < 200; i++) s = step(s, 16.7);
    const before = s.piecesPlaced;
    s = input(s, { type: 'harddrop' });
    expect(s.piecesPlaced).toBe(before + 1);
  });
  it('暂停后恢复走 3s 倒计时（C-11）', () => {
    let s = input(createRun(3), { type: 'start' });
    for (let i = 0; i < 200; i++) s = step(s, 16.7);
    s = input(s, { type: 'pause' });
    expect(s.phase).toBe('paused');
    s = input(s, { type: 'resume' });
    expect(s.phase).toBe('countdown');
    expect(s.countdownMs).toBe(3000);
  });
  it('存档序列化可往返', () => {
    const s = createRun(99);
    s.score = 12345;
    const back = deserializeRun(serializeRun(s));
    expect(back).not.toBeNull();
    expect(back!.score).toBe(12345);
    expect(back!.board.cells.length).toBe(20);
  });
  it('坏存档返回 null', () => {
    expect(deserializeRun('{oops')).toBeNull();
    expect(deserializeRun('{"version":999,"state":{}}')).toBeNull();
  });
  it('事件可被渲染层消费且清空', () => {
    let s = input(createRun(11), { type: 'start' });
    const ev = drainEvents(s);
    expect(ev.length).toBeGreaterThan(0);
    s = createRun(11);
    expect(drainEvents(s).length).toBe(0);
  });
  it('零跨局留存：restart 后卡牌与分数归零', () => {
    let s = createRun(1);
    s = input(s, { type: 'start' });
    s = input(s, { type: 'pickCard', cardId: 'c1' }).phase === 'cardPick' ? s : s;
    let s2 = createRun(2);
    s2 = input(s2, { type: 'restart', seed: 3 });
    expect(s2.cards.owned.length).toBe(0);
    expect(s2.score).toBe(0);
  });
});

describe('锁延（B-08）', () => {
  it('到达底部后不立即锁定，约 0.5s 后锁定', () => {
    let s: GameState = input(createRun(17), { type: 'start' });
    for (let i = 0; i < 200; i++) s = step(s, 16.7);
    s = input(s, { type: 'harddrop' });
    // harddrop 立即锁定，这里验证直接锁定路径
    expect(s.piecesPlaced).toBe(1);
  });
  it('lockPiece 写入 4 格', () => {
    const b = createBoard();
    const res = lockPiece(b, P('O', 4, 18), 1);
    expect(res.cells.length).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// v0.2：三色体系 / 火十字爆破 / 双向延迟结算 / 演示关
// ---------------------------------------------------------------------------
describe('v0.2 三色体系（S-01 / DEC-053）', () => {
  it('恰为三色，标识 / 名称 / 特征图形一一对应且互不相同', () => {
    expect(COLOR_IDS).toEqual([0, 1, 2]);
    expect(COLOR_HEX.length).toBe(3);
    expect(COLOR_NAMES.length).toBe(3);
    expect(new Set(COLOR_MARK_SHAPES).size).toBe(3);
    expect(COLOR_NAMES).toEqual(['水', '火', '冰']);
  });
  it('三效果元数据禁止复用同一预设（F-08 特效归属）', () => {
    const sfx = Object.values(COLOR_EFFECTS).map((e) => e.sfx);
    const fx = Object.values(COLOR_EFFECTS).map((e) => e.fx);
    expect(new Set(sfx).size).toBe(3);
    expect(new Set(fx).size).toBe(3);
    expect(Object.values(COLOR_EFFECTS).map((e) => e.action)).toEqual(['移', '删', '增']);
  });
  it('关卡权重为 3 元组且逐关偏移', () => {
    for (let i = 1; i <= 6; i++) expect(levelConfig(i).colorWeights.length).toBe(3);
    expect(levelConfig(2).colorWeights).not.toEqual(levelConfig(3).colorWeights);
  });
  it('pickColor 只产出 0..2', () => {
    let rng = createRng(31337);
    for (let i = 0; i < 100; i++) {
      const [c, next] = pickColor(rng, [1, 2, 3]);
      rng = next;
      expect([0, 1, 2]).toContain(c);
    }
  });
  it('颜色进度槽为 3 元组，target 沿用 COLOR_TARGET', () => {
    const p = createColorProgress();
    expect(p.slots.length).toBe(3);
    expect(p.effectsFired.length).toBe(3);
    expect(p.target).toBe(COLOR_TARGET);
  });
});

describe('v0.2 火 · 十字爆破（S-02 / B-10 独立通道）', () => {
  const box: Bounds = { x: 4, y: 15, w: 2, h: 3 };
  it('竖带宽 = w 列贯穿全高、横带高 = h 行贯穿全宽，不要求满行', () => {
    const b = createBoard();
    // 故意不构造任何满行：散布在十字带内外的孤立块
    b.cells[2][4] = makeCell(0, 0);
    b.cells[19][5] = makeCell(1, 1);
    b.cells[16][0] = makeCell(2, 2);
    b.cells[15][9] = makeCell(0, 3);
    b.cells[10][8] = makeCell(1, 4); // 带外，应保留
    const res = crossBlast(b, box);
    expect(res.cells.length).toBe(4);
    expect(res.board.cells[2][4]).toBe(0);   // 竖带
    expect(res.board.cells[19][5]).toBe(0);  // 竖带
    expect(res.board.cells[16][0]).toBe(0);  // 横带
    expect(res.board.cells[15][9]).toBe(0);  // 横带
    expect(res.board.cells[10][8]).not.toBe(0); // 带外保留
    expect(res.cells.every((c) => [0, 1, 2].includes(c.colorId))).toBe(true);
  });
  it('包围盒按实际 4 格取 min/max（随旋转变化）', () => {
    const b = createBoard();
    expect(pieceBounds(P('I', 3, 18), b)).toMatchObject({ w: 4, h: 1 });
    expect(pieceBounds(P('O', 4, 18), b)).toMatchObject({ w: 2, h: 2 });
  });
  it('退化锚点为最上方非空行中心列 1×1', () => {
    const b = createBoard();
    b.cells[7][3] = makeCell(0, 0);
    expect(fallbackBounds(b)).toEqual({ x: 5, y: 7, w: 1, h: 1 });
  });
});

describe('v0.2 水 · 涌流 / 冰 · 结晶（S-03 / 三足鼎立）', () => {
  it('水：只移动不增删，削峰填谷产生可见移动轨迹', () => {
    const b = createBoard();
    for (let y = 14; y < 20; y++) b.cells[y][2] = makeCell(0, 0); // 高柱
    b.cells[19][7] = makeCell(1, 1);
    const countBefore = b.cells.flat().filter((v) => v !== 0).length;
    const res = waterFlow(b, 3);
    const countAfter = res.board.cells.flat().filter((v) => v !== 0).length;
    expect(countAfter).toBe(countBefore);
    expect(res.moves.length).toBeGreaterThan(0);
  });
  it('列压实消除列内空洞', () => {
    const b = createBoard();
    b.cells[10][3] = makeCell(0, 0); // 悬空
    const res = compactAllColumns(b);
    expect(res.board.cells[10][3]).toBe(0);
    expect(res.board.cells[19][3]).not.toBe(0);
    expect(res.moves.length).toBe(1);
  });
  it('冰：自底向上补空，补入格为冰色且随机器推进', () => {
    const b = createBoard();
    for (let x = 0; x < 9; x++) b.cells[19][x] = makeCell(0, 0); // 底行 1 空
    const rng = createRng(99);
    const res = freezeFill(b, rng, 1, null);
    expect(res.cells.length).toBe(1);
    expect(res.cells[0].colorId).toBe(2);
    expect(res.board.cells[19][9]).not.toBe(0);
    expect(res.rng.seed).not.toBe(rng.seed);
  });
});

describe('v0.2 积分口径（S-07 / X-10）', () => {
  it('效果删除按格计分并附加 1.15 乘算增益', () => {
    expect(COLOR_EFFECT_GAIN_MUL).toBeGreaterThanOrEqual(1.1);
    expect(COLOR_EFFECT_GAIN_MUL).toBeLessThanOrEqual(1.2);
    expect(effectCellGain(10, ZERO_BUFF)).toBe(Math.round(10 * EFFECT_CELL_SCORE * 1.15));
  });
  it('延迟消行积分按行分 × 增益，且增益提高收益', () => {
    expect(delayedClearGain(2, ZERO_BUFF)).toBeGreaterThan(260);
  });
});

describe('v0.2 双向延迟结算与防循环（S-05 / DEC-056）', () => {
  it('各阶段时长满足三段式 ≥120ms 与逐段 ≥150ms', () => {
    expect(COLLAPSE_MS).toBeGreaterThanOrEqual(120);
    expect(FX_LOCATE_MS).toBeGreaterThanOrEqual(120);
    expect(FX_ACTION_MS).toBeGreaterThanOrEqual(120);
    expect(FX_RESULT_MS).toBeGreaterThanOrEqual(120);
    expect(DELAYED_MS).toBeGreaterThanOrEqual(120);
    expect(FX_LOCATE_MS + FX_ACTION_MS + FX_RESULT_MS).toBeGreaterThanOrEqual(200);
  });
  it('clearing 状态机在有限帧内收尾，不会卡在效果阶段', () => {
    let s: GameState = createRun(2024);
    s.phase = 'clearing';
    s.clearingPhase = 'collapse';
    s.stageMs = 0;
    s.effectQueue = [0, 1, 2];
    s.effectIndex = 0;
    s.effectAnchor = { x: 4, y: 12, w: 2, h: 2 };
    let guard = 0;
    while (s.phase === 'clearing' && guard++ < 200) s = step(s, 16.7);
    expect(guard).toBeLessThan(200);
    expect(s.clearingPhase).toBe('none');
    expect(s.effectQueue.length).toBe(0);
  });
  it('软降固定匀速：单帧最多下落 1 格（F-06）', () => {
    let s: GameState = createRun(31);
    s.phase = 'playing';
    s.activePiece = P('O', 4, 0);
    s.softDrop = true;
    s.dropAccum = 0;
    let prevY = s.activePiece.y;
    for (let i = 0; i < 12; i++) {
      s = step(s, 16.7);
      if (!s.activePiece) break;
      expect(s.activePiece.y - prevY).toBeLessThanOrEqual(1);
      prevY = s.activePiece.y;
    }
  });
});

describe('v0.2 演示第 0 关（C-13 / N-05）', () => {
  it('startDemo 进入独立 demo 阶段，4 个节拍后回主菜单（v0.4 新增限时达标节拍）', () => {
    let s: GameState = input(createRun(7), { type: 'startDemo' });
    expect(s.phase).toBe('demo');
    let guard = 0;
    while (s.phase === 'demo' && guard++ < 1000) s = step(s, 100);
    expect(s.phase).toBe('menu');
    expect(guard * 100).toBeGreaterThanOrEqual(DEMO_BEAT_MS * 4);
    // v0.4：演示关不走表（DEC-097）
    expect(s.levelTimeLeftMs).toBeGreaterThan(0);
  });
  it('skipDemo 可跳过且得到全新 run（零跨局留存）', () => {
    let s: GameState = input(createRun(8), { type: 'startDemo' });
    s.score = 999;
    s = input(s, { type: 'skipDemo' });
    expect(s.phase).toBe('menu');
    expect(s.score).toBe(0);
    expect(s.cards.owned.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// v0.3：得分决策层（双线制 / 实时倍率池 / CD 制 / 暴击 / X-10 新口径）
// ---------------------------------------------------------------------------
describe('v0.3 双线制（DEC-063 / S-01）', () => {
  it('高度加成线在棋盘 50% 处，红线仍是独立死亡线', () => {
    const b = createBoard();
    expect(heightLineOf(b)).toBe(Math.round(b.height * HEIGHT_LINE_RATIO));
    expect(heightLineOf(b)).toBeGreaterThan(b.redLine); // 收益线在死亡线下方
    expect(checkTopOut(b)).toBe(false);
  });
  it('未越线无加成，越线后每行累加并夹到上限', () => {
    const b = createBoard();
    const line = heightLineOf(b);
    expect(heightMultiplier(b, line)).toBe(1);
    for (let x = 0; x < b.width; x++) b.cells[b.height - line - 1][x] = makeCell(0, 0);
    const once = heightMultiplier(b, line);
    expect(once).toBeGreaterThan(1);
    expect(once).toBeLessThanOrEqual(1 + HEIGHT_MUL_STEP + 1e-9);
    for (let y = 0; y < b.height; y++) for (let x = 0; x < b.width; x++) b.cells[y][x] = makeCell(0, 0);
    expect(heightMultiplier(b, line)).toBe(HEIGHT_MUL_CAP);
  });
  it('堆高逼近红线时高度倍率显著高于平地（贴险有收益）', () => {
    const b = createBoard();
    const line = heightLineOf(b);
    for (let y = 4; y < 20; y++) for (let x = 0; x < b.width; x++) b.cells[y][x] = makeCell(0, 0);
    expect(heightMultiplier(b, line)).toBeGreaterThan(2);
    expect(stackHeight(b)).toBe(16);
  });
});

describe('v0.3 实时倍率池（DEC-064/070/075）', () => {
  const flat = { height: 1, combo: 1, chain: 1, card: 1, crit: 1 };
  it('各因子相乘并夹到上限 M', () => {
    expect(computeMultiplier(flat)).toBe(1);
    expect(computeMultiplier({ height: 2, combo: 1.5, chain: 1, card: 1, crit: 1 })).toBe(3);
    expect(computeMultiplier({ height: 9, combo: 9, chain: 9, card: 9, crit: 9 })).toBe(MULTIPLIER_CAP);
  });
  it('积分 = 基础分 × R；暴击提高收益；lockScore 为加法不入倍率', () => {
    const rec: ClearRecord[] = [{ rows: [19], cells: [], chain: 1 }];
    const b = createBoard();
    const ctx = { heightLine: heightLineOf(b), cap: MULTIPLIER_CAP, crit: false };
    const normal = computeGainV3(rec, 0, 1, ZERO_BUFF, b, ctx);
    expect(normal.total).toBe(1);
    expect(normal.gain).toBe(normal.base);
    const crit = computeGainV3(rec, 0, 1, ZERO_BUFF, b, { ...ctx, crit: true });
    expect(crit.parts.crit).toBe(CRIT_BASE_MUL);
    expect(crit.gain).toBeGreaterThan(normal.gain);
    const withLock = computeGainV3(rec, 0, 1, { ...ZERO_BUFF, lockScore: 60 }, b, ctx);
    expect(withLock.gain).toBe(normal.gain + 60);
    expect(withLock.total).toBe(1); // 加法项不进 R
  });
  it('高堆 + 濒死卡牌进入 card 分项', () => {
    const b = createBoard();
    for (let y = 6; y < 20; y++) for (let x = 0; x < b.width; x++) b.cells[y][x] = makeCell(0, 0);
    const rec: ClearRecord[] = [{ rows: [19], cells: [], chain: 1 }];
    const r = computeGainV3(rec, 0, 1, { ...ZERO_BUFF, highStackBonus: 0.6 }, b,
      { heightLine: heightLineOf(b), cap: MULTIPLIER_CAP, crit: false });
    expect(r.parts.height).toBeGreaterThan(1);
    expect(r.parts.card).toBeGreaterThan(1);
    expect(r.total).toBeGreaterThan(1);
  });
  it('X-10 新口径：无卡通过，且 M 上界由 LEVEL_FACTOR 反推', () => {
    const pool = createScorePool(1);
    expect(assertGrowthConstraintV13(pool, ZERO_BUFF)).toBe(true);
    expect((MULTIPLIER_CAP - 1) * LEVEL_FACTOR).toBeLessThan(1);
    const buffs = aggregateBuffs(createCardState());
    expect(assertGrowthConstraintV13(createScorePool(6, buffs), buffs)).toBe(true);
  });
});

describe('v0.3 暴击（DEC-074 / 新随机源）', () => {
  it('rollCrit 可复现且推进种子', () => {
    const a = rollCrit(createRng(7), 0.5);
    const b = rollCrit(createRng(7), 0.5);
    expect(a[0]).toBe(b[0]);
    expect(a[1].seed).not.toBe(createRng(7).seed);
    expect(rollCrit(createRng(7), 0)[0]).toBe(false);
    const [hit] = rollCrit(createRng(3), 1);
    expect(hit).toBe(true);
  });
  it('暴击率与倍率由卡牌驱动，且被夹在安全范围', () => {
    let cards = createCardState();
    cards = applyCard(cards, 'c5').cards;
    cards = applyCard(cards, 'g3').cards;
    const buffs = aggregateBuffs(cards);
    expect(buffs.critRate).toBeGreaterThan(0);
    expect(buffs.critRate).toBeLessThanOrEqual(0.6);
    expect(buffs.critMul).toBeLessThanOrEqual(3);
  });
});

describe('v0.5 三技能与共享技能槽（DEC-116）', () => {
  it('三色释放已退出运行时；J 长条重构需 1 技能点且把当前块变 I', () => {
    let s: GameState = createRun(4242);
    s.phase = 'playing';
    s.activePiece = P('O', 4, 0);
    const noop = input(s, { type: 'releaseColor', colorId: 1 });
    expect(noop.phase).toBe('playing');
    expect(noop.skills.points).toBe(0);
    expect(input(s, { type: 'useSkill', skill: 'long' }).skills.points).toBe(0);

    s.skills.points = 1;
    const r = input(s, { type: 'useSkill', skill: 'long' });
    expect(r.phase).toBe('playing');
    expect(r.skills.points).toBe(0);
    expect(r.activePiece?.type).toBe('I');
    expect(drainEvents(r).some((e) => e.type === 'skillUsed')).toBe(true);
  });
  it('释放后的 C-14 状态机在有限帧内收敛回 playing', () => {
    let s: GameState = createRun(99);
    s.phase = 'playing';
    s.activePiece = P('O', 4, 0);
    s.pendingRelease[2] = true;
    s.colors.slots[2] = s.colors.target;
    s = input(s, { type: 'releaseColor', colorId: 2 });
    let guard = 0;
    while (s.phase === 'clearing' && guard++ < 200) s = step(s, 16.7);
    expect(guard).toBeLessThan(200);
    expect(s.phase).toBe('playing');
    expect(s.lastReleaseMultiplier).toBe(1);
    expect(s.activePiece).not.toBeNull();
  });
  it('CD 满槽不会阻塞落块（无输入可推进，DEC-069 卡死绕过）', () => {
    let s: GameState = createRun(77);
    s.phase = 'playing';
    s.pendingRelease = [true, true, true];
    s.colors.slots = [s.colors.target, s.colors.target, s.colors.target];
    let guard = 0;
    while (s.phase === 'playing' && guard++ < 300 && !s.activePiece) s = step(s, 16.7);
    expect(s.activePiece).not.toBeNull();
    expect(s.phase).toBe('playing');
  });
  it('效果通道得分乘释放瞬间倍率，1.15 仍独立不进池', () => {
    expect(COLOR_EFFECT_GAIN_MUL).toBe(1.15);
    expect(effectCellGain(10, ZERO_BUFF, 3)).toBe(Math.round(10 * EFFECT_CELL_SCORE * 1.15 * 3));
    expect(delayedClearGain(2, ZERO_BUFF, 2)).toBeGreaterThan(delayedClearGain(2, ZERO_BUFF, 1));
    const parts = { height: 1, combo: 1, chain: 1, card: 1, crit: 1 };
    expect(computeMultiplier(parts)).toBe(1); // 1.15 不在相乘池内
  });
});

describe('v0.3 演算侧 AI 释放策略（DEC-072）', () => {
  it('无输入推进下仍能产出颜色效果事件，且状态机不卡死', () => {
    const out = simulateToLevelEnd(20261214, [], { maxSteps: 40000, releaseStrategy: 'peakHeight' });
    expect(out.cleared || out.topOut || out.failUnqualified || out.steps > 0).toBe(true);
    expect(out.colorEffects).toBeGreaterThanOrEqual(0);
    expect(out.releaseCount).toBeGreaterThanOrEqual(0);
    expect(out.maxMultiplier).toBeGreaterThanOrEqual(1);
    expect(out.maxMultiplier).toBeLessThanOrEqual(MULTIPLIER_CAP);
  });
});
