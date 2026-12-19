/**
 * 主题配置加载（美化线资源 → 渲染层）
 * v0.2：3 色玩法标识（水/火/冰）恒定且优先（M-03），形状与色相双重编码；
 *       白色基础款为常驻底层画布，主题以图层叠加 / 渐显切换（S-08 / C-04）。
 *       机制→视听映射表由 04-美化/themes/themes.json 的 colorEffects 提供。
 */
import themesJson from '../assets/themes.json';
import type { ColorId } from '../core';

export interface ThemeDef {
  id: string;
  name: string;
  bg: string[];
  grid: string;
  gridStrong: string;
  frame: string;
  text: string;
  textDim: string;
  panel: string;
  accent: string;
  blockLight: string;
  blockShadow: string;
  blockRadius: number;
  glow: number;
  pattern: 'plain' | 'dots' | 'stars' | 'scanline';
  particle: string;
  vignette: string;
}

export interface ColorEffectVisual {
  colorId: number;
  name: string;
  action: string;
  sfx: string;
  fx: string;
  tint: string;
  mark: string;
  locate: string;
  actionVisual: string;
  result: string;
}

const data = themesJson as unknown as {
  base: ThemeDef;
  themes: ThemeDef[];
  colorMarks: { colors: string[]; names: string[]; shapes: string[]; strokeWidth: number; cornerSize: number };
  colorEffects: Record<string, ColorEffectVisual>;
  themeLayer: { baseLayer: string; fadeMs: number; wipe: string };
};

export const BASE_THEME: ThemeDef = data.base;
export const THEMES: Record<string, ThemeDef> = Object.fromEntries(
  [data.base, ...data.themes].map((t) => [t.id, t]),
);
export const COLOR_MARKS = data.colorMarks;
/** 机制→视听映射表：三色专属，禁止复用通用预设（F-08 / N-07） */
export const COLOR_EFFECT_VISUALS: Record<ColorId, ColorEffectVisual> = {
  0: data.colorEffects.water,
  1: data.colorEffects.fire,
  2: data.colorEffects.ice,
};
export const THEME_LAYER = data.themeLayer;

export function getTheme(id: string): ThemeDef {
  return THEMES[id] ?? BASE_THEME;
}

/** 颜色标识色：恒定，不随主题变化 */
export function colorHex(c: ColorId): string {
  return data.colorMarks.colors[c] ?? '#ffffff';
}
export function colorName(c: ColorId): string {
  return data.colorMarks.names[c] ?? '';
}
/** 三色专属角标形状（F-01 可读性 / F-08 特征美化） */
export function colorShape(c: ColorId): 'circle' | 'triangle' | 'diamond' {
  return (data.colorMarks.shapes[c] as 'circle' | 'triangle' | 'diamond') ?? 'circle';
}

/** 主题渐变（缓存对象，避免每帧重建） */
const gradientCache = new Map<string, CanvasGradient>();
export function themeGradient(ctx: CanvasRenderingContext2D, t: ThemeDef, w: number, h: number): CanvasGradient {
  const key = `${t.id}:${w}x${h}`;
  const cached = gradientCache.get(key);
  if (cached) return cached;
  const g = ctx.createLinearGradient(0, 0, w * 0.35, h);
  g.addColorStop(0, t.bg[0]);
  g.addColorStop(t.bg.length > 2 ? 0.55 : 1, t.bg[1]);
  if (t.bg.length > 2) g.addColorStop(1, t.bg[2]);
  gradientCache.set(key, g);
  return g;
}
