/**
 * v0.7 背景音乐播放器（A-01 / A-02 / A-03 / A-05）
 * 曲目：01_Voxel_Revolution_Kevin_MacLeod.mp3（Voxel Revolution, Kevin MacLeod, CC BY 4.0）
 *  - 独立 HTMLAudioElement 总线，与 WebAudio 合成音效分开控制；
 *  - 循环播放，关卡转场 / 选牌 / 暂停不重启；停止时淡出并归零（重新开启从曲首淡入）；
 *  - 自动播放被拦截 / 文件缺失 / 解码失败时静默降级，不阻断游戏。
 */
import musicUrl from '../assets/music/01_Voxel_Revolution_Kevin_MacLeod.mp3?url';

/**
 * 滑块 100% 对应的元素音量上限（为音效留出余量，避免叠加削波）
 * v0.75：0.8 → 0.55（配合音效总线 0.45，背景音乐不再压过主要音效）
 */
export const MUSIC_MAX_GAIN = 0.55;
/** v0.75：新用户/无本地偏好时的默认音乐音量 45 → 30（已保存的本地偏好不重置） */
export const MUSIC_DEFAULT_VOLUME = 30;
const FADE_IN_MS = 420;
const FADE_OUT_MS = 320;

export class MusicPlayer {
  private el: HTMLAudioElement | null = null;
  private wanted = false; // 当前对局会话希望播放音乐（开局 → 结算/回菜单为 false）
  private enabled = true;
  private volumePct = MUSIC_DEFAULT_VOLUME;
  private fadeTimer: number | null = null;
  private token = 0;
  private failed = false;

  private ensureEl(): HTMLAudioElement | null {
    if (this.failed || typeof Audio === 'undefined') return null;
    if (this.el) return this.el;
    try {
      const el = new Audio(musicUrl);
      el.loop = true;
      el.preload = 'auto';
      el.volume = 0;
      el.addEventListener('error', () => { this.failed = true; });
      this.el = el;
      return el;
    } catch {
      this.failed = true;
      return null;
    }
  }

  private targetGain(): number {
    return this.enabled ? (this.volumePct / 100) * MUSIC_MAX_GAIN : 0;
  }

  private cancelFade(): void {
    if (this.fadeTimer != null) {
      window.clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  private ramp(to: number, ms: number, done?: () => void): void {
    this.cancelFade();
    const el = this.el;
    if (!el) { done?.(); return; }
    const from = el.volume;
    if (ms <= 0) {
      try { el.volume = Math.max(0, Math.min(1, to)); } catch { /* ignore */ }
      done?.();
      return;
    }
    const t0 = performance.now();
    const tick = (): void => {
      const t = Math.min(1, (performance.now() - t0) / ms);
      try { el.volume = Math.max(0, Math.min(1, from + (to - from) * t)); } catch { /* ignore */ }
      if (t >= 1) {
        this.cancelFade();
        done?.();
      }
    };
    this.fadeTimer = window.setInterval(tick, 16);
    tick();
  }

  /** 对局开始 / 进行中：确保音乐在播（已在播则不重启） */
  start(): void {
    this.wanted = true;
    if (!this.enabled) return;
    const el = this.ensureEl();
    if (!el || this.failed) return;
    if (!el.paused) return; // 已在播放：换关 / 选牌 / 暂停继续不重启
    const my = ++this.token;
    try { el.currentTime = 0; } catch { /* ignore */ }
    el.volume = 0;
    void el.play().then(() => {
      if (my !== this.token || !this.wanted || !this.enabled) {
        try { el.pause(); } catch { /* ignore */ }
        return;
      }
      this.ramp(this.targetGain(), FADE_IN_MS);
    }).catch(() => { /* 自动播放限制 / 解码失败：静默降级 */ });
  }

  /** 结算 / 回主菜单 / 放弃：淡出并停止，归零以便下次从曲首淡入 */
  stop(): void {
    this.wanted = false;
    this.token++;
    const el = this.el;
    if (!el) return;
    if (el.paused) return;
    this.ramp(0, FADE_OUT_MS, () => {
      if (this.wanted) return;
      try { el.pause(); el.currentTime = 0; } catch { /* ignore */ }
    });
  }

  /** 音乐开关：关闭即停止并归零；重新开启若当前对局仍希望播放则从曲首淡入 */
  setEnabled(on: boolean): void {
    if (this.enabled === on) return;
    this.enabled = on;
    if (!on) {
      this.token++;
      const el = this.el;
      if (!el) return;
      this.ramp(0, 160, () => {
        try { el.pause(); el.currentTime = 0; } catch { /* ignore */ }
      });
    } else if (this.wanted) {
      const el = this.el;
      if (el) { try { el.pause(); el.currentTime = 0; } catch { /* ignore */ } }
      this.start();
    }
  }

  /** 实时音量（0..100）；拖动滑杆时直接生效 */
  setVolume(pct: number): void {
    this.volumePct = Math.max(0, Math.min(100, Math.round(pct)));
    const el = this.el;
    if (!el || el.paused) return;
    this.cancelFade();
    try { el.volume = this.targetGain(); } catch { /* ignore */ }
  }

  get currentVolumePct(): number {
    return this.volumePct;
  }

  /** 自动化测试 / 调试读取（不参与游戏逻辑） */
  get debugState(): { wanted: boolean; enabled: boolean; volumePct: number; paused: boolean | null; volume: number | null; failed: boolean } {
    const el = this.el;
    return {
      wanted: this.wanted,
      enabled: this.enabled,
      volumePct: this.volumePct,
      paused: el ? el.paused : null,
      volume: el ? el.volume : null,
      failed: this.failed,
    };
  }
}

export const MUSIC_ATTRIBUTION = {
  title: 'Voxel Revolution',
  artist: 'Kevin MacLeod',
  source: 'incompetech.com',
  license: 'Creative Commons: By Attribution 4.0 License',
  licenseUrl: 'http://creativecommons.org/licenses/by/4.0/',
  text: '"Voxel Revolution" Kevin MacLeod (incompetech.com)\nLicensed under Creative Commons: By Attribution 4.0 License\nhttp://creativecommons.org/licenses/by/4.0/',
} as const;
