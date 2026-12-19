/**
 * v0.7 键盘输入：动态键位映射（R-03）+ DAS / ARR 手感 + 事件去重 / 防双触发。
 * 输入 → 引擎 / UI action，渲染层不直接改状态。
 *
 * 键位来自 src/ui/keybinds.ts；Esc 永远作为全局保留键（暂停 / 返回 / 采集取消）。
 * 同一操作绑定两个键时可同时按住，但一次按下只触发一次；松开最后一个键才结束持续动作。
 */
import type { GameInput } from '../core';
import {
  actionForCode,
  defaultBindings,
  keyLabel,
  normalizeCode,
  type KeyActionId,
  type KeyBindings,
} from './keybinds';

/** UI 层扩展动作：由 main.ts 转成引擎 GameInput */
export type UIAction =
  | GameInput
  | { type: 'togglePause' }
  | { type: 'confirm' }
  | { type: 'demo' }
  | { type: 'pickIndex'; index: number };

export interface InputHandlers {
  dispatch: (a: UIAction) => void;
  unlockAudio: () => void;
  getBindings: () => KeyBindings;
}

const DAS_MS = 150; // 首次重复延迟
const ARR_MS = 42; // 重复间隔

const PREVENT_DEFAULT_CODES = new Set(['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Space']);
const REPEAT_ACTIONS: KeyActionId[] = ['moveLeft', 'moveRight'];

export class InputController {
  /** 当前按下的物理键（归一化后） */
  private heldCodes = new Set<string>();
  /** 操作 → 当前按住的物理键集合（同操作双键防双触发 / 松最后一个键才停） */
  private actionKeys = new Map<KeyActionId, Set<string>>();
  private timers = new Map<KeyActionId, number>();
  private enabled = true;

  constructor(private h: InputHandlers) {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', () => this.clear());
  }

  setEnabled(v: boolean): void {
    this.enabled = v;
    if (!v) this.clear();
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.enabled) return;
    this.h.unlockAudio();
    const code = normalizeCode(e.code);
    if (!code) return;

    // Esc：全局保留键 —— 暂停 / 继续（覆盖层内的返回 / 取消由 HUD 先行消费并阻止冒泡）
    if (code === 'Escape') {
      if (e.repeat || this.heldCodes.has(code)) return;
      this.heldCodes.add(code);
      this.h.dispatch({ type: 'togglePause' });
      return;
    }

    if (this.heldCodes.has(code)) return; // 忽略按住时系统自动重复的 keydown
    const action = actionForCode(this.h.getBindings(), code);
    if (!action) return;

    // 焦点在表单控件（含音乐音量滑杆）时不拦截输入（先于 preventDefault，保证滑杆方向键可用）
    const tgt = e.target as HTMLElement | null;
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'SELECT')) return;

    if (PREVENT_DEFAULT_CODES.has(code)) e.preventDefault();

    this.heldCodes.add(code);
    let keys = this.actionKeys.get(action);
    const wasActive = !!keys && keys.size > 0;
    if (!keys) { keys = new Set(); this.actionKeys.set(action, keys); }
    keys.add(code);

    // 同一操作已处于按下态（另一槽位同时按住）→ 只记按住计数，不再触发
    if (wasActive) return;
    this.trigger(action);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    const code = normalizeCode(e.code);
    if (!this.heldCodes.has(code)) return;
    this.heldCodes.delete(code);
    if (code === 'Escape') return;
    const action = actionForCode(this.h.getBindings(), code);
    // 键位可能在按住期间被修改：兜底按 actionKeys 查找
    const act = action ?? this.findActionForKey(code);
    if (!act) return;
    const keys = this.actionKeys.get(act);
    if (!keys) return;
    keys.delete(code);
    if (keys.size > 0) return;
    this.actionKeys.delete(act);
    const timer = this.timers.get(act);
    if (timer) { window.clearTimeout(timer); this.timers.delete(act); }
    if (act === 'softDrop') this.h.dispatch({ type: 'softdropOff' });
  };

  private findActionForKey(code: string): KeyActionId | null {
    for (const [act, keys] of this.actionKeys) if (keys.has(code)) return act;
    return null;
  }

  private trigger(action: KeyActionId): void {
    switch (action) {
      case 'moveLeft':
        this.h.dispatch({ type: 'left' });
        this.armRepeat('moveLeft', DAS_MS);
        break;
      case 'moveRight':
        this.h.dispatch({ type: 'right' });
        this.armRepeat('moveRight', DAS_MS);
        break;
      case 'softDrop':
        this.h.dispatch({ type: 'softdropOn' });
        break;
      case 'rotateCW':
        this.h.dispatch({ type: 'rotateCW' });
        break;
      case 'rotateCCW':
        this.h.dispatch({ type: 'rotateCCW' });
        break;
      case 'hardDrop':
        this.h.dispatch({ type: 'harddrop' });
        break;
      case 'hold':
        this.h.dispatch({ type: 'hold' });
        break;
      case 'skillLong':
        this.h.dispatch({ type: 'useSkill', skill: 'long' });
        break;
      case 'skillUndo':
        this.h.dispatch({ type: 'useSkill', skill: 'undo' });
        break;
      case 'skillTofu':
        this.h.dispatch({ type: 'useSkill', skill: 'tofu' });
        break;
      case 'pause':
        this.h.dispatch({ type: 'togglePause' });
        break;
      case 'confirm':
        this.h.dispatch({ type: 'confirm' });
        break;
      case 'reroll':
        this.h.dispatch({ type: 'reroll' });
        break;
      case 'pick1':
        this.h.dispatch({ type: 'pickIndex', index: 0 });
        break;
      case 'pick2':
        this.h.dispatch({ type: 'pickIndex', index: 1 });
        break;
      case 'pick3':
        this.h.dispatch({ type: 'pickIndex', index: 2 });
        break;
      case 'toggleTuck':
        this.h.dispatch({ type: 'toggleTuck' });
        break;
    }
  }

  private armRepeat(action: KeyActionId, delay: number): void {
    const timer = window.setTimeout(() => {
      const keys = this.actionKeys.get(action);
      if (!keys || keys.size === 0 || !this.enabled) return;
      if (action === 'moveLeft') this.h.dispatch({ type: 'left' });
      else if (action === 'moveRight') this.h.dispatch({ type: 'right' });
      if (REPEAT_ACTIONS.includes(action)) this.armRepeat(action, ARR_MS);
    }, delay);
    this.timers.set(action, timer);
  }

  private clear(): void {
    const hadSoftDrop = this.actionKeys.has('softDrop');
    this.heldCodes.clear();
    this.actionKeys.clear();
    for (const t of this.timers.values()) window.clearTimeout(t);
    this.timers.clear();
    if (hadSoftDrop) this.h.dispatch({ type: 'softdropOff' });
  }
}

/**
 * 旧版键位映射（v0.4 测试兼容）：按 v0.7 默认键位返回旧动作 token。
 * 新代码请使用 keybinds.ts 的 actionForCode(bindings, code)。
 */
export function keyActionFor(code: string): string | null {
  const id = actionForCode(defaultBindings(), normalizeCode(code));
  if (!id) return null;
  switch (id) {
    case 'moveLeft': return 'left';
    case 'moveRight': return 'right';
    case 'softDrop': return 'down';
    case 'rotateCW': return 'up';
    case 'rotateCCW': return normalizeCode(code) === 'KeyQ' ? 'q' : 'z';
    case 'hardDrop': return 'space';
    case 'hold': return 'c';
    case 'skillLong': return 'j';
    case 'skillUndo': return 'k';
    case 'skillTofu': return 'l';
    case 'pause': return 'p';
    case 'confirm': return 'enter';
    case 'reroll': return 'r';
    case 'pick1': return '1';
    case 'pick2': return '2';
    case 'pick3': return '3';
    case 'toggleTuck': return 'm';
  }
}

export { keyLabel };
