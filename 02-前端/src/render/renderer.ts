/**
 * v0.79 Canvas 2D 棋盘舞台渲染器（v0.75 基线 + 双框独立 / 豆腐重力下坠 / 启示）
 * v0.79：
 *  - 彩框改为「分数达标（qualified）后出现并持续到本关结束/转场」（样式沿用 v0.75 流动多色彩条，不再限定最后 3 秒）；
 *  - 红框改为棋盘外沿向内的红色渐变光晕（呼吸闪烁；删除旧红色外描边 / 白色内描边 / 四角红角标）；
 *  - 彩框在外、红晕在内互不取代，可同时绘制；
 *  - 豆腐工程施法视觉：生成显形（上方）→ 重力下坠（加速落到目标格）→ 落稳，目标格落稳前不画成已填满。
 *
 * 逻辑画布固定 1280×720（16:9）。Canvas 只负责「中央棋盘 + NEXT/HOLD 窄栏」：
 *  - 棋盘深色底 + 极淡网格（约 8%～12% 白）+ 七色高饱和形状身份 + 豆腐白底孔隙；
 *  - 保留红线 / 高度收益线（只用颜色与线型表达，不再棋盘内写大字）；
 *  - 保留 spawn buffer（棋盘框顶部 32px，活动块出生不被顶栏遮挡）；
 *  - 保留 Ghost、锁延 0.5s 衰减条 + 重置白闪、粒子/浮字、消行补间、过关方块雨；
 *  - 删除旧三色侧栏 / 旧 buff 大框 / 旧三色角标 / 旧三色 mini 配色 / 旧特效覆盖层 /
 *    中心「出口开启」弹窗 / 底部长键位提示 / 画布内 FPS 与分数面板（均迁 DOM 或删除）。
 * C-01 逻辑画布与 DPR 上限 2；C-02 静态层离屏缓存；C-04 动态层整层重绘。
 */
import {
  type GameState,
  type PieceType,
  LOCK_DELAY_MS,
  TOFU_APPEAR_MS,
  TOFU_FALL_MS,
  cellColor,
  cellSource,
  SHAPE_HEX,
  TOFU_HEX,
  TOFU_CELL,
  collides,
  ghostPiece,
  gapToRedLine,
  PIECE_TYPES,
} from '../core';
import { shapeCells } from '../core/srs';
import { BASE_THEME, THEME_LAYER, getTheme, themeGradient, type ThemeDef } from './theme';
import { FxSystem } from './fx';

/** 画布逻辑尺寸（16:9） */
export const VIEW_W = 1280;
export const VIEW_H = 720;

const CELL = 30;
/** 棋盘网格顶部：上方 32px 为 spawn buffer（在棋盘框内） */
const BOARD_Y = 96;
const FRAME_TOP = 64;
const FRAME_BOTTOM = 702;
const FRAME_PAD = 8;
const NEXT_W = 72;

/** 左右栏 DOM 占位（24..310 与 970..1256），中央区 310..970 */
const MID_X = 310;
const MID_W = 660;

interface Layout {
  bx: number; bw: number;
  nx: number; nw: number;
}

/** v0.79：达标彩框流动彩色边框的主题多色系（沿用 v0.75，不用高堆警示的纯红） */
const LAST_TICK_COLORS: Record<string, string[]> = {
  base: ['#5b9bff', '#8f6bff', '#ff5f9e', '#ffb14a'],
  candy: ['#ff5f9e', '#ff9a3d', '#3fd0e0', '#ffd94a'],
  cosmos: ['#6e7dff', '#b970ff', '#ff6fb5', '#6fd6ff'],
  city: ['#14bfae', '#ff5f9e', '#ffd25e', '#6f8cff'],
};

function layoutOf(width: number): Layout {
  const bw = width * CELL;
  const groupW = bw + 8 + NEXT_W;
  const bx = Math.round(MID_X + (MID_W - groupW) / 2);
  return { bx, bw, nx: bx + bw + 8, nw: NEXT_W };
}

/**
 * 达标彩框可见性：从达标起一直保留到下一次重置 qualified（进入下一关），
 * 包含 clearing / transitioning / cardPick / paused 等本关可见阶段。
 * 仅 menu / gameOver（本局结束）不再显示；修复消行时只在 playing 绘制导致彩框短暂消失。
 */
export function isQualifiedFrameVisible(s: Pick<GameState, 'qualified' | 'phase'>): boolean {
  return s.qualified && s.phase !== 'menu' && s.phase !== 'gameOver';
}

/** v0.5：七色由形状来源索引固定派生；豆腐为第 8 种材质 */
function cellHex(v: number): string | undefined {
  if (v === TOFU_CELL) return TOFU_HEX;
  const idx = cellSource(v);
  return SHAPE_HEX[PIECE_TYPES[idx]] ?? undefined;
}

export interface FpsSample {
  fps: number;
  p95FrameMs: number;
  maxFrameMs: number;
  jsMs: number;
  particles: number;
}

export class Renderer {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private baseLayer: HTMLCanvasElement;
  private baseCtx: CanvasRenderingContext2D;
  private themeLayer: HTMLCanvasElement;
  private themeCtx: CanvasRenderingContext2D;
  private baseKey = '';
  private themeKey = '';
  private dpr = 1;
  private theme: ThemeDef = BASE_THEME;
  private themeFade = 0;
  private rainStart = 0;
  private rainCells: { x: number; y: number; colorId: 0 | 1 | 2; delay: number }[] = [];
  private tweenFrom: number[][] | null = null;
  private tweenStart = 0;
  private tweenDuration = 0;
  private prevLockResets = 0;
  private lockFlashUntil = 0;
  // v0.7（V-02）：接近死亡线（gapToRedLine ≤ 2）时的红色呼吸外框；warnAlpha 平滑淡入淡出
  private warnAlpha = 0;
  // v0.7（V-04）：每行消行的横向白闪（≤3 次/秒强闪；reduced-motion 减弱为静态）
  private flashes: { row: number; start: number; dur: number; amp: number }[] = [];
  private flashBudget: number[] = [];
  // v0.7（7.1）：prefers-reduced-motion（JS 侧同样尊重）
  private reduced = false;
  fps: FpsSample = { fps: 60, p95FrameMs: 16.7, maxFrameMs: 16.7, jsMs: 0, particles: 0 };
  private frameTimes: number[] = [];
  private lastFrame = performance.now();

  constructor(canvas: HTMLCanvasElement, readonly fx: FxSystem) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false })!;
    this.baseLayer = document.createElement('canvas');
    this.baseCtx = this.baseLayer.getContext('2d', { alpha: false })!;
    this.themeLayer = document.createElement('canvas');
    this.themeCtx = this.themeLayer.getContext('2d', { alpha: false })!;
    this.resize();
    window.addEventListener('resize', () => this.resize());
    try {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reduced = mq.matches;
      mq.addEventListener?.('change', (e) => { this.reduced = e.matches; });
    } catch { /* 非浏览器环境：保持默认 */ }
  }

  private resize(): void {
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1)); // C-01
    this.dpr = dpr;
    for (const c of [this.canvas, this.baseLayer, this.themeLayer]) {
      c.width = Math.round(VIEW_W * dpr);
      c.height = Math.round(VIEW_H * dpr);
    }
    this.canvas.style.width = `${VIEW_W}px`;
    this.canvas.style.height = `${VIEW_H}px`;
    this.baseKey = '';
    this.themeKey = '';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.baseCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.themeCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.ctx.imageSmoothingEnabled = true;
  }

  setTheme(id: string, animate = true): void {
    this.theme = getTheme(id);
    this.themeKey = '';
    this.themeFade = animate ? 0 : 1;
  }

  /** 当前主题强调色（v0.7：落块粒子等取主题强调色） */
  get accent(): string {
    return this.theme.accent || '#ff5f9e';
  }

  setRain(cells: { x: number; y: number; colorId: 0 | 1 | 2; delay: number }[]): void {
    this.rainCells = cells;
    this.rainStart = performance.now();
  }
  clearRain(): void { this.rainCells = []; }

  /** v0.75（消行反馈加重）：消行横向白闪（rows = 被消行号）；同一帧多行按行独立播放；≤3 次/秒强闪 */
  addFlashRows(rows: number[]): void {
    if (!rows.length) return;
    const now = performance.now();
    this.flashBudget = this.flashBudget.filter((t) => now - t < 1000);
    const strong = !this.reduced && this.flashBudget.length < 3;
    if (strong) this.flashBudget.push(now);
    // 强闪 0.88；弱闪基数 0.33；reduced-motion 降为静态弱闪 0.26
    const amp = this.reduced ? 0.26 : strong ? 0.88 : 0.33;
    const dur = this.reduced ? 240 : 270;
    for (const row of rows) {
      if (row < 0 || row >= 20) continue;
      const existing = this.flashes.find((f) => f.row === row);
      if (existing) {
        existing.start = now;
        existing.dur = dur;
        existing.amp = Math.max(existing.amp, amp);
      } else {
        this.flashes.push({ row, start: now, dur, amp });
      }
    }
  }

  /** 重开 / 回主菜单时清除瞬时视觉状态 */
  resetTransient(): void {
    this.flashes = [];
    this.flashBudget = [];
    this.warnAlpha = 0;
    this.tweenFrom = null;
    this.prevLockResets = 0;
  }

  /** 消行后的补位下坠补间（F-05；from 为改动前棋盘快照） */
  setTween(from: number[][], durationMs: number): void {
    this.tweenFrom = from.map((r) => r.slice());
    this.tweenStart = performance.now();
    this.tweenDuration = Math.max(80, durationMs);
  }
  private tweenProgress(): number {
    if (!this.tweenFrom) return 1;
    const t = (performance.now() - this.tweenStart) / this.tweenDuration;
    if (t >= 1) { this.tweenFrom = null; return 1; }
    return Math.max(0, t);
  }

  /** 每帧调用；dt 用于 FPS 采样与主题图层渐显 */
  render(s: GameState, dtMs: number): void {
    const t0 = performance.now();
    this.sampleFrame(t0, dtMs);
    if (this.themeFade < 1) this.themeFade = Math.min(1, this.themeFade + dtMs / THEME_LAYER.fadeMs);
    this.fx.update(dtMs);

    const L = layoutOf(s.board.width);
    if (this.baseKey !== `base:${this.dpr}:${s.board.width}`) {
      this.drawStatic(this.baseCtx, BASE_THEME, L, s.board.width);
      this.baseKey = `base:${this.dpr}:${s.board.width}`;
    }
    if (this.themeKey !== `${this.theme.id}:${this.dpr}:${s.board.width}`) {
      this.drawStatic(this.themeCtx, this.theme, L, s.board.width);
      this.themeKey = `${this.theme.id}:${this.dpr}:${s.board.width}`;
    }

    const ctx = this.ctx;
    ctx.drawImage(this.baseLayer, 0, 0, VIEW_W, VIEW_H);
    if (this.themeFade > 0 && this.theme.id !== 'base') {
      ctx.save();
      ctx.globalAlpha = this.themeFade;
      ctx.drawImage(this.themeLayer, 0, 0, VIEW_W, VIEW_H);
      ctx.restore();
    }

    // v0.7（V-02）：红色警示外框只在 playing 且有活动块、最高占用格距红线 ≤ 2 行时出现；
    // 离开阈值 / 暂停 / 选牌 / 转场 / 结算时平滑淡出，避免闪烁突变。
    const warnTarget = s.phase === 'playing' && !!s.activePiece && gapToRedLine(s.board) <= 2 ? 1 : 0;
    const warnStep = dtMs / (warnTarget > 0 ? 160 : 420);
    this.warnAlpha = warnTarget > this.warnAlpha
      ? Math.min(1, this.warnAlpha + warnStep)
      : Math.max(0, this.warnAlpha - warnStep);

    // v0.7（R-04）：清行 / 达标瞬间冲击作用于整个舞台；v0.75 最后 3 秒连续抖动只作用于中央棋盘
    const shake = this.fx.stageOffset;
    ctx.save();
    ctx.translate(shake.x, shake.y);
    const jitter = this.fx.boardJitter;
    ctx.save();
    ctx.translate(jitter.x, jitter.y);
    this.drawBoard(ctx, s, L);
    ctx.restore();
    this.drawRain(ctx, L);
    this.drawNextHold(ctx, s, L);
    this.fx.draw(ctx);
    ctx.restore();

    this.fps.jsMs = performance.now() - t0;
    this.fps.particles = this.fx.activeCount;
  }

  private sampleFrame(now: number, dtMs: number): void {
    const delta = now - this.lastFrame;
    this.lastFrame = now;
    if (delta > 0 && delta < 500) {
      this.frameTimes.push(delta);
      if (this.frameTimes.length > 180) this.frameTimes.shift();
      const sorted = [...this.frameTimes].sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 16.7;
      const avg = this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
      this.fps.fps = Math.round(1000 / avg);
      this.fps.p95FrameMs = Math.round(p95 * 10) / 10;
      this.fps.maxFrameMs = Math.round(sorted[sorted.length - 1] * 10) / 10;
    }
    void dtMs;
  }

  // -------------------------------------------------------------------------
  // 静态层：主题底色 + 棋盘框 + 淡网格 + NEXT/HOLD 窄栏框（无旧侧栏）
  // -------------------------------------------------------------------------
  private drawStatic(ctx: CanvasRenderingContext2D, t: ThemeDef, L: Layout, width: number): void {
    ctx.fillStyle = themeGradient(ctx, t, VIEW_W, VIEW_H);
    ctx.fillRect(0, 0, VIEW_W, VIEW_H);
    this.drawPattern(ctx, t);

    const fw = L.bw + FRAME_PAD * 2;
    const fh = FRAME_BOTTOM - FRAME_TOP;
    ctx.fillStyle = '#0e1526';
    roundRect(ctx, L.bx - FRAME_PAD, FRAME_TOP, fw, fh, 14);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1.5;
    roundRect(ctx, L.bx - FRAME_PAD, FRAME_TOP, fw, fh, 14);
    ctx.stroke();

    // 极淡网格：约 8% 白，每 5 格约 12%
    ctx.lineWidth = 1;
    for (let x = 0; x <= width; x++) {
      ctx.strokeStyle = x % 5 === 0 ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.07)';
      ctx.beginPath();
      ctx.moveTo(L.bx + x * CELL + 0.5, BOARD_Y);
      ctx.lineTo(L.bx + x * CELL + 0.5, BOARD_Y + 20 * CELL);
      ctx.stroke();
    }
    for (let y = 0; y <= 20; y++) {
      ctx.strokeStyle = y % 5 === 0 ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.07)';
      ctx.beginPath();
      ctx.moveTo(L.bx, BOARD_Y + y * CELL + 0.5);
      ctx.lineTo(L.bx + L.bw, BOARD_Y + y * CELL + 0.5);
      ctx.stroke();
    }

    // NEXT/HOLD 窄栏框
    ctx.fillStyle = '#0e1526';
    roundRect(ctx, L.nx, FRAME_TOP, L.nw, fh, 12);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1.5;
    roundRect(ctx, L.nx, FRAME_TOP, L.nw, fh, 12);
    ctx.stroke();
  }

  private drawPattern(ctx: CanvasRenderingContext2D, t: ThemeDef): void {
    if (t.pattern === 'plain') return;
    ctx.save();
    if (t.pattern === 'dots') {
      ctx.fillStyle = 'rgba(255,255,255,0.28)';
      for (let y = 0; y < VIEW_H; y += 26) {
        for (let x = 0; x < VIEW_W; x += 26) {
          ctx.beginPath(); ctx.arc(x + (y % 52 ? 13 : 0), y, 2.2, 0, Math.PI * 2); ctx.fill();
        }
      }
    } else if (t.pattern === 'stars') {
      ctx.fillStyle = 'rgba(200,220,255,0.42)';
      let seed = 1337;
      const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
      for (let i = 0; i < 130; i++) {
        const x = rnd() * VIEW_W, y = rnd() * VIEW_H, r = rnd() * 1.5 + 0.4;
        ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      }
    } else if (t.pattern === 'scanline') {
      ctx.fillStyle = 'rgba(80,240,220,0.035)';
      for (let y = 0; y < VIEW_H; y += 4) ctx.fillRect(0, y, VIEW_W, 1);
    }
    ctx.restore();
    if (t.vignette !== 'rgba(0,0,0,0.0)') {
      ctx.fillStyle = t.vignette;
      ctx.fillRect(0, 0, VIEW_W, VIEW_H);
    }
  }

  // -------------------------------------------------------------------------
  // 动态层：棋盘 / 红线与收益线 / 补间 / Ghost / 活动块 / 锁延条
  // -------------------------------------------------------------------------
  private drawBoard(ctx: CanvasRenderingContext2D, s: GameState, L: Layout): void {
    const b = s.board;

    // 红线（死亡线）：颜色 + 虚线表达，不写常驻大字
    const ry = BOARD_Y + b.redLine * CELL;
    ctx.strokeStyle = 'rgba(255,70,90,0.9)';
    ctx.lineWidth = 2;
    ctx.setLineDash([7, 5]);
    ctx.beginPath(); ctx.moveTo(L.bx, ry); ctx.lineTo(L.bx + L.bw, ry); ctx.stroke();
    ctx.setLineDash([]);

    // 高度收益线（金色）
    const hy = BOARD_Y + s.heightLine * CELL;
    ctx.strokeStyle = 'rgba(255,196,80,0.85)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 6]);
    ctx.beginPath(); ctx.moveTo(L.bx, hy); ctx.lineTo(L.bx + L.bw, hy); ctx.stroke();
    ctx.setLineDash([]);

    const prog = this.tweenProgress();
    // v0.79：豆腐工程施法期间，目标格由 drawTofuCast 按阶段绘制（生成/下坠/落稳前不画成已填满）
    const castHidden = s.phase === 'playing' && s.tofuCast
      ? new Set(s.tofuCast.cells.map((c) => c.y * b.width + c.x))
      : null;
    if (this.tweenFrom) {
      for (let x = 0; x < b.width; x++) {
        const froms: number[] = [];
        const tos: number[] = [];
        for (let y = b.height - 1; y >= 0; y--) {
          if (this.tweenFrom[y]?.[x]) froms.push(y);
          if (b.cells[y][x] !== 0) tos.push(y);
        }
        for (let i = 0; i < tos.length; i++) {
          const fromY = froms[Math.min(i, froms.length - 1)] ?? tos[i];
          const y = fromY + (tos[i] - fromY) * prog;
          const v = b.cells[tos[i]][x];
          this.drawCell(ctx, L.bx + x * CELL, BOARD_Y + y * CELL, v, false);
        }
      }
    } else {
      for (let y = 0; y < b.height; y++) {
        for (let x = 0; x < b.width; x++) {
          const v = b.cells[y][x];
          if (v === 0) continue;
          if (castHidden && castHidden.has(y * b.width + x)) continue; // 豆腐施法目标格延后到落稳显示
          this.drawCell(ctx, L.bx + x * CELL, BOARD_Y + y * CELL, v, false);
        }
      }
    }

    // Ghost：同形状色低透明 + 虚线描边
    const g = ghostPiece(s);
    if (g) {
      const hex = SHAPE_HEX[g.type];
      for (const c of shapeCells(g.type, g.rotation)) {
        const x = L.bx + (g.x + c[0]) * CELL;
        const y = BOARD_Y + (g.y + c[1]) * CELL;
        if (y < BOARD_Y) continue;
        ctx.save();
        ctx.globalAlpha = 0.16;
        ctx.fillStyle = hex;
        roundRect(ctx, x + 5, y + 5, CELL - 10, CELL - 10, 4); ctx.fill();
        ctx.globalAlpha = 0.85;
        ctx.strokeStyle = hex;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 3]);
        roundRect(ctx, x + 5, y + 5, CELL - 10, CELL - 10, 4);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 活动块：允许出生行（y=-1）落在 spawn buffer 内
    if (s.activePiece) {
      const p = s.activePiece;
      for (const c of shapeCells(p.type, p.rotation)) {
        const x = L.bx + (p.x + c[0]) * CELL;
        const y = BOARD_Y + (p.y + c[1]) * CELL;
        if (y < FRAME_TOP - 2) continue;
        this.drawBlock(ctx, x, y, CELL, SHAPE_HEX[p.type], true);
      }
    }

    // 锁延 0.5s 可视化：触地衰减条（<34% 转红）+ 重置白闪
    if (s.phase === 'playing' && s.activePiece) {
      const now = performance.now();
      if (s.lockResets > this.prevLockResets) this.lockFlashUntil = now + 200;
      this.prevLockResets = s.lockResets;
      const grounded = collides(s.board, { ...s.activePiece, y: s.activePiece.y + 1 });
      if (grounded) {
        const cells = shapeCells(s.activePiece.type, s.activePiece.rotation);
        let minX = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const c of cells) {
          minX = Math.min(minX, c[0]); maxX = Math.max(maxX, c[0]); maxY = Math.max(maxY, c[1]);
        }
        const px = L.bx + (s.activePiece.x + minX) * CELL + 2;
        const pw = (maxX - minX + 1) * CELL - 4;
        const py = BOARD_Y + (s.activePiece.y + maxY + 1) * CELL - 2;
        const remain = Math.max(0, 1 - s.lockTimer / LOCK_DELAY_MS);
        const flash = now < this.lockFlashUntil;
        ctx.save();
        ctx.fillStyle = 'rgba(10,16,30,0.55)';
        roundRect(ctx, px, py, pw, 4, 2); ctx.fill();
        ctx.fillStyle = flash ? '#ffffff' : remain < 0.34 ? '#ff6b6b' : '#ffd25e';
        ctx.shadowColor = ctx.fillStyle;
        ctx.shadowBlur = flash ? 10 : 5;
        roundRect(ctx, px, py, Math.max(2, pw * remain), 4, 2); ctx.fill();
        ctx.shadowBlur = 0;
        if (flash) {
          ctx.strokeStyle = 'rgba(255,255,255,0.95)';
          ctx.lineWidth = 1.5;
          roundRect(ctx, px - 2, py - 2, pw + 4, 8, 3); ctx.stroke();
        }
        ctx.restore();
      }
    }

    // v0.79：豆腐工程施法演出（生成 → 重力下坠 → 落稳；全部落稳后才由引擎解锁消除判断）
    if (s.phase === 'playing' && s.tofuCast) this.drawTofuCast(ctx, s.tofuCast, L);
    // v0.79 双框独立绘制，互不取代：红晕在内（高堆预警，触发条件不变），彩框在外（达标后出现并持续）
    // 彩框跨过 clearing 等本关阶段常驻，直到下一关重置 qualified；不能只在 playing 绘制。
    this.drawWarnFrame(ctx, L);
    if (isQualifiedFrameVisible(s)) this.drawQualifiedFrame(ctx, L);
    // 白闪叠在最上层（不改变双框触发条件）
    this.drawRowFlashes(ctx, L);
  }

  /**
   * v0.79：豆腐工程施法演出（生成显形 → 重力下坠 → 落稳，总约 420ms；不改变盘面规则与最终结果）。
   * - 生成阶段（前 ~180ms）：豆腐在各目标格上方显形（主题色光晕 + 缩放亮起），目标格只画虚线落点标记；
   * - 下坠阶段（~180–370ms）：各块轻微错峰、按加速（t²）从上方至少约 2 格处落到目标格（顶部附近钳制到棋盘框顶部内）；
   * - 落稳阶段（~370–420ms）：全部落在目标格，落地瞬间短促白亮后稳定；引擎在此之后才执行消除判断。
   */
  private drawTofuCast(
    ctx: CanvasRenderingContext2D,
    cast: { cells: { x: number; y: number }[]; leftMs: number; durMs: number; phase?: string },
    L: Layout,
  ): void {
    const elapsed = Math.max(0, cast.durMs - cast.leftMs);
    const appearEnd = TOFU_APPEAR_MS;
    const accent = this.theme.accent || '#ff5f9e';
    const n = cast.cells.length;
    // 每块下坠时长与错峰：保证所有块在生成段结束前开始、在下坠段内全部落地（留出落稳 ≥50ms）
    const fallDur = TOFU_FALL_MS * 0.62;
    const maxDelay = TOFU_FALL_MS - fallDur;
    ctx.save();
    // 裁剪到棋盘框内（spawn buffer 顶部也可见），避免顶部附近起点越出到顶栏/HUD
    ctx.beginPath();
    ctx.rect(L.bx, FRAME_TOP, L.bw, FRAME_BOTTOM - FRAME_TOP);
    ctx.clip();
    for (let i = 0; i < n; i++) {
      const c = cast.cells[i];
      const tx = L.bx + c.x * CELL;
      const ty = BOARD_Y + c.y * CELL;
      // 起点在目标格上方约 2 格；靠近顶部时钳制到棋盘框顶部内侧，仍保留可见下落过程
      const startY = Math.max(FRAME_TOP + 2, ty - CELL * 2);
      const delay = n > 1 ? (i / (n - 1)) * maxDelay : 0;
      const fallStart = appearEnd + delay;
      const landedAt = fallStart + fallDur;
      // 落稳前目标格只显示虚线落点标记/空阴影，不提前画成已填满
      if (elapsed < landedAt) {
        ctx.save();
        ctx.globalAlpha = 0.28;
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        roundRect(ctx, tx + 5, ty + 5, CELL - 10, CELL - 10, 5);
        ctx.stroke();
        ctx.restore();
      }
      let py = ty;
      let alpha = 1;
      let scale = 1;
      let glow = 0;
      let landFlash = 0;
      if (elapsed < appearEnd) {
        // 生成/显形：在目标上方 startY 逐个亮起（轻微错峰）
        const tp = Math.max(0, Math.min(1, (elapsed - i * 8) / 140));
        if (tp <= 0) continue;
        py = startY;
        alpha = tp;
        scale = 0.78 + 0.22 * tp;
        glow = 0.25 + 0.75 * (1 - tp);
      } else if (elapsed < landedAt) {
        // 重力下坠：加速（t²）落向目标格
        const f = Math.max(0, Math.min(1, (elapsed - fallStart) / fallDur));
        const e = f * f;
        py = startY + (ty - startY) * e;
        glow = 0.45 * (1 - e);
      } else {
        // 已落地：贴在目标格，落地瞬间短促白亮后衰减至稳定
        const span = Math.max(1, cast.durMs - landedAt);
        const ts = Math.max(0, Math.min(1, (elapsed - landedAt) / span));
        landFlash = (1 - ts) * 0.5;
        glow = 0.22 * (1 - ts);
      }
      ctx.save();
      ctx.globalAlpha = alpha;
      if (scale !== 1) {
        ctx.translate(tx + CELL / 2, py + CELL / 2);
        ctx.scale(scale, scale);
        ctx.translate(-(tx + CELL / 2), -(py + CELL / 2));
      }
      if (glow > 0.01) {
        ctx.shadowColor = accent;
        ctx.shadowBlur = 10 + 8 * glow;
      }
      this.drawTofu(ctx, tx, py, CELL);
      ctx.shadowBlur = 0;
      if (glow > 0.01) {
        // 主题色生成/下坠光晕描边（落稳后淡出）
        ctx.globalAlpha = alpha * Math.min(0.75, glow);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2;
        roundRect(ctx, tx + 2, py + 2, CELL - 4, CELL - 4, 6);
        ctx.stroke();
      }
      if (landFlash > 0.004) {
        ctx.globalAlpha = landFlash;
        ctx.fillStyle = '#ffffff';
        roundRect(ctx, tx + 2, py + 2, CELL - 4, CELL - 4, 6);
        ctx.fill();
      }
      ctx.restore();
    }
    ctx.restore();
  }

  /**
   * v0.79：达标彩框 —— 分数达标（qualified）后立即出现并持续到本关结束/转场（不再限定最后 3 秒）。
   * 样式沿用 v0.75：主题多色系分段彩条沿棋盘外框流动（1.35s 循环；透明度 0.45~0.85）+ 四角角标；
   * reduced-motion 时静态多色。只沿棋盘外框绘制，不遮挡 HUD / 操作区。
   */
  private drawQualifiedFrame(ctx: CanvasRenderingContext2D, L: Layout): void {
    const now = performance.now();
    const palette = LAST_TICK_COLORS[this.theme.id] ?? LAST_TICK_COLORS.base;
    const reduced = this.reduced;
    const t = (now % 1350) / 1350;
    const breath = reduced ? 0.62 : 0.5 + 0.5 * Math.sin(t * Math.PI * 2 - Math.PI / 2);
    const alpha = 0.45 + 0.4 * breath;
    const x = L.bx - FRAME_PAD;
    const y = FRAME_TOP;
    const fw = L.bw + FRAME_PAD * 2;
    const fh = FRAME_BOTTOM - FRAME_TOP;
    ctx.save();
    // 柔和外发光（主题第一色）
    ctx.shadowColor = palette[0];
    ctx.shadowBlur = 9 + 9 * breath;
    ctx.globalAlpha = alpha * 0.5;
    ctx.strokeStyle = palette[0];
    ctx.lineWidth = 2.4;
    roundRect(ctx, x, y, fw, fh, 14);
    ctx.stroke();
    ctx.shadowBlur = 0;
    // 分段彩条：4 色各占一段（偏移 i*seg），沿边框流动；避免纯红
    const perim = 2 * (fw + fh);
    const seg = perim / 16;
    const flow = reduced ? 0 : (now / 1000) * 130;
    for (let i = 0; i < palette.length; i++) {
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = palette[i];
      ctx.lineWidth = 3.4;
      ctx.setLineDash([seg * 0.92, seg * (palette.length - 1) + seg * 0.08]);
      ctx.lineDashOffset = -flow + i * seg;
      roundRect(ctx, x, y, fw, fh, 14);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    // 内描边细线（形状/亮度辅助）
    ctx.globalAlpha = alpha * 0.55;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.25;
    roundRect(ctx, x + 4, y + 4, fw - 8, fh - 8, 10);
    ctx.stroke();
    // 四角加粗角标（与高堆红框同几何；颜色随主题多色）
    const len = 22;
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    const corners: [number, number, number, number][] = [
      [x - 2, y - 2, 1, 1],
      [x + fw + 2, y - 2, -1, 1],
      [x - 2, y + fh + 2, 1, -1],
      [x + fw + 2, y + fh + 2, -1, -1],
    ];
    for (let i = 0; i < corners.length; i++) {
      const [cx, cy, sx, sy] = corners[i];
      ctx.globalAlpha = Math.min(1, alpha * 1.2);
      ctx.strokeStyle = palette[(i + 1) % palette.length];
      ctx.beginPath();
      ctx.moveTo(cx + sx * len, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + sy * len);
      ctx.stroke();
    }
    ctx.restore();
  }

  /**
   * v0.75（消行反馈加重）：消行横向白闪 —— 中心亮线 + 外圈更宽更低透明的柔光带，向左右各扩展最多 20px；
   * 形成「中心亮线 + 外圈柔光」的层次，不成为遮挡盘面的大白块（reduced-motion 为静态弱闪）。
   */
  private drawRowFlashes(ctx: CanvasRenderingContext2D, L: Layout): void {
    if (!this.flashes.length) return;
    const now = performance.now();
    let keep = 0;
    for (const f of this.flashes) {
      const t = (now - f.start) / f.dur;
      if (t >= 1) continue;
      this.flashes[keep++] = f;
      if (t < 0) continue;
      const a = f.amp * Math.pow(1 - t, 1.5);
      if (a <= 0.004) continue;
      const y = BOARD_Y + f.row * CELL;
      const spread = this.reduced ? 0 : 20 * Math.min(1, t * 2.4);
      ctx.save();
      // 外圈柔光带：更宽、透明度更低
      const halo = ctx.createLinearGradient(L.bx - spread - 8, 0, L.bx + L.bw + spread + 8, 0);
      halo.addColorStop(0, 'rgba(255,255,255,0)');
      halo.addColorStop(0.5, `rgba(255,255,255,${(a * 0.34).toFixed(3)})`);
      halo.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = halo;
      ctx.fillRect(L.bx - spread - 8, y - 5, L.bw + spread * 2 + 16, CELL + 10);
      // 核心白闪带（横向展开）
      const grad = ctx.createLinearGradient(L.bx - spread, 0, L.bx + L.bw + spread, 0);
      grad.addColorStop(0, 'rgba(255,255,255,0)');
      grad.addColorStop(0.5, `rgba(255,255,255,${a.toFixed(3)})`);
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = grad;
      ctx.fillRect(L.bx - spread, y + 2, L.bw + spread * 2, CELL - 4);
      // 中心亮线（形状辅助：不依赖颜色/亮度单一信号）
      ctx.fillStyle = `rgba(255,255,255,${Math.min(1, a * 0.95).toFixed(3)})`;
      ctx.fillRect(L.bx - spread, y + CELL / 2 - 1.5, L.bw + spread * 2, 3);
      ctx.restore();
    }
    this.flashes.length = keep;
  }

  /**
   * v0.79：高堆触线预警的红色内晕（触发条件不变：仅 playing + 有活动块 + gapToRedLine ≤ 2）。
   * 由棋盘外沿向内渐变：边缘较亮、向盘面内侧快速衰减至透明；约 1.4s 周期呼吸（透明度与内发光强度同步起伏）。
   * 不画旧红色外描边 / 白色内描边 / 四角红角标，不铺满盘面、不遮挡方块细节或 HUD；reduced-motion 为静态内晕。
   */
  private drawWarnFrame(ctx: CanvasRenderingContext2D, L: Layout): void {
    if (this.warnAlpha <= 0.002) return;
    const now = performance.now();
    const breath = this.reduced ? 0.6 : 0.5 + 0.5 * Math.sin((now / 1400) * Math.PI * 2 - Math.PI / 2);
    const alpha = (0.35 + 0.4 * breath) * this.warnAlpha;
    if (alpha <= 0.003) return;
    const bx = L.bx;
    const by = BOARD_Y;
    const bw = L.bw;
    const bh = 20 * CELL;
    const glow = CELL * 3; // 约 3 格（90px）向内快速衰减，不铺满盘面
    const edgeA = Math.min(1, alpha * 1.3);
    const midA = alpha * 0.55;
    const red = (a: number) => `rgba(255,64,84,${a.toFixed(3)})`;
    ctx.save();
    ctx.beginPath();
    ctx.rect(bx, by, bw, bh);
    ctx.clip();
    // 上沿 → 向内
    let g = ctx.createLinearGradient(0, by, 0, by + glow);
    g.addColorStop(0, red(edgeA));
    g.addColorStop(0.32, red(midA));
    g.addColorStop(1, red(0));
    ctx.fillStyle = g;
    ctx.fillRect(bx, by, bw, glow);
    // 下沿 → 向内
    g = ctx.createLinearGradient(0, by + bh, 0, by + bh - glow);
    g.addColorStop(0, red(edgeA));
    g.addColorStop(0.32, red(midA));
    g.addColorStop(1, red(0));
    ctx.fillStyle = g;
    ctx.fillRect(bx, by + bh - glow, bw, glow);
    // 左沿 → 向内
    g = ctx.createLinearGradient(bx, 0, bx + glow, 0);
    g.addColorStop(0, red(edgeA));
    g.addColorStop(0.32, red(midA));
    g.addColorStop(1, red(0));
    ctx.fillStyle = g;
    ctx.fillRect(bx, by, glow, bh);
    // 右沿 → 向内
    g = ctx.createLinearGradient(bx + bw, 0, bx + bw - glow, 0);
    g.addColorStop(0, red(edgeA));
    g.addColorStop(0.32, red(midA));
    g.addColorStop(1, red(0));
    ctx.fillStyle = g;
    ctx.fillRect(bx + bw - glow, by, glow, bh);
    ctx.restore();
  }

  private drawCell(ctx: CanvasRenderingContext2D, x: number, y: number, v: number, active: boolean): void {
    if (v === TOFU_CELL) { this.drawTofu(ctx, x, y, CELL); return; }
    const hex = cellHex(v) ?? '#ffffff';
    this.drawBlock(ctx, x, y, CELL, hex, active);
  }

  /** 七色形状身份方块：无旧三色角标，圆角 + 高饱和 + 轻高光 */
  private drawBlock(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, hex: string, active: boolean): void {
    const pad = 2;
    const r = 6;
    ctx.save();
    if (active) {
      ctx.shadowColor = hex;
      ctx.shadowBlur = 10;
    }
    const grad = ctx.createLinearGradient(x, y, x, y + size);
    grad.addColorStop(0, active ? '#ffffff' : 'rgba(255,255,255,0.55)');
    grad.addColorStop(0.35, hex);
    grad.addColorStop(1, hex);
    ctx.fillStyle = grad;
    ctx.globalAlpha = active ? 1 : 0.96;
    roundRect(ctx, x + pad, y + pad, size - pad * 2, size - pad * 2, r);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1;
    roundRect(ctx, x + pad + 0.5, y + pad + 0.5, size - pad * 2 - 1, size - pad * 2 - 1, r);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.42)';
    roundRect(ctx, x + 6, y + 5, size - 12, 4, 2);
    ctx.fill();
    ctx.restore();
  }

  /** 豆腐块：白色基础 + 深灰孔隙（第 8 种材质） */
  private drawTofu(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
    const pad = 2;
    ctx.save();
    const grad = ctx.createLinearGradient(x, y, x, y + size);
    grad.addColorStop(0, '#ffffff');
    grad.addColorStop(1, '#e8edf4');
    ctx.fillStyle = grad;
    roundRect(ctx, x + pad, y + pad, size - pad * 2, size - pad * 2, 6);
    ctx.fill();
    ctx.strokeStyle = '#aeb9c9';
    ctx.lineWidth = 1;
    roundRect(ctx, x + pad + 0.5, y + pad + 0.5, size - pad * 2 - 1, size - pad * 2 - 1, 6);
    ctx.stroke();
    ctx.fillStyle = '#5c6779';
    const dots: [number, number][] = [[9, 10], [19, 9], [14, 19], [21, 20]];
    for (const [dx, dy] of dots) {
      ctx.beginPath();
      ctx.arc(x + dx, y + dy, 2.1, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawRain(ctx: CanvasRenderingContext2D, L: Layout): void {
    if (!this.rainCells.length) return;
    const elapsed = performance.now() - this.rainStart;
    let visible = false;
    for (const c of this.rainCells) {
      const tt = (elapsed - c.delay) / 620;
      if (tt < 0) { visible = true; continue; }
      if (tt > 1.6) continue;
      visible = true;
      const y = BOARD_Y + c.y * CELL + tt * tt * 620;
      const x = L.bx + c.x * CELL;
      ctx.globalAlpha = Math.max(0, 1 - tt / 1.6);
      ctx.fillStyle = SHAPE_HEX[PIECE_TYPES[c.colorId % PIECE_TYPES.length]];
      roundRect(ctx, x + 2, y + 2, CELL - 4, CELL - 4, 5);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.65)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (!visible) this.rainCells = [];
  }

  /** NEXT ×3 + HOLD 窄栏：七色形状身份色（不再按旧三色轮换） */
  private drawNextHold(ctx: CanvasRenderingContext2D, s: GameState, L: Layout): void {
    const cx = L.nx + L.nw / 2;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(226,236,255,0.65)';
    ctx.font = '800 10px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillText('NEXT', cx, FRAME_TOP + 22);
    const slots = Math.min(3, s.nextQueue.length);
    for (let i = 0; i < slots; i++) {
      const top = FRAME_TOP + 34 + i * 142;
      this.drawMiniBox(ctx, cx, top, L.nw - 12, 122, i === 0);
      this.drawMiniPiece(ctx, s.nextQueue[i], cx, top + 61, 13);
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.1)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(L.nx + 10, FRAME_TOP + 470);
    ctx.lineTo(L.nx + L.nw - 10, FRAME_TOP + 470);
    ctx.stroke();
    ctx.fillStyle = 'rgba(226,236,255,0.65)';
    ctx.font = '800 10px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillText('HOLD', cx, FRAME_TOP + 492);
    this.drawMiniBox(ctx, cx, FRAME_TOP + 504, L.nw - 12, 122, false);
    if (s.holdPiece) this.drawMiniPiece(ctx, s.holdPiece, cx, FRAME_TOP + 565, 13);
    ctx.restore();
  }

  private drawMiniBox(ctx: CanvasRenderingContext2D, cx: number, top: number, w: number, h: number, highlight: boolean): void {
    const x = cx - w / 2;
    ctx.fillStyle = highlight ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.035)';
    roundRect(ctx, x, top, w, h, 8);
    ctx.fill();
    if (highlight) {
      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.lineWidth = 1;
      roundRect(ctx, x, top, w, h, 8);
      ctx.stroke();
    }
  }

  private drawMiniPiece(ctx: CanvasRenderingContext2D, type: PieceType | null, cx: number, cy: number, cell: number): void {
    if (!type) return;
    const cells = shapeCells(type, 0);
    const minX = Math.min(...cells.map((c) => c[0]));
    const maxX = Math.max(...cells.map((c) => c[0]));
    const minY = Math.min(...cells.map((c) => c[1]));
    const maxY = Math.max(...cells.map((c) => c[1]));
    const gw = (maxX - minX + 1) * cell;
    const gh = (maxY - minY + 1) * cell;
    const ox = cx - gw / 2;
    const oy = cy - gh / 2;
    const hex = SHAPE_HEX[type];
    for (const c of cells) {
      const bx = ox + (c[0] - minX) * cell;
      const by = oy + (c[1] - minY) * cell;
      ctx.fillStyle = hex;
      roundRect(ctx, bx + 1.5, by + 1.5, cell - 3, cell - 3, 3);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.3)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, Math.min(w, h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/** 棋盘像素坐标 → 供粒子系统定位 */
export function boardToScreen(x: number, y: number, width = 10): { x: number; y: number } {
  const L = layoutOf(width);
  return { x: L.bx + x * CELL + CELL / 2, y: BOARD_Y + y * CELL + CELL / 2 };
}
export function boardCenter(width = 10): { x: number; y: number } {
  const L = layoutOf(width);
  return { x: L.bx + L.bw / 2, y: BOARD_Y + 9 * CELL };
}
