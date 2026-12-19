/**
 * 可复现随机源（xorshift32）+ 7-bag 洗牌
 * 所有随机源带种子，演算验证线据此复现（G0 §6）。
 * v0.2：颜色抽取改 3 色权重（水/火/冰）。
 */
import { PIECE_TYPES, type PieceType, type RngState, type ColorId } from './types';

export function createRng(seed: number): RngState {
  return { seed: seed >>> 0 || 0x9e3779b9, bag: [] };
}

/** 返回 [0,1) 与推进后的状态；纯函数 */
export function nextRandom(rng: RngState): [number, RngState] {
  let s = rng.seed >>> 0;
  s ^= s << 13;
  s ^= s >>> 17;
  s ^= s << 5;
  s >>>= 0;
  return [s / 0x100000000, { seed: s, bag: rng.bag.slice() }];
}

export function nextInt(rng: RngState, maxExclusive: number): [number, RngState] {
  const [v, next] = nextRandom(rng);
  return [Math.floor(v * maxExclusive), next];
}

/** Fisher-Yates，返回新数组与推进后的状态 */
export function shuffle<T>(arr: T[], rng: RngState): [T[], RngState] {
  const out = arr.slice();
  let state = rng;
  for (let i = out.length - 1; i > 0; i--) {
    const [j, next] = nextInt(state, i + 1);
    state = next;
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return [out, state];
}

/** 7-bag：出包即重洗，禁止纯随机（B-05）。纯函数，返回新 RngState */
export function nextPieceType(rng: RngState): [PieceType, RngState] {
  let bag = rng.bag.slice();
  let state: RngState = { seed: rng.seed, bag };
  if (bag.length === 0) {
    const [shuffled, next] = shuffle(PIECE_TYPES, state);
    bag = shuffled;
    state = { seed: next.seed, bag };
  }
  const type = bag[0];
  return [type, { seed: state.seed, bag: bag.slice(1) }];
}

/** 按 3 色权重抽 1 色（X-15：每关颜色权重变化；v0.2 三色） */
export function nextColorId(
  rng: RngState,
  weights: [number, number, number],
): [ColorId, RngState] {
  const total = weights.reduce((a, b) => a + b, 0);
  const [v, next] = nextRandom(rng);
  let acc = v * total;
  for (let i = 0; i < 3; i++) {
    acc -= weights[i];
    if (acc < 0) return [i as ColorId, next];
  }
  return [2, next];
}

/** v0.3 暴击判定（卡牌驱动，DEC-074）：新随机源，纯函数并推进种子 */
export function rollCrit(rng: RngState, critRate: number): [boolean, RngState] {
  if (critRate <= 0) return [false, rng];
  const [v, next] = nextRandom(rng);
  return [v < Math.min(1, critRate), next];
}

/** 从数组中按种子取 n 个不重复元素 */
export function sample<T>(arr: T[], n: number, rng: RngState): [T[], RngState] {
  const [shuffled, next] = shuffle(arr, rng);
  return [shuffled.slice(0, Math.min(n, arr.length)), next];
}
