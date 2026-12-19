/**
 * 端到端状态机冒烟（v0.4 限时达标结构）：不依赖 DOM / rAF，纯引擎层跑状态变迁。
 * 覆盖 5 条结束路径：
 *   A 时间到达标 → 下一关（连关至第 6 关通关）
 *   B 达标后留场凹分 → 时间到仍通关（不清场、不强制结束）
 *   C 达标后提前离场 → 时间奖励分 → 转场 / 选牌 / 下一关复位
 *   D 时间到未达标 → 失败 timeUpUnqualified
 *   E 达标后顶出 → 永远失败 topout
 * 同时校验转场、选牌、方块雨、三色释放、倍率、逐关记录与最高分。
 * 运行：npx tsx tests/smoke-run.ts
 */
import {
  createRun,
  input,
  step,
  drainEvents,
  bestPlacement,
  makeCell,
  timeBonus,
  ultimateGain,
  LEVEL_TIME_LIMIT_MS,
  TIME_BONUS_PER_SEC,
  type GameState,
} from '../src/core/index';

const DT = 1000 / 60;
const errors: string[] = [];
const lines: string[] = [];
let eventCounts: Record<string, number> = {};

function countEvents(s: GameState): void {
  for (const e of drainEvents(s)) {
    eventCounts[e.type] = (eventCounts[e.type] ?? 0) + 1;
  }
}
function check(cond: boolean, msg: string): void {
  if (!cond) errors.push(msg);
}
function playFrames(s: GameState, frames: number): GameState {
  for (let i = 0; i < frames; i++) {
    s = step(s, DT);
    countEvents(s);
  }
  return s;
}
/** 消行/效果演出期间 clock 不走表：步进到回到 playing（或进入其它阶段） */
function settleToPlaying(s: GameState, maxFrames = 1200): GameState {
  let f = 0;
  while (s.phase === 'clearing' && f++ < maxFrames) {
    s = step(s, DT);
    countEvents(s);
  }
  return s;
}
/** 启发式硬降一步 */
function dropOnce(s: GameState): GameState {
  if (s.phase !== 'playing' || !s.activePiece) return s;
  const best = bestPlacement(s);
  if (best) s.activePiece = { ...s.activePiece, rotation: best.rotation, x: best.x };
  s = input(s, { type: 'harddrop' });
  countEvents(s);
  return s;
}
/** 开局：菜单 → 倒计时 3s → playing */
function startRun(seed: number): GameState {
  let s = createRun(seed);
  s = input(s, { type: 'start' });
  countEvents(s);
  // 逐帧推进到 playing 的第一帧（倒计时不走表）
  let f = 0;
  while (s.phase === 'countdown' && f++ < 400) {
    s = step(s, DT);
    countEvents(s);
  }
  return s;
}
/** 真实游玩直到达标（heuristic 硬降 + 自动 J/K/L 释放），上限帧数防卡死 */
function playUntilQualified(s: GameState, maxFrames = 4000): GameState {
  let lastPhase = s.phase;
  let pickGuard = 0;
  for (let f = 0; f < maxFrames && !s.qualified; f++) {
    if (s.phase === 'cardPick' || s.phase === 'gameOver' || s.phase === 'transitioning') break;
    if (s.phase === 'playing') {
      // v0.5：有技能点时轮换使用三技能（演算/冒烟侧策略）
      if (s.skills.points >= 1 && f % 7 === 0) {
        const sk = (['tofu', 'long', 'undo'] as const)[Math.floor(f / 7) % 3];
        s = input(s, { type: 'useSkill', skill: sk });
        countEvents(s);
        continue;
      }
      if (f % 2 === 0) {
        s = dropOnce(s);
        continue;
      }
    }
    s = step(s, DT);
    countEvents(s);
    lastPhase = s.phase;
    void lastPhase;
    void pickGuard;
  }
  return s;
}
/** 转场中：自动选牌 → 倒计时 → playing */
function resolveTransitionToNextLevel(s: GameState): GameState {
  let guard = 0;
  while (s.phase === 'transitioning' && guard++ < 500) {
    s = step(s, 50);
    countEvents(s);
  }
  check(s.phase === 'cardPick', `转场后应进入 cardPick，实际 ${s.phase}`);
  if (s.phase !== 'cardPick') return s;
  const id = s.offer[0];
  check(!!id, 'cardPick 未给出可选卡牌');
  if (id) {
    s = input(s, { type: 'pickCard', cardId: id, replaceIndex: 0 });
    countEvents(s);
  }
  guard = 0;
  while (s.phase === 'countdown' && guard++ < 200) {
    s = step(s, 50);
    countEvents(s);
  }
  return s;
}

// ─────────────────────────── 路径 A + B：时间到达标连关 6 层 ───────────────────────────
let a = startRun(20261215);
check(a.phase === 'playing', `A: 倒计时后未进入 playing（${a.phase}）`);
check(a.levelTimeLeftMs === LEVEL_TIME_LIMIT_MS, 'A: 新局未满格起表');
const phasesA: string[] = [a.phase];
let aPiecesAfterQualified = 0;
for (let lv = 1; lv <= 6; lv++) {
  check(a.levelTimeLeftMs === LEVEL_TIME_LIMIT_MS, `A: 第 ${lv} 关未满格起表（${a.levelTimeLeftMs}）`);
  a = playFrames(a, 30);
  check(a.levelTimeLeftMs < LEVEL_TIME_LIMIT_MS, `A: 第 ${lv} 关 playing 未走表`);
  a = playUntilQualified(a, 6000);
  a = settleToPlaying(a);
  check(a.qualified && a.exitOpen, `A: 第 ${lv} 关在 150s 内未达标（score=${Math.floor(a.score)} threshold=${a.pool.threshold}）`);
  check(a.phase === 'playing', `A: 第 ${lv} 关达标后不应自动转场（${a.phase}）`);
  // 路径 B（第 1 关）：达标后留场凹分，继续打若干块，分数上涨、不转场不失败
  if (lv === 1) {
    const before = a.score;
    for (let k = 0; k < 60 && a.phase === 'playing' && a.levelTimeLeftMs > 4000; k++) {
      a = dropOnce(a);
      a = settleToPlaying(a);
      a = playFrames(a, 3);
      aPiecesAfterQualified++;
    }
    check(a.phase === 'playing', 'B: 达标留场期间被强制结束');
    check(a.score >= before, 'B: 留场凹分后分数不应下降');
    lines.push(`B 留场凹分：额外落块 ${aPiecesAfterQualified}，分数 ${Math.floor(before)} → ${Math.floor(a.score)}，仍 playing=${a.phase === 'playing'}`);
  }
  // 让本关时间走完
  a.levelTimeLeftMs = 400;
  a = playFrames(a, 40);
  countEvents(a);
  phasesA.push(a.phase);
  if (lv < 6) {
    check(a.phase === 'transitioning', `A: 第 ${lv} 关时间到达标后未进入转场（${a.phase}）`);
    a = resolveTransitionToNextLevel(a);
    check(a.levelIndex === lv + 1, `A: 第 ${lv + 1} 关 levelIndex 应为 ${lv + 1}，实际 ${a.levelIndex}`);
    check(a.phase === 'playing', `A: 第 ${lv + 1} 关未回到 playing（${a.phase}）`);
  }
}
check(a.phase === 'gameOver', `A: 第 6 关时间到达标后未结算（${a.phase}）`);
check(a.result?.cause === 'cleared', `A: 通关 cause 应为 cleared，实际 ${a.result?.cause}`);
check(a.result?.rating === 'S' || a.result?.rating === 'A' || a.result?.rating === 'B' || a.result?.rating === 'C', `A: 通关应有评级，实际 ${a.result?.rating}`);
check(a.result?.levelsCleared === 6, `A: levelsCleared 应为 6，实际 ${a.result?.levelsCleared}`);
check(a.levelHistory.length === 6, `A: 逐关记录应为 6 条，实际 ${a.levelHistory.length}`);
check(a.levelHistory.every((r) => r.qualified && r.endedBy === 'timeUp'), 'A: 逐关记录应全部 qualified 且 endedBy=timeUp');
lines.push(`A 时间到达标：6 关通关 cause=${a.result?.cause} rating=${a.result?.rating} score=${Math.floor(a.score)} 事件=${JSON.stringify(eventCounts)}`);

// ─────────────────────────── 路径 C：达标后提前离场 ───────────────────────────
let c = startRun(20261216);
c = playUntilQualified(c, 6000);
c = settleToPlaying(c);
check(c.qualified, 'C: 未达标，无法测离场');
const leftBeforeExit = c.levelTimeLeftMs;
c.levelTimeLeftMs = 88_450;
let cellsBeforeExit = 0;
for (const row of c.board.cells) for (const v of row) if (v !== 0) cellsBeforeExit++;
const expectBonus = ultimateGain(cellsBeforeExit, 88_450);
const scoreBeforeExit = c.score;
c = input(c, { type: 'leaveLevel' });
countEvents(c);
check(c.phase === 'transitioning', `C: 离场后应转场，实际 ${c.phase}`);
check(c.endedBy === 'ultimate', `C: endedBy 应为 ultimate，实际 ${c.endedBy}`);
check(c.rewardBonus === expectBonus, `C: 奖励分应为 ${expectBonus}，实际 ${c.rewardBonus}`);
check(c.score === scoreBeforeExit + expectBonus, 'C: 奖励分未计入总分');
check(c.levelHistory.length === 1 && c.levelHistory[0].endedBy === 'ultimate', 'C: 离场未写逐关记录');
c = resolveTransitionToNextLevel(c);
check(c.phase === 'playing' && c.levelIndex === 2, `C: 离场后未进入第 2 关（${c.phase}/${c.levelIndex}）`);
check(c.levelTimeLeftMs === LEVEL_TIME_LIMIT_MS && c.levelTimeLimitMs === LEVEL_TIME_LIMIT_MS, 'C: 下一关未满格起表');
check(!c.qualified && !c.exitOpen && c.endedBy === undefined, 'C: 下一关达标 / 出口 / 结束状态未复位');
check(c.levelStartScore === c.score, 'C: levelStartScore 未接续');
lines.push(`C 提前离场：剩余 ${leftBeforeExit}ms→注入 88450ms 得奖励分 ${expectBonus}，总分 ${Math.floor(scoreBeforeExit)}→${Math.floor(c.score)}，第 2 关初始化 OK`);

// ─────────────────────────── 路径 D：时间到未达标失败 ───────────────────────────
let d = startRun(20261217);
d.levelTimeLeftMs = 300;
d = playFrames(d, 40);
check(d.phase === 'gameOver', `D: 时间到未达标未失败（${d.phase}）`);
check(d.result?.cause === 'timeUpUnqualified', `D: cause 应为 timeUpUnqualified，实际 ${d.result?.cause}`);
check(d.result?.endedBy === 'timeUp', `D: endedBy 应为 timeUp，实际 ${d.result?.endedBy}`);
check(d.result?.rating === '—', `D: 未通关评级应为 —，实际 ${d.result?.rating}`);
check(d.levelHistory.length === 1 && d.levelHistory[0].endedBy === 'timeUp' && !d.levelHistory[0].qualified, 'D: 未达标未写逐关记录');
lines.push(`D 时间到未达标：cause=${d.result?.cause} rating=${d.result?.rating} score=${Math.floor(d.score)}`);

// ─────────────────────────── 路径 E：达标后顶出仍失败 ───────────────────────────
let e = startRun(20261218);
e = playUntilQualified(e, 6000);
e = settleToPlaying(e);
check(e.qualified, 'E: 未达标，无法测顶出');
e.board.cells[0][4] = makeCell(0, 0); // 越红线
e = dropOnce(e);
check(e.phase === 'gameOver', `E: 达标后顶出未失败（${e.phase}）`);
check(e.result?.cause === 'topout', `E: cause 应为 topout，实际 ${e.result?.cause}`);
check(e.result?.endedBy === undefined, `E: 顶出时 endedBy 应缺省（由 cause=topout 表达），实际 ${e.result?.endedBy}`);
check(e.levelHistory.length === 1 && e.levelHistory[0].endedBy === 'topout', 'E: 顶出未写逐关记录');
lines.push(`E 达标后顶出：cause=${e.result?.cause} qualified=${e.qualified} levelHistory=${e.levelHistory.length}`);

// ─────────────────────────── 全局事件与冒烟断言 ───────────────────────────
for (const t of ['levelClear', 'rain', 'themeShift', 'preset', 'clear', 'multiplier', 'skillPointGained', 'skillUsed', 'ultimateUsed', 'qualified', 'exitOpened', 'levelLeaved', 'timeBonus', 'timeUp']) {
  check((eventCounts[t] ?? 0) > 0, `事件统计缺失：${t}（实际 ${eventCounts[t] ?? 0}）`);
}
check((eventCounts['skillUsed'] ?? 0) > 0, '未产生技能使用事件');
lines.push(`事件统计=${JSON.stringify(eventCounts)}`);

console.log(lines.join('\n'));
if (errors.length) {
  console.log('\n❌ v0.5 冒烟失败：\n' + errors.map((x) => '  - ' + x).join('\n'));
  process.exit(1);
} else {
  console.log('\n✅ v0.5 五路径状态机冒烟通过：时间到达标通关 / 留场凹分尾盘 / 速通终结 / 时间到未达标失败 / 达标后顶出失败 / 技能与回退路径');
}
