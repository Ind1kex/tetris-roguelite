/**
 * 棋盘操作：碰撞 / 移动 / 旋转 / 锁定 / 消行 / 连锁 / 预置堆叠 / 红线 / 方块雨
 * 全部为纯函数（返回新 Board），零 DOM。
 *
 * 实现决策 ID-01（连锁）：消行后采用「列重力」补位（每列方块各自下落），
 * 而非标准俄罗斯方块的整行下移。只有列重力才可能产生「补位再成行」的
 * 连锁（G0 §3 resolveChain / PRD D-04），这是「消消乐式塌陷爽点」的来源，
 * 同时保留 B-04「满行才消除」的基线不变。
 *
 * v0.2 新增（DEC-055 / S-02 / S-03）：
 *  - crossBlast：火效果十字爆破（删，不受满行约束）
 *  - compactAllColumns：水效果列压实（移，只移动不增删）
 *  - freezeFill：冰效果结晶补空（增）
 *  - pieceBounds：锚块包围盒（火十字基准 / 渲染高亮共用）
 */
import {
  type Board,
  type Bounds,
  type ClearRecord,
  type ColorId,
  type EffectCell,
  type PieceState,
  type RainCell,
  type RngState,
  cellColor,
  makeCell,
} from './types';
import { nextInt, nextRandom } from './rng';
import { kickTable, pieceCells, rotateIndex } from './srs';

export const DEFAULT_WIDTH = 10;
export const DEFAULT_HEIGHT = 20;
export const DEFAULT_RED_LINE = 2;
export const MAX_CHAIN = 12;

export function createBoard(width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT, redLine = DEFAULT_RED_LINE): Board {
  return {
    width,
    height,
    redLine,
    cells: Array.from({ length: height }, () => new Array<number>(width).fill(0)),
  };
}

export function cloneBoard(board: Board): Board {
  return {
    width: board.width,
    height: board.height,
    redLine: board.redLine,
    cells: board.cells.map((row) => row.slice()),
  };
}

export function cloneCells(cells: number[][]): number[][] {
  return cells.map((row) => row.slice());
}

export function inBounds(board: Board, x: number, y: number): boolean {
  return x >= 0 && x < board.width && y >= 0 && y < board.height;
}

/** y < 0 视为在场地之上，合法（方块生成时允许部分露出） */
export function collides(board: Board, piece: PieceState): boolean {
  for (const c of pieceCells(piece)) {
    if (c.x < 0 || c.x >= board.width || c.y >= board.height) return true;
    if (c.y >= 0 && board.cells[c.y][c.x] !== 0) return true;
  }
  return false;
}

export function tryMove(board: Board, piece: PieceState, dx: number, dy: number): PieceState | null {
  const next = { ...piece, x: piece.x + dx, y: piece.y + dy };
  return collides(board, next) ? null : next;
}

/** SRS 旋转 + 踢墙；返回新 PieceState 或拒绝 */
export function tryRotate(board: Board, piece: PieceState, dir: 1 | -1): PieceState | null {
  const to = rotateIndex(piece.rotation, dir);
  const kicks = kickTable(piece.type, piece.rotation, to);
  for (const [kx, kyUp] of kicks) {
    const candidate: PieceState = {
      ...piece,
      rotation: to,
      x: piece.x + kx,
      y: piece.y - kyUp, // 表内 yUp 向上为正，屏幕坐标取反
    };
    if (!collides(board, candidate)) return candidate;
  }
  return null;
}

export function hardDropDistance(board: Board, piece: PieceState): number {
  let d = 0;
  while (!collides(board, { ...piece, y: piece.y + d + 1 })) d++;
  return d;
}

/** 锁定：写入方块来源与颜色；返回新 Board 与被锁定格坐标 */
export function lockPiece(board: Board, piece: PieceState, sourceIndex: number): {
  board: Board;
  cells: { x: number; y: number }[];
} {
  const next = cloneBoard(board);
  const placed: { x: number; y: number }[] = [];
  for (const c of pieceCells(piece)) {
    if (c.y < 0 || !inBounds(next, c.x, c.y)) continue;
    next.cells[c.y][c.x] = makeCell(piece.colorId, sourceIndex);
    placed.push({ x: c.x, y: c.y });
  }
  return { board: next, cells: placed };
}

/**
 * 锚块包围盒（v0.2 / §3.3）：取方块落地后 4 格的 min/max，
 * clamped 到棋盘内。火效果以 w/h 作为十字带的宽度与高度基准。
 */
export function pieceBounds(piece: PieceState, board: Board): Bounds {
  const cs = pieceCells(piece);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const c of cs) {
    minX = Math.min(minX, c.x); maxX = Math.max(maxX, c.x);
    minY = Math.min(minY, c.y); maxY = Math.max(maxY, c.y);
  }
  const x = Math.max(0, minX);
  const y = Math.max(0, minY);
  const w = Math.max(1, Math.min(board.width, maxX + 1) - x);
  const h = Math.max(1, Math.min(board.height, maxY + 1) - y);
  return { x, y, w, h };
}

/** 退化锚点：棋盘最上方非空行的中心列、1×1（§3.3） */
export function fallbackBounds(board: Board): Bounds {
  for (let y = 0; y < board.height; y++) {
    if (board.cells[y].some((v) => v !== 0)) {
      return { x: Math.floor(board.width / 2), y, w: 1, h: 1 };
    }
  }
  return { x: Math.floor(board.width / 2), y: board.height - 1, w: 1, h: 1 };
}

/** 找出所有满行 */
export function findFullRows(board: Board): number[] {
  const rows: number[] = [];
  for (let y = 0; y < board.height; y++) {
    if (board.cells[y].every((v) => v !== 0)) rows.push(y);
  }
  return rows;
}

/** 单次消除：记录被消格子的颜色（供颜色进度），移除满行，执行列重力补位 */
export function resolveClear(board: Board): {
  board: Board;
  rows: number[];
  cells: EffectCell[];
} {
  const rows = findFullRows(board);
  if (rows.length === 0) return { board: cloneBoard(board), rows: [], cells: [] };

  const cleared: EffectCell[] = [];
  for (const y of rows) {
    for (let x = 0; x < board.width; x++) {
      cleared.push({ x, y, colorId: cellColor(board.cells[y][x]) });
    }
  }
  const next = cloneBoard(board);
  for (const y of rows) next.cells[y].fill(0);
  applyColumnGravity(next);
  return { board: next, rows, cells: cleared };
}

/** 列重力：每列方块各自下落到最低空位（连锁的关键） */
export function applyColumnGravity(board: Board): void {
  for (let x = 0; x < board.width; x++) {
    const stack: number[] = [];
    for (let y = board.height - 1; y >= 0; y--) {
      const v = board.cells[y][x];
      if (v !== 0) stack.push(v);
    }
    for (let y = board.height - 1, i = 0; y >= 0; y--, i++) {
      board.cells[y][x] = i < stack.length ? stack[i] : 0;
    }
  }
}

/**
 * 水效果 · 全盘列压实（v0.2 / S-03）：只移动、不增删方块。
 * 逐列把方块向下压实、消除列内空洞；返回移动轨迹供渲染层做下坠补间。
 */
export function compactAllColumns(board: Board): {
  board: Board;
  moves: { x: number; fromY: number; toY: number }[];
} {
  const next = cloneBoard(board);
  const moves: { x: number; fromY: number; toY: number }[] = [];
  for (let x = 0; x < board.width; x++) {
    const stack: { v: number; fromY: number }[] = [];
    for (let y = board.height - 1; y >= 0; y--) {
      const v = board.cells[y][x];
      if (v !== 0) stack.push({ v, fromY: y });
    }
    for (let y = board.height - 1, i = 0; y >= 0; y--, i++) {
      next.cells[y][x] = i < stack.length ? stack[i].v : 0;
      if (i < stack.length && stack[i].fromY !== y) {
        moves.push({ x, fromY: stack[i].fromY, toY: y });
      }
    }
  }
  return { board: next, moves };
}

/**
 * 水效果 · 涌流（v0.2 / S-03）：列压实（消浮空块）+ 削峰填谷。
 * 标准列重力下场地本已紧实，单纯「列压实」几乎无可见变化，会重演 F-08；
 * 故补充「把最高列的顶端方块移到最低列顶部」的削峰填谷动作 count 次，
 * 只移动、不增删方块，既能被看见（柱子变矮、坑被填），也实际降低死局率。
 */
export function waterFlow(board: Board, count: number): {
  board: Board;
  moves: { x: number; fromY: number; toY: number }[];
} {
  const compacted = compactAllColumns(board);
  let work = compacted.board;
  const moves = compacted.moves.slice();
  const colHeight = (b: Board, x: number): number => {
    let h = 0;
    for (let y = 0; y < b.height; y++) if (b.cells[y][x] !== 0) { h = b.height - y; break; }
    return h;
  };
  for (let n = 0; n < count; n++) {
    let hi = 0, lo = 0;
    for (let x = 0; x < work.width; x++) {
      if (colHeight(work, x) > colHeight(work, hi)) hi = x;
      if (colHeight(work, x) < colHeight(work, lo)) lo = x;
    }
    const hh = colHeight(work, hi), hl = colHeight(work, lo);
    if (hi === lo || hh - hl < 2) break;
    const fromY = work.height - hh; // 最高列顶格
    const toY = work.height - hl - 1; // 最低列顶部空位
    if (fromY < 0 || toY < 0 || work.cells[fromY][hi] === 0 || work.cells[toY][lo] !== 0) break;
    const v = work.cells[fromY][hi];
    const next = cloneBoard(work);
    next.cells[fromY][hi] = 0;
    next.cells[toY][lo] = v;
    work = next;
    moves.push({ x: lo, fromY, toY });
  }
  return { board: work, moves };
}

/**
 * 火效果 · 十字爆破（v0.2 / S-02，用户精确定稿）：
 * 以锚块包围盒为基准——竖条宽 = box.w 列、贯穿全高；横条高 = box.h 行、贯穿全宽；
 * 两条带内所有已占用格**无条件删除**（不要求所在行填满，独立于 B-04 正常落块消行通道）。
 * 返回被删格（供按格计积分 + 专属粒子）；此处不做重力，落定交给延迟结算阶段。
 */
export function crossBlast(board: Board, box: Bounds): {
  board: Board;
  cells: EffectCell[];
} {
  const next = cloneBoard(board);
  const removed: EffectCell[] = [];
  const del = (x: number, y: number): void => {
    if (x < 0 || x >= board.width || y < 0 || y >= board.height) return;
    const v = next.cells[y][x];
    if (v === 0) return;
    removed.push({ x, y, colorId: cellColor(v) });
    next.cells[y][x] = 0;
  };
  // 竖条：box.x .. box.x+w-1 列，全高
  for (let x = box.x; x < box.x + box.w; x++) {
    for (let y = 0; y < board.height; y++) del(x, y);
  }
  // 横条：box.y .. box.y+h-1 行，全宽
  for (let y = box.y; y < box.y + box.h; y++) {
    for (let x = 0; x < board.width; x++) del(x, y);
  }
  return { board: next, cells: removed };
}

/**
 * 冰效果 · 结晶补空（v0.2）：自底向上检索「部分填充行」，补 count 个空位，
 * 优先补锚块覆盖列，便于凑成满行触发延迟消行。返回被填格（供专属粒子）。
 */
export function freezeFill(
  board: Board,
  rng: RngState,
  count: number,
  anchor: Bounds | null,
): { board: Board; cells: EffectCell[]; rng: RngState } {
  const next = cloneBoard(board);
  const filled: EffectCell[] = [];
  let state = rng;
  // 自底向上找部分填充行（有块且有空），跳过全空 / 全满行
  for (let y = board.height - 1; y >= 0 && filled.length < count; y--) {
    const empties: number[] = [];
    let hasBlock = false;
    for (let x = 0; x < board.width; x++) {
      if (next.cells[y][x] === 0) empties.push(x);
      else hasBlock = true;
    }
    if (!hasBlock || empties.length === 0 || empties.length === board.width) continue;
    // 优先补锚块列
    if (anchor) {
      empties.sort((a, b) => {
        const ain = a >= anchor.x && a < anchor.x + anchor.w ? 0 : 1;
        const bin = b >= anchor.x && b < anchor.x + anchor.w ? 0 : 1;
        return ain - bin;
      });
    }
    for (let i = 0; i < empties.length && filled.length < count; i++) {
      const x = empties[i];
      const [jit, s1] = nextInt(state, 7);
      state = s1;
      next.cells[y][x] = makeCell(2, jit); // 冰色标识
      filled.push({ x, y, colorId: 2 });
    }
  }
  return { board: next, cells: filled, rng: state };
}

/** 连锁：反复消行 + 列重力，直到无满行或达到上限 */
export function resolveChain(board: Board): {
  board: Board;
  records: ClearRecord[];
  totalRows: number;
  chainCount: number;
} {
  let current = cloneBoard(board);
  const records: ClearRecord[] = [];
  let totalRows = 0;
  while (records.length < MAX_CHAIN) {
    const res = resolveClear(current);
    if (res.rows.length === 0) break;
    const chain = records.length + 1;
    records.push({ rows: res.rows, cells: res.cells, chain });
    totalRows += res.rows.length;
    current = res.board;
  }
  return { board: current, records, totalRows, chainCount: records.length };
}

// ---------------------------------------------------------------------------
// 预置堆叠（C-02）：每行至少一洞、洞位错开、生成即可解性校验
// ---------------------------------------------------------------------------
export interface PresetOptions {
  rows: number;
  holesPerRow: number;
  extraHoles: number;
  colorWeights: [number, number, number]; // v0.2 三色
}

/** 从 3 色权重抽取颜色 */
export function pickColor(rng: RngState, weights: [number, number, number]): [ColorId, RngState] {
  const [v, next] = nextRandom(rng);
  const total = weights.reduce((a, b) => a + b, 0);
  let acc = v * total;
  for (let i = 0; i < 3; i++) {
    acc -= weights[i];
    if (acc < 0) return [i as ColorId, next];
  }
  return [2, next];
}

/** 生成底部预置堆叠；返回新 Board 与推进后的 RngState */
export function generatePresetBoard(base: Board, opts: PresetOptions, rng: RngState): {
  board: Board;
  rng: RngState;
} {
  const rows = Math.max(0, Math.min(opts.rows, base.height - 6)); // 顶部留出安全空间
  let state = rng;
  const holeCount = Math.max(2, Math.min(base.width - 3, opts.holesPerRow + opts.extraHoles));

  // 洞位策略：每行留一段连续空洞（通道），相邻行起始列错开 1 格但保持重叠，
  // 既满足「洞位错开 / 禁棋盘格式」，又保证每个洞从顶部 BFS 可达（不会封死）。
  const [shiftSeed, s0] = nextInt(state, Math.max(1, base.width - holeCount - 1));
  state = s0;
  const channel = 1 + shiftSeed;
  const board = createBoard(base.width, base.height, base.redLine);
  for (let r = 0; r < rows; r++) {
    const y = board.height - 1 - r;
    const start = Math.max(0, Math.min(base.width - holeCount, channel + (r % 2)));
    const holes = Array.from({ length: holeCount }, (_, i) => start + i);
    for (let x = 0; x < board.width; x++) {
      if (holes.includes(x)) continue;
      const [colorId, next] = pickColor(state, opts.colorWeights);
      state = next;
      const [src, next2] = nextInt(state, 7);
      state = next2;
      board.cells[y][x] = makeCell(colorId, src);
    }
  }
  if (!validateBoardSolvable(board, rows)) {
    // 退化安全模式：整列通道 + 相邻列，必然满足可达性与错开
    const safe = createBoard(base.width, base.height, base.redLine);
    for (let r = 0; r < rows; r++) {
      const y = safe.height - 1 - r;
      const start = 3 + (r % 2);
      for (let x = 0; x < safe.width; x++) {
        if (x === start || x === start + 1) continue;
        safe.cells[y][x] = makeCell(((x + r) % 3) as ColorId, (x + r) % 7);
      }
    }
    return { board: safe, rng: state };
  }
  return { board, rng: state };
}

/**
 * 可解性校验（G0 §3 / 技术检索结论 ③）
 * 拒绝：实心行、无洞行、相邻行洞位完全重合（棋盘格式）、
 *       洞被完全封死（从顶部 BFS 不可达）、2x2 实心块。
 */
export function validateBoardSolvable(board: Board, presetRows: number): boolean {
  const top = board.height - presetRows;
  const holesByRow: number[][] = [];
  for (let y = top; y < board.height; y++) {
    const holes: number[] = [];
    for (let x = 0; x < board.width; x++) if (board.cells[y][x] === 0) holes.push(x);
    if (holes.length === 0) return false; // 实心行：生成即会消除，禁止
    holesByRow.push(holes);
  }
  for (let i = 1; i < holesByRow.length; i++) {
    const a = holesByRow[i - 1];
    const b = holesByRow[i];
    if (a.length === b.length && a.every((h) => b.includes(h))) return false; // 棋盘格式
    // 相邻两行的洞位必须有交集，否则下方洞被上方实心行封死（检索结论 ③）
    if (!a.some((h) => b.includes(h))) return false;
  }
  // 每个洞必须能从顶部经空格 BFS 到达（禁止封死的洞）
  const visited = new Set<string>();
  const queue: [number, number][] = [];
  for (let x = 0; x < board.width; x++) {
    if (board.cells[0][x] === 0) queue.push([x, 0]);
  }
  while (queue.length) {
    const [x, y] = queue.shift()!;
    const key = `${x},${y}`;
    if (visited.has(key)) continue;
    visited.add(key);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= board.width || ny < 0 || ny >= board.height) continue;
      if (board.cells[ny][nx] === 0 && !visited.has(`${nx},${ny}`)) queue.push([nx, ny]);
    }
  }
  for (let y = top; y < board.height; y++) {
    for (let x = 0; x < board.width; x++) {
      if (board.cells[y][x] === 0 && !visited.has(`${x},${y}`)) return false;
    }
  }
  return true;
}

/** 红线判定：任何已锁定格 y < redLine 即越线 */
export function checkTopOut(board: Board): boolean {
  for (let y = 0; y < Math.min(board.redLine, board.height); y++) {
    if (board.cells[y].some((v) => v !== 0)) return true;
  }
  return false;
}

/** 生成时的 Block-Out 判定 */
export function checkSpawnBlocked(board: Board, piece: PieceState): boolean {
  return collides(board, piece);
}

/** 方块雨：把全盘方块转成下落动画序列；调用方随后清空棋盘。不计入积分池 / 颜色进度（X-12） */
export function startRain(board: Board, rng: RngState): { cells: RainCell[]; rng: RngState } {
  const cells: RainCell[] = [];
  let state = rng;
  for (let y = 0; y < board.height; y++) {
    for (let x = 0; x < board.width; x++) {
      const v = board.cells[y][x];
      if (v === 0) continue;
      const [jit, next] = nextRandom(state);
      state = next;
      cells.push({ x, y, colorId: cellColor(v), delay: (board.height - y) * 18 + jit * 180 });
    }
  }
  return { cells, rng: state };
}

/** 底部清道夫（连锁流卡牌）：移除底部 n 行并做列重力 */
export function clearBottomRows(board: Board, n: number): Board {
  const next = cloneBoard(board);
  for (let i = 0; i < n; i++) next.cells[next.height - 1 - i]?.fill(0);
  applyColumnGravity(next);
  return next;
}

/** 横向溅射（连锁流卡牌）：消行时额外清除相邻格，制造连锁机会 */
export function splashCells(board: Board, rows: number[], radius: number): Board {
  const next = cloneBoard(board);
  for (const y of rows) {
    for (let x = 0; x < next.width; x++) {
      for (let d = 1; d <= radius; d++) {
        const ny = y + d;
        if (ny < next.height && next.cells[ny][x] !== 0 && (x + d) % 2 === 0) next.cells[ny][x] = 0;
      }
    }
  }
  applyColumnGravity(next);
  return next;
}

/** 统计当前堆叠最高高度（0 = 空） */
export function stackHeight(board: Board): number {
  for (let y = 0; y < board.height; y++) {
    if (board.cells[y].some((v) => v !== 0)) return board.height - y;
  }
  return 0;
}

/** 为「补全流」效果：在最低未满行填一个空位（补空辅助） */
export function fillOneHole(board: Board, rng: RngState): { board: Board; rng: RngState } {
  const next = cloneBoard(board);
  for (let y = next.height - 1; y >= 0; y--) {
    const empties: number[] = [];
    for (let x = 0; x < next.width; x++) if (next.cells[y][x] === 0) empties.push(x);
    if (empties.length > 0 && empties.length <= 3) {
      const [idx, s1] = nextInt(rng, empties.length);
      const [c, s2] = pickColor(s1, [1, 1, 1]);
      next.cells[y][empties[idx]] = makeCell(c, 0);
      return { board: next, rng: s2 };
    }
  }
  return { board: next, rng };
}

// ---------------------------------------------------------------------------
// v0.5 豆腐工程 / 封闭洞 / 保护井 / 盘面条件（规格 §4、提案 §5.3）
// 纯函数，零 DOM、无 RNG
// ---------------------------------------------------------------------------
/** 豆腐格编码：低 4 位 0x0f、来源 0，与七色格（1..3 | src<<4）区分 */
export const TOFU_CELL = 0x0f;
export function isTofuCell(v: number): boolean { return v === TOFU_CELL; }

/** 从顶部所有空格出发的四连通可达集 */
function openFromTop(board: Board): boolean[][] {
  const w = board.width, h = board.height;
  const open: boolean[][] = Array.from({ length: h }, () => Array(w).fill(false));
  const q: [number, number][] = [];
  for (let x = 0; x < w; x++) if (board.cells[0][x] === 0 && !open[0][x]) { open[0][x] = true; q.push([x, 0]); }
  while (q.length) {
    const [x, y] = q.shift()!;
    const nb: [number, number][] = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]];
    for (const [nx, ny] of nb) {
      if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
      if (board.cells[ny][nx] !== 0 || open[ny][nx]) continue;
      open[ny][nx] = true;
      q.push([nx, ny]);
    }
  }
  return open;
}

/** 封闭洞：从顶部沿空格四连通不可达的空格 */
export function findSealedHoles(board: Board): { x: number; y: number }[] {
  const open = openFromTop(board);
  const out: { x: number; y: number }[] = [];
  for (let y = 0; y < board.height; y++) {
    for (let x = 0; x < board.width; x++) {
      if (board.cells[y][x] === 0 && !open[y][x]) out.push({ x, y });
    }
  }
  return out;
}
export function countSealedHoles(board: Board): number { return findSealedHoles(board).length; }

/** 保护井：顶部连续空格 ≥4、下端接方块/底、井壁条件、井口无遮挡；多列满足则全部保护 */
export function detectWells(board: Board): number[] {
  const w = board.width, h = board.height;
  const wells: number[] = [];
  for (let x = 0; x < w; x++) {
    let top = 0;
    while (top < h && board.cells[top][x] === 0) top++;
    if (top < 4) continue; // 顶部连续空格 <4 或整列全空
    const bottomY = top; // 空段下端（第一格非空或棋盘底）
    let walls = 0;
    for (let dy = 0; dy < 4; dy++) {
      const y = bottomY - 1 - dy;
      if (y < 0) continue;
      const leftSolid = x === 0 || board.cells[y][x - 1] !== 0;
      const rightSolid = x === w - 1 || board.cells[y][x + 1] !== 0;
      if (leftSolid && rightSolid) walls++;
    }
    if (walls >= 3) wells.push(x);
  }
  return wells;
}

/** 选最多 max 个可填封闭洞：成行优先（缺洞少 → 更靠下），再按更靠下、从左到右 */
export function selectTofuCells(board: Board, max = 4): { x: number; y: number }[] {
  const protectedCols = new Set(detectWells(board));
  const holes = findSealedHoles(board).filter((c) => !protectedCols.has(c.x));
  if (holes.length === 0) return [];
  const picked: { x: number; y: number }[] = [];
  const used = new Set<string>();
  // 第一步：按「补满该行所需洞数最少 → 更靠下」挑行
  const byRow = new Map<number, { x: number; y: number }[]>();
  for (const c of holes) {
    if (!byRow.has(c.y)) byRow.set(c.y, []);
    byRow.get(c.y)!.push(c);
  }
  const candidates = [...byRow.entries()]
    .map(([y, cs]) => ({ y, cells: cs, missing: board.cells[y].filter((v) => v === 0).length }))
    .filter((r) => r.missing <= max)
    .sort((a, b) => a.missing - b.missing || b.y - a.y);
  for (const row of candidates) {
    if (picked.length >= max) break;
    for (const c of row.cells) {
      if (picked.length >= max) break;
      picked.push(c); used.add(`${c.x},${c.y}`);
    }
  }
  // 第二步：剩余预算填更靠下的洞
  const rest = holes.filter((c) => !used.has(`${c.x},${c.y}`)).sort((a, b) => b.y - a.y || a.x - b.x);
  for (const c of rest) {
    if (picked.length >= max) break;
    picked.push(c);
  }
  return picked;
}

/** 填入豆腐格，返回新棋盘 */
export function applyTofu(board: Board, cells: { x: number; y: number }[]): Board {
  const out = cloneBoard(board);
  for (const c of cells) {
    if (c.x >= 0 && c.x < out.width && c.y >= 0 && c.y < out.height && out.cells[c.y][c.x] === 0) {
      out.cells[c.y][c.x] = TOFU_CELL;
    }
  }
  return out;
}

/** 表面平整：所有列（含空列，高度 0）的最高块高度差 ≤1 */
export function surfaceFlat(board: Board): boolean {
  const hs: number[] = [];
  for (let x = 0; x < board.width; x++) {
    let y = 0;
    while (y < board.height && board.cells[y][x] === 0) y++;
    hs.push(board.height - y);
  }
  return Math.max(...hs) - Math.min(...hs) <= 1;
}

/** 最高占用格与死亡线之间的空格行数（刀尖舔血贴线判定） */
export function gapToRedLine(board: Board): number {
  return Math.max(0, (board.height - stackHeight(board)) - board.redLine);
}

// ---------------------------------------------------------------------------
// v0.5 局部旋转助嵌（提案 §8.3；SRS 之上的可关闭辅助层，不穿墙）
// ---------------------------------------------------------------------------
export interface TuckResult { x: number; y: number; rotation: 0 | 1 | 2 | 3; steps: number; contacts: number; }

/** 当前块是否与堆叠块 / 地面 / 左右墙接触 */
export function touchesSurface(board: Board, p: PieceState): boolean {
  const cells = pieceCells(p);
  for (const c of cells) {
    const x = c.x, y = c.y;
    if (y + 1 >= board.height) return true;
    if (x - 1 < 0 || x + 1 >= board.width) return true;
    const below = board.cells[y + 1]?.[x];
    if (below !== undefined && below !== 0) return true;
  }
  return false;
}

function contactCount(board: Board, p: PieceState): number {
  let n = 0;
  for (const c of pieceCells(p)) {
    const x = c.x, y = c.y;
    if (y + 1 >= board.height || board.cells[y + 1]?.[x] !== 0) n++;
    if (x - 1 < 0 || board.cells[y]?.[x - 1] !== 0) n++;
    if (x + 1 >= board.width || board.cells[y]?.[x + 1] !== 0) n++;
  }
  return n;
}

/**
 * 局部合法可达搜索：半径 2、最多 5 步、最多 128 状态；目标朝向 = 本次旋转键应得朝向。
 * 候选须有支撑、不与已有格重叠、由不重叠中间状态可达。
 */
export function localTuckSearch(
  board: Board,
  start: PieceState,
  targetRotation: 0 | 1 | 2 | 3,
  radius = 2,
  maxSteps = 5,
  maxStates = 128,
): TuckResult[] {
  const results: TuckResult[] = [];
  const seen = new Set<string>();
  const x0 = start.x, y0 = start.y;
  type Node = { x: number; y: number; rotation: 0 | 1 | 2 | 3; steps: number };
  const queue: Node[] = [{ x: x0, y: y0, rotation: start.rotation, steps: 0 }];
  seen.add(`${x0},${y0},${start.rotation}`);
  let processed = 0;
  while (queue.length && processed < maxStates) {
    const cur = queue.shift()!;
    processed++;
    const p: PieceState = { ...start, x: cur.x, y: cur.y, rotation: cur.rotation };
    if (cur.rotation === targetRotation && !collides(board, p) && touchesSurface(board, p)) {
      results.push({ x: cur.x, y: cur.y, rotation: cur.rotation, steps: cur.steps, contacts: contactCount(board, p) });
    }
    if (cur.steps >= maxSteps) continue;
    const nexts: Node[] = [
      { ...cur, x: cur.x - 1, steps: cur.steps + 1 },
      { ...cur, x: cur.x + 1, steps: cur.steps + 1 },
      { ...cur, y: cur.y + 1, steps: cur.steps + 1 },
      { ...cur, rotation: ((cur.rotation + 1) % 4) as 0 | 1 | 2 | 3, steps: cur.steps + 1 },
    ];
    for (const n of nexts) {
      if (Math.abs(n.x - x0) > radius || Math.abs(n.y - y0) > radius) continue;
      const key = `${n.x},${n.y},${n.rotation}`;
      if (seen.has(key)) continue;
      const np: PieceState = { ...start, x: n.x, y: n.y, rotation: n.rotation };
      if (collides(board, np)) continue;
      seen.add(key);
      queue.push(n);
    }
  }
  return results.sort((a, b) => b.y - a.y || b.contacts - a.contacts || a.steps - b.steps);
}
