/**
 * 平台桥接：Tauri 2 IPC 封装 + 浏览器降级（localStorage）
 * 契约：3～5 个 Rust command（save_run / load_run / get_build_meta），
 * capabilities 白名单默认拒绝，不开放任意文件读写 / 网络。
 */
import type { GameState, HighScoreRecord } from '../core';
import { cloneHighScore, deserializeRun, serializeRun } from '../core';
import { parseBindings, serializeBindings, type KeyBindings } from '../ui/keybinds';

interface TauriGlobal {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}
function tauri(): TauriGlobal | null {
  const g = window as unknown as { __TAURI_INTERNALS__?: { invoke?: TauriGlobal['invoke'] } };
  const invoke = g.__TAURI_INTERNALS__?.invoke;
  return invoke ? { invoke } : null;
}

export interface BuildMeta {
  platform: 'tauri' | 'browser';
  version: string;
  target: string;
}

let cachedMeta: BuildMeta | null = null;
export async function getBuildMeta(): Promise<BuildMeta> {
  if (cachedMeta) return cachedMeta;
  const t = tauri();
  if (t) {
    try {
      const m = await t.invoke('get_build_meta') as { version?: string; target?: string };
      cachedMeta = { platform: 'tauri', version: m.version ?? '0.79.0', target: m.target ?? 'windows-x86_64' };
    } catch {
      cachedMeta = { platform: 'tauri', version: '0.79.0', target: 'unknown' };
    }
  } else {
    cachedMeta = { platform: 'browser', version: '0.79.0', target: 'web-dev' };
  }
  return cachedMeta;
}

const LS_KEY = 'tetris-roguelite/run/v5'; // v0.5：SAVE_VERSION=5，旧键作废策略

/** 存档：Tauri 走本机文件，浏览器降级 localStorage；无网络请求 */
export async function saveRun(state: GameState): Promise<boolean> {
  const raw = serializeRun(state);
  const t = tauri();
  if (t) {
    try {
      await t.invoke('save_run', { payload: raw });
      return true;
    } catch { return false; }
  }
  try { localStorage.setItem(LS_KEY, raw); return true; } catch { return false; }
}

export async function loadRun(): Promise<GameState | null> {
  const t = tauri();
  if (t) {
    try {
      const raw = await t.invoke('load_run') as string | null;
      return raw ? deserializeRun(raw) : null;
    } catch { return null; }
  }
  try {
    const raw = localStorage.getItem(LS_KEY);
    return raw ? deserializeRun(raw) : null;
  } catch { return null; }
}

/** 本地统计开关：默认关，不联网、不上传（D-11） */
export interface LocalStats {
  runs: number;
  clears: number;
  topOuts: number;
  bestScore: number;
  totalLines: number;
  frameSamples: number[];
}
const STATS_KEY = 'tetris-roguelite/stats/v1';
export function readStats(): LocalStats {
  const empty: LocalStats = { runs: 0, clears: 0, topOuts: 0, bestScore: 0, totalLines: 0, frameSamples: [] };
  try {
    const raw = localStorage.getItem(STATS_KEY);
    return raw ? { ...empty, ...JSON.parse(raw) as Partial<LocalStats> } : empty;
  } catch { return empty; }
}
export function writeStats(s: LocalStats): void {
  try { localStorage.setItem(STATS_KEY, JSON.stringify(s)); } catch { /* 忽略 */ }
}

/**
 * v0.4 本机最高分（DEC-100 / 契约 v1.4 §13.1）：
 * 键 `tetris-roguelite/highscore/v2`；仅本机存储、不上传、不联网、不继承任何构筑 / 资源。
 * 浏览器与 Tauri WebView 均落本机 localStorage；G7 封装时可平滑迁到本机文件。
 */
const HIGHSCORE_KEY = 'tetris-roguelite/highscore/v2';
export function readHighScore(): HighScoreRecord {
  try {
    const raw = localStorage.getItem(HIGHSCORE_KEY);
    if (!raw) return cloneHighScore(null);
    return cloneHighScore(JSON.parse(raw) as HighScoreRecord);
  } catch {
    return cloneHighScore(null);
  }
}
export function writeHighScore(record: HighScoreRecord): void {
  try { localStorage.setItem(HIGHSCORE_KEY, JSON.stringify(record)); } catch { /* 忽略 */ }
}

// ---------------------------------------------------------------------------
// v0.7 音频偏好（A-02 / A-03）：音乐开关、音乐音量、音效开关；刷新后保留
// ---------------------------------------------------------------------------
export interface AudioPrefs {
  musicOn: boolean;
  musicVolume: number; // 0..100
  sfxOn: boolean;
}
// v0.75：新用户默认音乐音量 45 → 30（已保存的本地偏好不重置，继续沿用用户滑块值）
export const DEFAULT_AUDIO_PREFS: AudioPrefs = { musicOn: true, musicVolume: 30, sfxOn: true };
const AUDIO_PREFS_KEY = 'tetris-roguelite/audio/v1';

export function sanitizeAudioPrefs(raw: unknown): AudioPrefs {
  const def = DEFAULT_AUDIO_PREFS;
  if (!raw || typeof raw !== 'object') return { ...def };
  const o = raw as Partial<AudioPrefs>;
  const volNum = typeof o.musicVolume === 'number' && Number.isFinite(o.musicVolume) ? o.musicVolume : def.musicVolume;
  return {
    musicOn: typeof o.musicOn === 'boolean' ? o.musicOn : def.musicOn,
    musicVolume: Math.max(0, Math.min(100, Math.round(volNum))),
    sfxOn: typeof o.sfxOn === 'boolean' ? o.sfxOn : def.sfxOn,
  };
}
export function readAudioPrefs(): AudioPrefs {
  try {
    const raw = localStorage.getItem(AUDIO_PREFS_KEY);
    return raw ? sanitizeAudioPrefs(JSON.parse(raw)) : { ...DEFAULT_AUDIO_PREFS };
  } catch {
    return { ...DEFAULT_AUDIO_PREFS };
  }
}
export function writeAudioPrefs(prefs: AudioPrefs): void {
  try { localStorage.setItem(AUDIO_PREFS_KEY, JSON.stringify(sanitizeAudioPrefs(prefs))); } catch { /* 忽略 */ }
}

// ---------------------------------------------------------------------------
// v0.7 键位偏好（R-03 / UI-04）：17 操作 × 2 槽位；损坏或旧版回退默认并给出提示
// ---------------------------------------------------------------------------
const KEYBINDS_KEY = 'tetris-roguelite/keybinds/v1';
export function readKeybindings(): { bindings: KeyBindings; recovered: boolean; error?: string } {
  try {
    return parseBindings(localStorage.getItem(KEYBINDS_KEY));
  } catch {
    const res = parseBindings(null);
    return { bindings: res.bindings, recovered: true, error: '键位配置损坏，已恢复默认' };
  }
}
export function writeKeybindings(bindings: KeyBindings): void {
  try { localStorage.setItem(KEYBINDS_KEY, serializeBindings(bindings)); } catch { /* 忽略 */ }
}
