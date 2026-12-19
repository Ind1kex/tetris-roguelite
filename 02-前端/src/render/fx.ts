/**
 * 粒子 / 震屏 / 浮动文字 / 因果飞线（C-03 对象池上限 300，禁止每帧新建大对象）
 *
 * v0.2（F-03 / F-08 / N-04 / N-07）：
 *  - ≥3 类发射器（消行 / 连锁 / 颜色触发）各自独立生命周期与并发上限
 *  - 三色专属粒子预设（waterFlow / fireBlast / iceCrystal），删除通用 colorEffect
 *  - 因果飞线：被消同色格 → 对应色槽，形成可见归因
 */
import fxJson from '../assets/particles.json';
import { colorHex } from './theme';
import type { ColorId } from '../core';

interface Preset {
  count: number;
  perCell: number;
  life: [number, number];
  speed: [number, number];
  gravity: number;
  size: [number, number];
  shape: 'square' | 'spark' | 'star';
  spread: number;
  tint?: string;
}
const cfg = fxJson as unknown as {
  poolSize: number;
  emitters: Record<string, { cap: number; lifeMs: [number, number] }>;
  presets: Record<string, Preset>;
  floatingText: { life: number; rise: number; fontSizes: Record<string, number> };
  shake: { maxOffset: number; decay: number };
};

export type TextKind = 'combo' | 'chain' | 'score' | 'toast' | 'demo' | 'pool' | 'effect' | 'goal' | 'multiplier';

/**
 * v0.79：中央棋盘抖动档位（仅 playing 且剩余时间 >0 时生效）：
 *  - 剩余 >10s：0
 *  - 剩余 ≤10s 且 >3s：1（轻档）
 *  - 剩余 ≤3s：2（强档）
 * 暂停 / 非 playing 返回 0；恢复后按剩余时间继续（不累积/不重触发）。
 */
export function lastTicksShakeLevel(playing: boolean, levelTimeLeftMs: number): 0 | 1 | 2 {
  if (!playing || levelTimeLeftMs <= 0) return 0;
  if (levelTimeLeftMs <= 3_000) return 2;
  if (levelTimeLeftMs <= 10_000) return 1;
  return 0;
}

interface Particle {
  active: boolean;
  x: number; y: number; vx: number; vy: number;
  life: number; maxLife: number;
  size: number; color: string; shape: Preset['shape']; gravity: number;
  emitter: string;
  alpha: number;
}
interface FloatText {
  active: boolean;
  x: number; y: number; text: string; color: string;
  life: number; maxLife: number; size: number;
}
interface FlyLine {
  active: boolean;
  x1: number; y1: number; x2: number; y2: number;
  life: number; maxLife: number; color: string;
}

export class FxSystem {
  private pool: Particle[] = [];
  private texts: FloatText[] = [];
  private lines: FlyLine[] = [];
  private shakePower = 0;
  private shakeSeed = 0;
  // v0.7（V-01）：达标瞬间的一次短促冲击（棋盘/舞台级），与清行 shake 分离
  private impactLeftMs = 0;
  private impactDurMs = 250;
  private impactAmpPx = 4.5;
  private impactElapsedMs = 0;
  // v0.7：prefers-reduced-motion（JS 侧同样尊重）
  private reducedMotion = false;
  // v0.75：常规最后 3 秒的棋盘连续正弦抖动（仅 level 2 使用：约 3.1px、频率略增；reduced-motion 归零）
  private lastTicksShake: 0 | 1 | 2 = 0;
  private shakeClock = 0;
  // v0.75：落块高亮脉冲（约 100-140ms；新落定方块表面/边缘白亮，低透明；reduced-motion 省略）
  private lockHighlights: { x: number; y: number; w: number; h: number; start: number; dur: number }[] = [];

  constructor() {
    try {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotion = mq.matches;
      mq.addEventListener?.('change', (e) => { this.reducedMotion = e.matches; });
    } catch { /* 非浏览器环境：保持默认 */ }
    for (let i = 0; i < cfg.poolSize; i++) {
      this.pool.push({ active: false, x: 0, y: 0, vx: 0, vy: 0, life: 0, maxLife: 1, size: 1, color: '#fff', shape: 'square', gravity: 0, emitter: 'clear', alpha: 1 });
    }
    for (let i = 0; i < 16; i++) {
      this.texts.push({ active: false, x: 0, y: 0, text: '', color: '#fff', life: 0, maxLife: 1, size: 16 });
    }
    for (let i = 0; i < 48; i++) {
      this.lines.push({ active: false, x1: 0, y1: 0, x2: 0, y2: 0, life: 0, maxLife: 1, color: '#fff' });
    }
  }

  private emitterOf(kind: string): string {
    if (kind === 'chain' || kind === 'rain') return 'chain';
    if (kind.startsWith('color') || ['waterFlow', 'fireBlast', 'iceCrystal', 'crit'].includes(kind)) return 'color';
    if (kind === 'poolBurst' || kind === 'goalBurst') return 'pool';
    return 'clear';
  }

  private take(emitter: string): Particle | null {
    const cap = cfg.emitters[emitter]?.cap ?? 100;
    let used = 0;
    for (const p of this.pool) {
      if (!p.active) continue;
      if (p.emitter === emitter) used++;
    }
    if (used >= cap) return null;
    for (const p of this.pool) if (!p.active) return p;
    return null; // 池满则复用：直接返回 null，避免新建（C-03）
  }

  private takeText(): FloatText | null {
    for (const t of this.texts) if (!t.active) return t;
    return null;
  }

  burst(kind: string, x: number, y: number, colorId: ColorId | null, extra = 0): void {
    const p = cfg.presets[kind];
    if (!p) return;
    const emitter = this.emitterOf(kind);
    const rawCount = Math.min(cfg.poolSize, p.count + extra);
    const count = this.reducedMotion ? Math.max(1, Math.ceil(rawCount * 0.5)) : rawCount;
    const color = colorId === null ? (p.tint ?? '#ffffff') : colorHex(colorId);
    for (let i = 0; i < count; i++) {
      const part = this.take(emitter);
      if (!part) break;
      const a = (Math.random() - 0.5) * p.spread;
      const sp = p.speed[0] + Math.random() * (p.speed[1] - p.speed[0]);
      part.active = true;
      part.emitter = emitter;
      part.x = x; part.y = y;
      part.vx = Math.cos(a) * sp;
      part.vy = Math.sin(a) * sp;
      part.maxLife = p.life[0] + Math.random() * (p.life[1] - p.life[0]);
      part.life = part.maxLife;
      part.size = p.size[0] + Math.random() * (p.size[1] - p.size[0]);
      part.color = Math.random() < 0.25 ? '#ffffff' : color;
      part.shape = p.shape;
      part.gravity = p.gravity;
      part.alpha = 1;
    }
  }

  /**
   * v0.75（落块反馈加重）：每次成功落块的三向粒子（正上 / 左上 / 右上）。
   * 16 个（正上 6 / 左上 5 / 右上 5）；reduced-motion 减半为 8 个（3 / 3 / 2）。
   * alpha 0.88；尺寸 2.4-5px；寿命 220-380ms；位移 30-65px；emitter cap 40 安全。
   */
  lockBurst(
    cells: { x: number; y: number }[],
    project: (x: number, y: number) => { x: number; y: number },
    accent = '#ffffff',
  ): void {
    if (!cells.length) return;
    const emitter = 'lockTop';
    const reduced = this.reducedMotion;
    const total = reduced ? 8 : 16;
    const groups: { angle: number; count: number }[] = reduced
      ? [{ angle: -Math.PI / 2, count: 3 }, { angle: -Math.PI / 2 - 0.65, count: 3 }, { angle: -Math.PI / 2 + 0.65, count: 2 }]
      : [{ angle: -Math.PI / 2, count: 6 }, { angle: -Math.PI / 2 - 0.65, count: 5 }, { angle: -Math.PI / 2 + 0.65, count: 5 }];
    // 顶部边界：找出各列最上方的已落块，从其上沿发射
    const topByCol = new Map<number, { x: number; y: number }>();
    for (const c of cells) {
      const prev = topByCol.get(c.x);
      if (!prev || c.y < prev.y) topByCol.set(c.x, c);
    }
    const tips = [...topByCol.values()].map((c) => {
      const p = project(c.x, c.y);
      return { x: p.x, y: p.y - 11 };
    });
    if (!tips.length) return;
    let emitted = 0;
    for (const g of groups) {
      for (let i = 0; i < g.count && emitted < total; i++) {
        const part = this.take(emitter);
        if (!part) return;
        const tip = tips[Math.floor(Math.random() * tips.length)];
        const angle = g.angle + (Math.random() - 0.5) * 0.5;
        const life = 220 + Math.random() * 160; // 220-380ms
        const dist = 30 + Math.random() * 35; // 30-65px
        const sp = dist / (life / 1000);
        part.active = true;
        part.emitter = emitter;
        part.x = tip.x + (Math.random() - 0.5) * 14;
        part.y = tip.y;
        part.vx = Math.cos(angle) * sp;
        part.vy = Math.sin(angle) * sp;
        part.maxLife = life;
        part.life = life;
        part.size = 2.4 + Math.random() * 2.6; // 2.4-5px
        part.color = Math.random() < 0.35 ? '#ffffff' : accent;
        part.shape = 'square';
        part.gravity = -18;
        part.alpha = 0.88;
        emitted++;
      }
    }
  }

  burstAtCells(kind: string, cells: { x: number; y: number; colorId: ColorId }[], project: (x: number, y: number) => { x: number; y: number }): void {
    const p = cfg.presets[kind];
    if (!p) return;
    const emitter = this.emitterOf(kind);
    let emitted = 0;
    for (const c of cells) {
      if (emitted >= cfg.poolSize) break;
      const pos = project(c.x, c.y);
      const rawN = Math.min(p.perCell, cfg.poolSize - emitted);
      const n = this.reducedMotion ? Math.max(1, Math.ceil(rawN / 2)) : rawN;
      for (let i = 0; i < n; i++) {
        const part = this.take(emitter);
        if (!part) break;
        const a = (Math.random() - 0.5) * p.spread;
        const sp = p.speed[0] + Math.random() * (p.speed[1] - p.speed[0]);
        part.active = true;
        part.emitter = emitter;
        part.x = pos.x; part.y = pos.y;
        part.vx = Math.cos(a) * sp;
        part.vy = Math.sin(a) * sp;
        part.maxLife = p.life[0] + Math.random() * (p.life[1] - p.life[0]);
        part.life = part.maxLife;
        part.size = p.size[0] + Math.random() * (p.size[1] - p.size[0]);
        part.color = Math.random() < 0.3 ? '#ffffff' : (p.tint ?? colorHex(c.colorId));
        part.shape = p.shape;
        part.gravity = p.gravity;
        part.alpha = 1;
        emitted++;
      }
    }
  }

  /** 因果飞线（N-04）：由被消同色格射向对应色槽，形成可见归因 */
  flyLines(cells: { x: number; y: number; colorId: ColorId }[], project: (x: number, y: number) => { x: number; y: number }, slotTarget: (c: ColorId) => { x: number; y: number }): void {
    for (const c of cells) {
      const line = this.lines.find((l) => !l.active);
      if (!line) break;
      const from = project(c.x, c.y);
      const to = slotTarget(c.colorId);
      line.active = true;
      line.x1 = from.x; line.y1 = from.y;
      line.x2 = to.x; line.y2 = to.y;
      line.maxLife = 420;
      line.life = line.maxLife;
      line.color = colorHex(c.colorId);
    }
  }

  floatText(kind: TextKind, x: number, y: number, text: string, color = '#ffffff'): void {
    const t = this.takeText();
    if (!t) return;
    t.active = true;
    t.x = x; t.y = y; t.text = text; t.color = color;
    t.maxLife = kind === 'demo' ? 1900 : cfg.floatingText.life;
    t.life = t.maxLife;
    t.size = cfg.floatingText.fontSizes[kind] ?? 16;
  }

  shake(power: number): void {
    this.shakePower = Math.max(this.shakePower, Math.min(1, power));
  }

  /**
   * v0.7（V-01）：达标瞬间的一次短促冲击（整个舞台 3-5px、250ms 衰减）。
   * 与清行 shake 分离，可与「中央棋盘连续抖动」叠加。
   */
  impact(durationMs = 250, ampPx = 4.5): void {
    this.impactDurMs = Math.max(80, durationMs);
    this.impactLeftMs = this.impactDurMs;
    this.impactElapsedMs = 0;
    this.impactAmpPx = ampPx;
  }

  /**
   * v0.79：0 关闭；1 = 剩余 10s～3s 的轻档棋盘抖动（约 1.5px / 1.2Hz）；2 = 最后 3 秒的强档（约 3.1px / 1.55Hz）。
   * 只作用于中央棋盘（HUD 稳定）；仅 playing 由 main 传入；reduced-motion 时 boardJitter 恒为 0。
   */
  setLastTicksShake(level: 0 | 1 | 2): void {
    if (level > 0 && this.lastTicksShake === 0) this.shakeClock = 0;
    this.lastTicksShake = level;
  }

  /** v0.79：调试钩子（冒烟用）：当前抖动档位与实时偏移 */
  get shakeState(): { level: 0 | 1 | 2; x: number; y: number; reducedMotion: boolean } {
    const o = this.boardJitter;
    return { level: this.lastTicksShake, x: o.x, y: o.y, reducedMotion: this.reducedMotion };
  }

  /**
   * v0.75：落块高亮脉冲（约 130ms）—— 新落定方块边缘/表面白亮，低透明度；不重复叠加（同格只续时）。
   * reduced-motion 下省略（不新增运动）。
   */
  lockHighlight(cells: { x: number; y: number }[], project: (x: number, y: number) => { x: number; y: number }): void {
    if (!cells.length || this.reducedMotion) return;
    const now = performance.now();
    const dur = 130;
    for (const c of cells) {
      const a = project(c.x, c.y);
      const b = project(c.x + 1, c.y + 1);
      const exist = this.lockHighlights.find((h) => h.x === a.x && h.y === a.y && now - h.start < h.dur);
      if (exist) { exist.start = now; continue; }
      if (this.lockHighlights.length >= 24) this.lockHighlights.shift();
      this.lockHighlights.push({ x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y, start: now, dur });
    }
  }

  /** 清行 / 落块的随机抖动偏移（已含达标瞬间冲击） */
  get shakeOffset(): { x: number; y: number } {
    let x = 0;
    let y = 0;
    if (this.shakePower > 0) {
      const m = cfg.shake.maxOffset * this.shakePower;
      this.shakeSeed += 1.7;
      x += Math.sin(this.shakeSeed * 2.3) * m;
      y += Math.cos(this.shakeSeed * 3.1) * m;
    }
    if (this.impactLeftMs > 0) {
      const k = this.impactLeftMs / this.impactDurMs; // 1 → 0 线性衰减
      const amp = this.reducedMotion ? 0 : this.impactAmpPx;
      const phase = (1 - k) * Math.PI * 4;
      x += Math.sin(phase) * amp * k;
      y += Math.cos(phase * 1.3) * amp * k * 0.7;
    }
    return { x, y };
  }

  /** 整个舞台的偏移（清行抖动 + 达标冲击；作用于 Canvas 全部内容，HUD 为 DOM 不受影响） */
  get stageOffset(): { x: number; y: number } {
    return this.shakeOffset;
  }

  /** 中央棋盘的连续正弦抖动（v0.79：剩余 ≤10s 启动，10→3s 轻档 level 1、≤3s 强档 level 2；prefers-reduced-motion 时为 0） */
  get boardJitter(): { x: number; y: number } {
    if (this.lastTicksShake === 0 || this.reducedMotion) return { x: 0, y: 0 };
    const intense = this.lastTicksShake === 2;
    const amp = intense ? 3.1 : 1.5;
    const hz = intense ? 1.55 : 1.2;
    const w = this.shakeClock * hz * Math.PI * 2;
    return { x: Math.sin(w) * amp, y: Math.sin(w * 1.31 + 0.9) * amp * 0.72 };
  }

  update(dtMs: number): void {
    const dt = dtMs / 1000;
    for (const p of this.pool) {
      if (!p.active) continue;
      p.life -= dtMs;
      if (p.life <= 0) { p.active = false; continue; }
      p.vy += p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
    }
    for (const t of this.texts) {
      if (!t.active) continue;
      t.life -= dtMs;
      if (t.life <= 0) { t.active = false; continue; }
      t.y -= (cfg.floatingText.rise * dtMs) / t.maxLife;
    }
    for (const l of this.lines) {
      if (!l.active) continue;
      l.life -= dtMs;
      if (l.life <= 0) l.active = false;
    }
    this.shakePower = Math.max(0, this.shakePower - (cfg.shake.decay * dtMs) / 1000);
    if (this.impactLeftMs > 0) {
      this.impactLeftMs = Math.max(0, this.impactLeftMs - dtMs);
      this.impactElapsedMs += dtMs;
    }
    if (this.lastTicksShake > 0) this.shakeClock += dt;
  }

  draw(ctx: CanvasRenderingContext2D): void {
    for (const p of this.pool) {
      if (!p.active) continue;
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife) * Math.max(0, Math.min(1, p.alpha));
      ctx.fillStyle = p.color;
      if (p.shape === 'square') {
        ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
      } else if (p.shape === 'spark') {
        ctx.fillRect(p.x - p.size / 2, p.y - p.size / 6, p.size, p.size / 3);
        ctx.fillRect(p.x - p.size / 6, p.y - p.size / 2, p.size / 3, p.size);
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size / 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    // v0.75：落块高亮脉冲（新落定方块表面白亮，alpha 随 130ms 衰减）
    if (this.lockHighlights.length) {
      const now = performance.now();
      this.lockHighlights = this.lockHighlights.filter((h) => now - h.start < h.dur);
      for (const h of this.lockHighlights) {
        const t = Math.max(0, Math.min(1, (now - h.start) / h.dur));
        const a = 0.42 * Math.pow(1 - t, 1.6);
        if (a <= 0.004) continue;
        ctx.globalAlpha = a;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(h.x + 4, h.y + 4, h.w - 8, h.h - 8);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.strokeRect(h.x + 2.5, h.y + 2.5, h.w - 5, h.h - 5);
      }
      ctx.globalAlpha = 1;
    }
    // 因果飞线：亮度随剩余寿命衰减，线宽 2
    for (const l of this.lines) {
      if (!l.active) continue;
      ctx.globalAlpha = Math.max(0, (l.life / l.maxLife) * 0.85);
      ctx.strokeStyle = l.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(l.x1, l.y1);
      const t = 1 - l.life / l.maxLife;
      ctx.lineTo(l.x1 + (l.x2 - l.x1) * t, l.y1 + (l.y2 - l.y1) * t);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    for (const t of this.texts) {
      if (!t.active) continue;
      ctx.globalAlpha = Math.max(0, Math.min(1, (t.life / t.maxLife) * 1.6));
      ctx.font = `900 ${t.size}px "Segoe UI", "Microsoft YaHei", sans-serif`;
      ctx.textAlign = 'center';
      ctx.lineWidth = t.size >= 32 ? 6 : 4;
      ctx.strokeStyle = 'rgba(0,0,0,0.55)';
      ctx.strokeText(t.text, t.x, t.y);
      ctx.fillStyle = t.color;
      ctx.fillText(t.text, t.x, t.y);
    }
    ctx.globalAlpha = 1;
  }

  clear(): void {
    for (const p of this.pool) p.active = false;
    for (const t of this.texts) t.active = false;
    for (const l of this.lines) l.active = false;
    this.shakePower = 0;
    this.impactLeftMs = 0;
    this.impactElapsedMs = 0;
    this.lastTicksShake = 0;
    this.shakeClock = 0;
    this.lockHighlights = [];
  }

  get activeCount(): number {
    return this.pool.reduce((n, p) => n + (p.active ? 1 : 0), 0);
  }
}
