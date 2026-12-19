/**
 * v0.5 三轴流派与 20 张卡池（v0.5.1-draft 权威 / 规格 v1.0 §6）
 * 6 关键 + 9 支撑 + 5 通用；4 槽 / 5 次选牌 / 3 次刷新。
 * 纯函数，零 DOM。
 */
import {
  type BuffSet,
  type CardDef,
  type CardState,
  type FlowId,
  type RngState,
  type School,
  ZERO_BUFF,
} from './types';
import { sample, shuffle } from './rng';

export const CARD_SLOTS = 4;
export const REROLLS_PER_RUN = 3;
export const OFFER_SIZE = 3;

export const SCHOOL_NAMES: Record<School, string> = {
  complete: '补全流', chain: '连锁流', multiplier: '倍率流', field: '场地流', brink: '濒死流',
  flat: '平整流', multi: '多消流', combo: '连消流', general: '通用',
};

export const SCHOOL_COLORS: Record<School, string> = {
  complete: '#6ee7a8', chain: '#ff8f6b', multiplier: '#ffd25e', field: '#7cc4ff', brink: '#c08bff',
  flat: '#6ee7a8', multi: '#ff8f6b', combo: '#ffd25e', general: '#cfd8e6',
};

/** 关键牌 id（每张最多 1 份，v0.5.1 §3） */
export const KEY_CARD_IDS = new Set(['f1', 'f2', 'm1', 'm2', 'c1', 'c2']);

/** v0.5 卡池 20 张：三流派各 2 关键 + 3 支撑，通用 5 张 */
export const CARD_POOL: CardDef[] = [
  // 平整流（空间轴）
  { id: 'f1', name: '刀尖舔血', school: 'flat', desc: '危险区 +1 行；贴死亡线 ≤2 行时落块消行 ×1.3', effect: { brinkRows: 1, brinkMul: 0.3 }, maxStack: 1 },
  { id: 'f2', name: '水平仪', school: 'flat', desc: '表面高度差 ≤1 且无封闭洞时，落块消行 ×1.2', effect: { flatLevel: 0.2 }, maxStack: 1 },
  { id: 'f3', name: '平盘蓄能', school: 'flat', desc: '落块消行前表面平整，技能槽额外 +1', effect: { skillGaugeFlat: 1 }, maxStack: 2 },
  { id: 'f4', name: '扶正', school: 'flat', desc: '每关首次成功使用豆腐工程后返还 1 技能点', effect: { skillRefundTofu: 1 }, maxStack: 1 },
  { id: 'f5', name: '稳固落点', school: 'flat', desc: '下落间隔 +6%（更慢，便于摆位与贴线）', effect: { gravityScale: 0.06 }, maxStack: 2 },
  // 多消流（力度轴）
  { id: 'm1', name: '四行专家', school: 'multi', desc: '4 行落块消除的多消乘区 +0.5', effect: { lineMul4: 0.5 }, maxStack: 1 },
  { id: 'm2', name: '高堆燃料', school: 'multi', desc: '堆高 ≥10 且本次消除 ≥2 行，多消乘区 +0.2', effect: { lineMulHighStack: 0.2 }, maxStack: 1 },
  { id: 'm3', name: '装填', school: 'multi', desc: '落块消除 ≥2 行技能槽 +1；4 行改为 +2', effect: { skillGaugeMulti: 1 }, maxStack: 2 },
  { id: 'm4', name: '长条预存', school: 'multi', desc: '每关首次成功使用长条重构后返还 1 技能点', effect: { skillRefundLong: 1 }, maxStack: 1 },
  { id: 'm5', name: '落块红利', school: 'multi', desc: '落块消行每行额外 +60 分，不乘任何倍率', effect: { rowBonus: 60 }, maxStack: 2 },
  // 连消流（节奏轴）
  { id: 'c1', name: '续拍', school: 'combo', desc: 'Combo 每层加成 +0.10', effect: { comboStepBonus: 0.10 }, maxStack: 1 },
  { id: 'c2', name: '不灭节拍', school: 'combo', desc: '每关 2 次：Combo ≥1 时一次不消行落块不清零', effect: { noClearShield: 2 }, maxStack: 1 },
  { id: 'c3', name: '连消充能', school: 'combo', desc: '从连续第 2 次落块消行起，技能槽额外 +1', effect: { skillGaugeCombo: 1 }, maxStack: 2 },
  { id: 'c4', name: '回退预演', school: 'combo', desc: '每关首次成功使用回退一步后返还 1 技能点', effect: { skillRefundUndo: 1 }, maxStack: 1 },
  { id: 'c5', name: '连击增幅', school: 'combo', desc: 'Combo 每层加成 +0.05；暴击率 +5%', effect: { comboStepBonus: 0.05, critRate: 0.05 }, maxStack: 2 },
  // 通用牌
  { id: 'g1', name: '额外刷新', school: 'general', desc: '本局刷新次数 +2', effect: { rerollBonus: 2 }, maxStack: 2 },
  { id: 'g2', name: '小幅提速', school: 'general', desc: '下落速度 +8%', effect: { gravityScale: -0.08 }, maxStack: 3 },
  { id: 'g3', name: '稳健收益', school: 'general', desc: '积分池获取 +15%；暴击率 +5%', effect: { poolGainMul: 0.15, critRate: 0.05 }, maxStack: 3 },
  { id: 'g4', name: '拓宽井道', school: 'general', desc: '场地 +1 列；每局最多 +2 列', effect: { widthBonus: 1 }, maxStack: 2 },
  { id: 'g5', name: '轻量预置', school: 'general', desc: '每关预置堆叠 −1 行', effect: { presetDelta: -1 }, maxStack: 2 },
];

const CARD_MAP = new Map(CARD_POOL.map((c) => [c.id, c]));

/** 流派常驻被动（开局获得，v0.5.1 §2 / 规格 §6） */
export const FLOW_PASSIVE: Record<FlowId, Partial<BuffSet>> = {
  flat: { flatZeroHole: 0.1 },
  multi: { lineMul2: 0.1, lineMul3: 0.2, lineMul4: 0.3 },
  combo: { comboStepBonus: 0.05 },
};

export function getCard(id: string): CardDef | undefined {
  return CARD_MAP.get(id);
}

export function createCardState(): CardState {
  return { owned: [], slots: CARD_SLOTS };
}

/** 聚合卡牌效果为 BuffSet；同类叠加上限受 maxStack 约束；含流派常驻被动 */
export function aggregateBuffs(cards: CardState, flow?: FlowId): BuffSet {
  const out: BuffSet = { ...ZERO_BUFF };
  out.poolGainMul = 1;
  out.comboMul = 1;
  out.gravityScale = 1;
  if (flow) {
    for (const [k, v] of Object.entries(FLOW_PASSIVE[flow]) as [keyof BuffSet, number][]) {
      out[k] += v;
    }
  }
  for (const inst of cards.owned) {
    const def = CARD_MAP.get(inst.id);
    if (!def) continue;
    const n = Math.min(inst.stack, def.maxStack);
    for (const [k, v] of Object.entries(def.effect) as [keyof BuffSet, number][]) {
      if (typeof v === 'number') out[k] += v * n;
    }
  }
  out.poolGainMul = Math.max(1, Math.min(4, out.poolGainMul));
  out.comboMul = Math.max(1, Math.min(4, out.comboMul));
  out.gravityScale = Math.max(0.45, Math.min(1.3, out.gravityScale));
  out.widthBonus = Math.min(2, out.widthBonus);
  out.redLineShift = Math.min(2, out.redLineShift);
  out.critRate = Math.max(0, Math.min(0.6, out.critRate));
  out.critMul = Math.max(0, Math.min(3, out.critMul));
  return out;
}

/**
 * v0.5 三选一：只出当前流派牌 + 通用牌；每次至少 1 张流派牌、至少 1 张通用牌；
 * 第 1 次保底至少 1 张未拥有的当前流派关键牌（v0.5.1 §6.2）。
 */
export function offerCards(
  cards: CardState,
  rng: RngState,
  flow?: FlowId,
  firstPick = false,
): { offer: string[]; rng: RngState } {
  const allowed = CARD_POOL.filter((c) => {
    if (c.school !== 'general' && c.school !== flow) return false;
    const inst = cards.owned.find((o) => o.id === c.id);
    return !inst || inst.stack < c.maxStack;
  });
  const [shuffled, nextRng] = shuffle(allowed, rng);
  const picked: CardDef[] = [];
  if (firstPick && flow) {
    const key = shuffled.find((c) => c.school === flow && KEY_CARD_IDS.has(c.id));
    if (key) picked.push(key);
  }
  if (flow && !picked.some((c) => c.school === flow)) {
    const own = shuffled.find((c) => c.school === flow);
    if (own) picked.push(own);
  }
  const general = shuffled.find((c) => c.school === 'general');
  if (general && !picked.some((c) => c.id === general.id)) picked.push(general);
  for (const c of shuffled) {
    if (picked.length >= OFFER_SIZE) break;
    if (picked.some((p) => p.id === c.id)) continue;
    picked.push(c);
  }
  return { offer: picked.map((c) => c.id), rng: nextRng };
}

export function dominantSchool(cards: CardState): School {
  const count: Partial<Record<School, number>> = {};
  for (const inst of cards.owned) {
    const def = CARD_MAP.get(inst.id);
    if (def) count[def.school] = (count[def.school] ?? 0) + inst.stack;
  }
  let best: School = 'general';
  let max = 0;
  for (const [k, v] of Object.entries(count) as [School, number][]) {
    if (k !== 'general' && v > max) { max = v; best = k; }
  }
  return best;
}

/** 选牌：槽位未满则加入；已满走「替换重铸」。关键牌最多 1 份由 maxStack=1 保证 */
export function applyCard(
  cards: CardState,
  cardId: string,
  replaceIndex?: number,
): { cards: CardState; action: 'added' | 'stacked' | 'replaced' | 'rejected' } {
  const def = CARD_MAP.get(cardId);
  if (!def) return { cards, action: 'rejected' };
  const existing = cards.owned.find((o) => o.id === cardId);
  if (existing && existing.stack >= def.maxStack) return { cards, action: 'rejected' };
  if (existing && existing.stack < def.maxStack) {
    return {
      cards: { ...cards, owned: cards.owned.map((o) => o.id === cardId ? { ...o, stack: o.stack + 1 } : o) },
      action: 'stacked',
    };
  }
  if (cards.owned.length < cards.slots) {
    return { cards: { ...cards, owned: [...cards.owned, { id: cardId, stack: 1 }] }, action: 'added' };
  }
  const idx = Math.max(0, Math.min(cards.owned.length - 1, replaceIndex ?? 0));
  const owned = cards.owned.slice();
  owned[idx] = { id: cardId, stack: 1 };
  return { cards: { ...cards, owned }, action: 'replaced' };
}

export function needsReplace(cards: CardState): boolean {
  return cards.owned.length >= cards.slots;
}

/** 供演算验证线使用：按流派构造卡组 */
export function loadoutForSchool(school: School, size = 4): string[] {
  const [picked] = sample(CARD_POOL.filter((c) => c.school === school).map((c) => c.id), size, {
    seed: 0x51a7 + school.length * 977,
    bag: [],
  } as RngState);
  const [generic] = sample(CARD_POOL.filter((c) => c.school === 'general').map((c) => c.id), size - picked.length, {
    seed: 0x77c3,
    bag: [],
  } as RngState);
  return [...picked, ...generic].slice(0, size);
}
