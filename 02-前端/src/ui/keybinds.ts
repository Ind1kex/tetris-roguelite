/**
 * v0.7 键位配置纯逻辑（R-03）：17 个操作 × 2 槽位、默认映射、冲突检测与配置校验。
 * 不依赖 DOM / window；本地持久化由 platform/bridge.ts 负责。
 *
 * 约定：
 *  - 以物理键码 KeyboardEvent.code 为判定基础（不受输入法 / 中文布局影响）；
 *  - Esc 为全局保留键（暂停 / 返回 / 键位采集取消），不占用可绑定槽位；
 *  - ShiftLeft / ShiftRight 统一归为 Shift 键组（存储为 ShiftLeft）。
 */
export type KeyActionId =
  | 'moveLeft' | 'moveRight' | 'softDrop' | 'rotateCW' | 'rotateCCW'
  | 'hardDrop' | 'hold'
  | 'skillLong' | 'skillUndo' | 'skillTofu'
  | 'pause' | 'confirm' | 'reroll'
  | 'pick1' | 'pick2' | 'pick3'
  | 'toggleTuck';

export type KeySlot = 0 | 1;
export type KeyBindings = Record<KeyActionId, [string | null, string | null]>;

export interface KeyActionDef {
  id: KeyActionId;
  label: string;
  desc: string;
  defaults: [string | null, string | null];
}

/** 17 个可绑定操作（R-03 全量纳入；顺序用于键位页与帮助页） */
export const KEY_ACTIONS: KeyActionDef[] = [
  { id: 'moveLeft', label: '向左移动', desc: '左右横移', defaults: ['KeyA', 'ArrowLeft'] },
  { id: 'moveRight', label: '向右移动', desc: '左右横移', defaults: ['KeyD', 'ArrowRight'] },
  { id: 'softDrop', label: '软降', desc: '按住持续加速下落', defaults: ['KeyS', 'ArrowDown'] },
  { id: 'rotateCW', label: '顺时针旋转', desc: '顺时针旋转（默认 W / ↑；X 可按需自行绑定）', defaults: ['KeyW', 'ArrowUp'] },
  { id: 'rotateCCW', label: '逆时针旋转', desc: '逆时针旋转', defaults: ['KeyQ', 'KeyZ'] },
  { id: 'hardDrop', label: '硬降', desc: '立即落底', defaults: ['Space', null] },
  { id: 'hold', label: '暂存（Hold）', desc: '暂存当前方块', defaults: ['KeyC', 'ShiftLeft'] },
  { id: 'skillLong', label: '长条重构', desc: '长条重构（耗 1 技能点）', defaults: ['KeyJ', null] },
  { id: 'skillUndo', label: '回退一步', desc: '回退一步（耗 1 技能点）', defaults: ['KeyK', null] },
  { id: 'skillTofu', label: '豆腐工程', desc: '豆腐工程（耗 1 技能点）', defaults: ['KeyL', null] },
  { id: 'pause', label: '暂停 / 继续', desc: '暂停 / 继续（Esc 为全局保留键）', defaults: ['KeyP', null] },
  { id: 'confirm', label: '确认 / 速通终结', desc: '开始 / 继续 / 选牌确认 / 达标后速通终结', defaults: ['Enter', null] },
  { id: 'reroll', label: '刷新卡牌', desc: '刷新选牌（每局 3 次）', defaults: ['KeyR', null] },
  { id: 'pick1', label: '选择卡牌 1', desc: '选牌三选一 · 第 1 张', defaults: ['Digit1', 'Numpad1'] },
  { id: 'pick2', label: '选择卡牌 2', desc: '选牌三选一 · 第 2 张', defaults: ['Digit2', 'Numpad2'] },
  { id: 'pick3', label: '选择卡牌 3', desc: '选牌三选一 · 第 3 张', defaults: ['Digit3', 'Numpad3'] },
  { id: 'toggleTuck', label: '旋转助嵌开关', desc: '旋转助嵌开关', defaults: ['KeyM', null] },
];

export const KEY_ACTION_MAP: Record<KeyActionId, KeyActionDef> = Object.fromEntries(
  KEY_ACTIONS.map((k) => [k.id, k]),
) as Record<KeyActionId, KeyActionDef>;

/** 保留键：Esc 全局保留；功能键 / Tab / 修饰键等系统或浏览器保留键不可绑定 */
const RESERVED_CODES = new Set([
  'Escape', 'Tab', 'CapsLock', 'ContextMenu', 'MetaLeft', 'MetaRight',
  'AltLeft', 'AltRight', 'ControlLeft', 'ControlRight',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'PrintScreen', 'ScrollLock', 'Pause', 'Insert',
]);

const KEY_LABEL_MAP: Record<string, string> = {
  Space: '空格', Enter: 'Enter', Escape: 'Esc', Tab: 'Tab', Backspace: '退格', Delete: 'Del',
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓',
  ShiftLeft: 'Shift', ShiftRight: 'Shift', ControlLeft: 'Ctrl', ControlRight: 'Ctrl',
  AltLeft: 'Alt', AltRight: 'Alt', MetaLeft: 'Win', MetaRight: 'Win',
  Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
  IntlBackslash: '\\',
};

/** 统一物理键码：左右 Shift 归为同一键组 */
export function normalizeCode(code: string): string {
  return code === 'ShiftRight' ? 'ShiftLeft' : code;
}

export function isReservedCode(code: string): boolean {
  return RESERVED_CODES.has(code);
}

/** 键码 → 展示用短标签（空格 / ← / Shift / A / 1 / Num1 …） */
export function keyLabel(code: string | null): string {
  if (!code) return '—';
  if (KEY_LABEL_MAP[code]) return KEY_LABEL_MAP[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return `Num${code.slice(6)}`;
  if (/^F\d{1,2}$/.test(code)) return code;
  return code.length > 8 ? code.slice(0, 8) : code;
}

/** 默认键位（R-03：顺时针 W / ↑；X 不再默认绑定，可自行设置） */
export function defaultBindings(): KeyBindings {
  const out = {} as KeyBindings;
  for (const a of KEY_ACTIONS) out[a.id] = [a.defaults[0], a.defaults[1]];
  return out;
}

export function cloneBindings(b: KeyBindings): KeyBindings {
  const out = {} as KeyBindings;
  for (const a of KEY_ACTIONS) out[a.id] = [b[a.id]?.[0] ?? null, b[a.id]?.[1] ?? null];
  return out;
}

/** 绑定展示：两个槽位用 " / " 连接（空槽忽略）；全部为空显示「未绑定」 */
export function bindingLabel(bindings: KeyBindings, action: KeyActionId): string {
  const slots = bindings[action] ?? [null, null];
  const parts = slots.map((c) => (c ? keyLabel(c) : null)).filter((v): v is string => !!v);
  return parts.length ? parts.join(' / ') : '未绑定';
}

/** 主键展示（槽 1 优先，其次槽 2；用于徽章等窄空间） */
export function primaryKeyLabel(bindings: KeyBindings, action: KeyActionId): string {
  const slots = bindings[action] ?? [null, null];
  const code = slots[0] ?? slots[1];
  return code ? keyLabel(code) : '—';
}

export interface KeyOwner {
  action: KeyActionId;
  slot: KeySlot;
}

/** 查找某键当前绑定到哪一操作 / 槽位 */
export function findKeyOwner(
  bindings: KeyBindings,
  codeRaw: string,
  ignore?: { action: KeyActionId; slot: KeySlot },
): KeyOwner | null {
  const code = normalizeCode(codeRaw);
  for (const a of KEY_ACTIONS) {
    const slots = bindings[a.id] ?? [null, null];
    for (let s = 0; s < 2; s++) {
      if (ignore && ignore.action === a.id && ignore.slot === s) continue;
      const c = slots[s];
      if (c && normalizeCode(c) === code) return { action: a.id, slot: s as KeySlot };
    }
  }
  return null;
}

/** 物理键码 → 操作 id（使用当前键位配置） */
export function actionForCode(bindings: KeyBindings, codeRaw: string): KeyActionId | null {
  const owner = findKeyOwner(bindings, codeRaw);
  return owner ? owner.action : null;
}

export type BindResult =
  | { ok: true; bindings: KeyBindings }
  | { ok: false; error: string; conflict?: KeyOwner };

/**
 * 尝试把 code 绑定到 action 的 slot：
 *  - 同键被其它操作用着 → 拒绝并指出冲突对象（不悄悄覆盖）；
 *  - 同操作另一槽已用此键 → 拒绝；
 *  - 保留键 → 拒绝。
 * 成功返回新对象，不修改入参。
 */
export function applyBinding(
  bindings: KeyBindings,
  action: KeyActionId,
  slot: KeySlot,
  codeRaw: string,
): BindResult {
  const code = normalizeCode(codeRaw);
  if (isReservedCode(code)) {
    return { ok: false, error: `${keyLabel(code)} 为系统 / 浏览器保留键，不能绑定` };
  }
  const def = KEY_ACTION_MAP[action];
  if (!def) return { ok: false, error: '未知操作' };
  const slots = bindings[action] ?? [null, null];
  const current = slots[slot];
  if (current && normalizeCode(current) === code) {
    return { ok: true, bindings: cloneBindings(bindings) };
  }
  const owner = findKeyOwner(bindings, code, { action, slot });
  if (owner) {
    if (owner.action === action) {
      return { ok: false, error: `「${def.label}」已使用此键`, conflict: owner };
    }
    const other = KEY_ACTION_MAP[owner.action];
    return {
      ok: false,
      error: `${keyLabel(code)} 已绑定到「${other.label} · 槽 ${owner.slot + 1}」`,
      conflict: owner,
    };
  }
  const next = cloneBindings(bindings);
  next[action][slot] = code;
  return { ok: true, bindings: next };
}

/** 清空某槽位 */
export function clearBinding(bindings: KeyBindings, action: KeyActionId, slot: KeySlot): KeyBindings {
  const next = cloneBindings(bindings);
  next[action][slot] = null;
  return next;
}

/**
 * 校验 / 清洗持久化配置：
 *  - 结构损坏、缺操作、含保留键或重复绑定 → 整体回退默认并标记 recovered（用于界面提示）；
 *  - 合法配置原样规范化返回。
 */
export function sanitizeBindings(raw: unknown): { bindings: KeyBindings; recovered: boolean; error?: string } {
  const fallback = (error: string) => ({ bindings: defaultBindings(), recovered: true, error });
  if (!raw || typeof raw !== 'object') return fallback('键位配置损坏，已恢复默认');
  const obj = raw as Record<string, unknown>;
  const out = {} as KeyBindings;
  const used = new Map<string, string>();
  for (const a of KEY_ACTIONS) {
    const entry = obj[a.id];
    if (!Array.isArray(entry) || entry.length !== 2) return fallback('键位配置不完整，已恢复默认');
    const slots: [string | null, string | null] = [null, null];
    for (let i = 0; i < 2; i++) {
      const v = entry[i];
      if (v === null || v === undefined) { slots[i] = null; continue; }
      if (typeof v !== 'string' || !v) return fallback('键位配置格式异常，已恢复默认');
      const code = normalizeCode(v);
      if (isReservedCode(code)) return fallback('键位配置包含保留键，已恢复默认');
      if (used.has(code)) return fallback('键位配置存在冲突，已恢复默认');
      used.set(code, `${a.id}:${i}`);
      slots[i] = code;
    }
    out[a.id] = slots;
  }
  return { bindings: out, recovered: false };
}

/** 将配置序列化为持久化 JSON */
export function serializeBindings(bindings: KeyBindings): string {
  return JSON.stringify({ version: 1, bindings });
}

/** 解析持久化 JSON（损坏 / 旧版 → 默认并 recovered） */
export function parseBindings(raw: string | null): { bindings: KeyBindings; recovered: boolean; error?: string } {
  if (!raw) return { bindings: defaultBindings(), recovered: false };
  try {
    const parsed = JSON.parse(raw) as { version?: number; bindings?: unknown };
    if (!parsed || parsed.version !== 1) return { bindings: defaultBindings(), recovered: true, error: '旧版键位配置，已恢复默认' };
    return sanitizeBindings(parsed.bindings);
  } catch {
    return { bindings: defaultBindings(), recovered: true, error: '键位配置损坏，已恢复默认' };
  }
}
