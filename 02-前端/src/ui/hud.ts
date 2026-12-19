/**
 * v0.75 DOM 覆盖层：顶栏（含紧凑总倍率入口）/ 左栏（上半关卡·目标·总分；下半 2×2 卡牌）/
 *              右栏（技能槽·技能点·三技能·终结位·流派被动）/
 *              主菜单（三流派卡）/ 选牌（含取消）/ 暂停（含帮助与设置·倍率详情入口）/ 倍率详情独立页 /
 *              结算（含再来一局流派选择层）/ 帮助页 / 倒计时 / toast / debug 叠层
 *
 * 契约：界面结构、信息层级、布局、交互入口、文案清理（更新信息 v0.6 §4～§8）；
 *      不改 180s / 阈值 / 倍率 / 技能点 / 卡池 / 流派被动等任何规则数值。
 * 渲染层与 HUD 解耦：所有按钮通过 data-action / data-pop 事件委托回调 main.ts → 引擎 dispatch。
 *
 * [recorder-plugin v1.0] 记录插件接入：仅通过 HudCallbacks 发起开关/导出/备注/清空意图，
 * 不直接访问 IndexedDB 或文件系统；菜单、暂停、结算、顶栏 REC 的插件新增区段均以
 * `[recorder-plugin]` 注释标记。详见《记录插件-v1.0-设计与协同说明》。
 */
import {
  CARD_POOL,
  FLOW_IDS,
  FLOW_NAMES,
  KEY_CARD_IDS,
  TOTAL_LEVELS,
  detectWells,
  getCard,
  selectTofuCells,
  speedMul,
  ultimateGain,
  type FlowId,
  type GameState,
  type RunResult,
} from '../core';
import type { RecorderStatus } from '../plugins/recorder';
import {
  KEY_ACTION_MAP,
  KEY_ACTIONS,
  applyBinding,
  bindingLabel,
  clearBinding,
  defaultBindings,
  keyLabel,
  normalizeCode,
  primaryKeyLabel,
  type KeyActionId,
  type KeyBindings,
  type KeySlot,
} from './keybinds';

export type SkillId = 'long' | 'undo' | 'tofu';

/** v0.7：帮助页动态操作说明（键位从当前配置读取） */
const HELP_KEY_DESC: Record<KeyActionId, string> = {
  moveLeft: '向左移动',
  moveRight: '向右移动',
  softDrop: '软降（按住加速下落）',
  rotateCW: '顺时针旋转',
  rotateCCW: '逆时针旋转',
  hardDrop: '硬降',
  hold: '暂存（Hold）',
  skillLong: '长条重构（耗 1 技能点）',
  skillUndo: '回退一步（耗 1 技能点）',
  skillTofu: '豆腐工程（耗 1 技能点）',
  pause: '暂停 / 继续',
  confirm: '开始 / 选牌确认 / 达标后速通终结',
  reroll: '刷新选牌（每局 3 次）',
  pick1: '选牌三选一 · 第 1 张',
  pick2: '选牌三选一 · 第 2 张',
  pick3: '选牌三选一 · 第 3 张',
  toggleTuck: '旋转助嵌开关',
};

export interface HudCallbacks {
  onStart: () => void;
  /** v0.75：再来一局必须带玩家在流派选择层确认的流派 */
  onRestart: (flow: FlowId) => void;
  onResume: () => void;
  onToMenu: () => void;
  onPick: (cardId: string, replaceIndex?: number) => void;
  /** v0.75：取消/跳过本次选牌（不加牌、不替换槽位、不返还刷新） */
  onCancelPick: () => void;
  onReroll: () => void;
  onUltimate: () => void;
  onToggleAudio: (v: boolean) => void;
  /** v0.7（A-03）：音乐开关 / 音量（拖动中 commit=false，松开 commit=true 时落盘） */
  onToggleMusic: (v: boolean) => void;
  onMusicVolume: (v: number, commit: boolean) => void;
  /** v0.7（UI-04）：键位修改（立即生效并持久化） */
  onBindingsChange: (b: KeyBindings) => void;
  /** v0.7（UI-04）：键位设置页打开 / 关闭（打开时禁用游戏输入） */
  onKeyPageChange: (open: boolean) => void;
  /** v0.7（UI-04）：按键采集状态变化 */
  onCaptureChange: (active: boolean) => void;
  onToggleStats: (v: boolean) => void;
  onPause: () => void;
  onChooseFlow: (flow: FlowId) => void;
  onUseSkill: (skill: SkillId) => void;
  onToggleTuck: () => void;
  // [recorder-plugin v1.0] 对局记录插件回调。HUD 只发意图，不直接访问存储/文件系统。
  onToggleRecording: (on: boolean) => void;
  onExportLatestJson: () => void;
  onExportLatestMarkdown: () => void;
  onExportAllJson: () => void;
  onExportAllMarkdown: () => void;
  onRecordNote: (text: string) => void;
  onClearRecords: () => void;
}

export interface BuildMeta {
  platform: string;
  version: string;
  target: string;
}

export interface DebugSample {
  fps: number;
  p95FrameMs: number;
  jsMs: number;
  particles: number;
}

const CARD_NAME: Record<string, string> = Object.fromEntries(CARD_POOL.map((c) => [c.id, c.name]));
const CARD_DESC: Record<string, string> = Object.fromEntries(CARD_POOL.map((c) => [c.id, c.desc]));

/** 流派卡与被动摘要（与 v0.5 FLOW_PASSIVE 口径一致，只做展示） */
const FLOW_META: Record<FlowId, { label: string; axis: string; passive: string; keys: string; blurb: string }> = {
  flat: {
    label: '平整流', axis: '空间', passive: '零洞基准 ×1.1', keys: '刀尖舔血、水平仪',
    blurb: '落块消行前没有封闭洞时，最终倍率 ×1.1；摆平盘面、贴线取巧。',
  },
  multi: {
    label: '多消流', axis: '力度', passive: '多消乘区加算 +0.1 / +0.2 / +0.3', keys: '四行专家、高堆燃料',
    blurb: '一次消 2 / 3 / 4 行的落块，多消乘区分别 +0.1 / +0.2 / +0.3。',
  },
  combo: {
    label: '连消流', axis: '节奏', passive: 'Combo 每层 +0.05', keys: '续拍、不灭节拍',
    blurb: '连续落块消行叠 Combo，每层加成再 +0.05；断连有保护可续拍。',
  },
};

const SKILL_META: { id: SkillId; action: KeyActionId; name: string; icon: string }[] = [
  {
    id: 'long', action: 'skillLong', name: '长条重构',
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><rect x="8" y="2" width="8" height="4.4" rx="1.4"/><rect x="8" y="7" width="8" height="4.4" rx="1.4"/><rect x="8" y="12" width="8" height="4.4" rx="1.4"/><rect x="8" y="17" width="8" height="4.4" rx="1.4"/></svg>',
  },
  {
    id: 'undo', action: 'skillUndo', name: '回退一步',
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 5.5 4 10l4.5 4.5"/><path d="M4 10h10.5a5 5 0 0 1 5 5v3"/></svg>',
  },
  {
    id: 'tofu', action: 'skillTofu', name: '豆腐工程',
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"><rect x="3.5" y="3.5" width="17" height="17" rx="4.5"/><circle cx="8.6" cy="8.6" r="1.7" fill="currentColor" stroke="none"/><circle cx="15.4" cy="8.6" r="1.7" fill="currentColor" stroke="none"/><circle cx="8.6" cy="15.4" r="1.7" fill="currentColor" stroke="none"/><circle cx="15.4" cy="15.4" r="1.7" fill="currentColor" stroke="none"/></svg>',
  },
];

/** 按钮底行短原因（保持 4～8 字，避免撑开布局；完整原因见 title / 点击气泡） */
const SHORT_REASON: Record<string, string> = {
  '需要 1 技能点': '需 1 技能点',
  '当前已是 I 或无活动块': '已是 I / 无方块',
  '暂无回退历史': '无回退历史',
  '没有可填的洞（已保护竖井）': '无洞 · 保护竖井',
  '没有可填的洞': '无洞可填',
  '仅进行中可用': '仅进行中可用',
};

const fmt = (n: number): string => Math.round(n).toLocaleString('en-US');
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const mmss = (ms: number): string => {
  const t = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};

function lockedCells(s: GameState): number {
  let n = 0;
  for (const row of s.board.cells) for (const v of row) if (v !== 0) n++;
  return n;
}

/** 技能可用性与原因（与引擎 resolveSkill 守卫逐条对齐；不在可用态调用） */
export function skillAvailability(s: GameState, skill: SkillId): { ok: boolean; reason: string } {
  if (s.phase !== 'playing') return { ok: false, reason: '仅进行中可用' };
  if (s.skills.points < 1) return { ok: false, reason: '需要 1 技能点' };
  if (skill === 'long') {
    if (!s.activePiece || s.activePiece.type === 'I') return { ok: false, reason: '当前已是 I 或无活动块' };
    return { ok: true, reason: '' };
  }
  if (skill === 'undo') {
    const u = s.undo;
    if (!u || !u.valid || u.preSkillPoints < 1) return { ok: false, reason: '暂无回退历史' };
    return { ok: true, reason: '' };
  }
  const cells = selectTofuCells(s.board, 4);
  if (cells.length === 0) {
    const wells = detectWells(s.board);
    return { ok: false, reason: wells.length > 0 ? '没有可填的洞（已保护竖井）' : '没有可填的洞' };
  }
  return { ok: true, reason: '' };
}

export class Hud {
  private root: HTMLElement;
  private layer!: HTMLElement;
  private left!: HTMLElement;
  private right!: HTMLElement;
  private overlay!: HTMLElement;
  private popover!: HTMLElement;
  private popKind: string | null = null;
  private toastTimer = 0;
  private leftSig = '';
  private rightSig = '';
  private overlaySig = '';
  private cur: GameState | null = null;
  private lastPhase = '';
  private helpOpen = false;
  private abandonConfirm = false;
  private clearRecordsConfirm = false;
  private pickSlot: number | null = null;
  // v0.75：倍率详情独立页（自动暂停打开；关闭回暂停页不直接恢复）
  private mulOpen = false;
  // v0.75：结算页「再来一局」流派选择层（非 null = 层打开；值为当前高亮流派）
  private restartFlow: FlowId | null = null;
  private meta: BuildMeta = { platform: 'browser', version: '0.79.0', target: 'web' };
  private fpsSample: DebugSample | null = null;
  // v0.7：音频偏好 / 键位 / 授权署名（由 main 注入）
  private musicOn = true;
  private musicVolume = 30;
  private bindings: KeyBindings = defaultBindings();
  private bindRev = 0;
  private musicAttr = { text: '', licenseUrl: 'http://creativecommons.org/licenses/by/4.0/' };
  // v0.7（UI-04）：键位设置页 / 按键采集
  private keyPage = false;
  private capture: { action: KeyActionId; slot: KeySlot } | null = null;
  private keyMsg = '';
  private keyMsgKind: 'ok' | 'err' = 'ok';
  // v0.7（V-05 / V-06）：技能点获得光圈、技能图标闪烁
  private lastPoints = 0;
  private pointPulseAt = -1e9;
  private pointRingTimers: number[] = [];
  private skillFlash: Record<string, number> = {};
  private flashTimers: Record<string, number> = {};
  // [recorder-plugin] 由 main 在初始化和每次保存/开关后注入；默认关闭、无记录。
  private recStatus: RecorderStatus = {
    enabled: false,
    active: false,
    partial: false,
    recordCount: 0,
    latestRecordId: null,
    latestRunId: null,
    latestPartial: false,
    latestNote: '',
  };

  audioOn = true;
  statsOn = false;

  constructor(root: HTMLElement, private cb: HudCallbacks) {
    this.root = root;
    this.root.innerHTML = `
      <div class="hud-layer" id="hud-layer">
        <header class="topbar" id="topbar">
          <div class="brand">
            <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
            <span class="brand-name">方块肉鸽</span>
            <span class="flow-badge" id="flow-badge"></span>
          </div>
          <div class="clock" id="clock" role="timer" aria-label="剩余时间">
            <span class="clock-label" id="clock-label">剩余时间</span>
            <span class="clock-time" id="clock-time">03:00</span>
          </div>
          <div class="top-actions">
            <span class="rec-pill" id="rec-pill" hidden aria-live="polite">记录中</span>
            <button class="mul-entry" id="mul-entry" type="button" data-action="mul-detail" title="倍率详情（自动暂停）" aria-label="查看倍率详情">
              <span class="mul-entry-label">总倍率</span><b class="mul-entry-val" id="mul-entry-val">×1.00</b>
            </button>
            <button class="icon-btn" type="button" data-action="help" title="帮助" aria-label="帮助">?</button>
            <button class="icon-btn" type="button" data-action="pause" title="暂停" aria-label="暂停">
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.3"/><rect x="14" y="5" width="4" height="14" rx="1.3"/></svg>
            </button>
          </div>
        </header>
        <aside class="panel panel-left" id="panel-left" aria-label="目标与卡牌"></aside>
        <aside class="panel panel-right" id="panel-right" aria-label="技能与终结技"></aside>
        <div class="debug-strip" id="debug-strip" hidden></div>
        <div class="toast" id="toast" role="status"></div>
        <div class="countdown" id="countdown" aria-hidden="true"></div>
        <div class="overlay" id="overlay" hidden></div>
        <div class="popover" id="popover" hidden></div>
      </div>`;
    this.layer = this.el('hud-layer');
    this.left = this.el('panel-left');
    this.right = this.el('panel-right');
    this.overlay = this.el('overlay');
    this.popover = this.el('popover');
    this.layer.addEventListener('click', this.onClick);
    // [recorder-plugin] 结算页备注单行输入框：打字即回调主流程，不在每次输入时重绘覆盖层。
    this.layer.addEventListener('input', this.onInput);
    this.layer.addEventListener('change', this.onChange);
    window.addEventListener('keydown', this.onKeyDown);
    // v0.7（UI-04）：键位采集在捕获阶段拦截，先于游戏输入控制器
    window.addEventListener('keydown', this.onCaptureKey, true);
    document.addEventListener('click', (e) => {
      const t = e.target as Element | null;
      if (!this.popover.hidden && t && !(t.closest && (t.closest('[data-pop]') || t.closest('.popover')))) this.hidePop();
    });
  }

  private el(id: string): HTMLElement {
    const e = this.root.querySelector(`#${id}`);
    if (!e) throw new Error(`HUD 缺少元素 #${id}`);
    return e as HTMLElement;
  }

  setMeta(meta: BuildMeta): void {
    this.meta = meta;
    this.overlaySig = '';
  }

  /** v0.7（A-03）：注入音频偏好（音乐开关 / 音量 / 音效） */
  setAudioState(a: { musicOn: boolean; musicVolume: number; sfxOn: boolean }): void {
    this.musicOn = a.musicOn;
    this.musicVolume = Math.max(0, Math.min(100, Math.round(a.musicVolume)));
    this.audioOn = a.sfxOn;
    this.overlaySig = '';
    if (this.cur) this.sync(this.cur);
  }

  /** v0.7（UI-04）：注入当前键位（修改后由 main 回写，驱动全部动态键位提示） */
  setBindings(b: KeyBindings): void {
    this.bindings = b;
    this.bindRev++;
    this.leftSig = '';
    this.rightSig = '';
    this.overlaySig = '';
    if (this.cur) this.sync(this.cur);
  }

  /** v0.7（UI-05）：注入音乐署名文本与许可链接 */
  setMusicAttribution(a: { text: string; licenseUrl: string }): void {
    this.musicAttr = a;
    this.overlaySig = '';
    if (this.cur) this.sync(this.cur);
  }

  /** v0.7（V-06）：技能成功使用时对应图标闪烁一次（150-220ms 亮/放大后回弹） */
  flashSkill(skill: SkillId): void {
    const now = performance.now();
    this.skillFlash[skill] = now;
    this.applySkillAnim(skill, 'is-used', false);
    window.clearTimeout(this.flashTimers[skill]);
    this.flashTimers[skill] = window.setTimeout(() => this.applySkillAnim(skill, 'is-used', true), 210);
  }

  /** v0.7（V-06）：技能被拒绝时不使用成功闪烁，仅轻微红色抖动提示 */
  denySkill(skill: SkillId): void {
    this.applySkillAnim(skill, 'is-denied', false);
    window.clearTimeout(this.flashTimers[`deny:${skill}`]);
    this.flashTimers[`deny:${skill}`] = window.setTimeout(() => this.applySkillAnim(skill, 'is-denied', true), 260);
  }

  private applySkillAnim(skill: SkillId, cls: string, remove: boolean): void {
    const el = this.right.querySelector(`.skill-btn[data-skill="${skill}"] .skill-icon`) as HTMLElement | null;
    if (!el) return;
    el.classList.remove(cls);
    if (remove) return;
    void el.offsetWidth; // 连续触发时重置动画
    el.classList.add(cls);
  }

  /**
   * [recorder-plugin] 主流程注入最新记录状态。
   * 不直接调用 sync：状态更新通常发生在 dispatch/固定步进/异步保存回调里，
   * 由本文件每帧 sync 统一重绘，避免嵌套渲染与结算页备注输入框失焦。
   */
  setRecorderStatus(status: RecorderStatus): void {
    this.recStatus = { ...status };
  }

  /** [recorder-plugin] 结算页备注：只更新本地快照并上抛，不回写状态或重绘。 */
  private onInput = (e: Event): void => {
    const t = e.target as HTMLInputElement | null;
    // v0.7（A-03）：音乐音量滑杆 —— 拖动中只做局部 DOM 更新（数值 + 填充），不重绘暂停层
    if (t && t.id === 'music-volume') {
      const v = Math.max(0, Math.min(100, Math.round(Number(t.value) || 0)));
      this.musicVolume = v;
      t.style.setProperty('--fill', `${v}%`);
      const out = this.layer.querySelector('#music-volume-val');
      if (out) out.textContent = `${v}%`;
      this.cb.onMusicVolume(v, false);
      return;
    }
    if (!t || t.id !== 'record-note') return;
    this.recStatus = { ...this.recStatus, latestNote: t.value };
    this.cb.onRecordNote(t.value);
  };

  /** v0.7（A-03）：滑杆松开（change）时保存偏好 */
  private onChange = (e: Event): void => {
    const t = e.target as HTMLInputElement | null;
    if (!t || t.id !== 'music-volume') return;
    const v = Math.max(0, Math.min(100, Math.round(Number(t.value) || 0)));
    this.musicVolume = v;
    this.cb.onMusicVolume(v, true);
  };

  setDebugFps(sample: DebugSample): void {
    this.fpsSample = sample;
  }

  toast(text: string): void {
    const t = this.el('toast');
    t.textContent = text;
    t.classList.add('show');
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => t.classList.remove('show'), 1800);
  }

  countdown(ms: number): void {
    const el = this.el('countdown');
    if (ms <= 0) {
      if (el.textContent) el.textContent = '';
      el.classList.remove('show');
      return;
    }
    const n = String(Math.ceil(ms / 1000));
    if (el.textContent !== n) el.textContent = n;
    el.classList.add('show');
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return;
    if (this.capture) return; // 采集中：由捕获阶段 onCaptureKey 处理
    if (this.keyPage) {
      // v0.7（UI-04）：Esc 关闭键位页，不恢复游戏
      e.preventDefault();
      e.stopImmediatePropagation();
      this.closeKeyPage();
      return;
    }
    if (this.mulOpen && this.cur?.phase === 'paused') {
      // v0.75：Esc 关闭倍率详情页 → 回暂停页（不直接恢复游戏）
      e.preventDefault();
      e.stopImmediatePropagation();
      this.closeMulDetail();
      return;
    }
    if (this.restartFlow !== null && this.cur?.phase === 'gameOver') {
      // v0.75：Esc 关闭流派选择层 → 回结算页（不改变本局结果）
      e.preventDefault();
      e.stopImmediatePropagation();
      this.restartFlow = null;
      this.refreshOverlay();
      return;
    }
    if (this.helpOpen && this.cur?.phase === 'menu') {
      e.preventDefault?.();
      e.stopImmediatePropagation();
      this.helpOpen = false;
      this.overlaySig = '';
      if (this.cur) this.sync(this.cur);
    } else if (this.abandonConfirm && this.cur?.phase === 'paused') {
      e.stopImmediatePropagation();
      this.abandonConfirm = false;
      this.overlaySig = '';
      if (this.cur) this.sync(this.cur);
    }
  };

  /** v0.7（UI-04）：键位采集（捕获阶段：屏蔽游戏输入与页面快捷键） */
  private onCaptureKey = (e: KeyboardEvent): void => {
    if (!this.capture) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    const code = normalizeCode(e.code);
    const { action, slot } = this.capture;
    const def = KEY_ACTION_MAP[action];
    if (code === 'Escape') {
      this.capture = null;
      this.cb.onCaptureChange(false);
      this.setKeyMsg('已取消采集', 'ok');
      return;
    }
    // Delete / Backspace：清空当前槽位（槽位可为空，但界面保留鼠标按钮作为兜底）
    if (code === 'Delete' || code === 'Backspace') {
      const next = clearBinding(this.bindings, action, slot);
      const had = !!this.bindings[action][slot];
      this.capture = null;
      this.cb.onCaptureChange(false);
      if (had) {
        this.bindings = next;
        this.bindRev++;
        this.cb.onBindingsChange(next);
        this.setKeyMsg(`已清空「${def.label} · 槽 ${slot + 1}」`, 'ok');
      } else {
        this.setKeyMsg(`「${def.label} · 槽 ${slot + 1}」原本为空`, 'ok');
      }
      return;
    }
    const res = applyBinding(this.bindings, action, slot, code);
    this.capture = null;
    this.cb.onCaptureChange(false);
    if (!res.ok) {
      // 冲突 / 保留键：拒绝保存，明确提示，不覆盖旧绑定
      this.setKeyMsg(res.error, 'err');
      return;
    }
    this.bindings = res.bindings;
    this.bindRev++;
    this.cb.onBindingsChange(res.bindings);
    this.setKeyMsg(`「${def.label} · 槽 ${slot + 1}」→ ${keyLabel(code)}`, 'ok');
  };

  private setKeyMsg(msg: string, kind: 'ok' | 'err'): void {
    this.keyMsg = msg;
    this.keyMsgKind = kind;
    this.overlaySig = '';
    if (this.cur) this.sync(this.cur);
  }

  private openKeyPage(): void {
    this.keyPage = true;
    this.capture = null;
    this.keyMsg = '';
    this.keyMsgKind = 'ok';
    this.cb.onCaptureChange(false);
    this.cb.onKeyPageChange(true);
    this.refreshOverlay();
  }

  private closeKeyPage(): void {
    const wasCapturing = !!this.capture;
    this.keyPage = false;
    this.capture = null;
    this.keyMsg = '';
    if (wasCapturing) this.cb.onCaptureChange(false);
    this.cb.onKeyPageChange(false);
    this.refreshOverlay();
  }

  /** 选牌索引入口（键盘 1/2/3 与 Enter 也走这里，确保槽满时带上替换槽位） */
  pickByIndex(index: number): void {
    const s = this.cur;
    if (!s || s.phase !== 'cardPick' || !s.offer[index]) return;
    const full = s.cards.owned.length >= s.cards.slots;
    // v0.75：槽满时必须先明确选择替换槽位；未指定槽位时 Enter / 数字键不误选
    if (full && this.pickSlot === null) return;
    this.cb.onPick(s.offer[index], full ? (this.pickSlot ?? undefined) : undefined);
  }

  /** v0.75：倍率详情页状态（main 用于确认键不误恢复游戏） */
  isMulDetailOpen(): boolean {
    return this.mulOpen && this.cur?.phase === 'paused';
  }
  closeMulDetail(): void {
    if (!this.mulOpen) return;
    this.mulOpen = false;
    this.refreshOverlay();
  }
  /** v0.75：打开结算页流派选择层（不直接开局）；默认高亮上一局流派 */
  openRestartFlow(): void {
    const s = this.cur;
    if (!s || s.phase !== 'gameOver') return;
    this.restartFlow = s.flow;
    this.refreshOverlay();
  }
  isRestartFlowOpen(): boolean {
    return this.restartFlow !== null && this.cur?.phase === 'gameOver';
  }
  /** v0.75：流派选择层确认（Enter / 开始新一局）——只用当前高亮的流派 */
  confirmRestartFlow(): void {
    if (!this.isRestartFlowOpen()) return;
    const flow = this.restartFlow ?? this.cur?.flow ?? 'flat';
    this.restartFlow = null;
    this.cb.onRestart(flow);
  }

  // -------------------------------------------------------------------------
  // 事件委托：data-pop 气泡 / data-action 统一动作
  // -------------------------------------------------------------------------
  private onClick = (e: MouseEvent): void => {
    const t = e.target as Element | null;
    if (!t || typeof t.closest !== 'function') return;
    if (t.closest('.popover')) return;
    // [recorder-plugin] 记录清空需要直接在菜单内二次确认，避免误触丢失本机历史。
    const menuAction = t.closest('[data-action]') as HTMLElement | null;
    if (menuAction?.dataset.action === 'clear-records') {
      if (!this.clearRecordsConfirm) {
        this.clearRecordsConfirm = true;
        this.refreshOverlay();
      } else {
        this.clearRecordsConfirm = false;
        this.cb.onClearRecords();
      }
      return;
    }
    if (menuAction?.dataset.action === 'cancel-clear-records') {
      this.clearRecordsConfirm = false;
      this.refreshOverlay();
      return;
    }
    const popEl = t.closest('[data-pop]') as HTMLElement | null;
    if (popEl) {
      e.stopPropagation();
      const kind = popEl.dataset.pop ?? '';
      if (this.popKind === kind && !this.popover.hidden) this.hidePop();
      else this.showPop(kind, popEl);
      return;
    }
    const actEl = t.closest('[data-action]') as HTMLElement | null;
    if (!actEl) return;
    const skill = actEl.dataset.skill as SkillId | undefined;
    switch (actEl.dataset.action) {
      case 'flow':
        this.cb.onChooseFlow(actEl.dataset.flow as FlowId);
        break;
      case 'start':
        this.cb.onStart();
        break;
      case 'menu-help':
        this.helpOpen = true;
        this.clearRecordsConfirm = false;
        this.refreshOverlay();
        break;
      case 'close-help':
        this.helpOpen = false;
        this.refreshOverlay();
        break;
      case 'help':
        if (this.cur?.phase === 'playing' || this.cur?.phase === 'countdown') this.cb.onPause();
        else if (this.cur?.phase === 'menu') {
          this.helpOpen = true;
          this.refreshOverlay();
        }
        break;
      case 'pause':
        if (this.cur?.phase === 'playing' || this.cur?.phase === 'countdown') this.cb.onPause();
        break;
      case 'pick':
        this.pickByIndex(Number(actEl.dataset.index));
        break;
      case 'slot':
        this.pickSlot = Number(actEl.dataset.slot);
        this.refreshOverlay();
        break;
      case 'reroll':
        this.cb.onReroll();
        break;
      // ---- v0.75：取消/跳过选牌 ----
      case 'cancel-pick':
        this.pickSlot = null;
        this.cb.onCancelPick();
        break;
      // ---- v0.75：倍率详情页 ----
      case 'mul-detail':
        this.openMulDetail();
        break;
      case 'mul-close':
        this.closeMulDetail();
        break;
      // ---- v0.75：结算页流派选择层 ----
      case 'restart-flow':
        if (actEl.dataset.flow) {
          this.restartFlow = actEl.dataset.flow as FlowId;
          this.refreshOverlay();
        }
        break;
      case 'restart-confirm':
        this.confirmRestartFlow();
        break;
      case 'restart-cancel':
        this.restartFlow = null;
        this.refreshOverlay();
        break;
      case 'resume':
        this.abandonConfirm = false;
        this.cb.onResume();
        break;
      case 'abandon':
        if (!this.abandonConfirm) {
          this.abandonConfirm = true;
          this.refreshOverlay();
        } else {
          this.abandonConfirm = false;
          this.cb.onToMenu();
        }
        break;
      case 'cancel-abandon':
        this.abandonConfirm = false;
        this.refreshOverlay();
        break;
      case 'toggle-audio':
        this.audioOn = !this.audioOn;
        this.cb.onToggleAudio(this.audioOn);
        this.refreshOverlay();
        break;
      // ---- v0.7（A-03）：音乐开关 ----
      case 'toggle-music':
        this.musicOn = !this.musicOn;
        this.cb.onToggleMusic(this.musicOn);
        this.refreshOverlay();
        break;
      // ---- v0.7（UI-04）：键位设置页 ----
      case 'key-page':
        this.openKeyPage();
        break;
      case 'key-page-back':
        this.closeKeyPage();
        break;
      case 'reset-keys': {
        const next = defaultBindings();
        this.capture = null;
        this.cb.onCaptureChange(false);
        this.bindings = next;
        this.bindRev++;
        this.cb.onBindingsChange(next);
        this.setKeyMsg('已恢复默认键位', 'ok');
        break;
      }
      case 'key-slot': {
        const ka = actEl.dataset.keyAction as KeyActionId | undefined;
        const ks = Number(actEl.dataset.keySlot) as KeySlot;
        if (!ka || !KEY_ACTION_MAP[ka]) break;
        const same = this.capture && this.capture.action === ka && this.capture.slot === ks;
        if (same) {
          this.capture = null;
          this.cb.onCaptureChange(false);
          this.setKeyMsg('已取消采集', 'ok');
        } else {
          this.capture = { action: ka, slot: ks };
          this.keyMsg = '';
          this.keyMsgKind = 'ok';
          this.cb.onCaptureChange(true);
          this.overlaySig = '';
          if (this.cur) this.sync(this.cur);
        }
        break;
      }
      case 'key-clear': {
        const ka = actEl.dataset.keyAction as KeyActionId | undefined;
        const ks = Number(actEl.dataset.keySlot) as KeySlot;
        if (!ka || !KEY_ACTION_MAP[ka] || !this.bindings[ka][ks]) break;
        const next = clearBinding(this.bindings, ka, ks);
        this.bindings = next;
        this.bindRev++;
        this.cb.onBindingsChange(next);
        this.setKeyMsg(`已清空「${KEY_ACTION_MAP[ka].label} · 槽 ${ks + 1}」`, 'ok');
        break;
      }
      case 'toggle-stats':
        this.statsOn = !this.statsOn;
        this.cb.onToggleStats(this.statsOn);
        this.refreshOverlay();
        break;
      case 'toggle-tuck':
        this.cb.onToggleTuck();
        break;
      case 'skill': {
        if (!skill || !this.cur) break;
        const av = skillAvailability(this.cur, skill);
        if (!av.ok) {
          e.stopPropagation();
          this.showPop(`reason:${skill}`, actEl);
          return;
        }
        this.cb.onUseSkill(skill);
        break;
      }
      case 'ultimate':
        this.cb.onUltimate();
        break;
      case 'restart':
        // v0.75：不直接重启 → 打开流派选择层（默认高亮上一局流派）
        this.openRestartFlow();
        break;
      case 'to-menu':
        this.abandonConfirm = false;
        this.cb.onToMenu();
        break;
      // ---- [recorder-plugin] 开关 / 导出 ----
      case 'toggle-record':
        this.cb.onToggleRecording(!this.recStatus.enabled);
        break;
      case 'export-latest-json':
        this.cb.onExportLatestJson();
        break;
      case 'export-latest-md':
        this.cb.onExportLatestMarkdown();
        break;
      case 'export-all-json':
        this.cb.onExportAllJson();
        break;
      case 'export-all-md':
        this.cb.onExportAllMarkdown();
        break;
      default:
        break;
    }
  };

  /** 局部状态（帮助/确认/设置/选槽）变化后强制重绘当前覆盖层 */
  private refreshOverlay(): void {
    this.overlaySig = '';
    if (this.cur) this.sync(this.cur);
  }

  // -------------------------------------------------------------------------
  // 主同步（每帧调用）：所有 DOM 写入先做签名差量，避免 60fps 重排
  // -------------------------------------------------------------------------
  sync(s: GameState): void {
    this.cur = s;
    const phaseChanged = s.phase !== this.lastPhase;
    if (phaseChanged) {
      this.lastPhase = s.phase;
      if (s.phase !== 'menu') { this.helpOpen = false; this.clearRecordsConfirm = false; }
      if (s.phase !== 'paused') {
        if (this.keyPage || this.capture) {
          this.keyPage = false;
          this.capture = null;
          this.cb.onCaptureChange(false);
          this.cb.onKeyPageChange(false);
        }
        this.abandonConfirm = false;
        this.mulOpen = false;
      }
      if (s.phase !== 'gameOver') this.restartFlow = null;
      // v0.75：选牌进入时槽满不再自动指定替换槽（需玩家明确点选，避免 Enter 误选）
      this.pickSlot = null;
      this.overlaySig = '';
      this.hidePop();
    }

    const lite = s.phase === 'menu' || s.phase === 'gameOver';
    this.layer.classList.toggle('is-lite', lite);

    // 顶栏：流派徽章 + 计时药丸
    const badge = this.el('flow-badge');
    const badgeText = FLOW_NAMES[s.flow];
    if (badge.textContent !== badgeText) badge.textContent = badgeText;
    badge.className = `flow-badge flow-${s.flow}`;
    // [recorder-plugin] 只在本局正在采集时显示小 REC；部分记录会加"部分"提示。
    const recPill = this.el('rec-pill');
    const showRec = this.recStatus.active && !lite;
    recPill.hidden = !showRec;
    if (showRec) {
      const text = this.recStatus.partial ? '记录中 · 部分' : '记录中';
      if (recPill.textContent !== text) recPill.textContent = text;
    }
    this.updateClock(s, lite);
    // v0.75：顶栏紧凑总倍率入口（与 s.multiplier 同源）
    const mulVal = this.el('mul-entry-val');
    const mulText = `×${s.multiplier.toFixed(2)}`;
    if (mulVal.textContent !== mulText) mulVal.textContent = mulText;

    // v0.7（V-05）：技能点数量实际上升时触发一次光圈（按数量上升去重）；回退 / 新关清零不触发
    const pts = s.skills.points;
    if (pts > this.lastPoints) {
      this.pointPulseAt = performance.now();
      this.pointRingTimers.forEach((t) => window.clearTimeout(t));
      this.pointRingTimers = [];
      this.pointRingTimers.push(window.setTimeout(() => {
        this.right.querySelector('.points-ring')?.remove();
        this.rightSig = '';
        if (this.cur) this.sync(this.cur);
      }, 680));
    }
    this.lastPoints = pts;

    // 左右栏
    if (lite) {
      if (this.leftSig) { this.left.innerHTML = ''; this.leftSig = ''; }
      if (this.rightSig) { this.right.innerHTML = ''; this.rightSig = ''; }
    } else {
      this.renderLeft(s);
      this.renderRight(s);
    }

    // debug 叠层（仅统计开关打开时，不参与布局）
    const dbg = this.el('debug-strip');
    if (this.statsOn && !lite && this.fpsSample) {
      dbg.hidden = false;
      const f = this.fpsSample;
      const text = `FPS ${f.fps} · P95 ${f.p95FrameMs.toFixed(1)}ms · JS ${f.jsMs.toFixed(1)}ms · 粒子 ${f.particles}`;
      if (dbg.textContent !== text) dbg.textContent = text;
    } else {
      dbg.hidden = true;
    }

    this.renderOverlay(s);
  }

  private updateClock(s: GameState, lite: boolean): void {
    const clock = this.el('clock');
    if (lite) { clock.style.visibility = 'hidden'; return; }
    clock.style.visibility = '';
    // v0.75：取消 10s 收束 —— 顶部计时器始终是常规 180s 剩余时间（mm:ss）；最后 10 秒 urgent 样式保留
    let ms = s.levelTimeLimitMs;
    if (s.phase === 'playing' || s.phase === 'paused' || s.phase === 'cardPick' || s.phase === 'clearing' || s.phase === 'transitioning') {
      ms = Math.max(0, s.levelTimeLeftMs);
    }
    const text = mmss(ms);
    const urgent = s.phase === 'playing' && ms <= 10_000;
    const labelEl = this.el('clock-label');
    const timeEl = this.el('clock-time');
    if (labelEl.textContent !== '剩余时间') labelEl.textContent = '剩余时间';
    clock.setAttribute('aria-label', '剩余时间');
    if (timeEl.textContent !== text) timeEl.textContent = text;
    clock.classList.toggle('urgent', urgent);
  }

  // -------------------------------------------------------------------------
  // 左栏：本关目标 / 总分 / 倍率 + 活跃因子 / 卡牌 2×2
  // -------------------------------------------------------------------------
  private renderLeft(s: GameState): void {
    const sig = this.leftSigOf(s);
    if (sig === this.leftSig) return;
    this.leftSig = sig;
    this.hidePop();
    this.left.innerHTML = this.leftHtml(s);
  }

  private leftSigOf(s: GameState): string {
    return [
      s.phase, s.levelIndex, Math.round(s.pool.current), Math.round(s.pool.threshold), Math.round(s.score),
      s.qualified ? 1 : 0, s.cards.owned.map((c) => `${c.id}x${c.stack}`).join(','), s.cards.slots,
      this.bindRev,
    ].join('~');
  }

  private leftHtml(s: GameState): string {
    const pool = s.pool;
    const cur = Math.max(0, pool.current);
    const thr = Math.max(1, pool.threshold);
    const ratio = Math.max(0, Math.min(1, cur / thr));
    const remain = Math.max(0, thr - cur);
    const done = s.qualified;
    const crit = !done && ratio >= 0.8;
    const pct = (ratio * 100).toFixed(1);

    const confirmKey = primaryKeyLabel(this.bindings, 'confirm');
    const goalState = done
      ? `<div class="goal-state is-done">✓ 已达标 · ${esc(confirmKey)} 速通终结</div>`
      : crit
        ? `<div class="goal-state is-crit">接近达标 · 还差 ${fmt(remain)}</div>`
        : `<div class="goal-state">距目标还差 ${fmt(remain)}</div>`;

    const owned = s.cards.owned;
    const slots = s.cards.slots;
    let slotsHtml = '';
    for (let i = 0; i < slots; i++) {
      const inst = owned[i];
      if (inst) {
        const def = getCard(inst.id);
        const name = def?.name ?? CARD_NAME[inst.id] ?? inst.id;
        const isKey = KEY_CARD_IDS.has(inst.id);
        const cls = isKey ? 'is-key' : def?.school === 'general' ? 'is-general' : 'is-support';
        const tag = isKey ? '关键' : def?.school === 'general' ? '通用' : '支撑';
        const desc = CARD_DESC[inst.id] ?? def?.desc ?? '';
        slotsHtml += `<button class="card-slot ${cls}" type="button" data-pop="card:${i}" title="${esc(name)} · ${esc(desc)}">
            <span class="card-tag">${tag}</span>
            <span class="card-name">${esc(name)}</span>
            <span class="card-desc">${esc(desc)}</span>
            <span class="card-stack">×${inst.stack}</span>
          </button>`;
      } else {
        slotsHtml += `<div class="card-slot is-empty"><span class="card-plus">＋</span><span class="card-empty">空槽</span></div>`;
      }
    }

    // v0.75 左栏重排：上半 = 关卡信息 / 本关目标进度 / 总分；下半 = 2×2 四张卡牌（完整效果文字）；不再显示大块倍率
    return `
      <div class="panel-card left-card">
        <div class="left-top">
          <div class="level-line">
            <span class="level-idx">第 ${s.levelIndex} / ${TOTAL_LEVELS} 关</span>
            <span class="level-debuff">${esc(s.levelConfig.debuffDesc)}</span>
          </div>
          <section class="goal-block${done ? ' is-done' : crit ? ' is-crit' : ''}">
            <div class="block-label">本关目标</div>
            <div class="goal-nums">
              <span class="goal-cur">${fmt(cur)}</span>
              <span class="goal-of">/ ${fmt(thr)}</span>
            </div>
            <div class="goal-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${Math.round(thr)}" aria-valuenow="${Math.round(cur)}"><i style="width:${pct}%"></i></div>
            ${goalState}
          </section>
          <div class="total-line"><span class="total-label">总分</span><b class="total-value">${fmt(Math.round(s.score))}</b></div>
        </div>
        <section class="cards-block">
          <div class="block-head">
            <span class="block-label">卡牌</span>
            <span class="cards-count">${owned.length}/${slots}</span>
          </div>
          <div class="card-grid">${slotsHtml}</div>
        </section>
        <div class="panel-hint">点击卡牌查看完整说明</div>
      </div>`;
  }

  // -------------------------------------------------------------------------
  // 右栏：技能槽 / 技能点 / 三技能按钮 / 终结位（固定占位）/ 流派被动
  // -------------------------------------------------------------------------
  private rightSigOf(s: GameState): string {
    const av = SKILL_META.map((m) => {
      const a = skillAvailability(s, m.id);
      return a.ok ? '1' : a.reason;
    }).join('|');
    const ultReady = s.phase === 'playing' && s.qualified && s.ultimate.unlocked && !s.ultimate.used;
    return [
      s.phase, s.skills.gauge, s.skills.points, s.flow,
      s.qualified ? 1 : 0, s.ultimate.unlocked ? 1 : 0, s.ultimate.used ? 1 : 0,
      lockedCells(s), Math.floor(Math.max(0, s.levelTimeLeftMs) / 5000), ultReady ? 1 : 0, av,
      this.bindRev,
    ].join('~');
  }

  private renderRight(s: GameState): void {
    const sig = this.rightSigOf(s);
    if (sig === this.rightSig) return;
    this.rightSig = sig;
    this.hidePop();
    this.right.innerHTML = this.rightHtml(s);
    // v0.7（V-06）：右栏重绘后，若某技能图标正处于闪烁窗口内则重新挂上动画类，不丢失也不无限重播
    const now = performance.now();
    for (const m of SKILL_META) {
      if (now - (this.skillFlash[m.id] ?? -1e9) < 200) this.applySkillAnim(m.id, 'is-used', false);
    }
  }

  private rightHtml(s: GameState): string {
    const sk = s.skills;
    const gauge = sk.gauge / 10;
    let segs = '';
    for (let i = 0; i < 6; i++) {
      const fill = Math.max(0, Math.min(1, (sk.gauge - i * 10) / 10));
      segs += `<span class="gauge-seg"><i style="width:${(fill * 100).toFixed(0)}%"></i></span>`;
    }

    const confirmKey = primaryKeyLabel(this.bindings, 'confirm');
    const skillBtns = SKILL_META.map((m) => {
      const av = skillAvailability(s, m.id);
      const cls = av.ok ? 'skill-btn' : 'skill-btn is-disabled';
      const cost = av.ok ? '消耗 1 点' : (SHORT_REASON[av.reason] ?? av.reason);
      const keys = bindingLabel(this.bindings, m.action);
      const title = av.ok ? `${m.name}（${keys}）· 消耗 1 技能点` : `${m.name} 不可用：${av.reason}`;
      return `<button class="${cls}" type="button" data-action="skill" data-skill="${m.id}"
          aria-disabled="${av.ok ? 'false' : 'true'}" title="${esc(title)}">
          <span class="skill-key">${esc(primaryKeyLabel(this.bindings, m.action))}</span>
          <span class="skill-icon">${m.icon}</span>
          <span class="skill-name">${m.name}</span>
          <span class="skill-cost${av.ok ? '' : ' is-reason'}">${esc(cost)}</span>
        </button>`;
    }).join('');

    const cells = lockedCells(s);
    const ultReady = s.phase === 'playing' && s.qualified && s.ultimate.unlocked && !s.ultimate.used;
    const ultHtml = ultReady
      ? (() => {
          const gain = ultimateGain(cells, s.levelTimeLeftMs);
          const sm = speedMul(s.levelTimeLeftMs);
          return `<button class="ult-slot ready" type="button" data-action="ultimate" title="速通终结：清场并结算速通分（${esc(confirmKey)}）">
              <span class="ult-main">清场 <b>+${fmt(gain)}</b></span>
              <span class="ult-sub">速通 ×${sm.toFixed(2)} · <span class="key-chip">${esc(confirmKey)}</span></span>
            </button>`;
        })()
      : `<div class="ult-slot locked" aria-disabled="true">
          <span class="ult-main">速通终结</span>
          <span class="ult-sub">达标后解锁</span>
        </div>`;

    // v0.7（V-05）：技能点 ≥ 1 且进行中 → 呼吸；点数上升后 600ms 内显示一次性光圈
    const now = performance.now();
    const showRing = sk.points >= 1 && s.phase === 'playing' && now - this.pointPulseAt < 600;
    const breath = sk.points >= 1 && s.phase === 'playing';

    return `
      <div class="panel-card right-card">
        <div class="block-head skill-head">
          <span class="block-title">技能</span>
          <span class="skill-share">共享技能点</span>
        </div>
        <div class="gauge-row">
          <div class="gauge" role="img" aria-label="技能槽 ${gauge.toFixed(1)} / 6">${segs}</div>
          <span class="gauge-label">技能槽 ${gauge.toFixed(1)} / 6</span>
        </div>
        <div class="points-row${breath ? ' has-points' : ''}">
          <span class="points-value">技能点 <b>×${sk.points}</b></span>
          <span class="points-note">每个技能消耗 1 点 · 每关清零</span>
          ${showRing ? '<span class="points-ring" aria-hidden="true"></span>' : ''}
        </div>
        <div class="skill-btns">${skillBtns}</div>
        ${ultHtml}
        <button class="flow-passive" type="button" data-pop="flow">已选流派：${FLOW_NAMES[s.flow]} · ${esc(FLOW_META[s.flow].passive)}</button>
        <div class="panel-hint">${esc(primaryKeyLabel(this.bindings, 'pause'))} 暂停 · ? 帮助</div>
      </div>`;
  }

  // -------------------------------------------------------------------------
  // 覆盖层：主菜单 / 帮助 / 选牌 / 暂停 / 结算
  // -------------------------------------------------------------------------
  private overlayKey(s: GameState): string {
    switch (s.phase) {
      case 'menu':
        return `menu:${s.flow}:${s.highScore.bestTotal}:${s.highScore.bestRating}:${this.helpOpen ? 'help' : 'menu'}:rec${this.recStatus.enabled ? 1 : 0}:${this.recStatus.recordCount}:${this.clearRecordsConfirm ? 1 : 0}:b${this.bindRev}`;
      case 'cardPick':
        return `pick:${s.levelIndex}:${s.offer.join(',')}:${s.rerollsLeft}:${s.cards.owned.map((c) => `${c.id}x${c.stack}`).join(',')}:${this.pickSlot ?? ''}:b${this.bindRev}`;
      case 'paused':
        return `pause:${this.abandonConfirm ? 1 : 0}:${this.audioOn ? 1 : 0}:m${this.musicOn ? 1 : 0}:${this.musicVolume}:${this.statsOn ? 1 : 0}:${s.tuckAssist ? 1 : 0}:${this.meta.version}:rec${this.recStatus.enabled ? 1 : 0}:${this.recStatus.recordCount}:${this.keyPage ? `k${this.bindRev}:${this.capture ? `${this.capture.action}:${this.capture.slot}` : ''}:${this.keyMsgKind}:${this.keyMsg}` : ''}:mul${this.mulOpen ? this.mulSigOf(s) : '0'}:b${this.bindRev}`;
      case 'gameOver': {
        const r = s.result;
        // 不含 latestNote：备注输入时若触发重绘会打断输入法；备注内容由输入行自身维护。
        return `over:${r ? JSON.stringify(r) : ''}:${s.highScore.bestTotal}:${s.highScore.bestRating}:${s.highScore.bestTimeMs}:rec${this.recStatus.latestRecordId ?? ''}:${this.recStatus.latestRunId ?? ''}:${this.recStatus.latestPartial ? 1 : 0}:flow${this.restartFlow ?? ''}:b${this.bindRev}`;
      }
      default:
        return '';
    }
  }

  private renderOverlay(s: GameState): void {
    const active = s.phase === 'menu' || s.phase === 'cardPick' || s.phase === 'paused' || s.phase === 'gameOver';
    if (!active) {
      if (!this.overlay.hidden) this.overlay.hidden = true;
      this.overlaySig = '';
      return;
    }
    const key = this.overlayKey(s);
    if (key === this.overlaySig) return;
    this.overlaySig = key;
    this.hidePop();
    this.overlay.hidden = false;
    let mode = s.phase;
    let html = '';
    switch (s.phase) {
      case 'menu':
        this.overlay.className = 'overlay mode-menu';
        html = this.helpOpen ? this.helpPageHtml(s) : this.menuHtml(s);
        break;
      case 'cardPick':
        this.overlay.className = 'overlay mode-pick';
        html = this.cardsHtml(s);
        break;
      case 'paused':
        if (this.keyPage) {
          this.overlay.className = 'overlay mode-pause mode-key';
          html = this.keyPageHtml();
        } else if (this.mulOpen) {
          // v0.75：倍率详情独立页（自动暂停打开；关闭回暂停页不直接恢复）
          this.overlay.className = 'overlay mode-pause mode-mul';
          html = this.mulDetailHtml(s);
        } else {
          this.overlay.className = 'overlay mode-pause';
          html = this.pauseHtml(s);
        }
        break;
      case 'gameOver':
        if (this.restartFlow !== null) {
          // v0.75：结算页「再来一局」流派选择层（默认高亮上一局流派；确认后才启动）
          this.overlay.className = 'overlay mode-result mode-restart-flow';
          html = this.restartFlowHtml(s);
        } else {
          this.overlay.className = 'overlay mode-result';
          html = this.resultHtml(s);
        }
        break;
      default:
        break;
    }
    void mode;
    this.overlay.innerHTML = html;
  }

  // ---- 主菜单 -------------------------------------------------------------
  private menuHtml(s: GameState): string {
    const hs = s.highScore;
    const best = hs.bestTotal > 0
      ? `本机最高分 <b>${fmt(hs.bestTotal)}</b>${hs.bestRating ? ` · 评级 ${esc(hs.bestRating)}` : ''}`
      : '尚无本机最高分';
    const cards = FLOW_IDS.map((id) => {
      const m = FLOW_META[id];
      const sel = s.flow === id;
      return `<button class="flow-card flow-${id}${sel ? ' selected' : ''}" type="button" data-action="flow" data-flow="${id}" aria-pressed="${sel ? 'true' : 'false'}">
          <span class="flow-card-head">
            <span class="flow-card-name">${m.label}</span>
            <span class="flow-card-axis">${m.axis}</span>
            <span class="flow-card-check">${sel ? '✓ 已选' : '选择'}</span>
          </span>
          <span class="flow-card-passive">${esc(m.passive)}</span>
          <span class="flow-card-desc">${esc(m.blurb)}</span>
          <span class="flow-card-keys">关键牌：${m.keys}</span>
        </button>`;
    }).join('');
    const recOn = this.recStatus.enabled;
    const recCount = this.recStatus.recordCount;
    const confirmKey = primaryKeyLabel(this.bindings, 'confirm');
    const sk = SKILL_META.map((m) => primaryKeyLabel(this.bindings, m.action)).join(' / ');
    return `
      <div class="screen menu-screen">
        <div class="menu-inner">
          <div class="menu-hero">
            <div class="menu-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
            <h1>方块肉鸽</h1>
            <p class="menu-sub">180 秒达标 · 按 ${esc(confirmKey)} 速通终结 · 三个流派 · 共享技能点 · 可留场尾盘</p>
          </div>
          <div class="flow-cards" role="radiogroup" aria-label="选择流派">${cards}</div>
          <div class="menu-rules">
            <span>每关 180 秒，把本关积分池打满阈值即达标（不结束本关，计时继续）</span>
            <span>达标后按 ${esc(confirmKey)} 速通终结：清场并结算速通分；也可留场吃尾盘倍率继续凹分</span>
            <span>每满 6 技能槽得 1 技能点，${esc(sk)} 三技能每关清零</span>
          </div>
          <div class="menu-actions">
            <button class="primary" type="button" data-action="start">开始游戏 <span class="key-chip">${esc(confirmKey)}</span></button>
          </div>
          <div class="menu-record">
            <button class="record-switch${recOn ? ' on' : ''}" type="button" data-action="toggle-record" aria-pressed="${recOn ? 'true' : 'false'}">
              <span class="record-switch-dot" aria-hidden="true"></span>
              <span>对局记录</span>
              <b>${recOn ? '开' : '关'}</b>
            </button>
            <span class="menu-record-hint">${recOn ? '本局与后续对局自动保存在本机' : '关闭时不会采集对局数据'}</span>
            ${recCount > 0 ? `<span class="menu-record-links"><button class="link-btn" type="button" data-action="export-all-json">导出全部 JSON</button><button class="link-btn" type="button" data-action="export-all-md">摘要 MD</button>${this.clearRecordsConfirm ? '' : '<button class="link-btn record-danger" type="button" data-action="clear-records">清空记录</button>'}</span>` : ''}
            ${this.clearRecordsConfirm ? `<span class="record-clear-confirm">确认清空全部 ${recCount} 局？<button class="link-btn record-danger" type="button" data-action="clear-records">确认清空</button><button class="link-btn" type="button" data-action="cancel-clear-records">取消</button></span>` : ''}
          </div>
          <div class="menu-foot">
            <span>${best}</span>
            <span>零跨局资源留存 · 离线运行</span>
            <button class="link-btn" type="button" data-action="menu-help">帮助 / 规则</button>
          </div>
        </div>
      </div>`;
  }

  // ---- 帮助 / 规则 ---------------------------------------------------------
  private helpPageHtml(s: GameState): string {
    return `
      <div class="screen help-screen">
        <div class="help-page">
          <div class="help-head">
            <h2>帮助 / 规则</h2>
            <button class="ghost-btn" type="button" data-action="close-help">返回（Esc）</button>
          </div>
          <div class="help-cols">${this.helpSectionsHtml(s, true)}</div>
        </div>
      </div>`;
  }

  /** v0.7（UI-05）：操作说明从当前键位配置读取；v0.75：规则文案恢复 180 秒 + Enter 速通终结口径 */
  private helpSectionsHtml(s: GameState, includeOps: boolean, includeAbout = true): string {
    const confirmKey = primaryKeyLabel(this.bindings, 'confirm');
    const opsHtml = includeOps
      ? `<section class="help-section">
          <h3>操作说明</h3>
          <div class="kv-list">
            ${KEY_ACTIONS.map((a) => `<div class="kv-row"><span class="kbd">${esc(bindingLabel(this.bindings, a.id))}</span><span>${esc(HELP_KEY_DESC[a.id] ?? a.label)}</span></div>`).join('')}
            <div class="kv-row"><span class="kbd">Esc</span><span>暂停 / 继续 · 关闭页面（全局保留键）</span></div>
          </div>
        </section>`
      : '';
    const rules = [
      '每关限时 180 秒；把本关积分池打满阈值即达标（达标不结束本关，180 秒计时继续）。时间到仍未达标即失败；达标后时间到按达标通关结算。',
      `达标后按 ${confirmKey} 可速通终结：清空棋盘并结算速通分（上限 5,000）；也可留在场内吃尾盘倍率继续凹分（剩余 60 秒起每 5 秒 ×+0.1，上限 ×2.0），或坚持到 180 秒结束。`,
      '分数达标后棋盘外框持续显示主题多色流动彩框，直到本关结束/转场（未达标不显示）；常规 180 秒计时器最后 3 秒保留 3 / 2 / 1 提示音，与彩框无关，也不会提前结束本关。',
      '距红线只差 2 行以内时，棋盘外沿向内出现呼吸的红色光晕预警；彩框与红晕可同时存在、互不取代。剩余 10 秒起中央棋盘轻微抖动、最后 3 秒加强（暂停/结束即停止）。',
      '越过红线顶出永远失败，已达标亦不豁免。',
      '技能槽满 6 得 1 技能点，余数结转、每关清零；三个技能各耗 1 点，成功才扣。',
      '豆腐工程填 4 个洞并保护竖井；长条重构把活动块换成 I；回退一步回到上次落块前（每层快照可用一次）。',
      '豆腐工程施放后先经历约 0.42 秒演出：生成显形（约 0.18 秒）→ 重力下坠落到目标格（约 0.19 秒）→ 落稳（约 0.05 秒），全部落稳后才结算消行/得分/技能返还；期间输入锁定、关卡计时冻结，暂停会一并冻结。',
      '每关通过后三选一，卡牌槽 4 格；第 5 次槽满时先选一个槽位替换。关键牌每局最多 1 张。',
      '选牌可取消/跳过：槽未满时跳过本次选牌，槽满时取消且不替换（保留当前卡组）；两种情况都不返还刷新次数，直接进入下一关。',
    ];
    const rulesHtml = rules.map((r) => `<li>${esc(r)}</li>`).join('');
    const attrLines = (this.musicAttr.text || '"Voxel Revolution" Kevin MacLeod (incompetech.com)\nLicensed under Creative Commons: By Attribution 4.0 License')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => !!l && !l.startsWith('http'));
    const attrBody = attrLines.map((l) => esc(l)).join('<br/>');
    const aboutHtml = includeAbout
      ? `<section class="help-section">
          <h3>关于</h3>
          <p class="about-line">${esc(this.meta.platform === 'tauri' ? '桌面客户端' : '浏览器试玩')} · v${esc(this.meta.version)} · ${esc(this.meta.target)}</p>
          <p class="about-line">离线运行 · 无网络请求 · 零跨局资源留存 · 本机最高分与可选对局记录</p>
        </section>
        <section class="help-section">
          <h3>音乐</h3>
          <p class="about-line">${attrBody}</p>
          <p class="about-line"><a class="link-btn music-license" href="${esc(this.musicAttr.licenseUrl)}" target="_blank" rel="noreferrer noopener">${esc(this.musicAttr.licenseUrl)}</a></p>
          <p class="about-line">音效：WebAudio 实时合成（音效开关与音乐音量分别控制）</p>
        </section>`
      : '';
    return `
      ${opsHtml}
      <section class="help-section">
        <h3>规则摘要</h3>
        <ul class="rule-list">${rulesHtml}</ul>
      </section>
      ${aboutHtml}`;
  }

  // ---- 选牌三选一 ---------------------------------------------------------
  private cardsHtml(s: GameState): string {
    const owned = s.cards.owned;
    const slots = s.cards.slots;
    const full = owned.length >= slots;
    let slotHtml = '';
    for (let i = 0; i < slots; i++) {
      const inst = owned[i];
      if (!inst) {
        slotHtml += `<div class="pick-slot is-empty"><span class="pick-slot-idx">${i + 1}</span><span class="pick-slot-name">空槽</span></div>`;
        continue;
      }
      const def = getCard(inst.id);
      const name = def?.name ?? CARD_NAME[inst.id] ?? inst.id;
      const isKey = KEY_CARD_IDS.has(inst.id);
      const cls = isKey ? 'is-key' : def?.school === 'general' ? 'is-general' : 'is-support';
      const sel = full && this.pickSlot === i;
      if (full) {
        slotHtml += `<button class="pick-slot ${cls}${sel ? ' sel' : ''}" type="button" data-action="slot" data-slot="${i}" title="点击选择要替换的槽位">
            <span class="pick-slot-idx">${i + 1}</span>
            <span class="pick-slot-name">${esc(name)}${inst.stack > 1 ? ` ×${inst.stack}` : ''}</span>
            <span class="pick-slot-flag">${sel ? '将替换此槽' : '点击选择'}</span>
          </button>`;
      } else {
        slotHtml += `<div class="pick-slot ${cls}">
            <span class="pick-slot-idx">${i + 1}</span>
            <span class="pick-slot-name">${esc(name)}${inst.stack > 1 ? ` ×${inst.stack}` : ''}</span>
          </div>`;
      }
    }
    const hint = full
      ? '卡牌槽已满：点击上方槽位选择要替换的卡，再点选一张牌'
      : '选择一张牌装入第一个空槽';
    const cards = s.offer.map((id, i) => {
      const def = getCard(id);
      const isKey = KEY_CARD_IDS.has(id);
      const school = def?.school ?? 'general';
      const tagCls = isKey ? 'is-key' : school === 'general' ? 'is-general' : 'is-support';
      const tag = isKey ? '关键' : school === 'general' ? '通用' : '支撑';
      const schoolName = school === 'general' ? '通用' : `${FLOW_NAMES[school as FlowId]} · ${school === s.flow ? '本流派' : '流派'}`;
      return `<button class="pick-card ${tagCls}" type="button" data-action="pick" data-index="${i}">
          <span class="pick-card-top">
            <span class="pick-tag ${tagCls}">${tag}</span>
            <span class="pick-school">${esc(schoolName)}</span>
          </span>
          <span class="pick-name">${esc(def?.name ?? CARD_NAME[id] ?? id)}</span>
          <span class="pick-desc">${esc(def?.desc ?? CARD_DESC[id] ?? '')}</span>
          <span class="pick-key">按 ${esc(primaryKeyLabel(this.bindings, (['pick1', 'pick2', 'pick3'] as const)[i]))} 选择</span>
        </button>`;
    }).join('');
    return `
      <div class="screen pick-screen">
        <div class="modal pick-wrap">
          <div class="pick-head">
            <div>
              <div class="modal-kicker">第 ${Math.max(1, s.levelIndex - 1)} 关通过</div>
              <h2>选择一项增益</h2>
            </div>
            <div class="pick-meta">卡牌槽 <b>${owned.length}/${slots}</b></div>
          </div>
          <div class="pick-slots">${slotHtml}</div>
          <div class="pick-hint${full ? ' is-full' : ''}">${hint}</div>
          <div class="pick-grid">${cards}</div>
          <div class="pick-actions">
            <button class="ghost-btn" type="button" data-action="reroll" ${s.rerollsLeft <= 0 ? 'disabled' : ''}>刷新 (${esc(primaryKeyLabel(this.bindings, 'reroll'))}) · 剩余 ${s.rerollsLeft}</button>
            <button class="ghost-btn pick-cancel" type="button" data-action="cancel-pick" title="${full ? '不替换任何卡牌，保留当前卡组' : '不选牌，直接进入下一关'}">
              <span class="pick-cancel-main">${full ? '取消（不替换）' : '跳过本次选牌'}</span>
              <span class="pick-cancel-sub">${full ? '保留当前卡组' : '不选牌，直接进入下一关'}</span>
            </button>
          </div>
        </div>
      </div>`;
  }

  // ---- 暂停 / 设置（v0.7 UI-03 重构：声音 / 体验分组 + 键位设置入口） --------------
  private pauseHtml(s: GameState): string {
    const pauseKey = primaryKeyLabel(this.bindings, 'pause');
    const tuckKey = primaryKeyLabel(this.bindings, 'toggleTuck');
    const vol = this.musicVolume;
    const recNote = this.recStatus.active
      ? (this.recStatus.partial ? '本局正在记录（中途开启，部分）' : '本局正在记录')
      : this.recStatus.enabled
        ? '下次开局自动记录'
        : '本机现有 ' + this.recStatus.recordCount + ' 局记录';
    const toggle = (action: string, label: string, on: boolean, key = ''): string =>
      `<button class="toggle-btn${on ? ' on' : ''}" type="button" data-action="${action}" aria-pressed="${on ? 'true' : 'false'}">
        <span class="toggle-label">${label}</span>
        <b class="toggle-state">${on ? '开' : '关'}</b>${key ? `<i class="key-chip">${esc(key)}</i>` : ''}
      </button>`;
    return `
      <div class="screen pause-screen">
        <div class="modal pause-wrap">
          <div class="pause-main">
            <div class="modal-kicker">暂停</div>
            <h2>已暂停</h2>
            <p class="pause-sub">继续进行 3 秒倒计时；暂停期间不计时</p>
            <div class="pause-top">
              <button class="primary resume-btn" type="button" data-action="resume">继续 <span class="key-chip">${esc(pauseKey)}</span></button>
              <button class="ghost-btn mul-detail-entry" type="button" data-action="mul-detail">倍率详情</button>
              <button class="ghost-btn key-entry" type="button" data-action="key-page">键位设置 →</button>
            </div>
            <div class="settings-group">
              <div class="settings-title">声音</div>
              <div class="setting-grid">
                ${toggle('toggle-music', '音乐', this.musicOn)}
                <div class="volume-row">
                  <span class="volume-label">音乐音量</span>
                  <input id="music-volume" class="volume-slider" type="range" min="0" max="100" step="1" value="${vol}" style="--fill:${vol}%" aria-label="音乐音量" />
                  <output id="music-volume-val" class="volume-val" for="music-volume">${vol}%</output>
                </div>
                ${toggle('toggle-audio', '音效', this.audioOn)}
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-title">体验</div>
              <div class="setting-grid">
                ${toggle('toggle-tuck', '旋转助嵌', s.tuckAssist, tuckKey)}
                ${toggle('toggle-record', '对局记录', this.recStatus.enabled)}
                ${toggle('toggle-stats', '统计（调试）', this.statsOn)}
              </div>
              <p class="settings-note">${esc(recNote)}</p>
            </div>
            <div class="pause-row">
              <button class="ghost-btn${this.abandonConfirm ? ' is-danger' : ''}" type="button" data-action="abandon">${this.abandonConfirm ? '再次点击确认放弃' : '放弃本局 / 返回主菜单'}</button>
              ${this.abandonConfirm ? `<button class="ghost-btn" type="button" data-action="cancel-abandon">取消</button>` : ''}
            </div>
            ${this.abandonConfirm ? `<p class="pause-warn">放弃后本局进度不保留，直接返回主菜单</p>` : ''}
          </div>
          <div class="pause-side">${this.helpSectionsHtml(s, false)}</div>
        </div>
      </div>`;
  }

  // ---- v0.7（UI-04）键位设置独立页（paused 状态，不恢复游戏） --------------------
  private keyPageHtml(): string {
    const items = KEY_ACTIONS.map((a) => {
      const slots = this.bindings[a.id] ?? [null, null];
      const slotBtn = (slot: 0 | 1): string => {
        const code = slots[slot];
        const capping = this.capture && this.capture.action === a.id && this.capture.slot === slot;
        const cls = `key-slot${code ? '' : ' is-empty'}${capping ? ' is-capturing' : ''}`;
        const label = capping ? '按键中…' : keyLabel(code);
        return `<button class="${cls}" type="button" data-action="key-slot" data-key-action="${a.id}" data-key-slot="${slot}"
            aria-label="${esc(a.label)} 槽 ${slot + 1}${code ? ` · ${esc(keyLabel(code))}` : ' · 空'}">${esc(label)}</button>`;
      };
      return `<div class="key-item" data-key-item="${a.id}">
          <span class="key-item-name">${esc(a.label)}</span>
          <span class="key-slots">${slotBtn(0)}${slotBtn(1)}</span>
        </div>`;
    }).join('');
    return `
      <div class="screen key-screen">
        <div class="modal key-wrap">
          <div class="key-head">
            <div>
              <div class="modal-kicker">键位设置</div>
              <h2>操作键位</h2>
              <p class="key-sub">点击槽位后按新键；Esc 取消；Delete 清空槽位；冲突不会覆盖</p>
            </div>
            <div class="key-head-actions">
              <button class="ghost-btn" type="button" data-action="reset-keys">恢复默认</button>
              <button class="ghost-btn" type="button" data-action="key-page-back">返回</button>
            </div>
          </div>
          <div class="key-grid">${items}</div>
          <div class="key-foot">
            <span class="key-msg${this.keyMsgKind === 'err' ? ' is-err' : ''}" role="status" aria-live="polite">${esc(this.keyMsg || '每个操作 2 个槽位；修改立即生效并保存到本机')}</span>
            <span class="key-tip">Esc 为全局保留键（暂停 / 返回 / 取消采集），不占槽位</span>
          </div>
        </div>
      </div>`;
  }

  // ---- 结算页 ---------------------------------------------------------------
  private resultHtml(s: GameState): string {
    const r: RunResult = s.result!;
    const win = r.cause === 'cleared';
    const title = win
      ? '通关！'
      : r.cause === 'topout'
        ? '顶出 · 游戏结束'
        : r.cause === 'quit'
          ? '已结束本局'
          : '时间到 · 未达标';
    const sub = win
      ? '6 关连闯完成 · 可继续挑战本机最高分'
      : r.cause === 'topout'
        ? '越过红线顶出永远失败（已达标亦不豁免）'
        : r.cause === 'quit'
          ? '已放弃本局 · 进度不保留'
          : '限时结束且本关未达标 · 下一局从零开始';
    const kicker = win ? 'RUN CLEARED' : 'RUN ENDED';
    const hs = s.highScore;
    const bestLine = hs.bestTotal > 0
      ? `本机最高分 ${fmt(hs.bestTotal)}${hs.bestRating ? ` · 评级 ${esc(hs.bestRating)}` : ''}${hs.bestTimeMs ? ` · 用时 ${mmss(hs.bestTimeMs)}` : ''}`
      : '尚无本机最高分记录';
    const hsHtml = r.highScoreBeaten
      ? `<div class="result-highscore beaten"><b>★ 新纪录！</b><span>${bestLine}</span></div>`
      : `<div class="result-highscore"><span>${bestLine}</span></div>`;
    const extra = r.timeBonus > 0
      ? `<div class="result-extra"><span>速通结算分</span><b>+${fmt(r.timeBonus)}</b></div>`
      : '';
    const grid: [string, string][] = [
      ['到达关卡', `${r.reachedLevel} / ${TOTAL_LEVELS}`],
      ['最高 Combo', String(r.maxCombo)],
      ['最长连锁', String(r.maxChain)],
      ['消行', String(r.totalLines)],
      ['用时', mmss(r.elapsedMs)],
      ['已通关', `${r.levelsCleared} / ${TOTAL_LEVELS}`],
    ];
    const gridHtml = grid.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('');
    const rows = s.levelHistory.map((rec) => {
      const endText = rec.endedBy === 'ultimate'
        ? `速通终结 +${fmt(rec.timeBonus)}`
        : rec.endedBy === 'timeUp'
          ? rec.qualified ? '时间到达标' : '时间到未达标'
          : rec.endedBy === 'exit'
            ? '离场'
            : '顶出';
      return `<tr><td>第 ${rec.level} 关</td><td>${fmt(rec.score)}</td><td>${rec.qualified ? '✓' : '—'}</td><td>${mmss(rec.timeUsedMs)}</td><td>${endText}</td></tr>`;
    }).join('');
    const table = s.levelHistory.length
      ? `<table class="result-levels"><thead><tr><th>关卡</th><th>得分</th><th>达标</th><th>用时</th><th>结束</th></tr></thead><tbody>${rows}</tbody></table>`
      : '';
    const cardChips = r.cards.length
      ? r.cards.map((id) => {
          const def = getCard(id);
          const name = def?.name ?? CARD_NAME[id] ?? id;
          const isKey = KEY_CARD_IDS.has(id);
          const tag = isKey ? '关键' : def?.school === 'general' ? '通用' : '支撑';
          const cls = isKey ? 'is-key' : def?.school === 'general' ? 'is-general' : 'is-support';
          return `<span class="result-chip ${cls}"><i>${tag}</i>${esc(name)}</span>`;
        }).join('')
      : `<span class="result-chip is-empty">本局未获得卡牌</span>`;
    const hasCurrentRecord =
      !!this.recStatus.latestRecordId && this.recStatus.latestRunId === s.runId;
    const recordHtml = hasCurrentRecord
      ? `<div class="result-record">
          <div class="result-record-head">
            <span class="record-saved"><i aria-hidden="true"></i>本局记录已保存${this.recStatus.latestPartial ? '（部分）' : ''}</span>
            <span class="record-saved-hint">仅本机 · 可写备注后导出交给 AI</span>
          </div>
          <div class="result-record-row">
            <input id="record-note" class="record-note" type="text" maxlength="300" aria-label="本局备注" placeholder="本局备注（可选），随记录一起导出" value="${esc(this.recStatus.latestNote)}" autocomplete="off" />
            <button class="ghost-btn record-btn" type="button" data-action="export-latest-json">导出 JSON</button>
            <button class="ghost-btn record-btn" type="button" data-action="export-latest-md">摘要 MD</button>
          </div>
        </div>`
      : `<div class="result-record is-off">本局未记录。可在主菜单或暂停设置的「对局记录」开关开启后采集。</div>`;
    return `
      <div class="screen result-screen">
        <div class="modal result-card">
          <div class="result-top">
            <div class="modal-kicker">${kicker}</div>
            <h2>${title}</h2>
            <p class="result-sub">${esc(sub)}</p>
          </div>
          <div class="result-main">
            <div class="result-score"><span>总分</span><b>${fmt(r.score)}</b></div>
            <div class="result-rating"><span>评级</span><b>${esc(r.rating)}</b></div>
            ${extra}
          </div>
          <div class="result-grid">${gridHtml}</div>
          ${hsHtml}
          ${table}
          <div class="result-cardrow"><span class="result-card-label">本局卡牌</span><span class="result-chips">${cardChips}</span></div>
          ${recordHtml}
          <div class="result-actions">
            <button class="primary" type="button" data-action="restart" title="先选择新一局流派">再来一局</button>
            <button class="ghost-btn" type="button" data-action="to-menu">返回主菜单</button>
          </div>
          <p class="result-actions-hint">再来一局会先弹出流派选择（默认上一局流派 ${esc(FLOW_NAMES[s.flow])}），确认后才开始</p>
        </div>
      </div>`;
  }

  // -------------------------------------------------------------------------
  // 点击/悬停气泡（倍率 / 卡牌 / 流派 / 技能禁用原因）
  // -------------------------------------------------------------------------
  private popHtml(kind: string): string | null {
    const s = this.cur;
    if (!s) return null;
    if (kind.startsWith('card:')) {
      const idx = Number(kind.slice(5));
      const inst = s.cards.owned[idx];
      if (!inst) return null;
      const def = getCard(inst.id);
      if (!def) return null;
      const isKey = KEY_CARD_IDS.has(inst.id);
      const tag = isKey ? '关键牌' : def.school === 'general' ? '通用牌' : '支撑牌';
      return `<div class="pop-title">${esc(def.name)} <span class="pop-tag${isKey ? ' is-key' : def.school === 'general' ? ' is-general' : ' is-support'}">${tag}</span></div>
        <div class="pop-desc">${esc(def.desc)}</div>
        <div class="pop-note">${isKey ? '关键牌 · 每局最多 1 张 · ' : ''}当前层数 ×${inst.stack}（上限 ×${def.maxStack}）</div>`;
    }
    if (kind === 'flow') {
      const m = FLOW_META[s.flow];
      return `<div class="pop-title">${m.label} <span class="pop-tag is-${s.flow}">${m.axis}轴</span></div>
        <div class="pop-desc">${esc(m.blurb)}</div>
        <div class="pop-note">常驻被动：${esc(m.passive)}<br/>关键牌：${m.keys}（开局选定，本局不可更换）</div>`;
    }
    if (kind.startsWith('reason:')) {
      const skill = kind.slice(7) as SkillId;
      const meta = SKILL_META.find((m) => m.id === skill);
      const av = skillAvailability(s, skill);
      return `<div class="pop-title">${meta?.name ?? skill} 不可用</div>
        <div class="pop-desc">${esc(av.reason || '当前无法使用')}</div>
        <div class="pop-note">三技能各消耗 1 技能点，成功才扣 · 每关清零</div>`;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // v0.75：倍率详情独立页（数据全部读 s.multiplier / s.multiplierParts / s.multiplierCap / s.tailMul，与 HUD 同源）
  // -------------------------------------------------------------------------
  private mulSigOf(s: GameState): string {
    const p = s.multiplierParts;
    return [s.multiplier.toFixed(3), s.multiplierCap.toFixed(2), p.height.toFixed(3), p.combo.toFixed(3), p.chain.toFixed(3), p.card.toFixed(3), p.crit.toFixed(3), s.tailMul.toFixed(3)].join(',');
  }

  /** 点击顶栏「总倍率 ×…」：若在 playing / countdown 先自动暂停，再打开倍率详情页 */
  private openMulDetail(): void {
    const s = this.cur;
    if (!s) return;
    if (s.phase === 'playing' || s.phase === 'countdown') {
      this.mulOpen = true;
      this.cb.onPause();
      return;
    }
    if (s.phase === 'paused') {
      if (this.keyPage) this.closeKeyPage();
      this.mulOpen = true;
      this.refreshOverlay();
    }
  }

  private mulDetailHtml(s: GameState): string {
    const p = s.multiplierParts;
    const cap = s.multiplierCap;
    const raw = p.height * p.combo * p.chain * p.card * p.crit;
    const capped = s.multiplier;
    const atCap = raw >= cap - 1e-6 || capped >= cap - 1e-6;
    const rows: { name: string; value: number; formula: string; on: boolean }[] = [
      { name: '基础倍率', value: 1, formula: '保底基数（总倍率不低于 ×1.00）', on: true },
      { name: '高度倍率', value: p.height, formula: '堆高超过高度线后，每行 +0.26，上限 ×3.64', on: p.height > 1.001 },
      { name: 'Combo', value: p.combo, formula: '每层 +0.15（连消流被动 / 卡牌可加算），上限 ×5.00', on: p.combo > 1.001 },
      { name: '连锁', value: p.chain, formula: '每多 1 连锁 +0.5（卡牌可加算）', on: p.chain > 1.001 },
      { name: '卡牌', value: p.card, formula: '积分池收益倍率 × 濒死高堆加成', on: p.card > 1.001 },
      { name: '暴击', value: p.crit, formula: '暴击时 ×1.5 起，由卡牌触发', on: p.crit > 1.001 },
      { name: '尾盘', value: s.tailMul, formula: '仅达标后：剩余 60 秒起每 5 秒 +0.1，上限 ×2.00', on: s.tailMul > 1.001 },
    ];
    const rowsHtml = rows.map((r) => `<div class="mul-row${r.on ? ' is-on' : ' is-off'}">
        <span class="mul-row-name">${esc(r.name)}</span>
        <b class="mul-row-val">×${r.value.toFixed(2)}</b>
        <em class="mul-row-desc">${esc(r.formula)}</em>
        <i class="mul-row-flag">${r.on ? '生效' : '未触发'}</i>
      </div>`).join('');
    const capNote = atCap
      ? `<div class="mul-cap-note">已触上限 · 计算值 ×${raw.toFixed(2)} → 夹到上限 ×${cap.toFixed(2)} 后最终 ×${capped.toFixed(2)}</div>`
      : `<div class="mul-cap-note">未触顶 · 计算值 ×${raw.toFixed(2)}（低于上限 ×${cap.toFixed(2)}）</div>`;
    return `
      <div class="screen mul-screen">
        <div class="modal mul-detail">
          <div class="mul-head">
            <div>
              <div class="modal-kicker">MULTIPLIER</div>
              <h2>倍率详情</h2>
            </div>
            <button class="ghost-btn" type="button" data-action="mul-close">返回（Esc）</button>
          </div>
          <div class="mul-hero">
            <div class="mul-total"><span class="mul-total-label">总倍率</span><b class="mul-total-val">×${capped.toFixed(2)}</b></div>
            <div class="mul-cap">上限 ×${cap.toFixed(2)}</div>
            ${capNote}
          </div>
          <div class="mul-rows">
            <div class="mul-rows-head"><span>来源</span><span>当前数值</span><span>含义 / 公式</span><span>状态</span></div>
            ${rowsHtml}
          </div>
          <p class="mul-note">总倍率 = 高度 × Combo × 连锁 × 卡牌 × 暴击（夹到上限 ×${cap.toFixed(2)}）；尾盘在计分时再与总倍率相乘（不改上面总倍率显示）。数据与 HUD 当前值同源，不另算一套。</p>
        </div>
      </div>`;
  }

  // -------------------------------------------------------------------------
  // v0.75：结算页「再来一局」流派选择层（复用主菜单三流派卡；默认高亮上一局流派）
  // -------------------------------------------------------------------------
  private restartFlowHtml(s: GameState): string {
    const selected = this.restartFlow ?? s.flow;
    const cards = FLOW_IDS.map((id) => {
      const m = FLOW_META[id];
      const sel = selected === id;
      return `<button class="flow-card flow-${id}${sel ? ' selected' : ''}" type="button" data-action="restart-flow" data-flow="${id}" aria-pressed="${sel ? 'true' : 'false'}">
          <span class="flow-card-head">
            <span class="flow-card-name">${m.label}</span>
            <span class="flow-card-axis">${m.axis}</span>
            <span class="flow-card-check">${sel ? '✓ 已选' : '选择'}</span>
          </span>
          <span class="flow-card-passive">${esc(m.passive)}</span>
          <span class="flow-card-desc">${esc(m.blurb)}</span>
          <span class="flow-card-keys">关键牌：${m.keys}</span>
        </button>`;
    }).join('');
    const confirmKey = primaryKeyLabel(this.bindings, 'confirm');
    return `
      <div class="screen restart-flow-screen">
        <div class="modal restart-flow-card">
          <div class="modal-kicker">再来一局</div>
          <h2>选择新一局的流派</h2>
          <p class="restart-flow-sub">默认高亮上一局流派：<b>${esc(FLOW_NAMES[s.flow])}</b>；当前选择：<b>${esc(FLOW_NAMES[selected])}</b>。点击流派卡改选，确认后才开始新一局。</p>
          <div class="flow-cards" role="radiogroup" aria-label="选择新一局流派">${cards}</div>
          <div class="restart-flow-actions">
            <button class="primary" type="button" data-action="restart-confirm">开始新一局 <span class="key-chip">${esc(confirmKey)}</span></button>
            <button class="ghost-btn" type="button" data-action="restart-cancel">返回结算页（Esc）</button>
          </div>
        </div>
      </div>`;
  }

  private showPop(kind: string, target: HTMLElement): void {
    const html = this.popHtml(kind);
    if (!html) return;
    this.popKind = kind;
    this.popover.innerHTML = html;
    this.popover.hidden = false;
    const lr = this.layer.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    const scale = lr.width > 0 ? lr.width / 1280 : 1;
    const tLeft = (tr.left - lr.left) / scale;
    const tRight = (tr.right - lr.left) / scale;
    const tTop = (tr.top - lr.top) / scale;
    const pw = this.popover.offsetWidth;
    const ph = this.popover.offsetHeight;
    let x = tRight + 12;
    if (x + pw > 1272) x = tLeft - pw - 12;
    if (x < 8) x = Math.max(8, Math.min(1272 - pw, tLeft));
    const y = Math.max(8, Math.min(720 - ph - 8, tTop - 6));
    this.popover.style.left = `${Math.round(x)}px`;
    this.popover.style.top = `${Math.round(y)}px`;
  }

  private hidePop(): void {
    if (!this.popover.hidden) this.popover.hidden = true;
    this.popKind = null;
  }
}
