/**
 * 应用装配层（v0.6）：内核 → 渲染（1280×720 棋盘舞台）→ DOM HUD → 输入 → 平台
 * 固定步长逻辑（60Hz）+ 渲染插值（C-08）；渲染层与 HUD 均不直接改状态。
 * v0.6 界面优化：移除旧三色技能 / 旧颜色特效 UI 事件；技能按钮 / 帮助 / 设置走 DOM 回调。
 *
 * [recorder-plugin v1.0] 旁路对局记录（不改规则）：
 *   - import 自 ./plugins/recorder；本文件只在 dispatch / 固定步进 / 每帧 observe 三个位置接入采集；
 *   - UI 开关、导出、备注通过 HudCallbacks 转发到 recorder；HUD 不直接读写 IndexedDB；
 *   - 本文件不引入任何网络请求，也不改变 core/** 的输入输出语义；
 *   - 多 agent 查看/改动此接入点时，请同步《记录插件-v1.0-设计与协同说明》。
 */
import './style.css';
import {
  type GameEvent,
  type GameState,
  COLLAPSE_MS,
  createRun,
  drainEvents,
  input as engineInput,
  step as engineStep,
  type GameInput,
} from './core';
import { Renderer, boardCenter, boardToScreen, VIEW_W, VIEW_H } from './render/renderer';
import { FxSystem, lastTicksShakeLevel } from './render/fx';
import { audio } from './render/audio';
import { MusicPlayer, MUSIC_ATTRIBUTION } from './render/music';
import { Hud } from './ui/hud';
import { InputController, type UIAction } from './ui/input';
import type { KeyBindings } from './ui/keybinds';
import {
  getBuildMeta,
  readAudioPrefs,
  readHighScore,
  readKeybindings,
  readStats,
  saveRun,
  writeAudioPrefs,
  writeHighScore,
  writeKeybindings,
  writeStats,
  type AudioPrefs,
  type LocalStats,
} from './platform/bridge';
import {
  ResilientRecordStore,
  RunRecorder,
  readRecorderEnabled,
  writeRecorderEnabled,
  type RecorderStatus,
} from './plugins/recorder';

const FIXED_DT = 1000 / 60;
const MAX_CATCHUP = 5;

const app = document.getElementById('app')!;
const canvas = document.getElementById('game') as HTMLCanvasElement;
const hudRoot = document.getElementById('hud')!;

const fx = new FxSystem();
const renderer = new Renderer(canvas, fx);
const music = new MusicPlayer();
/** v0.7（A-02 / A-03）：音频偏好与键位偏好（本机持久化；默认音乐开、音量 45、音效开） */
let audioPrefs: AudioPrefs = readAudioPrefs();
const kbInit = readKeybindings();
let bindings: KeyBindings = kbInit.bindings;
let keyPageOpen = false;
let lastMusicPhase = '';
audio.setEnabled(audioPrefs.sfxOn);
music.setEnabled(audioPrefs.musicOn);
music.setVolume(audioPrefs.musicVolume);

/** v0.7（UI-02）：总分渐变随关卡主题切换（两色线性渐变，写入 CSS 变量） */
const SCORE_THEME: Record<string, [string, string]> = {
  base: ['#3f5cff', '#d92f78'],
  candy: ['#d92f78', '#ff9a3d'],
  cosmos: ['#6e7dff', '#b970ff'],
  city: ['#14bfae', '#ff5f9e'],
};
function applyScoreTheme(themeId: string): void {
  const pair = SCORE_THEME[themeId] ?? SCORE_THEME.base;
  const st = document.documentElement.style;
  st.setProperty('--score-a', pair[0]);
  st.setProperty('--score-b', pair[1]);
}
applyScoreTheme('base');

let state: GameState = createRun((Math.random() * 0xffffffff) >>> 0, false, readHighScore());
let stats: LocalStats = readStats();
let statsEnabled = false;
let lastTime = performance.now();
let accum = 0;
let lastTheme = 'base';

/** [recorder-plugin] 由下方紧接 HUD 创建之后初始化；回调与 dispatch 通过此变量旁路访问。 */
let recorder: RunRecorder | null = null;

const hud = new Hud(hudRoot, {
  onStart: () => dispatch({ type: 'start' }),
  // v0.75：再来一局使用玩家在流派选择层确认的流派（不能写死 flat）
  onRestart: (flow) => dispatch({ type: 'restart', flow }),
  onResume: () => dispatch({ type: 'resume' }),
  onToMenu: () => dispatch({ type: 'toMenu' }),
  onPick: (cardId, replaceIndex) => dispatch({ type: 'pickCard', cardId, replaceIndex }),
  // v0.75：取消/跳过选牌（不选牌、不替换、不返还刷新）
  onCancelPick: () => dispatch({ type: 'skipCard' }),
  onReroll: () => dispatch({ type: 'reroll' }),
  onUltimate: () => dispatch({ type: 'ultimate' }),
  onToggleAudio: (v) => {
    audioPrefs = { ...audioPrefs, sfxOn: v };
    audio.setEnabled(v);
    writeAudioPrefs(audioPrefs);
  },
  onToggleMusic: (v) => {
    audioPrefs = { ...audioPrefs, musicOn: v };
    music.setEnabled(v);
    writeAudioPrefs(audioPrefs);
  },
  onMusicVolume: (v, commit) => {
    audioPrefs = { ...audioPrefs, musicVolume: Math.max(0, Math.min(100, Math.round(v))) };
    music.setVolume(audioPrefs.musicVolume);
    if (commit) writeAudioPrefs(audioPrefs);
  },
  onBindingsChange: (next) => {
    bindings = next;
    writeKeybindings(next);
    hud.setBindings(next);
  },
  onKeyPageChange: (open) => {
    keyPageOpen = open;
    if (open) inputCtl.setEnabled(false);
    else inputCtl.setEnabled(true);
  },
  onCaptureChange: (active) => {
    if (active) inputCtl.setEnabled(false);
    else if (!keyPageOpen) inputCtl.setEnabled(true);
  },
  onToggleStats: (v) => { statsEnabled = v; },
  onPause: () => dispatch({ type: 'pause' }),
  onChooseFlow: (flow) => dispatch({ type: 'chooseFlow', flow }),
  onUseSkill: (skill) => dispatch({ type: 'useSkill', skill }),
  onToggleTuck: () => dispatch({ type: 'toggleTuck' }),
  // ---- [recorder-plugin] HUD 记录开关 / 导出 / 备注回调 ----
  onToggleRecording: (on) => toggleRecording(on),
  onExportLatestJson: () => exportRecord('latest', 'json'),
  onExportLatestMarkdown: () => exportRecord('latest', 'markdown'),
  onExportAllJson: () => exportRecord('all', 'json'),
  onExportAllMarkdown: () => exportRecord('all', 'markdown'),
  onRecordNote: (text) => { recorder?.setLatestNote(text, state.runId); },
  onClearRecords: () => {
    void recorder?.clearAllRecords().then((ok) => {
      if (ok) hud.toast('本机记录已清空');
      hud.setRecorderStatus(recorder!.getStatus());
    });
  },
});

/**
 * [recorder-plugin] 初始化旁路记录器。
 * store 的 IndexedDB/localStorage 降级在插件内部完成；本文件只负责把 app 生命周期与 UI 接上。
 */
{
  const store = new ResilientRecordStore();
  const initialEnabled = readRecorderEnabled();
  recorder = new RunRecorder({
    store,
    initialEnabled,
    onStatus: (s: RecorderStatus) => hud.setRecorderStatus(s),
    onError: (e) => hud.toast(e.message),
  });
  hud.setRecorderStatus(recorder.getStatus());
  void recorder.init();
}

/** [recorder-plugin] UI 开关：偏好由 app 层写入，运行态由 Recorder 自身管理（中途开启=partial）。 */
function toggleRecording(on: boolean): void {
  if (!recorder) return;
  writeRecorderEnabled(on);
  recorder.setEnabled(on, state);
  hud.setRecorderStatus(recorder.getStatus());
}

/** [recorder-plugin] 导出入口统一处理成功/失败反馈；真正的文件生成在插件 export.ts。 */
function exportRecord(scope: 'latest' | 'all', format: 'json' | 'markdown'): void {
  if (!recorder) return;
  const task = scope === 'latest'
    ? (format === 'json' ? recorder.exportLatestJson() : recorder.exportLatestMarkdown())
    : (format === 'json' ? recorder.exportAllJson() : recorder.exportAllMarkdown());
  void task.then((ok) => {
    if (ok) hud.toast(scope === 'latest' ? '本局记录已导出' : '全部记录已导出');
  });
}

hud.setAudioState(audioPrefs);
hud.setBindings(bindings);
hud.setMusicAttribution({ text: MUSIC_ATTRIBUTION.text, licenseUrl: MUSIC_ATTRIBUTION.licenseUrl });
if (kbInit.recovered && kbInit.error) {
  window.setTimeout(() => hud.toast(kbInit.error!), 600);
}

const inputCtl = new InputController({
  dispatch: (a: UIAction) => handleUIAction(a),
  unlockAudio: () => audio.unlock(),
  getBindings: () => bindings,
});
void inputCtl;

/** UI 扩展动作 → 引擎动作（选牌索引走 HUD 以带上替换槽位） */
function handleUIAction(a: UIAction): void {
  // v0.7（UI-04）：键位设置页打开时，暂停/确认类按键不改变对局状态（Esc 由 HUD 先行处理）
  if (keyPageOpen && (a.type === 'togglePause' || a.type === 'confirm')) return;
  switch (a.type) {
    case 'togglePause':
      dispatch({ type: state.phase === 'paused' ? 'resume' : 'pause' });
      break;
    case 'demo':
      // 演示关入口不在 v0.6 界面中
      break;
    case 'confirm':
      if (state.phase === 'menu') dispatch({ type: 'start' });
      // v0.75：结算页 Enter 不再静默重启 —— 先打开流派选择层；层内 Enter 只确认当前看到的选择
      else if (state.phase === 'gameOver') {
        if (hud.isRestartFlowOpen()) hud.confirmRestartFlow();
        else hud.openRestartFlow();
      }
      else if (state.phase === 'paused') {
        // v0.75：倍率详情页打开时 Enter 只关闭回到暂停页，不直接恢复游戏
        if (hud.isMulDetailOpen()) hud.closeMulDetail();
        else dispatch({ type: 'resume' });
      }
      else if (state.phase === 'cardPick') hud.pickByIndex(0);
      // 达标后 Enter = 速通终结（未达标 / 非 playing 时引擎守卫忽略）
      else if (state.phase === 'playing' && state.qualified) dispatch({ type: 'ultimate' });
      break;
    case 'pickIndex':
      if (state.phase === 'cardPick') hud.pickByIndex(a.index);
      break;
    default:
      dispatch(a as GameInput);
  }
}

/** 唯一状态写入口 */
function dispatch(a: GameInput): void {
  audio.unlock();
  const before = state; // [recorder-plugin] 仅作旁路读取，不参与引擎计算
  state = engineInput(state, a);
  if (a.type === 'restart' || a.type === 'toMenu') {
    fx.clear();
    renderer.clearRain();
    renderer.resetTransient();
    fx.setLastTicksShake(0);
    const theme = a.type === 'restart' ? state.levelConfig.theme : 'base';
    renderer.setTheme(theme, false);
    applyScoreTheme(theme);
    lastTheme = theme;
  }
  const events = drainEvents(state);
  // [recorder-plugin] 输入与对应事件必须在同一处交给记录器，避免与帧事件重复/丢失。
  recorder?.onInput(a, before, state, events);
  consumeEvents(events);
  syncMusicIfChanged();
  syncUi();
}

/** v0.7（A-02）：音乐只在开局后播放；结算 / 回主菜单 / 放弃时淡出停止；转场 / 选牌 / 暂停不重启 */
function syncMusicIfChanged(): void {
  if (state.phase === lastMusicPhase) return;
  lastMusicPhase = state.phase;
  if (state.phase === 'menu' || state.phase === 'gameOver') music.stop();
  else music.start();
}

const fmtText = (n: number): string => Math.round(n).toLocaleString('en-US');

/** 事件消费：仅保留 v0.6 仍存在的视听反馈（旧三色 / 颜色特效 / 演示关分支已删除） */
function consumeEvents(events: GameEvent[]): void {
  const width = state.board.width;
  const center = boardCenter(width);
  const project = (x: number, y: number) => boardToScreen(x, y, width);
  for (const e of events) {
    switch (e.type) {
      case 'sfx':
        audio.play(e.id, e.intensity ?? 1);
        break;
      case 'shake':
        fx.shake(e.power);
        break;
      case 'clear':
        fx.burstAtCells(e.chain > 1 ? 'chain' : 'clear', e.cells, project);
        // v0.7（V-04）：每行消除的横向白闪（落块 / 技能 / 连锁消行同路径）
        renderer.addFlashRows(e.rows);
        if (e.gain > 0) fx.floatText('score', center.x, center.y - 30, `+${fmtText(e.gain)}`, e.fromEffect ? '#b7f0ff' : '#ffd25e');
        if (e.chain > 1) fx.floatText('chain', center.x, center.y - 70, `${e.chain} 连锁!`, '#ff8f6b');
        break;
      case 'lock':
        // v0.75（落块反馈加重）：每次成功落块的上方粒子 + 落块高亮脉冲（顶出 / 暂停 / 转场 / 结算不触发）
        if (state.phase === 'playing' || state.phase === 'clearing') {
          fx.lockBurst(e.cells, project, renderer.accent);
          fx.lockHighlight(e.cells, project);
        }
        break;
      case 'skillUsed':
        // v0.7（V-06）：技能成功使用时对应图标闪一次
        hud.flashSkill(e.skill);
        break;
      case 'skillDenied':
        // v0.7（V-06）：拒绝时不使用成功闪烁，只给轻微红色抖动提示
        hud.denySkill(e.skill);
        break;
      case 'settle':
        // F-05：消行后的补位下坠补间
        renderer.setTween(e.before, COLLAPSE_MS);
        break;
      case 'multiplier':
        // 高倍率音效反馈（倍率数值由左栏 DOM 常驻显示）
        if (e.total >= 2) audio.play('multiplierUp');
        break;
      case 'crit':
        fx.burst('crit', center.x, center.y - 30, null, 8);
        fx.floatText('chain', center.x, center.y - 130, `暴击 ×${e.mul.toFixed(2)}!`, '#ffd25e');
        audio.play('crit');
        break;
      case 'qualified':
        // 达标：目标卡变绿 + 终结位点亮由 DOM HUD 表达，这里加一次舞台短促冲击 + 短促冲击音（v0.7 V-01 / A-04）
        fx.burst('goalBurst', center.x, center.y - 150, null, 8);
        fx.impact(250, 4.5);
        audio.play('finaleImpact');
        break;
      case 'lastTick':
        // v0.75：常规最后 3 秒 3 / 2 / 1 各响一次，音高逐级增强（n=3 → 强度1 … n=1 → 强度3）
        audio.play('finalTick', 4 - e.n);
        break;
      case 'ultimateUsed':
        fx.burst('goalBurst', center.x, center.y - 40, null, 8);
        fx.floatText('goal', center.x, center.y - 90, `速通终结 +${fmtText(e.gain)}`, '#6ee7a8');
        break;
      case 'timeUp':
        if (!e.qualified) fx.floatText('combo', center.x, center.y - 90, '时间到 · 未达标', '#ff6b6b');
        else fx.floatText('combo', center.x, center.y - 90, '时间到 · 达标通关', '#6ee7a8');
        break;
      case 'newHighScore':
        fx.burst('goalBurst', center.x, center.y - 90, null, 12);
        fx.floatText('goal', center.x, center.y - 170, '★ 新纪录!', '#ffd25e');
        break;
      case 'toast':
        hud.toast(e.text);
        break;
      case 'themeShift':
        if (e.to !== lastTheme) {
          renderer.setTheme(e.to, true);
          applyScoreTheme(e.to);
          lastTheme = e.to;
        }
        break;
      case 'rain':
        renderer.setRain(e.cells);
        break;
      case 'levelClear':
        fx.burst('card', center.x, center.y, null, 12);
        audio.play('goalBurst');
        break;
      case 'gameOver':
      case 'runClear': {
        if (statsEnabled) {
          stats.runs += 1;
          if (e.result.cause === 'cleared') stats.clears += 1; else stats.topOuts += 1;
          stats.bestScore = Math.max(stats.bestScore, e.result.score);
          stats.totalLines += e.result.totalLines;
          writeStats(stats);
        }
        // 本机最高分落盘（仅本机、不上传、不继承构筑）
        writeHighScore(state.highScore);
        void saveRun(state); // 本机存档，无网络
        break;
      }
      default:
        break;
    }
  }
}

function syncUi(): void {
  // [recorder-plugin] 轻量观察 phase/levelIndex，补抓关卡起点与时间到/顶出的 gameOver；
  // observe 内部不序列化盘面，逐帧调用不会影响 60 FPS。
  recorder?.observe(state);
  hud.countdown(state.phase === 'countdown' ? state.countdownMs : 0);
  hud.sync(state);
}

/** 固定步长主循环（C-08） */
function frame(now: number): void {
  const dt = Math.min(100, now - lastTime);
  lastTime = now;
  accum += dt;
  let steps = 0;
  while (accum >= FIXED_DT && steps < MAX_CATCHUP) {
    state = engineStep(state, FIXED_DT);
    const events = drainEvents(state);
    // [recorder-plugin] 帧步进事件在 UI 消费之前旁路采集；不改变 consumeEvents 行为。
    recorder?.onEvents(events, state);
    consumeEvents(events);
    accum -= FIXED_DT;
    steps++;
  }
  if (steps === MAX_CATCHUP) accum = 0; // 防止螺旋
  // v0.79：中央棋盘抖动提前到剩余 10 秒（>10s 为 0；10s–3s 轻档 level 1；≤3s 强档 level 2）；
  // 仅 playing 生效，暂停 / 转场 / 结算 / 失败时立即归 0（HUD 为 DOM 不随抖动）
  fx.setLastTicksShake(lastTicksShakeLevel(state.phase === 'playing', state.levelTimeLeftMs));
  syncMusicIfChanged();
  syncUi();
  renderer.render(state, dt);
  hud.setDebugFps({
    fps: renderer.fps.fps,
    p95FrameMs: renderer.fps.p95FrameMs,
    jsMs: renderer.fps.jsMs,
    particles: renderer.fps.particles,
  });
  if (statsEnabled && state.phase === 'playing') {
    // 采样帧时间（本地，不上报）
    if (stats.frameSamples.length >= 600) stats.frameSamples.shift();
    stats.frameSamples.push(renderer.fps.p95FrameMs);
  }
  requestAnimationFrame(frame);
}

// 初始主题：白色基础画布；主题图层随 themeShift 渐显（S-08）
renderer.setTheme('base', false);
lastTheme = 'base';
void getBuildMeta().then((m) => {
  hud.setMeta({ platform: m.platform, version: m.version, target: m.target });
  recorder?.setBuildMeta({ platform: m.platform, version: m.version, target: m.target });
});

// 布局：整幅 1280×720 等比缩放（不出现滚动条，C-01）
function fitLayout(): void {
  const scale = Math.min(1, (window.innerWidth - 12) / VIEW_W, (window.innerHeight - 12) / VIEW_H);
  app.style.transform = `scale(${Math.max(0.4, scale)})`;
}
window.addEventListener('resize', fitLayout);
fitLayout();

hud.sync(state);
syncUi();
requestAnimationFrame(frame);

// 自动化冒烟自测钩子：仅当 URL 带 ?debug 时暴露状态与 dispatch，正常试玩不注册。
if (new URLSearchParams(window.location.search).has('debug')) {
  (window as unknown as { __geo?: unknown }).__geo = {
    getState: () => state,
    dispatch: (a: GameInput) => dispatch(a),
    /** [recorder-plugin] 仅调试钩子：自动化冒烟可确认记录开关/保存状态，不暴露记录内容。 */
    getRecorderStatus: () => recorder?.getStatus() ?? null,
    /** v0.7 调试钩子：音乐播放状态 / 音频偏好 / 键位（自动化冒烟用，不参与游戏逻辑） */
    getMusicState: () => music.debugState,
    getAudioState: () => audio.debugState,
    getAudioPrefs: () => ({ ...audioPrefs }),
    getBindings: () => bindings,
    /** v0.79 调试钩子：中央棋盘抖动档位 / 实时偏移（自动化冒烟用，不参与游戏逻辑） */
    getShakeState: () => fx.shakeState,
  };
}
