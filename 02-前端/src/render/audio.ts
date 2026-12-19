/**
 * WebAudio 实时合成音效（C-05）：无音频文件、无解码 IO 抖动。
 * 参数来自 04-美化/sfx/sfx.json。
 *
 * v0.2（F-02 / N-07）：三色各有专属三层音色（定位 / 动作 / 结果）；
 * 连锁第 n 段音高递进、连消 ≥3 自动切专属层 chainBig；
 * 并发振荡器上限与单声部削波上限按 mix 配置（C-01～C-08 集显预算）。
 *
 * v0.75（音频配平）：
 *  - 总线 masterGain 0.32 → 0.45，并在总线后串入 DynamicsCompressorNode 软限幅
 *    （阈值约 −8dB、比率 8:1、attack 3ms、release 120ms），高音量叠加不削波；
 *  - move 改 triangle + 可选低通滤波（约 900Hz）+ 2ms/8ms 包络，同一时间只保留一个 move 声部（不叠加）；
 *  - 可选 filter / attack / release 字段仅按事件配置启用（目前只有 move）。
 */
import sfxJson from '../assets/sfx.json';

interface SfxFilter {
  type: BiquadFilterType;
  freq: number;
  q?: number;
}
interface SfxDef {
  wave: OscillatorType;
  freq: number;
  to: number;
  dur: number;
  gain: number;
  arp?: number[];
  attack?: number;
  release?: number;
  filter?: SfxFilter;
}
interface CompressorDef {
  threshold: number;
  knee?: number;
  ratio: number;
  attack: number;
  release: number;
}
const cfg = sfxJson as unknown as {
  masterGain: number;
  mix: {
    maxConcurrentVoices: number;
    voiceGainCap: number;
    chainPitchStep: number;
    chainBigThreshold: number;
    compressor?: CompressorDef;
  };
  events: Record<string, SfxDef>;
};

export const SFX_MASTER_GAIN = cfg.masterGain;
export const SFX_COMPRESSOR: CompressorDef = {
  threshold: cfg.mix.compressor?.threshold ?? -8,
  knee: cfg.mix.compressor?.knee ?? 6,
  ratio: cfg.mix.compressor?.ratio ?? 8,
  attack: cfg.mix.compressor?.attack ?? 0.003,
  release: cfg.mix.compressor?.release ?? 0.12,
};

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private voices = 0;
  /** v0.75：同一时间只保留一个 move 声部（连续左右快移不叠加） */
  private moveUntil = 0;
  enabled = true;

  /** 必须在用户手势后调用（浏览器自动播放策略） */
  unlock(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume();
      return;
    }
    try {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctor();
      this.master = this.ctx.createGain();
      this.master.gain.value = cfg.masterGain;
      // v0.75：总线软限幅/压缩保护（master → compressor → destination）
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = SFX_COMPRESSOR.threshold;
      comp.knee.value = SFX_COMPRESSOR.knee ?? 6;
      comp.ratio.value = SFX_COMPRESSOR.ratio;
      comp.attack.value = SFX_COMPRESSOR.attack;
      comp.release.value = SFX_COMPRESSOR.release;
      this.master.connect(comp);
      comp.connect(this.ctx.destination);
      this.limiter = comp;
    } catch {
      this.enabled = false;
    }
  }

  /** 调试/自动化读取（不参与游戏逻辑） */
  get debugState(): { hasCompressor: boolean; masterGain: number; maxVoices: number } {
    return {
      hasCompressor: !!this.limiter,
      masterGain: this.master ? this.master.gain.value : 0,
      maxVoices: cfg.mix.maxConcurrentVoices,
    };
  }

  play(id: string, intensity = 1): void {
    if (!this.enabled || !this.ctx || !this.master) return;
    // 连锁 ≥3 触发专属层（F-02）；其余按原 id
    const resolved = id === 'chain' && intensity >= cfg.mix.chainBigThreshold ? 'chainBig' : id;
    const def = cfg.events[resolved];
    if (!def) return;
    const now = this.ctx.currentTime;
    // v0.75：move 单声部——上一个 move 未结束时忽略新的触发（不叠加、不改 DAS/ARR 响应）
    if (id === 'move') {
      if (now < this.moveUntil) return;
      this.moveUntil = now + def.dur;
    }
    const freqs = def.arp ?? [1];
    // 连锁第 n 段音高递进：链数越大整体音高越高；最后 3 秒 3-2-1 提示音按 intensity 逐级增强
    const pitch = id === 'finalTick'
      ? 1 + Math.max(0, intensity - 1) * 0.14
      : (id === 'chain' || id === 'clear')
        ? 1 + Math.max(0, intensity - 1) * cfg.mix.chainPitchStep
        : 1;
    const attack = Math.max(0.001, def.attack ?? 0.012);
    const release = Math.max(0.001, def.release ?? 0.012);
    for (let i = 0; i < freqs.length; i++) {
      if (this.voices >= cfg.mix.maxConcurrentVoices) break; // 并发上限，避免爆发期削波
      const mul = freqs[i] * pitch;
      const start = now + i * Math.min(0.055, def.dur / Math.max(1, freqs.length));
      const osc = this.ctx!.createOscillator();
      const g = this.ctx!.createGain();
      osc.type = def.wave;
      osc.frequency.setValueAtTime(def.freq * mul, start);
      osc.frequency.exponentialRampToValueAtTime(Math.max(30, def.to * mul), start + def.dur);
      const peak = Math.min(cfg.mix.voiceGainCap, def.gain * Math.min(1.6, intensity));
      g.gain.setValueAtTime(0.0001, start);
      g.gain.exponentialRampToValueAtTime(peak, start + attack);
      const bodyEnd = Math.max(start + attack + 0.001, start + def.dur - release);
      g.gain.setValueAtTime(peak, bodyEnd);
      g.gain.exponentialRampToValueAtTime(0.0001, start + def.dur);
      osc.connect(g);
      // v0.75：可选低通滤波（目前仅 move 启用），削掉高频刺耳/失真部分
      if (def.filter) {
        const f = this.ctx!.createBiquadFilter();
        f.type = def.filter.type;
        f.frequency.value = def.filter.freq;
        f.Q.value = def.filter.q ?? 0.7;
        g.connect(f);
        f.connect(this.master!);
      } else {
        g.connect(this.master!);
      }
      this.voices += 1;
      osc.onended = () => { this.voices = Math.max(0, this.voices - 1); };
      osc.start(start);
      osc.stop(start + def.dur + 0.02);
    }
  }

  setEnabled(v: boolean): void {
    this.enabled = v;
    if (this.master) this.master.gain.value = v ? cfg.masterGain : 0;
  }
}

export const audio = new AudioEngine();
