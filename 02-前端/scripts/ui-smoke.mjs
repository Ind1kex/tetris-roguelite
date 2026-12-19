/**
 * v0.79 浏览器端到端冒烟（无头 Chrome/Edge + CDP，零第三方依赖；v0.75 基线 + v0.79：crit 音频、
 *   达标彩框（非最后3秒限定）+ 红色内晕（双框共存）、10s 抖动、豆腐生成→重力下坠→落稳门控）
 * 目标：加载 05-集成与发布/方块肉鸽-v0.79-离线试玩.html（file:// + ?debug 自测钩子），按
 *       《界面优化-v0.6-更新信息》§10 验收标准验证：
 *  - 主菜单整页（三流派卡 + 选中态 + 3 条规则 + 帮助入口 + 页脚），默认不显示构建元信息/版本；
 *  - 顶栏仅品牌+流派徽章 / 计时器 / ? / ⏸；左右栏 286×626 @ 1280×720；NEXT/HOLD 在窄栏（Canvas）；
 *  - 左栏目标大数字/进度/状态行、总分、倍率+活跃因子、卡牌 2×2 + 气泡说明；
 *  - 右栏 6 段技能槽/技能点/3 技能按钮（可点击、禁用原因可见、J/K/L 同步）/固定终结位/流派被动；
 *  - 达标（目标卡变绿、终结位点亮、无中心弹窗）、尾盘金色 chip、点击终结 → 选牌 → 第 2 关；
 *  - 选牌页标签（关键/支撑/通用）、刷新、键盘选牌、槽满替换（鼠标选槽 + 点牌）；
 *  - 结算页层级、暂停（3s 倒计时恢复、设置音效/统计/助嵌/对局记录、帮助、放弃二次确认 → 主菜单）；
 *  - 统计开启后 debug 小叠层；1100×680 与 1280×720 / 1600×900 窗口无滚动条、无重叠裁切；
 *  - 全程旧文案（三色/水·火·冰/涌流/出口开启/提前离场/时间奖励…）不出现；零 JS 异常。
 *
 * 运行：cd 02-前端 && node scripts/ui-smoke.mjs [--headed]
 * 截图输出：05-集成与发布/smoke-v0.79/*.png
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const frontEnd = resolve(here, '..');
const htmlPath = resolve(frontEnd, '../05-集成与发布/方块肉鸽-v0.79-离线试玩.html');
const shotDir = resolve(frontEnd, '../05-集成与发布/smoke-v0.79');
const HEADED = process.argv.includes('--headed');

function findBrowser() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for (const c of cands) if (existsSync(c)) return c;
  throw new Error('未找到 Chrome / Edge，可用 CHROME_PATH 指定');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
const checks = [];
function ok(cond, msg) {
  checks.push(`${cond ? '✅' : '❌'} ${msg}`);
  if (!cond) errors.push(msg);
}

if (!existsSync(htmlPath)) {
  console.error(`[ui-smoke] 未找到离线试玩 HTML：${htmlPath}（先 npm run build && npm run standalone）`);
  process.exit(1);
}
mkdirSync(shotDir, { recursive: true });

const port = 9700 + Math.floor(Math.random() * 200);
const profile = mkdtempSync(resolve(tmpdir(), 'geo-ui-smoke-v079-'));
const url = `${pathToFileURL(htmlPath).href}?debug=1`;
const browser = spawn(
  findBrowser(),
  [
    '--headless=new',
    '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required', '--allow-file-access-from-files',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1400,960', url,
  ],
  { stdio: 'ignore' },
);
void HEADED;

async function targetWs() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* 尚未就绪 */ }
    await sleep(250);
  }
  throw new Error('CDP 调试端口未就绪');
}

let ws;
let seq = 0;
const pending = new Map();
function send(method, params = {}) {
  return new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`evaluate 异常：${r.exceptionDetails.text} ${JSON.stringify(r.exceptionDetails.exception?.description ?? '')}`);
  return r.result?.value;
}
async function waitFor(expr, timeoutMs, desc) {
  const t0 = Date.now();
  for (;;) {
    let v = false;
    try { v = await evaluate(expr); } catch { v = false; }
    if (v) return true;
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时（${timeoutMs}ms）：${desc}`);
    await sleep(80);
  }
}
async function shot(name) {
  const r = await evaluate(`(() => { const r = document.getElementById('app').getBoundingClientRect(); return { x: Math.max(0, r.left), y: Math.max(0, r.top), w: r.width, h: r.height }; })()`);
  const res = await send('Page.captureScreenshot', { format: 'png', clip: { x: r.x, y: r.y, width: r.w, height: r.h, scale: 1 } });
  const p = resolve(shotDir, `${name}.png`);
  writeFileSync(p, Buffer.from(res.data, 'base64'));
  return p;
}
async function click(sel) {
  const done = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  if (!done) throw new Error(`点击失败：找不到 ${sel}`);
  await sleep(100);
}
async function clickNot(sel) {
  const done = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  if (!done) throw new Error(`点击失败：找不到 ${sel}`);
  await sleep(70);
}
async function key(code, keyChar, vk, holdMs = 40) {
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code, key: keyChar, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await sleep(holdMs);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', code, key: keyChar, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await sleep(100);
}
async function setViewport(width, height) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(240);
}

const S = 'window.__geo && window.__geo.getState()';
const phaseIs = (p) => `(() => { const s = ${S}; return !!s && s.phase === ${JSON.stringify(p)}; })()`;

const OLD_TERMS = ['三色', '水·火·冰', '涌流', '熔爆', '结晶', '三色技能', '增益槽', '常驻增益', 'BUFFS', '出口开启', '提前离场', '时间奖励', 'M 演示', '留场凹分', '闯关失败'];
function noOld(text, label) {
  const hit = OLD_TERMS.filter((t) => text.includes(t));
  ok(hit.length === 0, `${label} 无旧文案（命中：${hit.length ? hit.join('/') : '无'}）`);
}

const overlap = (a, b) => !!(a && b && a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5);
const inside = (a, b, tol = 1.5) => !!(a && b && a.l >= b.l - tol && a.t >= b.t - tol && a.r <= b.r + tol && a.b <= b.b + tol);

async function geom() {
  return evaluate(`(() => {
    const rc = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
    const q = (sel) => rc(document.querySelector(sel));
    const de = document.documentElement;
    const layer = q('#hud-layer');
    const stage = q('#app');
    const scale = layer && layer.w ? layer.w / 1280 : 1;
    const pos = (r) => r ? { l: (r.l - stage.l) / scale, t: (r.t - stage.t) / scale, r: (r.r - stage.l) / scale, b: (r.b - stage.t) / scale, w: r.w / scale, h: r.h / scale } : null;
    const raw = {
      stage: q('#app'), brand: q('.brand'), clock: q('.clock'), actions: q('.top-actions'),
      panelL: q('.panel-left'), panelR: q('.panel-right'),
      leftCard: q('.left-card'), rightCard: q('.right-card'),
      levelLine: q('.level-line'), goalBlock: q('.goal-block'), totalLine: q('.total-line'),
      leftTop: q('.left-top'), mulEntry: q('.mul-entry'),
      cardsBlock: q('.cards-block'), cardGrid: q('.card-grid'), hintL: q('.left-card .panel-hint'),
      gaugeRow: q('.gauge-row'), pointsRow: q('.points-row'), skillRow: q('.skill-btns'), ult: q('.ult-slot'),
      flowPassive: q('.flow-passive'), hintR: q('.right-card .panel-hint'),
      menuInner: q('.menu-inner'), flowCards: q('.flow-cards'), menuRules: q('.menu-rules'), menuActions: q('.menu-actions'), menuFoot: q('.menu-foot'),
      helpPage: q('.help-page'),
    };
    const out = { vw: innerWidth, vh: innerHeight, sw: de.scrollWidth, sh: de.scrollHeight, cw: de.clientWidth, ch: de.clientHeight, scale, raw, norm: {} };
    for (const k of Object.keys(raw)) out.norm[k] = pos(raw[k]);
    out.norm.skillBtns = Array.from(document.querySelectorAll('.skill-btn')).map((e) => pos(rc(e)));
    out.norm.slots = Array.from(document.querySelectorAll('.card-slot')).map((e) => pos(rc(e)));
    return out;
  })()`);
}
function fitChecks(g, label) {
  ok(g.sw <= g.vw && g.sh <= g.vh, `${label} 无滚动条（scroll ${g.sw}×${g.sh} ≤ 视口 ${g.vw}×${g.vh}）`);
  const st = g.raw.stage;
  ok(st && st.l >= -1 && st.t >= -1 && st.r <= g.vw + 1 && st.b <= g.vh + 1, `${label} 舞台完整在视口内（${st ? `${st.w.toFixed(0)}×${st.h.toFixed(0)} @ ${st.l.toFixed(0)},${st.t.toFixed(0)}` : 'null'}）`);
  const expect = Math.max(0.4, Math.min(1, (g.vw - 12) / 1280, (g.vh - 12) / 720));
  ok(Math.abs(g.scale - expect) < 0.02, `${label} 整幅等比缩放（scale=${g.scale.toFixed(3)}，期望 ${expect.toFixed(3)}）`);
}
function hudLayoutChecks(g, label) {
  const n = g.norm;
  ok(Math.abs(n.panelL.r - 310) < 2 && Math.abs(n.panelL.l - 24) < 2, `${label} 左栏贴左 24、右沿 310（${n.panelL.l.toFixed(0)}..${n.panelL.r.toFixed(0)}）`);
  ok(Math.abs(n.panelR.l - 970) < 2 && Math.abs(n.panelR.r - 1256) < 2, `${label} 右栏右沿 1256、左沿 970（${n.panelR.l.toFixed(0)}..${n.panelR.r.toFixed(0)}）`);
  ok(Math.abs(n.panelL.t - 76) < 2 && Math.abs(n.panelL.b - 702) < 2, `${label} 左右栏垂直 76..702（${n.panelL.t.toFixed(0)}..${n.panelL.b.toFixed(0)}）`);
  ok(n.panelL.w > 280 && n.panelL.w < 292 && n.panelR.w > 280 && n.panelR.w < 292, `${label} 左右栏宽 286（${n.panelL.w.toFixed(0)} / ${n.panelR.w.toFixed(0)}）`);
  ok(!overlap(n.brand, n.clock) && !overlap(n.clock, n.actions) && !overlap(n.brand, n.actions), `${label} 顶栏品牌 / 计时 / 按钮互不重叠`);
  ok(inside(n.mulEntry, n.actions) && inside(n.mulEntry, n.actions) && !overlap(n.mulEntry, n.clock), `${label} 顶栏紧凑总倍率入口在按钮区内且不挤占中央计时器`);
  ok(Math.abs((n.clock.l + n.clock.r) / 2 - 640) < 3, `${label} 计时器水平居中（中心 ${((n.clock.l + n.clock.r) / 2).toFixed(1)}）`);
  ok(n.clock.b < 64 && n.brand.b < 64 && n.actions.b < 64, `${label} 顶栏元素下沿 < 64（不压棋盘 spawn buffer：${n.clock.b.toFixed(0)} / ${n.brand.b.toFixed(0)} / ${n.actions.b.toFixed(0)}）`);
  ok(!overlap(n.panelL, n.clock) && !overlap(n.panelR, n.actions), `${label} 侧栏与顶栏不重叠`);
  for (const k of ['levelLine', 'goalBlock', 'totalLine', 'leftTop', 'cardsBlock', 'hintL', 'cardGrid']) {
    ok(inside(n[k], n.leftCard), `${label} 左栏 ${k} 完整在面板内`);
  }
  ok(!overlap(n.goalBlock, n.totalLine), `${label} 左栏 上半 目标与总分不重叠`);
  ok(n.levelLine.b <= n.goalBlock.t + 1 && n.goalBlock.b <= n.totalLine.t + 1, `${label} 左栏上半顺序：关卡信息 → 本关目标 → 总分`);
  ok(n.leftTop.b <= n.cardsBlock.t + 1 && !overlap(n.leftTop, n.cardsBlock) && !overlap(n.leftTop, n.cardGrid), `${label} 左栏上半信息区与下半卡牌区不重叠且上下分区`);
  ok(n.cardGrid.b <= n.hintL.t + 1 && !overlap(n.cardGrid, n.hintL), `${label} 左栏卡牌网格在底部提示上方`);
  ok(n.slots.length === 4, `${label} 卡牌槽 2×2 共 4 个（实际 ${n.slots.length}）`);
  if (n.slots.length === 4) {
    const [a, b, c, d] = n.slots;
    ok(Math.abs(a.t - b.t) < 1 && Math.abs(c.t - d.t) < 1 && a.r <= b.l + 1 && c.r <= d.l + 1 && a.b <= c.t + 1 && b.b <= d.t + 1, `${label} 卡牌 4 槽为 2×2 网格`);
    ok(n.slots.every((s) => inside(s, n.leftCard)), `${label} 4 个卡牌槽均在左栏内`);
  }
  for (const k of ['gaugeRow', 'pointsRow', 'skillRow', 'ult', 'flowPassive', 'hintR']) {
    ok(inside(n[k], n.rightCard), `${label} 右栏 ${k} 完整在面板内`);
  }
  ok(!overlap(n.gaugeRow, n.pointsRow) && !overlap(n.pointsRow, n.skillRow) && !overlap(n.skillRow, n.ult) && !overlap(n.ult, n.flowPassive) && !overlap(n.flowPassive, n.hintR), `${label} 右栏 技能槽/技能点/三技能/终结位/被动 不重叠`);
  ok(n.skillBtns.length === 3, `${label} 三技能按钮共 3 个（实际 ${n.skillBtns.length}）`);
  if (n.skillBtns.length === 3) {
    const [a, b, c] = n.skillBtns;
    ok(a.r <= b.l + 1 && b.r <= c.l + 1 && Math.abs(a.t - b.t) < 1, `${label} 三技能按钮横排不重叠`);
    ok(n.skillBtns.every((s) => inside(s, n.rightCard)), `${label} 三技能按钮完整在右栏内`);
  }
  ok(Math.abs(n.ult.h - 86) < 2, `${label} 终结位固定高 86px 占位（${n.ult.h.toFixed(1)}）`);
  ok(n.panelL.r <= 310.5 && n.panelR.l >= 969.5, `${label} 中央区 310..970 未被侧栏侵入`);
}

/** v0.79（C）：采集约 560ms 的逐帧棋盘抖动，校验档位与峰值（light 1.5px / strong 3.1px，y 约 0.72 倍） */
async function checkShake(level, label) {
  const j = await evaluate(`window.__smoke.jitter(560)`);
  const amp = level === 2 ? 3.1 : 1.5;
  ok(j.level === level && j.levels.length === 1 && j.frames >= 12 && j.maxX <= amp + 0.05 && j.maxX >= amp * 0.8 && j.maxY <= amp * 0.72 + 0.06 && j.maxY >= amp * 0.72 * 0.75,
    `${label}：${j.frames} 帧内档位 level=${level}，抖动峰值 |x|=${j.maxX.toFixed(2)}px / |y|=${j.maxY.toFixed(2)}px（标称 ${amp}px / ${(amp * 0.72).toFixed(2)}px）`);
  return j;
}

try {
  ws = new WebSocket(await targetWs());
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP WebSocket 连接失败')); });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(`${msg.error.message}`)); else res(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(`页面异常：${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(`console.error：${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
    }
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      errors.push(`日志错误：${msg.params.entry.text}`);
    }
  };
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await setViewport(1400, 960);

  // v0.79 冒烟像素/抖动辅助（仅测试用，不改游戏状态）：
  //  ring：棋盘外框环带（不含盘面内容，常驻抖动不会移动它）；band：盘面四边向内 34px 内边带（检测红色内晕）
  await evaluate(`(() => {
    const grab = (rects) => {
      const c = document.getElementById('game');
      const ctx = c.getContext('2d');
      const sx = c.width / 1280;
      return rects.map(([x0, y0, x1, y1]) => {
        const x = Math.round(x0 * sx), y = Math.round(y0 * sx), w = Math.round((x1 - x0) * sx), h = Math.round((y1 - y0) * sx);
        const d = ctx.getImageData(x, y, w, h).data;
        const arr = new Array(d.length);
        for (let i = 0; i < d.length; i++) arr[i] = d[i];
        return { x, y, w, h, data: arr };
      });
    };
    const diff = (a, b, thr) => {
      let diff = 0, hue = 0, n = 0;
      for (let k = 0; k < a.length; k++) {
        const da = a[k].data, db = b[k].data;
        for (let i = 0; i < da.length; i += 4) {
          const dr = Math.abs(db[i] - da[i]), dg = Math.abs(db[i + 1] - da[i + 1]), dbb = Math.abs(db[i + 2] - da[i + 2]);
          if (dr + dg + dbb > (thr ?? 75)) {
            diff++;
            if (Math.max(db[i], db[i + 1], db[i + 2]) - Math.min(db[i], db[i + 1], db[i + 2]) > 35) hue++;
          }
          n++;
        }
      }
      return { diff, hue, n };
    };
    const red = (a, minExcess) => {
      let red = 0, n = 0, sumExcess = 0;
      for (let k = 0; k < a.length; k++) {
        const d = a[k].data;
        for (let i = 0; i < d.length; i += 4) {
          const ex = d[i] - Math.max(d[i + 1], d[i + 2]);
          if (d[i] > 70 && ex > (minExcess ?? 22)) red++;
          if (ex > 0) sumExcess += ex;
          n++;
        }
      }
      return { red, n, avgExcess: sumExcess / n };
    };
    window.__smoke = {
      grab,
      diff,
      red,
      ring: () => grab([[428, 58, 448, 710], [448, 58, 752, 92], [448, 698, 752, 710]]),
      band: () => grab([[450, 96, 484, 696], [716, 96, 750, 696], [484, 96, 716, 130], [484, 662, 716, 696]]),
      jitter: (ms) => new Promise((resolve) => {
        const xs = [];
        const t0 = performance.now();
        const tick = () => {
          const sh = window.__geo.getShakeState();
          xs.push([sh.x, sh.y, sh.level]);
          if (performance.now() - t0 < ms) requestAnimationFrame(tick);
          else {
            let mx = 0, my = 0;
            for (const [x, y] of xs) { mx = Math.max(mx, Math.abs(x)); my = Math.max(my, Math.abs(y)); }
            resolve({ frames: xs.length, maxX: mx, maxY: my, level: xs[xs.length - 1][2], levels: Array.from(new Set(xs.map((e) => e[2]))) });
          }
        };
        requestAnimationFrame(tick);
      }),
    };
    return true;
  })()`);

  // =========================================================================
  // 1. 主菜单（整页 · 三流派卡 · 默认选中 · 无构建元信息）
  // =========================================================================
  await waitFor(`document.querySelector('#overlay.mode-menu .menu-screen') !== null`, 15000, '主菜单渲染');
  await sleep(400);
  const menu = await evaluate(`(() => {
    const txt = (sel) => document.querySelector(sel)?.textContent ?? '';
    return {
      mode: document.getElementById('overlay').className,
      overlayHidden: document.getElementById('overlay').hidden,
      lite: document.getElementById('hud-layer').classList.contains('is-lite'),
      topHidden: getComputedStyle(document.getElementById('topbar')).display === 'none',
      panelL: document.getElementById('panel-left').children.length,
      panelR: document.getElementById('panel-right').children.length,
      h1: txt('.menu-hero h1'),
      sub: txt('.menu-sub'),
      cards: Array.from(document.querySelectorAll('.flow-card')).map((c) => ({ flow: c.dataset.flow, sel: c.classList.contains('selected'), pressed: c.getAttribute('aria-pressed'), action: c.dataset.action, text: c.innerText })),
      rules: Array.from(document.querySelectorAll('.menu-rules span')).map((e) => e.textContent),
      start: (() => { const b = document.querySelector('[data-action="start"]'); return b ? b.textContent : ''; })(),
      foot: txt('.menu-foot'),
      helpBtn: !!document.querySelector('[data-action="menu-help"]'),
      record: (() => { const b = document.querySelector('.record-switch'); return b ? { text: b.innerText, pressed: b.getAttribute('aria-pressed'), on: b.classList.contains('on'), hint: txt('.menu-record-hint') } : null; })(),
      text: document.body.innerText,
      canvas: (() => { const c = document.getElementById('game'); return { w: c.width, h: c.height, cw: c.style.width, ch: c.style.height }; })(),
    };
  })()`);
  ok(menu.mode.includes('mode-menu') && !menu.overlayHidden && menu.lite && menu.topHidden, '主菜单为整页画面（顶栏与左右栏隐藏）');
  ok(menu.h1 === '方块肉鸽' && menu.sub === '180 秒达标 · 按 Enter 速通终结 · 三个流派 · 共享技能点 · 可留场尾盘', `主菜单标题与副标题符合 v0.79（${menu.sub}）`);
  ok(menu.cards.length === 3 && menu.cards.map((c) => c.flow).join(',') === 'flat,multi,combo', `三张流派卡并列（${menu.cards.map((c) => c.flow).join('/')}）`);
  ok(menu.cards.every((c) => c.action === 'flow'), '流派卡为可点击按钮（data-action=flow）');
  ok(menu.cards[0].sel && menu.cards[0].pressed === 'true' && !menu.cards[1].sel && !menu.cards[2].sel && menu.cards[1].pressed === 'false', '默认选中平整流，选中态可区分（selected + aria-pressed）');
  ok(/平整流/.test(menu.cards[0].text) && /空间/.test(menu.cards[0].text) && /零洞基准 ×1\.1/.test(menu.cards[0].text) && /刀尖舔血/.test(menu.cards[0].text) && /水平仪/.test(menu.cards[0].text), '平整流卡：空间 / 零洞基准 ×1.1 / 关键牌 刀尖舔血、水平仪');
  ok(/多消流/.test(menu.cards[1].text) && /力度/.test(menu.cards[1].text) && /多消乘区加算/.test(menu.cards[1].text) && /四行专家/.test(menu.cards[1].text) && /高堆燃料/.test(menu.cards[1].text), '多消流卡：力度 / 多消乘区加算 / 关键牌 四行专家、高堆燃料');
  ok(/连消流/.test(menu.cards[2].text) && /节奏/.test(menu.cards[2].text) && /Combo 每层 \+0\.05/.test(menu.cards[2].text) && /续拍/.test(menu.cards[2].text) && /不灭节拍/.test(menu.cards[2].text), '连消流卡：节奏 / Combo 每层 +0.05 / 关键牌 续拍、不灭节拍');
  ok(menu.cards.every((c) => /已选|选择/.test(c.text)), '流派卡均有选中/选择态文字（不只靠颜色）');
  ok(menu.rules.length === 3, `规则压缩为 3 条短句（实际 ${menu.rules.length}）`);
  ok(/开始游戏/.test(menu.start) && /Enter/.test(menu.start), '存在「开始游戏」主按钮（含 Enter 提示）');
  ok(/本机最高分|尚无本机最高分/.test(menu.foot) && /零跨局资源留存/.test(menu.foot) && /离线运行/.test(menu.foot) && menu.helpBtn, '页脚保留本机最高分 / 零跨局资源留存 / 离线运行 / 帮助入口');
  ok(menu.record && menu.record.pressed === 'false' && !menu.record.on && /关/.test(menu.record.text) && /不会采集/.test(menu.record.hint), '主菜单含默认关闭的对局记录开关（本机采集，先开再开局）');
  ok(menu.canvas.w === 1280 && menu.canvas.h === 720 && menu.canvas.cw === '1280px' && menu.canvas.ch === '720px', `逻辑画布 1280×720（${menu.canvas.w}×${menu.canvas.h}）`);
  ok(menu.panelL === 0 && menu.panelR === 0, '主菜单不渲染左右栏 DOM');
  noOld(menu.text, '主菜单');
  ok(!/v0\.\d|0\.7\.0|0\.75\.0|课程作业|浏览器试玩|web-dev|构建/.test(menu.text), '主菜单不显示版本 / 构建 / 课程作业等开发元信息');
  await shot('01-menu-v079');

  // =========================================================================
  // 2. 流派选择（选中态跟随 + 被动生效）
  // =========================================================================
  await click('.flow-card[data-flow="multi"]');
  await sleep(140);
  let flows = await evaluate(`(() => { const s = ${S}; return { flow: s.flow, lm4: s.buffs.lineMul4, lm2: s.buffs.lineMul2, sel: Array.from(document.querySelectorAll('.flow-card')).map((c) => c.dataset.flow + ':' + (c.classList.contains('selected') ? '1' : '0')).join(',') }; })()`);
  ok(flows.flow === 'multi' && Math.abs(flows.lm4 - 0.3) < 1e-9 && Math.abs(flows.lm2 - 0.1) < 1e-9, `选择多消流生效：被动 lineMul2=${flows.lm2} / lineMul4=${flows.lm4}`);
  ok(flows.sel === 'flat:0,multi:1,combo:0', `选中态切到多消流（${flows.sel}）`);
  await shot('02-menu-flow-multi-v079');
  await click('.flow-card[data-flow="combo"]');
  await sleep(140);
  flows = await evaluate(`(() => { const s = ${S}; return { flow: s.flow, step: s.buffs.comboStepBonus, sel: Array.from(document.querySelectorAll('.flow-card')).map((c) => c.dataset.flow + ':' + (c.classList.contains('selected') ? '1' : '0')).join(',') }; })()`);
  ok(flows.flow === 'combo' && Math.abs(flows.step - 0.05) < 1e-9 && flows.sel === 'flat:0,multi:0,combo:1', `选择连消流生效：被动 comboStepBonus=${flows.step}（${flows.sel}）`);
  await click('.flow-card[data-flow="flat"]');
  await sleep(140);
  flows = await evaluate(`(() => { const s = ${S}; return { flow: s.flow, zero: s.buffs.flatZeroHole }; })()`);
  ok(flows.flow === 'flat' && Math.abs(flows.zero - 0.1) < 1e-9, `切回平整流：被动 flatZeroHole=${flows.zero}`);
  await key('KeyM', 'm', 77);
  let tuck = await evaluate(`(() => { const s = ${S}; return s.tuckAssist; })()`);
  ok(tuck === false, 'M 切换旋转助嵌（不再进入演示关）');
  await key('KeyM', 'm', 77);
  tuck = await evaluate(`(() => { const s = ${S}; return s.tuckAssist; })()`);
  ok(tuck === true, '再按 M 恢复旋转助嵌');

  // =========================================================================
  // 3. 菜单帮助页（操作说明 / 规则摘要 / 关于）
  // =========================================================================
  await click('[data-action="menu-help"]');
  await waitFor(`document.querySelector('.help-screen .help-page') !== null`, 2500, '帮助页出现');
  await sleep(120);
  const help = await evaluate(`(() => { const p = document.querySelector('.help-page'); return { text: p.innerText, heads: Array.from(p.querySelectorAll('h3')).map((e) => e.textContent), close: !!p.querySelector('[data-action="close-help"]'), hscroll: p.scrollWidth <= p.clientWidth + 2 }; })()`);
  ok(help.heads.includes('操作说明') && help.heads.includes('规则摘要') && help.heads.includes('关于'), `帮助页包含 操作说明 / 规则摘要 / 关于（${help.heads.join(' / ')}）`);
  ok(/长条重构/.test(help.text) && /回退一步/.test(help.text) && /豆腐工程/.test(help.text) && /技能槽满 6 得 1 技能点/.test(help.text), '帮助页含三技能与技能槽规则');
  ok(/180 秒/.test(help.text) && /5,000/.test(help.text) && /×2\.0/.test(help.text) && /顶出永远失败/.test(help.text) && /彩框/.test(help.text) && /与彩框无关/.test(help.text) && /3 \/ 2 \/ 1/.test(help.text) && /红色光晕/.test(help.text) && /10 秒起/.test(help.text) && /取消\/跳过/.test(help.text) && /0\.42 秒/.test(help.text) && /0\.18 秒/.test(help.text) && /0\.19 秒/.test(help.text) && /0\.05 秒/.test(help.text), '帮助页含 180s / 速通 5,000 / 尾盘 ×2.0 / 顶出失败 / 达标彩框与最后 3 秒提示音无关 / 红色光晕 + 10 秒起抖动 / 豆腐 0.42 秒三段 / 取消选牌规则');
  ok(!/生成态约 0\.3 秒|最后 3 秒彩条|最后 3 秒.*外框/.test(help.text), '帮助页已移除旧版「生成态约 0.3 秒」「最后 3 秒彩条」描述');
  ok(/v0\.79\.0/.test(help.text) && /浏览器试玩/.test(help.text) && /离线运行/.test(help.text), '关于区显示版本 0.79.0 / 浏览器试玩 / 离线运行');
  ok(/Voxel Revolution/.test(help.text) && /Kevin MacLeod/.test(help.text) && /incompetech\.com/.test(help.text) && /creativecommons\.org\/licenses\/by\/4\.0/.test(help.text), '帮助页含背景音乐完整署名与 CC BY 4.0 链接');
  ok(/操作说明/.test(help.heads.join('/')) && /顺时针旋转/.test(help.text) && /W \/ ↑/.test(help.text), '帮助页操作说明从当前键位配置读取（顺时针 W / ↑）');
  ok(help.close, '帮助页有返回按钮');
  ok(help.hscroll, '帮助页无横向溢出');
  noOld(help.text, '帮助页');
  await shot('03-help-v079');
  await click('[data-action="close-help"]');
  await waitFor(`document.querySelector('.menu-screen') !== null`, 2500, '返回主菜单');

  // 菜单多窗口适配
  for (const [w, h, label] of [[1280, 720, '菜单 1280×720'], [1100, 680, '菜单 1100×680'], [1600, 900, '菜单 1600×900']]) {
    await setViewport(w, h);
    const g = await geom();
    fitChecks(g, label);
    const mi = g.raw.menuInner;
    const st = g.raw.stage;
    ok(!!mi && mi.t >= st.t && mi.b <= st.b + 1 && mi.l >= st.l && mi.r <= st.r, `${label} 菜单内容完整在舞台内`);
    if (w === 1100) await shot('04-menu-1100x680-v079');
  }
  await setViewport(1400, 960);

  // =========================================================================
  // 4. 开始游戏 → 倒计时 → playing：默认局内 HUD
  // =========================================================================
  await click('[data-action="start"]');
  await waitFor(phaseIs('countdown'), 3000, '进入倒计时');
  const cdUi = await evaluate(`(() => { const el = document.getElementById('countdown'); const s = ${S}; return { show: el.classList.contains('show'), text: el.textContent, left: s.levelTimeLeftMs, limit: s.levelTimeLimitMs }; })()`);
  ok(cdUi.show && /^[1-3]$/.test(cdUi.text), `倒计时大数字居中显示（${cdUi.text}）`);
  ok(cdUi.left === cdUi.limit && cdUi.limit === 180000, `倒计时期间不走表，T=180s（${cdUi.left}/${cdUi.limit}）`);
  await shot('05-countdown-v079');
  await waitFor(phaseIs('playing'), 6000, '进入 playing');
  await sleep(260);
  const play = await evaluate(`(() => {
    const txt = (sel) => document.querySelector(sel)?.textContent ?? '';
    const sk = Array.from(document.querySelectorAll('.skill-btn')).map((b) => ({ skill: b.dataset.skill, cls: b.className, disabled: b.classList.contains('is-disabled'), aria: b.getAttribute('aria-disabled'), title: b.getAttribute('title'), cost: b.querySelector('.skill-cost')?.textContent ?? '', key: b.querySelector('.skill-key')?.textContent ?? '', name: b.querySelector('.skill-name')?.textContent ?? '', svg: !!b.querySelector('.skill-icon svg') }));
    const ult = document.querySelector('.ult-slot');
    return {
      lite: document.getElementById('hud-layer').classList.contains('is-lite'),
      topButtons: Array.from(document.querySelectorAll('#topbar button')).map((b) => ({ action: b.dataset.action, title: b.title, text: b.textContent.trim() })),
      badge: txt('#flow-badge'), badgeCls: document.getElementById('flow-badge').className,
      clock: txt('#clock-time'),
      goalCur: txt('.goal-cur'), goalOf: txt('.goal-of'), goalState: txt('.goal-state'),
      barPct: document.querySelector('.goal-bar i')?.style.width,
      total: txt('.total-value'),
      mulEntry: txt('.mul-entry'), mulEntryVal: txt('#mul-entry-val'),
      mulBlock: !!document.querySelector('.mul-block'), factorChips: document.querySelectorAll('.factor-chip').length,
      leftTopChildren: document.querySelector('.left-top')?.children.length ?? 0,
      cards: document.querySelectorAll('.card-slot').length,
      cardEmpty: document.querySelectorAll('.card-slot.is-empty').length,
      cardsCount: txt('.cards-count'),
      gaugeSegs: document.querySelectorAll('.gauge-seg').length,
      gaugeLabel: txt('.gauge-label'),
      points: txt('.points-value'), pointsNote: txt('.points-note'),
      skills: sk,
      ult: { tag: ult?.tagName, cls: ult?.className, action: ult?.dataset.action ?? '', text: ult?.innerText ?? '' },
      flowPassive: txt('.flow-passive'),
      hints: Array.from(document.querySelectorAll('.panel-hint')).map((e) => e.textContent),
      debugHidden: document.getElementById('debug-strip').hidden,
      overlayHidden: document.getElementById('overlay').hidden,
      text: document.body.innerText,
      leftText: document.getElementById('panel-left').innerText,
      rightText: document.getElementById('panel-right').innerText,
      oldHud: !!document.querySelector('.hud-skills, .hud-panel, .hud-topbar, .hud-badge, #btn-audio, #btn-stats, #btn-leave, #btn-demo'),
    };
  })()`);
  ok(!play.lite, '进行中恢复顶栏与左右栏');
  ok(play.topButtons.length === 3 && play.topButtons.map((b) => b.action).join(',') === 'mul-detail,help,pause' && play.topButtons[1].title === '帮助' && /倍率详情/.test(play.topButtons[0].title), `顶栏按钮：总倍率入口 / 帮助 ? / 暂停 ⏸（${play.topButtons.map((b) => b.action).join(',')}）`);
  ok(/总倍率/.test(play.mulEntry) && play.mulEntryVal === '×1.00', `顶栏紧凑总倍率入口显示 ×1.00（${play.mulEntry.replace(/\s+/g, ' ')}）`);
  ok(play.badge === '平整流' && /flow-flat/.test(play.badgeCls), `顶栏流派徽章：${play.badge}`);
  ok(/^\d\d:\d\d$/.test(play.clock), `计时器药丸 mm:ss（${play.clock}）`);
  ok(play.goalCur === '0' && play.goalOf === '/ 3,200' && /距目标还差 3,200/.test(play.goalState), `左栏目标大数字 0 / 3,200 与状态行（${play.goalCur} ${play.goalOf} · ${play.goalState}）`);
  ok(/^0(\.0+)?%$/.test(play.barPct ?? ''), `目标进度条 0%（${play.barPct}）`);
  ok(play.total === '0', `总分二级显示（${play.total}）`);
  ok(play.mulBlock === false && play.factorChips === 0 && /^0(\.[0-9]+)?$/.test(play.total), '左栏不再有大块倍率 / 因子 chip（总分保留 Orbitron 渐变）');
  ok(play.leftTopChildren === 3, `左栏上半为 关卡信息 / 本关目标 / 总分 三块（${play.leftTopChildren}）`);
  ok(play.cards === 4 && play.cardEmpty === 4 && play.cardsCount === '0/4', `卡牌 2×2 槽 0/4，空槽 4 个（${play.cardsCount}）`);
  ok(play.gaugeSegs === 6 && play.gaugeLabel === '技能槽 0.0 / 6', `技能槽 6 段 + 标签（${play.gaugeLabel}）`);
  ok(/技能点 ×0/.test(play.points) && /每个技能消耗 1 点/.test(play.pointsNote) && /每关清零/.test(play.pointsNote), `技能点 ×0 与极小说明（${play.points} / ${play.pointsNote}）`);
  ok(play.skills.length === 3 && play.skills.map((s) => s.skill).join(',') === 'long,undo,tofu', '三个技能按钮 long/undo/tofu 齐全');
  ok(play.skills.every((s) => s.key && s.name && s.svg && s.disabled && s.aria === 'true' && s.cost === '需 1 技能点' && /不可用：需要 1 技能点/.test(s.title)), `三技能初始均禁用且原因可见（${play.skills.map((s) => `${s.key}${s.name}:${s.cost}`).join(' / ')}）`);
  ok(/长条重构/.test(play.skills[0].name) && /回退一步/.test(play.skills[1].name) && /豆腐工程/.test(play.skills[2].name), '技能名称：长条重构 / 回退一步 / 豆腐工程');
  ok(play.ult.tag === 'DIV' && /locked/.test(play.ult.cls) && /速通终结/.test(play.ult.text) && /达标后解锁/.test(play.ult.text), `终结位固定占位且未达标锁定（${play.ult.text.replace(/\s+/g, ' ')}）`);
  ok(/已选流派：平整流 · 零洞基准 ×1\.1/.test(play.flowPassive), `右栏底部流派被动（${play.flowPassive}）`);
  ok(play.hints.some((h) => /点击卡牌查看完整说明/.test(h)) && play.hints.some((h) => /P 暂停 · \? 帮助/.test(h)), `底部提示只说明卡牌与快捷键（${play.hints.join(' / ')}）`);
  ok(play.debugHidden, 'FPS / debug 叠层默认隐藏');
  ok(play.overlayHidden, '进行中无覆盖弹层（不弹中心窗）');
  ok(!play.oldHud, '旧 HUD DOM（hud-skills / hud-panel / 顶栏音效统计终结按钮）已不存在');
  ok((play.leftText.match(/总分/g) || []).length === 1, `总分只在左栏出现一次（${(play.leftText.match(/总分/g) || []).length}）`);
  ok(/技能槽/.test(play.rightText) && !/技能槽/.test(play.leftText), '技能槽只在右侧技能面板出现一次');
  ok(!/卡牌|增益槽/.test(play.rightText), '右栏不再重复卡牌 / 增益槽');
  ok((play.leftText.match(/本关目标/g) || []).length === 1, '本关目标只出现一次');
  noOld(play.text, '局内默认画面');
  ok(!/FPS|P95|粒子/.test(play.text), '默认画面不出现 FPS / P95 / 粒子字样');
  ok(!/浏览器试玩|web-dev|v0\.7/.test(play.text), '默认游戏画面不出现构建元信息 / 版本号');
  ok(!/倍率详情/.test(play.text), '默认游戏画面不显示倍率详情页（需点击顶栏入口或暂停页）');
  const g0 = await geom();
  fitChecks(g0, '局内 1400×960');
  hudLayoutChecks(g0, '局内 1400×960');
  await shot('06-playing-default-v079');

  // =========================================================================
  // 5. 技能：禁用原因气泡 → 注入技能点 → 按钮 / 键盘 J / 豆腐工程
  // =========================================================================
  await click('.skill-btn[data-skill="long"]');
  let pop = await evaluate(`(() => { const p = document.getElementById('popover'); const l = document.getElementById('hud-layer').getBoundingClientRect(); const r = p.getBoundingClientRect(); const sc = l.width / 1280; return { hidden: p.hidden, text: p.innerText, rect: { l: (r.left - l.left) / sc, t: (r.top - l.top) / sc, r: (r.right - l.left) / sc, b: (r.bottom - l.top) / sc } }; })()`);
  ok(!pop.hidden && /长条重构 不可用/.test(pop.text) && /需要 1 技能点/.test(pop.text), `点击禁用技能按钮显示原因气泡（${pop.text.replace(/\s+/g, ' ')}）`);
  ok(pop.rect.l >= 0 && pop.rect.r <= 1280 && pop.rect.t >= 0 && pop.rect.b <= 720 && pop.rect.r > pop.rect.l, `原因气泡完整在 1280×720 舞台内（${pop.rect.l.toFixed(0)},${pop.rect.t.toFixed(0)}..${pop.rect.r.toFixed(0)},${pop.rect.b.toFixed(0)}）`);
  await shot('07-skill-reason-v079');
  await clickNot('.brand');
  pop = await evaluate(`document.getElementById('popover').hidden`);
  ok(pop === true, '点击空白处关闭气泡');

  await evaluate(`(() => { const s = ${S}; s.skills.points = 2; s.lockTimer = -60000; s.dropAccum = 0; if (s.activePiece) s.activePiece = { ...s.activePiece, type: s.activePiece.type === 'I' ? 'O' : s.activePiece.type, rotation: 0 }; return true; })()`);
  await waitFor(`document.querySelector('.skill-btn[data-skill="long"]:not(.is-disabled)') !== null`, 2000, '长条重构按钮可用');
  const skReady = await evaluate(`(() => Array.from(document.querySelectorAll('.skill-btn')).map((b) => ({ skill: b.dataset.skill, disabled: b.classList.contains('is-disabled'), cost: b.querySelector('.skill-cost').textContent })))()`);
  ok(!skReady[0].disabled && skReady[0].cost === '消耗 1 点', '有技能点且活动块非 I：长条重构按钮点亮（消耗 1 点）');
  ok(skReady[1].disabled && skReady[1].cost === '无回退历史', `无落块快照时回退一步保持禁用（${skReady[1].cost}）`);
  await click('.skill-btn[data-skill="long"]');
  let stSkill = await evaluate(`(() => { const s = ${S}; return { type: s.activePiece?.type, points: s.skills.points, undo: s.undo, pointsText: document.querySelector('.points-value')?.textContent }; })()`);
  ok(stSkill.type === 'I' && stSkill.points === 1 && stSkill.undo === null, `点击技能按钮成功：长条重构生效、扣 1 点（type=${stSkill.type}，点数 2→${stSkill.points}）`);
  ok(/技能点 ×1/.test(stSkill.pointsText), `右栏技能点同步 ×1（${stSkill.pointsText}）`);
  await sleep(140);
  const skAfter = await evaluate(`(() => Array.from(document.querySelectorAll('.skill-btn')).map((b) => ({ skill: b.dataset.skill, disabled: b.classList.contains('is-disabled'), cost: b.querySelector('.skill-cost').textContent, title: b.title })))()`);
  ok(skAfter[0].disabled && skAfter[0].cost === '已是 I / 无方块' && /当前已是 I 或无活动块/.test(skAfter[0].title), `已是 I 后长条重构按钮禁用并显示原因（${skAfter[0].cost}）`);
  await key('KeyJ', 'j', 74);
  await sleep(140);
  stSkill = await evaluate(`(() => { const s = ${S}; const t = document.getElementById('toast'); return { points: s.skills.points, toast: t.textContent, show: t.classList.contains('show') }; })()`);
  ok(stSkill.points === 1 && /当前已是 I 或无活动块/.test(stSkill.toast), `键盘 J 与按钮一致：已是 I 时拒绝且不扣点（toast=${stSkill.toast}）`);
  // 构造盘面：底部存在 1 个封闭洞（非竖井），供豆腐工程使用
  await evaluate(`(() => { const s = ${S}; const w = s.board.width; const rows = Array.from({ length: 20 }, () => new Array(w).fill(0));
    for (let x = 0; x < w; x++) rows[19][x] = 1;
    rows[19][4] = 0;
    for (let x = 3; x <= 5; x++) rows[18][x] = 1;
    s.board = { ...s.board, cells: rows };
    s.lockTimer = -60000; return true; })()`);
  await waitFor(`document.querySelector('.skill-btn[data-skill="tofu"]:not(.is-disabled)') !== null`, 2000, '预置封闭洞后豆腐工程按钮可用');
  await sleep(110);
  const tofuBtn = await evaluate(`(() => { const b = document.querySelector('.skill-btn[data-skill="tofu"]'); return { disabled: b.classList.contains('is-disabled'), cost: b.querySelector('.skill-cost').textContent }; })()`);
  ok(tofuBtn.disabled === false && tofuBtn.cost === '消耗 1 点', `预置封闭洞存在时豆腐工程按钮可用（${tofuBtn.cost}）`);
  // v0.79（D）：豆腐工程 420ms 门控演出 —— 生成显形 180ms → 重力下坠 190ms → 落稳 50ms，
  // 全部落稳后才调用消除判断；期间输入锁定、关卡计时冻结、逻辑填格一次完成（最终结果与 v0.75 同条件一致）。
  // 用页面内 rAF 钩子在指定阶段短暂保持 leftMs（仅用于稳定截取阶段帧，不改变引擎判定；结束后释放正常走完 420ms）。
  await evaluate(`(() => {
    window.__tofuHold = 300;
    if (!window.__tofuHoldLoop) {
      window.__tofuHoldLoop = true;
      (function hold() {
        const s = ${S};
        if (window.__tofuHold != null && s && s.tofuCast) s.tofuCast.leftMs = window.__tofuHold;
        requestAnimationFrame(hold);
      })();
    }
    return true;
  })()`);
  await click('.skill-btn[data-skill="tofu"]');
  const tofuMid1 = await evaluate(`(() => { const s = ${S}; return { points: s.skills.points, cast: !!s.tofuCast, phase: s.tofuCast?.phase ?? '', leftMs: s.tofuCast?.leftMs ?? -1, durMs: s.tofuCast?.durMs ?? -1, totalLines: s.totalLines, score: s.score, levelLeft: s.levelTimeLeftMs, cell: s.board.cells[19]?.[4] ?? -1, activeX: s.activePiece?.x ?? -1, activeY: s.activePiece?.y ?? -1, activeRot: s.activePiece?.rotation ?? -1, toast: document.getElementById('toast').textContent, toastShow: document.getElementById('toast').classList.contains('show') }; })()`);
  ok(tofuMid1.points === 0 && tofuMid1.toastShow && /豆腐工程/.test(tofuMid1.toast) && /生成/.test(tofuMid1.toast), `豆腐工程施放：先生成并立即扣 1 点（点数 1→${tofuMid1.points}，toast=${tofuMid1.toast}）`);
  ok(tofuMid1.cast && tofuMid1.durMs === 420 && tofuMid1.phase === 'appear' && tofuMid1.leftMs > 0 && tofuMid1.leftMs < 420 && tofuMid1.cell === 15 && tofuMid1.totalLines === 0, `生成阶段中间帧：逻辑已填豆腐格（0x0f）但目标格尚未画成已填满、未消行/得分（phase=${tofuMid1.phase}，剩 ${Math.round(tofuMid1.leftMs)}ms / 420ms，totalLines=${tofuMid1.totalLines}）`);
  await sleep(80);
  const tofuMid2 = await evaluate(`(() => { const s = ${S}; return { cast: !!s.tofuCast, phase: s.tofuCast?.phase ?? '', leftMs: s.tofuCast?.leftMs ?? -1, levelLeft: s.levelTimeLeftMs, totalLines: s.totalLines }; })()`);
  ok(tofuMid2.levelLeft === tofuMid1.levelLeft && tofuMid1.levelLeft > 0, `施法期间关卡计时冻结（${Math.round(tofuMid1.levelLeft)} → ${Math.round(tofuMid2.levelLeft)}）`);
  await shot('08-tofu-cast-mid-v079');
  // 输入锁定：施法期间 ← 键被忽略（仅允许暂停 / 重开 / 回菜单）
  await key('ArrowLeft', 'ArrowLeft', 37);
  const tofuLock = await evaluate(`(() => { const s = ${S}; return { cast: !!s.tofuCast, leftMs: s.tofuCast?.leftMs ?? -1, x: s.activePiece?.x ?? -1, y: s.activePiece?.y ?? -1, rot: s.activePiece?.rotation ?? -1, totalLines: s.totalLines, points: s.skills.points, levelLeft: s.levelTimeLeftMs }; })()`);
  ok(tofuLock.cast && tofuLock.x === tofuMid1.activeX && tofuLock.y === tofuMid1.activeY && tofuLock.rot === tofuMid1.activeRot && tofuLock.totalLines === 0 && tofuLock.points === 0 && tofuLock.levelLeft === tofuMid1.levelLeft, `施法期间输入锁定 & 计时冻结：← 键被忽略（活动块 x/y/rotation 未变，剩 ${Math.round(tofuLock.leftMs)}ms，仍未消行/扣点）`);
  // 下坠阶段中间帧（elapsed ≈ 250ms：t² 加速下落约 1.2 格，目标格只有虚线落点标记）
  await evaluate(`(() => { window.__tofuHold = 185; return true; })()`);
  await sleep(140);
  const tofuFall = await evaluate(`(() => { const s = ${S}; const c = document.getElementById('game'); const ctx = c.getContext('2d'); const sx = c.width / 1280; const tx = 450 + 4 * 30, ty = 96 + 19 * 30; const px = (x, y, w, h) => { const d = ctx.getImageData(Math.round(x * sx), Math.round(y * sx), Math.round(w * sx), Math.round(h * sx)).data; let sum = 0, bright = 0, n = 0; for (let i = 0; i < d.length; i += 4) { const b = d[i] + d[i + 1] + d[i + 2]; sum += b; if (b > 560) bright++; n++; } return { avg: Math.round(sum / n), bright, n }; }; return { cast: !!s.tofuCast, phase: s.tofuCast?.phase ?? '', leftMs: s.tofuCast?.leftMs ?? -1, durMs: s.tofuCast?.durMs ?? -1, totalLines: s.totalLines, score: s.score, levelLeft: s.levelTimeLeftMs, points: s.skills.points, cell: s.board.cells[19]?.[4] ?? -1, above: px(tx + 3, ty - 64, 24, 52), target: px(tx + 3, ty + 3, 24, 24) }; })()`);
  ok(tofuFall.cast && tofuFall.phase === 'fall' && tofuFall.leftMs > 0 && tofuFall.leftMs < 190 && tofuFall.cell === 15 && tofuFall.totalLines === 0 && tofuFall.score === tofuMid1.score && tofuFall.points === 0 && tofuFall.levelLeft === tofuMid1.levelLeft, `下坠阶段（约 180–370ms）：豆腐加速落向目标格途中、逻辑已填但未消行/得分/返还、计时冻结（phase=${tofuFall.phase}，剩 ${Math.round(tofuFall.leftMs)}ms，totalLines=${tofuFall.totalLines}）`);
  ok(tofuFall.above.bright > tofuFall.above.n * 0.18 && tofuFall.target.bright < tofuFall.target.n * 0.08, `下坠中间帧像素：豆腐块悬在目标格上方（上方亮像素 ${tofuFall.above.bright}/${tofuFall.above.n}，均值 ${tofuFall.above.avg}），目标格未提前画成已填满（亮像素 ${tofuFall.target.bright}/${tofuFall.target.n}，均值 ${tofuFall.target.avg}）`);
  await shot('08b-tofu-fall-mid-v079');
  // 释放保持，让 420ms 门控自然走完（落稳 50ms 后才结算）
  await evaluate(`(() => { window.__tofuHold = null; return true; })()`);
  await waitFor(`(() => { const s = ${S}; return s && s.tofuCast === null; })()`, 2000, '豆腐 420ms 门控结束');
  await sleep(20);
  await shot('08c-tofu-settled-clear-v079');
  await sleep(120);
  const tofuDone = await evaluate(`(() => { const s = ${S}; return { points: s.skills.points, cast: !!s.tofuCast, totalLines: s.totalLines, score: s.score, levelLeft: s.levelTimeLeftMs, tofuLeft: s.board.cells.some((row) => row.includes(15)), clearToast: document.getElementById('toast').textContent }; })()`);
  ok(tofuDone.points === 0 && !tofuDone.cast && tofuDone.totalLines >= 1 && tofuDone.score > 0 && !tofuDone.tofuLeft, `落稳后（约 420ms）恰好一次消行结算：totalLines=${tofuDone.totalLines}，得分 ${Math.round(tofuDone.score)}，只扣一次点（${tofuDone.points}）`);
  await sleep(120);
  const tofuStable = await evaluate(`(() => { const s = ${S}; return { points: s.skills.points, totalLines: s.totalLines, levelLeft: s.levelTimeLeftMs }; })()`);
  ok(tofuStable.points === 0 && tofuStable.totalLines === tofuDone.totalLines && tofuStable.levelLeft <= tofuDone.levelLeft, '结算后不重复扣点/不重复清行，关卡计时恢复走表');
  const skZero = await evaluate(`(() => Array.from(document.querySelectorAll('.skill-btn')).map((b) => ({ skill: b.dataset.skill, disabled: b.classList.contains('is-disabled'), cost: b.querySelector('.skill-cost').textContent })))()`);
  ok(skZero.every((s) => s.disabled && s.cost === '需 1 技能点'), `技能点为 0 时三按钮全部禁用（${skZero.map((s) => s.cost).join(' / ')}）`);
  await shot('08-skills-v079');

  // v0.79（B）：红色内晕（未达标 + 高堆）—— 仅盘面外沿向内红色渐变光晕 + 呼吸，不再有旧红描边/白描边/四角红角标；
  // 未达标不画彩框。先构造距红线 3 行的基准（不触发），再加高 1 行到 gapToRedLine=2（触发条件不变）。
  const rgSetup = await evaluate(`(() => {
    const s = ${S};
    window.__rgSaved = { cells: s.board.cells.map((row) => row.slice()), active: s.activePiece ? { ...s.activePiece } : null, lockTimer: s.lockTimer, dropAccum: s.dropAccum };
    const w = s.board.width;
    window.__rgMake = (topRow) => { const rows = Array.from({ length: 20 }, () => new Array(w).fill(0)); const vals = [17, 65, 97]; for (let y = topRow; y < 20; y++) for (let x = 0; x < w - 1; x++) rows[y][x] = vals[(x + y) % 3]; return rows; };
    s.board = { ...s.board, cells: window.__rgMake(5) };
    s.activePiece = { type: 'O', rotation: 0, x: 4, y: 1, colorId: 0 };
    s.lockTimer = 0; s.dropAccum = -1e9;
    return { gapBase: 5 - s.board.redLine, qualified: s.qualified, phase: s.phase };
  })()`);
  ok(rgSetup.gapBase === 3 && rgSetup.qualified === false && rgSetup.phase === 'playing', `红色内晕基准：未达标、活动块存在、距红线 3 行（gap=${rgSetup.gapBase}）不触发`);
  await sleep(260);
  const rgBase = await evaluate(`(() => { window.__rgBandBase = window.__smoke.band(); window.__rgRingBase = window.__smoke.ring(); return window.__smoke.red(window.__rgBandBase); })()`);
  await evaluate(`(() => { const s = ${S}; s.board = { ...s.board, cells: window.__rgMake(4) }; s.activePiece = { type: 'O', rotation: 0, x: 4, y: 1, colorId: 0 }; s.lockTimer = 0; s.dropAccum = -1e9; return true; })()`);
  await sleep(380);
  const rg = await evaluate(`(() => { const s = ${S}; const band = window.__smoke.band(); const rq = window.__smoke.red(band); const bd = window.__smoke.diff(window.__rgBandBase, band); const ring = window.__smoke.diff(window.__rgRingBase, window.__smoke.ring()); const topRow = s.board.cells.findIndex((r) => r.some((v) => v !== 0)); return { topRow, gap: topRow - s.board.redLine, qualified: s.qualified, phase: s.phase, piece: !!s.activePiece, redBefore: ${rgBase.red}, redAfter: rq.red, bandDiff: bd.diff, ringDiff: ring.diff, ringHue: ring.hue }; })()`);
  ok(rg.gap === 2 && rg.qualified === false && rg.phase === 'playing' && rg.piece && rg.redAfter > rg.redBefore + 4000 && rg.bandDiff > 6000, `红色内晕：距红线 2 行（gap=${rg.gap}）+ 活动块时盘面内边带由外沿向内渐变泛红（红主导像素 ${rg.redBefore} → ${rg.redAfter}，内边带差分 ${rg.bandDiff}）`);
  ok(rg.ringDiff < 800 && rg.ringHue < 180, `未达标高堆不画彩框：外框环带无彩色新增（diff=${rg.ringDiff} / 高饱和 ${rg.ringHue}）`);
  await shot('08d-red-glow-only-v079');
  // 还原盘面，等待红晕淡出
  await evaluate(`(() => { const s = ${S}; const sv = window.__rgSaved; s.board = { ...s.board, cells: sv.cells }; s.activePiece = sv.active; s.lockTimer = sv.lockTimer; s.dropAccum = sv.dropAccum; return true; })()`);
  await sleep(520);
  const rgBack = await evaluate(`(() => { const s = ${S}; const r = window.__smoke.red(window.__smoke.band()); return { topRow: s.board.cells.findIndex((row) => row.some((v) => v !== 0)), red: r.red, cast: !!s.tofuCast, points: s.skills.points }; })()`);
  ok(rgBack.cast === false && rgBack.points === 0 && rgBack.red <= rgBase.red + 400, `移除高堆后红色内晕淡出（盘面内边带红主导像素回到 ${rgBack.red} ≤ 基准 ${rgBase.red}+400）`);

  // =========================================================================
  // 6. 达标：目标卡绿色、终结位点亮、无中心弹窗；尾盘金色 chip
  // =========================================================================
  // 彩框基线：达标前（未达标、无抖动）抓取棋盘外框环带像素
  await evaluate(`(() => { window.__ringPreQual = window.__smoke.ring(); return true; })()`);
  await evaluate(`(() => { const s = ${S}; s.pool.current = s.pool.threshold; window.__geo.dispatch({ type: 'harddrop' }); return true; })()`);
  await waitFor(`(() => { const s = ${S}; return s && s.qualified === true && s.phase === 'playing'; })()`, 3000, '触发达标');
  // v0.79（B）：达标后彩框立即出现并持续（不再限定最后 3 秒），此刻剩余时间约 3 分钟
  await sleep(200);
  const q = await evaluate(`(() => {
    const txt = (sel) => document.querySelector(sel)?.textContent ?? '';
    const s = ${S};
    const ult = document.querySelector('.ult-slot');
    return {
      phase: s.phase, exitOpen: s.exitOpen, unlocked: s.ultimate.unlocked, used: s.ultimate.used,
      goalDone: document.querySelector('.goal-block').classList.contains('is-done'),
      goalState: txt('.goal-state'),
      barPct: document.querySelector('.goal-bar i').style.width,
      clockFinale: document.getElementById('clock').classList.contains('is-finale'),
      clockLabel: txt('#clock-label'),
      clockText: txt('#clock-time'),
      finaleActive: 'finaleActive' in s,
      levelLeft: s.levelTimeLeftMs,
      ult: { tag: ult?.tagName, cls: ult?.className, action: ult?.dataset.action ?? '', text: ult?.innerText ?? '' },
      overlayHidden: document.getElementById('overlay').hidden,
      anyModal: !!document.querySelector('.overlay:not([hidden])'),
      text: document.body.innerText,
    };
  })()`);
  ok(q.phase === 'playing' && q.exitOpen === true && q.unlocked === true && q.used === false, '达标解锁速通终结技，不结束本关');
  ok(q.goalDone && /✓ 已达标 · Enter 速通终结/.test(q.goalState) && /^100(\.0+)?%$/.test(q.barPct ?? ''), `目标卡转绿：✓ 已达标 · Enter 速通终结（进度 ${q.barPct}）`);
  ok(!q.clockFinale && q.clockLabel === '剩余时间' && /^\d\d:\d\d$/.test(q.clockText) && q.finaleActive === false && q.levelLeft > 0 && q.levelLeft < 180000, `取消 10s 收束：顶部计时器保持常规「剩余时间 mm:ss」并继续走表（${q.clockLabel} ${q.clockText}）`);
  ok(q.ult.tag === 'BUTTON' && /ready/.test(q.ult.cls) && q.ult.action === 'ultimate' && /清场 \+\d/.test(q.ult.text) && /速通 ×\d\.\d\d/.test(q.ult.text) && /Enter/.test(q.ult.text), `终结位点亮为可点击按钮（${q.ult.text.replace(/\s+/g, ' ')}）`);
  ok(q.overlayHidden && !q.anyModal, '达标不弹中心全屏 / 大弹窗');
  noOld(q.text, '达标画面');
  // v0.79（B）：彩框断言 —— 达标后、剩余约 3 分钟（远早于最后 3 秒）外框环带即出现主题多色流动彩条
  const qFrame = await evaluate(`(() => { const d = window.__smoke.diff(window.__ringPreQual, window.__smoke.ring()); return { ...d, left: ${S}.levelTimeLeftMs, qualified: ${S}.qualified, phase: ${S}.phase }; })()`);
  ok(qFrame.qualified === true && qFrame.phase === 'playing' && qFrame.left > 60000 && qFrame.diff > 2500 && qFrame.hue > 1200, `达标彩框：达标后立即出现并保持，剩余 ${Math.round(qFrame.left / 1000)}s（远早于最后 3 秒）时外框环带彩色像素 diff=${qFrame.diff} / 高饱和 ${qFrame.hue}`);
  await shot('09a-qualified-frame-v079');

  // v0.79（B）：双框共存 —— 达标彩框（外框，主题多色）与高堆红色内晕（盘面内沿向内渐变）互不取代、同时可见
  const dualSetup = await evaluate(`(() => {
    const s = ${S};
    window.__gSaved = { cells: s.board.cells.map((row) => row.slice()), active: s.activePiece ? { ...s.activePiece } : null, lockTimer: s.lockTimer, dropAccum: s.dropAccum };
    const w = s.board.width;
    window.__gMake = (topRow) => { const rows = Array.from({ length: 20 }, () => new Array(w).fill(0)); const vals = [17, 65, 97]; for (let y = topRow; y < 20; y++) for (let x = 0; x < w - 1; x++) rows[y][x] = vals[(x + y) % 3]; return rows; };
    // 基准：距红线 3 行（不触发红晕），但已达标 → 只有彩框
    s.board = { ...s.board, cells: window.__gMake(5) };
    s.activePiece = { type: 'O', rotation: 0, x: 4, y: 1, colorId: 0 };
    s.lockTimer = 0; s.dropAccum = -1e9;
    return { gapBase: 5 - s.board.redLine, q: s.qualified, phase: s.phase };
  })()`);
  await sleep(260);
  const gBandBase = await evaluate(`(() => { window.__gBandBase = window.__smoke.band(); return window.__smoke.red(window.__gBandBase); })()`);
  // 加高 1 行 → 距红线 2 行：触发条件不变（仅 playing + 有活动块 + gapToRedLine ≤ 2）
  await evaluate(`(() => { const s = ${S}; s.board = { ...s.board, cells: window.__gMake(4) }; s.activePiece = { type: 'O', rotation: 0, x: 4, y: 1, colorId: 0 }; s.lockTimer = 0; s.dropAccum = -1e9; return true; })()`);
  await sleep(420);
  const dual = await evaluate(`(() => { const s = ${S}; const band = window.__smoke.band(); const rq = window.__smoke.red(band); const bd = window.__smoke.diff(window.__gBandBase, band); const ring = window.__smoke.diff(window.__ringPreQual, window.__smoke.ring()); const topRow = s.board.cells.findIndex((r) => r.some((v) => v !== 0)); return { topRow, gap: topRow - s.board.redLine, q: s.qualified, phase: s.phase, piece: !!s.activePiece, shake: window.__geo.getShakeState(), redBefore: ${gBandBase.red}, redAfter: rq.red, bandDiff: bd.diff, ringDiff: ring.diff, ringHue: ring.hue }; })()`);
  ok(dual.gap === 2 && dual.q === true && dual.phase === 'playing' && dual.piece && dual.redAfter > dual.redBefore + 4000 && dual.bandDiff > 6000, `双框共存·红晕在内：达标 + 高堆距红线 2 行（gap=${dual.gap}）时盘面内边带泛红（红主导像素 ${dual.redBefore} → ${dual.redAfter}，内边带差分 ${dual.bandDiff}）`);
  ok(dual.ringDiff > 2500 && dual.ringHue > 1200, `双框共存·彩框在外：同一帧外框环带仍为彩色流动彩条（diff=${dual.ringDiff} / 高饱和 ${dual.ringHue}），两框独立同时可见`);
  await shot('09c-dual-frame-v079');
  // 还原达标后的盘面与活动块，等待红晕淡出
  await evaluate(`(() => { const s = ${S}; const sv = window.__gSaved; s.board = { ...s.board, cells: sv.cells }; s.activePiece = sv.active; s.lockTimer = sv.lockTimer; s.dropAccum = sv.dropAccum; return true; })()`);
  await sleep(480);

  await evaluate(`(() => { const s = ${S}; s.levelTimeLeftMs = 30000; return true; })()`);
  await waitFor(`(() => { const s = ${S}; return s.tailMul > 1.5; })()`, 1500, '尾盘倍率生效');
  await sleep(180);
  const mulNow = await evaluate(`(${S}).multiplier`);
  const tail = await evaluate(`(() => { const s = ${S}; return { tail: s.tailMul, leftMul: !!document.querySelector('.mul-block'), factorChips: document.querySelectorAll('.factor-chip').length, entryVal: document.getElementById('mul-entry-val')?.textContent ?? '', text: document.body.innerText }; })()`);
  ok(Math.abs(tail.tail - 1.6) < 1e-9 && !tail.leftMul && tail.factorChips === 0 && tail.entryVal === '×' + mulNow.toFixed(2), `尾盘生效：tailMul=1.60，左栏无旧倍率块/因子 chip，顶栏总倍率入口同步 ${tail.entryVal}`);
  noOld(tail.text, '尾盘画面');
  const gq = await geom();
  hudLayoutChecks(gq, '达标 + 终结位点亮');
  await shot('09-qualified-tail-v079');

  // v0.79（B/C）：达标状态下进入最后 3 秒 —— 彩框保持（达标后持续），棋盘抖动升为强档，无中央数字、不提前结束
  await evaluate(`(() => { const s = ${S}; s.levelTimeLeftMs = 2900; return true; })()`);
  await waitFor(`(${S}).lastTickFired >= 1`, 1500, '进入最后 3 秒（lastTick n=3 已触发）');
  await sleep(160);
  const last3 = await evaluate(`(() => { const s = ${S}; const d = window.__smoke.diff(window.__ringPreQual, window.__smoke.ring()); return { diff: d.diff, hue: d.hue, cls: document.getElementById('clock').className, label: document.getElementById('clock-label').textContent, text: document.getElementById('clock-time').textContent, fired: s.lastTickFired, left: s.levelTimeLeftMs, phase: s.phase, countdownShown: document.querySelectorAll('.countdown.show').length, qualified: s.qualified }; })()`);
  ok(last3.qualified === true && last3.diff > 2500 && last3.hue > 1200, `达标后最后 3 秒：彩框继续保持显示（外框环带 diff=${last3.diff} / 高饱和 ${last3.hue}）`);
  ok(!/is-finale/.test(last3.cls) && last3.label === '剩余时间' && /^00:0[23]$/.test(last3.text) && last3.phase === 'playing' && last3.fired >= 1 && last3.countdownShown === 0 && last3.left > 0, `最后 3 秒不显示中央 3/2/1 数字、不提前结束本关（${last3.label} ${last3.text}，lastTickFired=${last3.fired}）`);
  await checkShake(2, '最后 3 秒（强档）');
  await shot('09b-last3s-qualified-frame-v079');
  const last3b = await evaluate(`(() => { const s = ${S}; return { left: s.levelTimeLeftMs, phase: s.phase, fired: s.lastTickFired }; })()`);
  ok(last3b.phase === 'playing' && last3b.left < last3.left, `最后 3 秒提示期间本关继续正常走表（${Math.round(last3.left)} → ${Math.round(last3b.left)}）`);

  await evaluate(`(() => { const s = ${S}; s.levelTimeLeftMs = s.levelTimeLimitMs; s.lockTimer = -60000; s.dropAccum = 0; return true; })()`);
  await sleep(180);
  const beforeUlt = await evaluate(`(() => { const s = ${S}; let cells = 0; for (const r of s.board.cells) for (const v of r) if (v !== 0) cells++; const sh = window.__geo.getShakeState(); return { cells, score: s.score, left: s.levelTimeLeftMs, tail: s.tailMul, factorChips: document.querySelectorAll('.factor-chip').length, shake: { level: sh.level, x: sh.x, y: sh.y } }; })()`);
  ok(beforeUlt.tail === 1 && beforeUlt.factorChips === 0, '剩余时间复位后尾盘倍率回落为 ×1.00');
  ok(beforeUlt.shake.level === 0 && beforeUlt.shake.x === 0 && beforeUlt.shake.y === 0, `剩余时间回到 >10 秒后棋盘抖动归 0（level=${beforeUlt.shake.level}，偏移 ${beforeUlt.shake.x}/${beforeUlt.shake.y}）`);
  const expectUlt = Math.min(5000, Math.round(beforeUlt.cells * 10 * Math.min(2.5, 1 + Math.floor(beforeUlt.left / 5000) * 0.05)));
  await click('.ult-slot.ready');
  await sleep(180);
  const afterUlt = await evaluate(`(() => { const s = ${S}; let cells = 0; for (const r of s.board.cells) for (const v of r) if (v !== 0) cells++; return { phase: s.phase, endedBy: s.endedBy, used: s.ultimate.used, gain: s.ultimate.gain, ultGain: s.ultimateGain, bonus: s.rewardBonus, score: s.score, cells, hist: s.levelHistory.map((r) => ({ lv: r.level, by: r.endedBy, b: r.timeBonus })) }; })()`);
  ok(afterUlt.phase === 'transitioning' || afterUlt.phase === 'cardPick', `点击终结位按钮进入结算转场（phase=${afterUlt.phase}）`);
  ok(afterUlt.endedBy === 'ultimate' && afterUlt.hist[0]?.by === 'ultimate', '逐关记录 endedBy=ultimate');
  ok(afterUlt.used === true && afterUlt.gain === expectUlt && afterUlt.ultGain === expectUlt && afterUlt.bonus === expectUlt, `速通结算分 = ${expectUlt}（ultimate.gain=${afterUlt.gain} / 累计=${afterUlt.ultGain}）`);
  ok(afterUlt.score === beforeUlt.score + expectUlt && afterUlt.cells === 0, `结算分计入总分并清空棋盘（${beforeUlt.score} → ${afterUlt.score}，剩余格 ${afterUlt.cells}）`);
  await shot('10-transition-v079');

  // =========================================================================
  // 7. 选牌页：标签 / 刷新 / 键盘选牌 → 第 2 关
  // =========================================================================
  await waitFor(phaseIs('cardPick'), 12000, '转场后出现选牌页');
  await sleep(220);
  const pick = await evaluate(`(() => {
    const txt = (sel) => document.querySelector(sel)?.textContent ?? '';
    const cards = Array.from(document.querySelectorAll('.pick-card')).map((c) => ({ idx: c.dataset.index, action: c.dataset.action, cls: c.className, tag: c.querySelector('.pick-tag')?.textContent ?? '', tagCls: c.querySelector('.pick-tag')?.className ?? '', school: c.querySelector('.pick-school')?.textContent ?? '', name: c.querySelector('.pick-name')?.textContent ?? '', desc: c.querySelector('.pick-desc')?.textContent ?? '', key: c.querySelector('.pick-key')?.textContent ?? '' }));
    return {
      mode: document.getElementById('overlay').className,
      title: txt('.pick-head h2'), kicker: txt('.pick-head .modal-kicker'), meta: txt('.pick-meta'),
      hint: txt('.pick-hint'),
      slots: Array.from(document.querySelectorAll('.pick-slot')).map((s) => ({ cls: s.className, tag: s.tagName })),
      cards, offer: (${S}).offer, flow: (${S}).flow,
      reroll: (() => { const b = document.querySelector('[data-action="reroll"]'); return { text: b?.textContent ?? '', disabled: b?.disabled ?? false }; })(),
      text: document.body.innerText,
    };
  })()`);
  ok(/mode-pick/.test(pick.mode), '选牌页为弹层（背景 HUD 模糊）');
  ok(/第 1 关通过/.test(pick.kicker) && pick.title === '选择一项增益' && /卡牌槽 0\/4/.test(pick.meta), `选牌页标题与槽位计数（${pick.kicker} · ${pick.title} · ${pick.meta}）`);
  ok(pick.slots.length === 4 && pick.slots.every((s) => /is-empty/.test(s.cls)), '选牌顶部 4 个空槽');
  ok(/选择一张牌装入第一个空槽/.test(pick.hint), '未满时提示直接选牌');
  ok(pick.cards.length === 3, '三选一共 3 张牌');
  ok(pick.cards.map((c) => c.key).join('|') === '按 1 选择|按 2 选择|按 3 选择', '每张牌底部标注 按 1/2/3 选择');
  ok(pick.cards.every((c) => ['关键', '支撑', '通用'].includes(c.tag) && c.name.length > 0 && c.desc.length > 6), `每张牌有 关键/支撑/通用 标签 + 卡名 + 描述（${pick.cards.map((c) => `${c.tag}:${c.name}`).join(' / ')}）`);
  ok(pick.cards.every((c) => (c.tag === '关键' && /is-key/.test(c.tagCls) && /is-key/.test(c.cls)) || (c.tag === '支撑' && /is-support/.test(c.tagCls) && /is-support/.test(c.cls)) || (c.tag === '通用' && /is-general/.test(c.tagCls) && /is-general/.test(c.cls))), '标签样式与文案一致（关键金 / 支撑绿 / 通用灰，不只靠颜色）');
  ok(pick.cards.every((c) => /平整流 · 本流派|通用/.test(c.school)), `流派标签只用 平整/多消/连消/通用（${pick.cards.map((c) => c.school).join(' / ')}）`);
  ok(pick.cards.some((c) => /本流派/.test(c.school)) && pick.cards.some((c) => c.tag === '通用'), '本次选牌至少 1 张本流派牌 + 1 张通用牌');
  ok(/刷新 \(R\) · 剩余 3/.test(pick.reroll.text) && pick.reroll.disabled === false, `刷新按钮显示剩余次数（${pick.reroll.text}）`);
  noOld(pick.text, '选牌页');
  ok(!/补全流|连锁流|倍率流|场地流|濒死流|五流派/.test(pick.text), '选牌页不含旧五流派命名');
  await shot('11-cardpick-v079');
  await click('[data-action="reroll"]');
  await sleep(200);
  const pick2 = await evaluate(`(() => { const s = ${S}; return { left: s.rerollsLeft, btn: document.querySelector('[data-action="reroll"]')?.textContent ?? '', cards: document.querySelectorAll('.pick-card').length }; })()`);
  ok(pick2.left === 2 && /剩余 2/.test(pick2.btn) && pick2.cards === 3, `刷新生效：剩余次数 3→2（${pick2.btn}）`);
  await key('Digit1', '1', 49);
  await waitFor(phaseIs('countdown'), 2500, '选牌后倒计时');
  await waitFor(phaseIs('playing'), 6000, '第 2 关开始');
  await sleep(220);
  const lv2 = await evaluate(`(() => {
    const s = ${S};
    const txt = (sel) => document.querySelector(sel)?.textContent ?? '';
    return {
      lv: s.levelIndex, thr: s.pool.threshold, cur: s.pool.current, left: s.levelTimeLeftMs, limit: s.levelTimeLimitMs,
      q: s.qualified, exit: s.exitOpen, endedBy: s.endedBy, points: s.skills.points, gauge: s.skills.gauge,
      ultUnlocked: s.ultimate.unlocked, ultUsed: s.ultimate.used, undo: s.undo, tail: s.tailMul,
      reward: s.rewardBonus, ultGain: s.ultimateGain, cards: s.cards.owned.map((c) => c.id),
      goalOf: txt('.goal-of'), goalState: txt('.goal-state'), cardsCount: txt('.cards-count'),
      filled: Array.from(document.querySelectorAll('.card-slot:not(.is-empty)')).map((e) => ({ cls: e.className, tag: e.querySelector('.card-tag')?.textContent, name: e.querySelector('.card-name')?.textContent, desc: e.querySelector('.card-desc')?.textContent ?? '', stack: e.querySelector('.card-stack')?.textContent })),
      empty: document.querySelectorAll('.card-slot.is-empty').length,
      ultCls: document.querySelector('.ult-slot')?.className,
      skills: Array.from(document.querySelectorAll('.skill-btn')).map((b) => b.classList.contains('is-disabled')),
    };
  })()`);
  ok(lv2.lv === 2 && lv2.thr === 3500 && lv2.cur === 0, `进入第 2 关：阈值 3500（实际 ${lv2.thr}）`);
  ok(lv2.left > 178000 && lv2.left <= 180000 && lv2.limit === 180000, `第 2 关满格起表（${Math.round(lv2.left)}/${lv2.limit}）`);
  ok(lv2.q === false && lv2.exit === false && lv2.endedBy === undefined && lv2.ultUnlocked === false && lv2.ultUsed === false && lv2.tail === 1, '新关达标 / 终结 / 尾盘状态复位');
  ok(lv2.points === 0 && lv2.gauge === 0 && lv2.undo === null && lv2.skills.every(Boolean), '技能槽与技能点每关清零，技能按钮回到禁用');
  ok(lv2.reward === expectUlt && lv2.ultGain === expectUlt, `速通结算分跨关累计保留（${lv2.reward}）`);
  ok(lv2.cards.length === 1 && lv2.filled.length === 1 && lv2.empty === 3 && lv2.cardsCount === '1/4', `左栏卡牌 1/4：已选 1 张 + 3 空槽（${lv2.cardsCount}）`);
  ok(/^\s*(关键|支撑|通用)\s*$/.test(lv2.filled[0].tag ?? '') && lv2.filled[0].name.length > 0 && lv2.filled[0].desc.length >= 4 && /^×1$/.test(lv2.filled[0].stack ?? ''), `卡牌槽显示标签/名称/效果描述/层数（${lv2.filled[0].tag} · ${lv2.filled[0].name} · ${lv2.filled[0].desc.slice(0, 12)}… · ${lv2.filled[0].stack}）`);
  ok(lv2.goalOf === '/ 3,500' && /距目标还差 3,500/.test(lv2.goalState), '左栏目标随关卡更新为 3,500');
  ok(/locked/.test(lv2.ultCls ?? ''), '第 2 关终结位重新锁定占位');
  await shot('12-level2-v079');

  // =========================================================================
  // 8. 槽满替换（构造 cardPick：4 槽已满，先选槽位再点牌）
  // =========================================================================
  await evaluate(`(() => { const s = ${S};
    s.cards = { owned: [{ id: 'f1', stack: 1 }, { id: 'm3', stack: 1 }, { id: 'g1', stack: 1 }, { id: 'c1', stack: 1 }], slots: 4 };
    s.offer = ['m1', 'f5', 'g4']; s.rerollsLeft = 1; s.levelIndex = 3; s.phase = 'cardPick';
    s.pool = { ...s.pool, current: 0, threshold: 3800 };
    return true; })()`);
  await waitFor(`document.querySelector('.pick-screen') !== null && (document.querySelector('.pick-meta')?.textContent ?? '').includes('4/4')`, 2500, '槽满选牌页渲染');
  await sleep(160);
  const fullPick = await evaluate(`(() => {
    const txt = (sel) => document.querySelector(sel)?.textContent ?? '';
    return {
      kicker: txt('.pick-head .modal-kicker'), meta: txt('.pick-meta'), hint: txt('.pick-hint'),
      slots: Array.from(document.querySelectorAll('.pick-slot')).map((s) => ({ tag: s.tagName, action: s.dataset.action ?? '', slot: s.dataset.slot ?? '', cls: s.className, flag: s.querySelector('.pick-slot-flag')?.textContent ?? '', name: s.querySelector('.pick-slot-name')?.textContent ?? '' })),
    };
  })()`);
  ok(/第 2 关通过/.test(fullPick.kicker) && /卡牌槽 4\/4/.test(fullPick.meta), `槽满场景标题与计数（${fullPick.kicker} · ${fullPick.meta}）`);
  ok(fullPick.slots.length === 4 && fullPick.slots.every((s) => s.tag === 'BUTTON' && s.action === 'slot'), '4 个已选槽位可点击选择替换');
  ok(fullPick.slots.every((s) => !s.cls.includes('sel') && /点击选择/.test(s.flag)), '槽满时不自动预选槽位（4 槽均「点击选择」，需玩家明确点选）');
  await shot('13-cardpick-full-v079');
  // 未选槽位时点牌 / 按 Enter 都不发生替换（不误选、不改卡组）
  await click('.pick-card[data-index="0"]');
  await sleep(140);
  const noSlot = await evaluate(`(() => ({ phase: ${S}.phase, owned: ${S}.cards.owned.map((c) => c.id).join(','), offer: ${S}.offer.join(','), hint: document.querySelector('.pick-hint')?.textContent ?? '' }))()`);
  ok(noSlot.phase === 'cardPick' && noSlot.owned === 'f1,m3,g1,c1' && noSlot.offer.length > 0 && /卡牌槽已满/.test(noSlot.hint), '槽满未选槽位时点击卡牌不替换（提示仍要求先选槽位）');
  const pickAct = await evaluate(`(() => { const b = document.querySelector('.pick-actions .pick-cancel'); const t = b?.innerText ?? ''; return { text: t, action: b?.dataset.action ?? '', main: b?.querySelector('.pick-cancel-main')?.textContent ?? '', sub: b?.querySelector('.pick-cancel-sub')?.textContent ?? '' }; })()`);
  ok(pickAct.action === 'cancel-pick' && pickAct.main === '取消（不替换）' && pickAct.sub === '保留当前卡组', `槽满选牌页有显眼「取消（不替换）」按钮与「保留当前卡组」说明（${pickAct.main} · ${pickAct.sub}）`);
  ok(/卡牌槽已满/.test(fullPick.hint) && /选择要替换的卡/.test(fullPick.hint), `槽满提示（${fullPick.hint}）`);
  await click('.pick-slot[data-slot="2"]');
  await sleep(140);
  const sel2 = await evaluate(`(() => Array.from(document.querySelectorAll('.pick-slot')).map((s) => (s.classList.contains('sel') ? '1' : '0') + ':' + (s.querySelector('.pick-slot-flag')?.textContent ?? '')).join('|'))()`);
  ok(sel2 === '0:点击选择|0:点击选择|1:将替换此槽|0:点击选择', `点击槽 3 后选中态转移（${sel2}）`);
  await click('.pick-card[data-index="0"]');
  await waitFor(phaseIs('countdown'), 2500, '槽满选牌后进入倒计时');
  await waitFor(phaseIs('playing'), 6000, '第 3 关开始');
  await sleep(220);
  const afterRep = await evaluate(`(() => { const s = ${S}; return { owned: s.cards.owned.map((c) => c.id), lv: s.levelIndex, thr: s.pool.threshold, tags: Array.from(document.querySelectorAll('.card-slot')).map((e) => (e.classList.contains('is-empty') ? '空' : e.querySelector('.card-tag')?.textContent + ':' + e.querySelector('.card-name')?.textContent)), empty: document.querySelectorAll('.card-slot.is-empty').length }; })()`);
  ok(afterRep.owned.join(',') === 'f1,m3,m1,c1' && afterRep.empty === 0, `替换槽 3（索引 2）为 m1：卡牌槽保持 4 张且位置正确（${afterRep.owned.join(' / ')}）`);
  ok(afterRep.lv === 3 && afterRep.thr === 3800, `进入第 3 关：阈值 3800（实际 ${afterRep.thr}）`);
  ok(afterRep.tags.join('|') === '关键:刀尖舔血|支撑:装填|关键:四行专家|关键:续拍', `左栏 2×2 槽位标签/名称正确（${afterRep.tags.join(' / ')}）`);
  // v0.79（H）：4/4 卡槽时卡名 / Buff 效果文字 / 层数完整可见不截断，不溢出
  const g4 = await geom();
  hudLayoutChecks(g4, '局内 4 卡');
  const cardFitExpr = `(() => Array.from(document.querySelectorAll('.card-slot:not(.is-empty)')).map((el) => { const d = el.querySelector('.card-desc'); const r = el.getBoundingClientRect(); const dr = d ? d.getBoundingClientRect() : null; return { name: el.querySelector('.card-name')?.textContent ?? '', stack: el.querySelector('.card-stack')?.textContent ?? '', desc: d?.textContent ?? '', descFull: !!d && !!dr && d.scrollHeight <= d.clientHeight + 1 && d.scrollWidth <= d.clientWidth + 1 && dr.bottom <= r.bottom + 1 && dr.top >= r.top - 1 && dr.right <= r.right + 1, inside: el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1 && r.right <= innerWidth && r.bottom <= innerHeight }; }))()`;
  const cardFit = await evaluate(cardFitExpr);
  ok(cardFit.length === 4 && cardFit.every((c) => c.name && c.stack && c.desc.length >= 4 && c.descFull && c.inside), `4/4 卡槽：卡名 / Buff 效果文字 / 层数完整可见不截断（${cardFit.map((c) => c.name + ':' + c.desc.length + '字').join(' / ')}）`);
  await shot('13b-playing-4cards-v079');
  await setViewport(1100, 680);
  await sleep(200);
  const g4s = await geom();
  fitChecks(g4s, '4 卡 1100×680');
  hudLayoutChecks(g4s, '4 卡 1100×680');
  const cardFitS = await evaluate(cardFitExpr);
  ok(cardFitS.length === 4 && cardFitS.every((c) => c.descFull && c.inside), '1100×680 下 4/4 卡槽仍完整显示不溢出');
  await shot('13c-playing-4cards-1100x680-v079');
  await setViewport(1400, 960);
  await sleep(200);

  // =========================================================================
  // 9. 气泡说明：卡牌 / 流派被动（倍率改为顶栏入口 + 独立倍率详情页）
  // =========================================================================
  await click('.card-slot[data-pop="card:0"]');
  await sleep(90);
  const pcard = await evaluate(`(() => { const p = document.getElementById('popover'); return { hidden: p.hidden, text: p.innerText }; })()`);
  ok(!pcard.hidden && /刀尖舔血/.test(pcard.text) && /关键牌/.test(pcard.text) && /危险区 \+1 行/.test(pcard.text) && /当前层数 ×1/.test(pcard.text), '点击卡牌槽弹出说明气泡（名称 / 标签 / 效果 / 层数）');
  await shot('14-card-popover-v079');
  await clickNot('.brand');
  ok(await evaluate(`document.querySelector('[data-pop="mul"]') === null && document.querySelectorAll('.mul-block').length === 0`), '旧倍率气泡与左栏大块倍率已移除（倍率改为顶栏入口 + 独立倍率详情页）');
  await click('.flow-passive');
  await sleep(90);
  const pflow = await evaluate(`(() => { const p = document.getElementById('popover'); return { hidden: p.hidden, text: p.innerText }; })()`);
  ok(!pflow.hidden && /平整流/.test(pflow.text) && /常驻被动：零洞基准 ×1\.1/.test(pflow.text) && /不可更换/.test(pflow.text), '点击流派被动弹出气泡（被动 / 关键牌 / 不可更换）');
  await clickNot('.brand');

  // =========================================================================
  // 10. 第 3 关时间到未达标 → 结算页
  // =========================================================================
  await evaluate(`(() => { const s = ${S}; s.levelTimeLeftMs = 250; return true; })()`);
  await waitFor(phaseIs('gameOver'), 3000, '时间到未达标进入结算');
  await sleep(280);
  const res = await evaluate(`(() => {
    const txt = (sel) => document.querySelector(sel)?.textContent ?? '';
    const s = ${S};
    const rc = s.result;
    return {
      mode: document.getElementById('overlay').className,
      lite: document.getElementById('hud-layer').classList.contains('is-lite'),
      title: txt('.result-top h2'), sub: txt('.result-sub'),
      score: txt('.result-score b'), rating: txt('.result-rating b'),
      extra: document.querySelector('.result-extra')?.innerText ?? null,
      grid: Array.from(document.querySelectorAll('.result-grid div')).map((d) => d.innerText.replace(/\\n/g, ':')),
      hsText: txt('.result-highscore'), hsBeaten: document.querySelector('.result-highscore')?.classList.contains('beaten') ?? false,
      rows: Array.from(document.querySelectorAll('.result-levels tbody tr')).map((tr) => Array.from(tr.children).map((td) => td.textContent)),
      chips: Array.from(document.querySelectorAll('.result-chip')).map((c) => c.className + ':' + c.innerText),
      actions: Array.from(document.querySelectorAll('.result-actions button')).map((b) => b.dataset.action + ':' + b.textContent),
      actionsHint: txt('.result-actions-hint'),
      result: { cause: rc?.cause, score: rc?.score, rating: rc?.rating, timeBonus: rc?.timeBonus, levelsCleared: rc?.levelsCleared, reached: rc?.reachedLevel, totalLines: rc?.totalLines, maxCombo: rc?.maxCombo, maxChain: rc?.maxChain, cards: rc?.cards },
      store: { hs: !!localStorage.getItem('tetris-roguelite/highscore/v2'), run: !!localStorage.getItem('tetris-roguelite/run/v5') },
      text: document.body.innerText,
    };
  })()`);
  ok(/mode-result/.test(res.mode) && res.lite, '结算页为整页结果画面（顶栏 / 侧栏隐藏）');
  ok(res.result.cause === 'timeUpUnqualified' && /时间到 · 未达标/.test(res.title) && /未达标/.test(res.sub), `结算主标题：${res.title}`);
  ok(res.score === Number(res.result.score).toLocaleString('en-US') && res.rating === '—', `主数字：总分 ${res.score} / 评级 ${res.rating}`);
  ok(res.extra !== null && /速通结算分/.test(res.extra) && /\+[\d,]+/.test(res.extra), `速通结算分 >0 时作为小卡显示（${res.extra?.replace(/\s+/g, ' ')}）`);
  ok(res.grid.length === 6 && ['到达关卡', '最高 Combo', '最长连锁', '消行', '用时', '已通关'].every((k, i) => res.grid[i].startsWith(k)), `二级数字 6 项（${res.grid.map((g) => g.split(':')[0]).join('/')}）`);
  ok(res.rows.length === 2 && res.rows[0].some((c) => /速通终结 \+/.test(c)) && res.rows[1].some((c) => /时间到未达标/.test(c)), `逐关记录表保留：第 1 关速通终结 +，第 3 关时间到未达标（${res.rows.length} 行）`);
  ok(res.chips.length === 4 && res.chips.some((c) => c.includes('is-key')) && res.chips.some((c) => c.includes('is-support')), `本局卡牌 4 个 chip（带关键/支撑标签）`);
  ok(res.actions.includes('restart:再来一局') && res.actions.includes('to-menu:返回主菜单'), `结算按钮：${res.actions.join(' / ')}`);
  ok(/流派选择/.test(res.actionsHint) && /平整流/.test(res.actionsHint), `结算页提示「再来一局先弹出流派选择（默认上一局流派）」（${res.actionsHint}）`);
  ok(res.store.hs && res.store.run, '本机最高分 highscore/v2 与 run/v5 存档已落盘');
  ok(res.hsText.length > 0 && /本机最高分|新纪录/.test(res.hsText), `最高分展示（${res.hsText.replace(/\s+/g, ' ').slice(0, 40)}…）`);
  noOld(res.text, '结算页');
  await shot('16-result-v079');

  // =========================================================================
  // 11. 再来一局（零跨局留存）→ 暂停面板（设置 / 帮助 / 放弃二次确认）
  // =========================================================================
  // v0.79（G）：结算页按 Enter 先打开流派选择层（不静默重启）
  await key('Enter', 'Enter', 13);
  await waitFor(`document.querySelector('.mode-restart-flow .restart-flow-card') !== null`, 2500, 'Enter 打开流派选择层');
  await sleep(160);
  const rf0 = await evaluate(`(() => { const s = ${S}; return { phase: s.phase, cls: document.getElementById('overlay').className, cards: Array.from(document.querySelectorAll('.restart-flow-card .flow-card')).map((c) => ({ flow: c.dataset.flow, sel: c.classList.contains('selected'), pressed: c.getAttribute('aria-pressed'), check: c.querySelector('.flow-card-check')?.textContent ?? '', text: c.innerText })), title: document.querySelector('.restart-flow-card h2')?.textContent ?? '', sub: document.querySelector('.restart-flow-sub')?.textContent ?? '', cancel: !!document.querySelector('[data-action="restart-cancel"]'), confirm: document.querySelector('[data-action="restart-confirm"]')?.textContent ?? '', text: document.getElementById('overlay').innerText }; })()`);
  ok(rf0.phase === 'gameOver' && /mode-result/.test(rf0.cls) && /mode-restart-flow/.test(rf0.cls), '结算页按 Enter 只打开流派选择层（仍停留在结算态，不静默重启）');
  ok(rf0.title === '选择新一局的流派' && rf0.cards.length === 3 && rf0.cards.map((c) => c.flow).join(',') === 'flat,multi,combo' && rf0.cancel && /开始新一局/.test(rf0.confirm), `流派选择层：三流派卡 + 开始新一局 + 返回（${rf0.title}）`);
  ok(rf0.cards[0].sel && rf0.cards[0].pressed === 'true' && !rf0.cards[1].sel && !rf0.cards[2].sel && /已选/.test(rf0.cards[0].check) && /平整流/.test(rf0.sub), '默认高亮上一局流派（平整流），可改选');
  noOld(rf0.text, '再来一局流派选择层');
  await shot('16b-restart-flow-v079');
  await click('.restart-flow-card .flow-card[data-flow="multi"]');
  await sleep(140);
  const rf1 = await evaluate(`(() => ({ sel: Array.from(document.querySelectorAll('.restart-flow-card .flow-card')).map((c) => c.dataset.flow + ':' + (c.classList.contains('selected') ? '1' : '0')).join(','), phase: ${S}.phase, sub: document.querySelector('.restart-flow-sub')?.textContent ?? '' }))()`);
  ok(rf1.sel === 'flat:0,multi:1,combo:0' && rf1.phase === 'gameOver' && /当前选择：多消流/.test(rf1.sub), `点击流派卡可改选（${rf1.sel}）`);
  await click('[data-action="restart-cancel"]');
  await sleep(160);
  const rfBack = await evaluate(`(() => ({ phase: ${S}.phase, cls: document.getElementById('overlay').className, resultTitle: document.querySelector('.result-top h2')?.textContent ?? '', flow: ${S}.flow, restart: !!document.querySelector('.result-actions [data-action="restart"]') }))()`);
  ok(rfBack.phase === 'gameOver' && /mode-result/.test(rfBack.cls) && !/mode-restart-flow/.test(rfBack.cls) && rfBack.resultTitle === '时间到 · 未达标' && rfBack.flow === 'flat' && rfBack.restart, '返回结算页：结果与流派未变');
  // 再来一局 → 默认高亮上一局流派 → 改选多消流 → 开始新一局
  await click('.result-actions [data-action="restart"]');
  await waitFor(`document.querySelector('.mode-restart-flow .restart-flow-card') !== null`, 2500, '再来一局打开流派选择层');
  await sleep(140);
  const rf2 = await evaluate(`Array.from(document.querySelectorAll('.restart-flow-card .flow-card')).map((c) => c.dataset.flow + ':' + (c.classList.contains('selected') ? '1' : '0')).join(',')`);
  ok(rf2 === 'flat:1,multi:0,combo:0', `再来一局不直接开局，默认高亮上一局流派（${rf2}）`);
  await click('.restart-flow-card .flow-card[data-flow="multi"]');
  await sleep(120);
  await click('[data-action="restart-confirm"]');
  await waitFor(`(() => { const s = ${S}; return !!s && (s.phase === 'countdown' || s.phase === 'playing'); })()`, 3000, '确认后开始新一局');
  await waitFor(phaseIs('playing'), 6000, '新局进入 playing');
  await sleep(220);
  const fresh = await evaluate(`(() => { const s = ${S}; return { lv: s.levelIndex, thr: s.pool.threshold, score: s.score, bonus: s.rewardBonus, ultGain: s.ultimateGain, q: s.qualified, cards: s.cards.owned.length, points: s.skills.points, gauge: s.skills.gauge, ult: s.ultimate.unlocked || s.ultimate.used, flow: s.flow, lm4: s.buffs.lineMul4, lm2: s.buffs.lineMul2, badge: document.getElementById('flow-badge')?.textContent ?? '', badgeCls: document.getElementById('flow-badge')?.className ?? '', scoreEl: document.querySelector('.total-value')?.textContent, goalOf: document.querySelector('.goal-of')?.textContent }; })()`);
  ok(fresh.lv === 1 && fresh.thr === 3200 && fresh.score === 0 && fresh.bonus === 0 && fresh.ultGain === 0 && fresh.q === false && fresh.cards === 0 && fresh.points === 0 && fresh.gauge === 0 && fresh.ult === false, '再来一局清零：关卡 / 总分 / 结余 / 卡牌 / 技能点 / 终结技');
  ok(fresh.flow === 'multi' && Math.abs(fresh.lm4 - 0.3) < 1e-9 && Math.abs(fresh.lm2 - 0.1) < 1e-9 && fresh.badge === '多消流' && /flow-multi/.test(fresh.badgeCls) && fresh.scoreEl === '0' && fresh.goalOf === '/ 3,200', `引擎按玩家所选流派启动：多消流被动真实生效（flow=${fresh.flow}，lineMul4=${fresh.lm4}，徽章 ${fresh.badge}）`);

  // =========================================================================
  // 11b. v0.79（C）：剩余 10 秒起中央棋盘抖动（>10s 归 0；10s–3s 轻档 level 1；≤3s 强档 level 2；
  //      仅 playing；暂停 / 倒计时归 0；恢复按剩余时间继续、不累积）；HUD 稳定不随棋盘抖动。
  //      同段验证「未达标最后 3 秒」不出现彩框（彩框只在达标后出现）、lastTick 3/2/1 音照常。
  // =========================================================================
  const hudRectExpr = `(() => { const r = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return [Math.round(b.left * 10) / 10, Math.round(b.top * 10) / 10, Math.round(b.width * 10) / 10, Math.round(b.height * 10) / 10]; }; const sh = window.__geo.getShakeState(); return { shake: { level: sh.level, x: sh.x, y: sh.y }, brand: r('.brand'), clock: r('.clock'), actions: r('.top-actions'), left: r('.panel-left'), right: r('.panel-right'), appTransform: getComputedStyle(document.getElementById('app')).transform, layerTransform: getComputedStyle(document.getElementById('hud-layer')).transform, leftMs: ${S}.levelTimeLeftMs, clockText: document.getElementById('clock-time').textContent }; })()`;
  await sleep(140);
  const hud0 = await evaluate(hudRectExpr);
  ok(hud0.shake.level === 0 && hud0.shake.x === 0 && hud0.shake.y === 0, `剩余 ${Math.round(hud0.leftMs / 1000)}s（>10 秒）：棋盘抖动档位 level=0（偏移 ${hud0.shake.x} / ${hud0.shake.y}）`);
  // >10s → 0（刚开局 ~180s 已验）；进入 10s–3s：level 1 轻档
  await evaluate(`(() => { window.__ringClean = window.__smoke.ring(); const s = ${S}; s.levelTimeLeftMs = 9800; return true; })()`);
  await sleep(180);
  const j1 = await checkShake(1, '剩余 10 秒～3 秒（轻档）');
  await shot('09e-shake-10s-v079');
  const hud1 = await evaluate(hudRectExpr);
  ok(hud1.shake.level === 1 && hud1.leftMs <= 9800 && hud1.leftMs > 3000, `10s–3s 轻档生效（剩余 ${Math.round(hud1.leftMs)}ms，level=${hud1.shake.level}）`);
  ok(JSON.stringify([hud1.brand, hud1.clock, hud1.actions, hud1.left, hud1.right]) === JSON.stringify([hud0.brand, hud0.clock, hud0.actions, hud0.left, hud0.right]) && hud1.appTransform === hud0.appTransform && hud1.layerTransform === hud0.layerTransform, `HUD 不随棋盘抖动：品牌 / 计时 / 按钮 / 左右栏位置与舞台变换均不变（app=${hud1.appTransform}，layer=${hud1.layerTransform}，计时 ${hud1.clockText}）`);

  // 未达标进入最后 3 秒：不出现彩框（无最后 3 秒限定彩条）、无红色内晕；lastTick 照常、棋盘强档抖动
  await evaluate(`(() => { const s = ${S}; s.levelTimeLeftMs = 2900; return true; })()`);
  await waitFor(`(${S}).lastTickFired >= 1`, 1500, '未达标最后 3 秒：lastTick n=3 已触发');
  await sleep(180);
  const j2 = await checkShake(2, '未达标最后 3 秒（强档）');
  const noFrame = await evaluate(`(() => { const s = ${S}; const ring = window.__smoke.diff(window.__ringClean, window.__smoke.ring()); const bandR = window.__smoke.red(window.__smoke.band()); return { diff: ring.diff, hue: ring.hue, red: bandR.red, qualified: s.qualified, phase: s.phase, left: s.levelTimeLeftMs, fired: s.lastTickFired, countdownShown: document.querySelectorAll('.countdown.show').length, clockText: document.getElementById('clock-time').textContent }; })()`);
  ok(noFrame.qualified === false && noFrame.phase === 'playing' && noFrame.diff < 4500 && noFrame.hue < 150 && noFrame.red < 5000, `未达标最后 3 秒：不出现彩框（外框环带无彩色新增：diff=${noFrame.diff} 仅为活动块下落/抖动边缘差，高饱和 ${noFrame.hue}；达标彩框实测高饱和 5000+），也无红色内晕（盘面内边带红主导 ${noFrame.red}，仅活动块自身颜色）`);
  ok(noFrame.fired >= 1 && noFrame.countdownShown === 0 && /^00:0[23]$/.test(noFrame.clockText) && noFrame.left > 0, `未达标最后 3 秒：lastTick 3/2/1 提示音照常触发（lastTickFired=${noFrame.fired}）、无中央倒计时数字（${noFrame.clockText}）`);
  await shot('09f-shake-3s-v079');

  // 暂停 → 抖动归 0；恢复走 3 秒倒计时（非 playing 仍为 0）→ 回到 playing 后按剩余时间续上（不累积/不重置）
  await key('KeyP', 'p', 80);
  await waitFor(phaseIs('paused'), 2000, '抖动检查：暂停');
  await sleep(140);
  const shPause = await evaluate(`(() => { const sh = window.__geo.getShakeState(); const s = ${S}; return { level: sh.level, x: sh.x, y: sh.y, phase: s.phase, left: s.levelTimeLeftMs }; })()`);
  ok(shPause.phase === 'paused' && shPause.level === 0 && shPause.x === 0 && shPause.y === 0, `暂停时棋盘抖动归 0（level=${shPause.level}，偏移 ${shPause.x}/${shPause.y}，剩余 ${Math.round(shPause.left)}ms 冻结）`);
  await evaluate(`(() => { const s = ${S}; s.levelTimeLeftMs = 2800; return true; })()`);
  await click('[data-action="resume"]');
  await waitFor(phaseIs('countdown'), 2500, '抖动检查：恢复后 3 秒倒计时');
  const shCd = await evaluate(`(() => { const sh = window.__geo.getShakeState(); return { level: sh.level, x: sh.x, y: sh.y, phase: ${S}.phase }; })()`);
  ok(shCd.phase === 'countdown' && shCd.level === 0 && shCd.x === 0 && shCd.y === 0, '恢复倒计时（非 playing）期间棋盘不抖（level=0，偏移归 0）');
  await waitFor(phaseIs('playing'), 6000, '抖动检查：恢复 playing');
  await sleep(180);
  const j2b = await checkShake(2, '暂停恢复后按剩余时间继续（强档）');
  const shResume = await evaluate(`(() => { const s = ${S}; return { left: s.levelTimeLeftMs, phase: s.phase, level: window.__geo.getShakeState().level }; })()`);
  ok(shResume.phase === 'playing' && shResume.left > 1200 && shResume.left < 2800 && j2b.level === 2, `恢复后按剩余时间续上不累积/不重置（暂停时 2800ms → 恢复 playing 后剩 ${Math.round(shResume.left)}ms，仍在最后 3 秒强档）`);
  await evaluate(`(() => { const s = ${S}; s.levelTimeLeftMs = 172000; return true; })()`);
  await sleep(200);
  const shOff = await evaluate(`window.__geo.getShakeState()`);
  ok(shOff.level === 0 && shOff.x === 0 && shOff.y === 0, '剩余时间回到 >10 秒后抖动立即归 0');

  await key('KeyP', 'p', 80);
  await waitFor(phaseIs('paused'), 2000, '暂停');
  const p1 = await evaluate(`(${S}).levelTimeLeftMs`);
  await sleep(650);
  const p2 = await evaluate(`(${S}).levelTimeLeftMs`);
  ok(p1 === p2, `暂停期间不走表（${Math.round(p1)} → ${Math.round(p2)}）`);
  await sleep(100);
  const pause = await evaluate(`(() => {
    const txt = (sel) => document.querySelector(sel)?.textContent ?? '';
    return {
      mode: document.getElementById('overlay').className,
      title: txt('.pause-main h2'), sub: txt('.pause-sub'),
      resume: !!document.querySelector('[data-action="resume"]'),
      resumeKey: txt('[data-action="resume"] .key-chip'),
      keyEntry: !!document.querySelector('[data-action="key-page"]'),
      keyEntryText: txt('[data-action="key-page"]'),
      mulEntry: !!document.querySelector('.pause-top [data-action="mul-detail"]'),
      mulEntryText: txt('.pause-top [data-action="mul-detail"]'),
      groups: Array.from(document.querySelectorAll('.settings-title')).map((e) => e.textContent),
      hasSlider: !!document.querySelector('#music-volume'),
      sliderVal: document.querySelector('#music-volume')?.value ?? '',
      sliderLabel: txt('#music-volume-val'),
      abandon: txt('[data-action="abandon"]'),
      cancel: !!document.querySelector('[data-action="cancel-abandon"]'),
      toggles: Array.from(document.querySelectorAll('.toggle-btn')).map((b) => ({ action: b.dataset.action, on: b.classList.contains('on'), pressed: b.getAttribute('aria-pressed'), state: b.querySelector('.toggle-state')?.textContent })),
      heads: Array.from(document.querySelectorAll('.pause-side .help-section h3')).map((h) => h.textContent),
      sideText: txt('.pause-side'),
      text: document.body.innerText,
    };
  })()`);
  ok(/mode-pause/.test(pause.mode) && pause.title === '已暂停' && pause.resume, '暂停面板：已暂停 + 继续按钮');
  ok(/放弃本局 \/ 返回主菜单/.test(pause.abandon) && !pause.cancel, '放弃入口默认需二次确认（未确认时不显示取消按钮）');
  ok(pause.resumeKey === 'P' && pause.groups.join(',') === '声音,体验' && pause.keyEntry && /键位设置/.test(pause.keyEntryText) && pause.mulEntry && pause.mulEntryText === '倍率详情', `暂停页分组 声音 / 体验 + 倍率详情入口 + 键位设置入口 + 继续 P（${pause.groups.join(' / ')} · ${pause.mulEntryText} · ${pause.keyEntryText}）`);
  ok(pause.hasSlider && pause.sliderVal === '30' && pause.sliderLabel === '30%', `暂停页音乐音量滑杆默认 30%（${pause.sliderVal} → ${pause.sliderLabel}）`);
  ok(pause.toggles.length === 5 && pause.toggles.map((t) => t.action).join(',') === 'toggle-music,toggle-audio,toggle-tuck,toggle-record,toggle-stats', `设置区含 音乐 / 音效 / 旋转助嵌 / 对局记录 / 统计（调试）五个开关（${pause.toggles.map((t) => t.action).join(',')}）`);
  ok(pause.toggles[0].on && pause.toggles[0].state === '开' && pause.toggles[1].on && pause.toggles[1].state === '开' && pause.toggles[2].on && pause.toggles[2].state === '开' && pause.toggles[3].on === false && pause.toggles[3].state === '关' && pause.toggles[4].on === false && pause.toggles[4].state === '关', `设置默认状态：音乐开 / 音效开 / 助嵌开 / 对局记录关 / 统计关（${pause.toggles.map((t) => t.state).join('/')}）`);
  ok(pause.heads.includes('规则摘要') && pause.heads.includes('关于') && pause.heads.includes('音乐') && !pause.heads.includes('操作说明'), `暂停右侧为 规则摘要 / 关于 / 音乐 摘要（${pause.heads.join('/')}）`);
  ok(/v0\.79\.0/.test(pause.sideText) && /浏览器试玩/.test(pause.sideText) && /Voxel Revolution/.test(pause.sideText), '暂停右侧「关于 / 音乐」区显示版本 0.79.0 / 浏览器试玩 / 音乐署名');
  noOld(pause.text, '暂停面板');
  await shot('17-pause-v079');

  await click('[data-action="toggle-audio"]');
  await sleep(110);
  let tg = await evaluate(`(() => { const b = document.querySelector('[data-action="toggle-audio"]'); return { on: b.classList.contains('on'), pressed: b.getAttribute('aria-pressed'), state: b.querySelector('.toggle-state').textContent, hidden: document.getElementById('overlay').hidden }; })()`);
  ok(!tg.on && tg.pressed === 'false' && tg.state === '关' && tg.hidden === false, '点击音效开关：状态 开→关 且面板不关闭');
  await click('[data-action="toggle-audio"]');
  await sleep(110);
  await click('[data-action="toggle-tuck"]');
  await sleep(180);
  const tuckUi = await evaluate(`(() => { const b = document.querySelector('[data-action="toggle-tuck"]'); const s = ${S}; return { tuck: s.tuckAssist, pressed: b.getAttribute('aria-pressed'), state: b.querySelector('.toggle-state').textContent }; })()`);
  ok(tuckUi.tuck === false && tuckUi.pressed === 'false' && tuckUi.state === '关', '点击旋转助嵌开关：状态同步为关');
  await click('[data-action="toggle-tuck"]');
  await sleep(180);
  const tuckUi2 = await evaluate(`(() => { const b = document.querySelector('[data-action="toggle-tuck"]'); const s = ${S}; return { tuck: s.tuckAssist, pressed: b.getAttribute('aria-pressed'), state: b.querySelector('.toggle-state').textContent }; })()`);
  ok(tuckUi2.tuck === true && tuckUi2.pressed === 'true' && tuckUi2.state === '开', '再点旋转助嵌开关恢复为开');

  await click('[data-action="abandon"]');
  await sleep(110);
  let ab = await evaluate(`(() => { const b = document.querySelector('[data-action="abandon"]'); return { text: b.textContent, danger: b.classList.contains('is-danger'), cancel: !!document.querySelector('[data-action="cancel-abandon"]'), warn: document.querySelector('.pause-warn')?.textContent ?? '' }; })()`);
  ok(/再次点击确认放弃/.test(ab.text) && ab.danger && ab.cancel && /不保留/.test(ab.warn), '第一次点击放弃：进入二次确认态（按钮变红 + 取消 + 警告说明）');
  await click('[data-action="cancel-abandon"]');
  await sleep(110);
  ab = await evaluate(`(() => { const b = document.querySelector('[data-action="abandon"]'); return { text: b.textContent, danger: b.classList.contains('is-danger'), cancel: !!document.querySelector('[data-action="cancel-abandon"]') }; })()`);
  ok(/放弃本局 \/ 返回主菜单/.test(ab.text) && !ab.danger && !ab.cancel, '点击取消：放弃确认态撤销');

  await click('[data-action="toggle-stats"]');
  await sleep(110);
  const statsUi = await evaluate(`(() => { const b = document.querySelector('[data-action="toggle-stats"]'); return { on: b.classList.contains('on'), state: b.querySelector('.toggle-state').textContent, pressed: b.getAttribute('aria-pressed') }; })()`);
  ok(statsUi.on && statsUi.state === '开' && statsUi.pressed === 'true', '点击统计开关：状态 关→开');
  await click('[data-action="resume"]');
  await waitFor(phaseIs('countdown'), 2000, '恢复进入 3 秒倒计时');
  const cd2 = await evaluate(`(() => { const el = document.getElementById('countdown'); const s = ${S}; return { show: el.classList.contains('show'), text: el.textContent, left: s.levelTimeLeftMs }; })()`);
  ok(cd2.show && /^[1-3]$/.test(cd2.text), `恢复后走 3 秒倒计时（${cd2.text}）`);
  await waitFor(phaseIs('playing'), 6000, '恢复后 playing');
  await sleep(420);
  const dbg = await evaluate(`(() => { const d = document.getElementById('debug-strip'); const s = ${S}; return { hidden: d.hidden, text: d.textContent, left: s.levelTimeLeftMs, topbarButtons: document.querySelectorAll('#topbar button').length }; })()`);
  ok(dbg.hidden === false && /^FPS \d+ · P95 \d+\.\dms · JS \d+\.\dms · 粒子 \d+$/.test(dbg.text), `统计开启后显示 debug 小叠层（${dbg.text}）`);
  ok(dbg.topbarButtons === 3, 'debug 数据不进入顶栏（顶栏仍为 总倍率 / ? / ⏸ 三个按钮）');
  await sleep(200);
  const gd = await geom();
  hudLayoutChecks(gd, '统计开启 + debug 叠层');
  const dbgRect = await evaluate(`(() => { const r = document.getElementById('debug-strip').getBoundingClientRect(); const l = document.getElementById('hud-layer').getBoundingClientRect(); const sc = l.width / 1280; return { l: (r.left - l.left) / sc, t: (r.top - l.top) / sc, r: (r.right - l.left) / sc, b: (r.bottom - l.top) / sc }; })()`);
  ok(dbgRect.l >= 310 && dbgRect.r <= 970, `debug 叠层仅在棋盘下方中央带内（${dbgRect.l.toFixed(0)}..${dbgRect.r.toFixed(0)}），不侵入左右栏`);
  ok(!overlap(dbgRect, gd.norm.panelL) && !overlap(dbgRect, gd.norm.panelR), 'debug 叠层不与左右栏重叠');
  await shot('18-debug-v079');

  await key('KeyP', 'p', 80);
  await waitFor(phaseIs('paused'), 2000, '再次暂停');
  await sleep(120);
  await click('[data-action="abandon"]');
  await sleep(120);
  await click('[data-action="abandon"]');
  await waitFor(phaseIs('menu'), 2500, '放弃后返回主菜单');
  await sleep(260);
  const backMenu = await evaluate(`(() => { const s = ${S}; return { mode: document.getElementById('overlay').className, lite: document.getElementById('hud-layer').classList.contains('is-lite'), foot: document.querySelector('.menu-foot')?.innerText ?? '', debugHidden: document.getElementById('debug-strip').hidden, topHidden: getComputedStyle(document.getElementById('topbar')).display === 'none', hs: s.highScore.bestTotal, fresh: s.levelIndex === 1 && s.score === 0 && s.cards.owned.length === 0 && s.result === null, text: document.body.innerText }; })()`);
  ok(/mode-menu/.test(backMenu.mode) && backMenu.lite && backMenu.topHidden, '放弃本局后回到整页主菜单');
  ok(backMenu.fresh && backMenu.hs > 0 && /本机最高分/.test(backMenu.foot), `主菜单页脚显示本机最高分（best=${backMenu.hs}）`);
  ok(backMenu.debugHidden === true, '回到菜单后 debug 叠层隐藏（不进入默认画面）');
  ok(!/v0\.7|浏览器试玩|FPS/.test(backMenu.text), '主菜单仍不显示版本 / 浏览器试玩 / FPS');
  await shot('19-menu-highscore-v079');

  // =========================================================================
  // 12. 最小窗口 1100×680 与放大 1600×900：局内布局可读、无滚动条
  // =========================================================================
  await setViewport(1100, 680);
  await click('[data-action="start"]');
  await waitFor(phaseIs('playing'), 6000, '小窗口开局');
  await sleep(280);
  const gn = await geom();
  fitChecks(gn, '局内 1100×680');
  hudLayoutChecks(gn, '局内 1100×680');
  const fs = await evaluate(`(() => { const g = (sel) => parseFloat(getComputedStyle(document.querySelector(sel)).fontSize); return { goal: g('.goal-cur'), total: g('.total-value'), entry: g('.mul-entry-val'), skill: g('.skill-name'), cost: g('.skill-cost') }; })()`);
  ok(fs.goal >= 30 && fs.total >= 36 && fs.entry >= 14 && fs.skill >= 11 && fs.cost >= 9.5, `1100×680 关键字号保持（目标 ${fs.goal}px / 总分 ${fs.total}px / 顶栏总倍率 ${fs.entry}px / 技能名 ${fs.skill}px）`);
  await shot('20-playing-1100x680-v079');
  await setViewport(1600, 900);
  await sleep(240);
  const gz = await geom();
  fitChecks(gz, '局内 1600×900');
  hudLayoutChecks(gz, '局内 1600×900');
  ok(Math.abs(gz.scale - 1) < 0.01, '1600×900 下舞台 1:1 不放大（scale=1）');
  await setViewport(1400, 960);

  // =========================================================================
  // 13. v0.7：暂停页音乐控制 / 键位设置独立页 / 动态键位标签
  // =========================================================================
  await key('KeyP', 'p', 80);
  await waitFor(phaseIs('paused'), 2500, '暂停（v0.7 设置检查）');
  await sleep(180);
  const p7 = await evaluate(`(() => {
    const g = (x) => document.querySelector(x);
    const txt = (x) => g(x)?.textContent ?? '';
    return {
      title: txt('.pause-main h2'),
      musicOn: g('[data-action="toggle-music"]')?.classList.contains('on'),
      musicState: txt('[data-action="toggle-music"] .toggle-state'),
      sfxOn: g('[data-action="toggle-audio"]')?.classList.contains('on'),
      slider: g('#music-volume')?.value ?? '', sliderLabel: txt('#music-volume-val'),
      resumeKey: txt('[data-action="resume"] .key-chip'),
      prefs: window.__geo.getAudioPrefs(),
      keyEntry: txt('[data-action="key-page"]'),
    };
  })()`);
  ok(p7.title === '已暂停' && p7.musicOn === true && p7.musicState === '开' && p7.sfxOn === true, '暂停页「声音」组：音乐开 / 音效开');
  ok(p7.slider === '30' && p7.sliderLabel === '30%' && p7.prefs.musicOn === true && p7.prefs.musicVolume === 30 && p7.prefs.sfxOn === true, `默认音频偏好：音乐开 / 音量 30 / 音效开（${p7.sliderLabel}）`);

  // v0.79（H）：暂停页「倍率详情」入口 → 独立倍率详情页（数据与 HUD 同源；Esc/返回回到暂停页）
  await click('.pause-top [data-action="mul-detail"]');
  await waitFor(`document.querySelector('.mul-detail') !== null`, 2000, '倍率详情页出现');
  await sleep(140);
  const md = await evaluate(`(() => { const s = ${S}; const txt = (x) => document.querySelector(x)?.textContent ?? ''; const rows = Array.from(document.querySelectorAll('.mul-row')).map((r) => ({ cls: r.className, name: r.querySelector('.mul-row-name')?.textContent ?? '', val: r.querySelector('.mul-row-val')?.textContent ?? '', flag: r.querySelector('.mul-row-flag')?.textContent ?? '', desc: r.querySelector('.mul-row-desc')?.textContent ?? '' })); return { mode: document.getElementById('overlay').className, phase: s.phase, title: txt('.mul-head h2'), kicker: txt('.mul-detail .modal-kicker'), total: txt('.mul-total-val'), cap: txt('.mul-cap'), capNote: txt('.mul-cap-note'), rows, parts: s.multiplierParts, mul: s.multiplier, tail: s.tailMul, note: txt('.mul-note'), close: !!document.querySelector('[data-action="mul-close"]'), left: s.levelTimeLeftMs, text: document.getElementById('overlay').innerText }; })()`);
  const pf = (n) => '×' + n.toFixed(2);
  ok(/mode-pause/.test(md.mode) && /mode-mul/.test(md.mode) && md.phase === 'paused' && md.title === '倍率详情' && md.kicker === 'MULTIPLIER' && md.close, '暂停页「倍率详情」入口打开独立页（暂停态 + 返回按钮）');
  ok(md.total === pf(md.mul) && /^上限 ×6\.00$/.test(md.cap), `倍率详情上半：总倍率 ${md.total} 与状态同源、上限 ×6.00`);
  ok(md.rows.length === 7 && md.rows.map((r) => r.name).join(',') === '基础倍率,高度倍率,Combo,连锁,卡牌,暴击,尾盘', `倍率详情下半列全部 7 项来源（${md.rows.map((r) => r.name).join(' / ')}）`);
  ok(md.rows[0].val === '×1.00' && md.rows[1].val === pf(md.parts.height) && md.rows[2].val === pf(md.parts.combo) && md.rows[3].val === pf(md.parts.chain) && md.rows[4].val === pf(md.parts.card) && md.rows[5].val === pf(md.parts.crit) && md.rows[6].val === pf(md.tail), `倍率详情各分项数值与状态 multiplierParts 同源一致（高度 ${md.rows[1].val} · Combo ${md.rows[2].val} · 连锁 ${md.rows[3].val} · 卡牌 ${md.rows[4].val} · 暴击 ${md.rows[5].val} · 尾盘 ${md.rows[6].val}）`);
  ok(md.rows.every((r) => r.desc.length > 4 && (r.flag === '生效' || r.flag === '未触发') && (r.cls.includes('is-on') ? r.flag === '生效' : r.cls.includes('is-off') && r.flag === '未触发')), '每项含名称/当前数值/含义公式 + 生效或未触发状态');
  ok(/未触顶/.test(md.capNote) && /计算值 ×1\.00/.test(md.capNote) && /总倍率 = 高度 × Combo/.test(md.note), `未触顶说明与计算值 + 公式注释（${md.capNote}）`);
  noOld(md.text, '倍率详情页');
  await shot('17b-mul-detail-v079');
  await sleep(320);
  ok(await evaluate(`(${S}).levelTimeLeftMs === ${md.left}`), '倍率详情打开期间暂停层与关卡计时不推进');
  await key('Escape', 'Escape', 27);
  await waitFor(`document.querySelector('.pause-screen') !== null && document.querySelector('.mul-detail') === null`, 2000, 'Esc 关闭倍率详情回暂停页');
  await sleep(140);
  const mdBack = await evaluate(`(() => ({ phase: ${S}.phase, cls: document.getElementById('overlay').className, hasPause: !!document.querySelector('.pause-screen') }))()`);
  ok(mdBack.phase === 'paused' && /mode-pause/.test(mdBack.cls) && !/mode-mul/.test(mdBack.cls) && mdBack.hasPause, 'Esc 关闭倍率详情回到暂停页（不直接恢复游戏）');
  await click('.pause-top [data-action="mul-detail"]');
  await waitFor(`document.querySelector('.mul-detail') !== null`, 2000, '暂停页再次打开倍率详情');
  await sleep(100);
  await click('[data-action="mul-close"]');
  await sleep(140);
  ok(await evaluate(`document.querySelector('.pause-screen') !== null && document.querySelector('.mul-detail') === null && ${S}.phase === 'paused'`), '点击「返回（Esc）」同样回到暂停页');

  // 拖动音量滑杆：局部更新数值 + 实时增益，松开（change）落盘
  const volume = await evaluate(`(() => {
    const el = document.getElementById('music-volume');
    el.value = '70';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    const mid = { label: document.getElementById('music-volume-val').textContent, pct: window.__geo.getMusicState().volumePct, prefs: window.__geo.getAudioPrefs().musicVolume };
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const stored = JSON.parse(localStorage.getItem('tetris-roguelite/audio/v1') || 'null');
    return { mid, prefs: window.__geo.getAudioPrefs().musicVolume, stored: stored && stored.musicVolume };
  })()`);
  ok(volume.mid.label === '70%' && volume.mid.pct === 70 && volume.mid.prefs === 70 && volume.prefs === 70 && volume.stored === 70, `音乐音量滑杆 30 → 70：实时显示/增益与偏好落盘（${volume.mid.label}）`);

  // 音乐开关：关闭写偏好，再开启恢复（音量保持 70）
  await click('[data-action="toggle-music"]');
  await sleep(120);
  let musicUi = await evaluate(`(() => ({ on: document.querySelector('[data-action="toggle-music"]').classList.contains('on'), state: document.querySelector('[data-action="toggle-music"] .toggle-state').textContent, prefs: window.__geo.getAudioPrefs(), stored: JSON.parse(localStorage.getItem('tetris-roguelite/audio/v1') || 'null') }))()`);
  ok(musicUi.on === false && musicUi.state === '关' && musicUi.prefs.musicOn === false && musicUi.stored.musicOn === false, '音乐开关关闭：按钮状态与偏好持久化同步');
  await click('[data-action="toggle-music"]');
  await sleep(120);
  musicUi = await evaluate(`(() => ({ on: document.querySelector('[data-action="toggle-music"]').classList.contains('on'), prefs: window.__geo.getAudioPrefs() }))()`);
  ok(musicUi.on === true && musicUi.prefs.musicOn === true && musicUi.prefs.musicVolume === 70, '音乐开关重新开启：偏好保持（音量 70 不被重置）');

  // 键位设置独立页
  await click('[data-action="key-page"]');
  await waitFor(`document.querySelector('.key-screen') !== null`, 2000, '键位设置页出现');
  await sleep(160);
  const kp = await evaluate(`(() => {
    const txt = (x) => document.querySelector(x)?.textContent ?? '';
    const slot = (a, s) => document.querySelector('.key-slot[data-key-action="' + a + '"][data-key-slot="' + s + '"]');
    const items = Array.from(document.querySelectorAll('.key-item')).map((e) => e.dataset.keyItem);
    const grid = document.querySelector('.key-grid');
    return {
      phase: window.__geo.getState().phase,
      title: txt('.key-head h2'), sub: txt('.key-sub'),
      n: items.length, items,
      rotate: [slot('rotateCW', 0)?.textContent ?? '', slot('rotateCW', 1)?.textContent ?? ''],
      hold: [slot('hold', 0)?.textContent ?? '', slot('hold', 1)?.textContent ?? ''],
      hasReset: !!document.querySelector('[data-action="reset-keys"]'),
      hasBack: !!document.querySelector('[data-action="key-page-back"]'),
      cols: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
      sw: grid.scrollWidth, cw: grid.clientWidth,
    };
  })()`);
  ok(kp.phase === 'paused' && kp.title === '操作键位' && kp.n === 17 && kp.hasReset && kp.hasBack, `键位设置独立页：paused 状态 + 17 项操作 + 恢复默认/返回（${kp.n} 项）`);
  ok(kp.rotate.join('/') === 'W/↑' && kp.hold.join('/') === 'C/Shift' && kp.cols === 2, `键位页两列布局与默认键位（顺时针 ${kp.rotate.join('/')} · 暂存 ${kp.hold.join('/')}）`);
  ok(kp.sw <= kp.cw + 2, `键位列表无横向溢出（${kp.sw} ≤ ${kp.cw}）`);
  await shot('21-keybinds-v079');

  // 采集：点击槽位 → 按键中… → 按 X 绑定 rotateCW 槽 2
  await click('.key-slot[data-key-action="rotateCW"][data-key-slot="1"]');
  await sleep(120);
  const cap1 = await evaluate(`(() => { const el = document.querySelector('.key-slot[data-key-action="rotateCW"][data-key-slot="1"]'); return { text: el.textContent, capturing: el.classList.contains('is-capturing'), phase: window.__geo.getState().phase }; })()`);
  ok(cap1.text === '按键中…' && cap1.capturing && cap1.phase === 'paused', '点击槽位进入「按键中…」采集态（不恢复游戏）');
  await key('KeyX', 'x', 88);
  await sleep(140);
  const bound = await evaluate(`(() => { const b = window.__geo.getBindings(); const stored = JSON.parse(localStorage.getItem('tetris-roguelite/keybinds/v1') || 'null'); const el = document.querySelector('.key-slot[data-key-action="rotateCW"][data-key-slot="1"]'); return { slot: b.rotateCW, stored: stored && stored.bindings && stored.bindings.rotateCW, text: el?.textContent, msg: document.querySelector('.key-msg')?.textContent ?? '', phase: window.__geo.getState().phase }; })()`);
  ok(bound.slot[1] === 'KeyX' && bound.stored && bound.stored[1] === 'KeyX' && bound.text === 'X' && bound.phase === 'paused', `按 X 绑定到顺时针旋转槽 2 并立即保存（${bound.slot.join(' / ')} · ${bound.msg}）`);

  // 冲突：点击向右移动槽 1（D），按 A → 拒绝并指出冲突对象
  await click('.key-slot[data-key-action="moveRight"][data-key-slot="0"]');
  await sleep(100);
  await key('KeyA', 'a', 65);
  await sleep(140);
  const conflict = await evaluate(`(() => { const b = window.__geo.getBindings(); const msg = document.querySelector('.key-msg'); return { right: b.moveRight, left: b.moveLeft, msg: msg?.textContent ?? '', err: msg?.classList.contains('is-err') ?? false, phase: window.__geo.getState().phase }; })()`);
  ok(conflict.right[0] === 'KeyD' && conflict.left[0] === 'KeyA' && conflict.err && /向左移动/.test(conflict.msg) && conflict.phase === 'paused', `冲突拒绝保存并指出对象（${conflict.msg}）`);

  // 采集时 Esc 仅取消采集，不关闭键位页也不恢复游戏
  await click('.key-slot[data-key-action="skillLong"][data-key-slot="1"]');
  await sleep(100);
  await key('Escape', 'Escape', 27);
  await sleep(160);
  const escCancel = await evaluate(`(() => ({ screen: !!document.querySelector('.key-screen'), phase: window.__geo.getState().phase, msg: document.querySelector('.key-msg')?.textContent ?? '', cap: !!document.querySelector('.key-slot.is-capturing'), long: window.__geo.getBindings().skillLong }))()`);
  ok(escCancel.screen && escCancel.phase === 'paused' && escCancel.msg === '已取消采集' && !escCancel.cap && escCancel.long[1] === null, '采集中按 Esc：仅取消采集（键位页保持打开、游戏不恢复）');

  // 键位即时生效：把长条重构改到 U → 右栏技能角标同步为 U
  await click('.key-slot[data-key-action="skillLong"][data-key-slot="0"]');
  await sleep(100);
  await key('KeyU', 'u', 85);
  await sleep(200);
  const rebound = await evaluate(`(() => ({ long: window.__geo.getBindings().skillLong, badge: document.querySelector('.skill-btn[data-skill="long"] .skill-key')?.textContent ?? '' }))()`);
  ok(rebound.long[0] === 'KeyU' && rebound.badge === 'U', `键位即时生效并驱动 HUD 标签（长条重构角标 J → ${rebound.badge}）`);

  // 恢复默认：一键恢复全部默认键位并给出状态提示
  await click('[data-action="reset-keys"]');
  await sleep(160);
  const resetK = await evaluate(`(() => { const b = window.__geo.getBindings(); return { rotate: b.rotateCW, long: b.skillLong, badge: document.querySelector('.skill-btn[data-skill="long"] .skill-key')?.textContent ?? '', msg: document.querySelector('.key-msg')?.textContent ?? '', stored: (JSON.parse(localStorage.getItem('tetris-roguelite/keybinds/v1') || 'null')?.bindings?.rotateCW) }; })()`);
  ok(resetK.rotate.join(',') === 'KeyW,ArrowUp' && resetK.long.join(',') === 'KeyJ,' && resetK.badge === 'J' && resetK.msg === '已恢复默认键位' && resetK.stored.join(',') === 'KeyW,ArrowUp', '恢复默认：全部键位一键恢复并持久化（含提示与 HUD 标签回写）');

  // Esc 关闭键位页回到暂停主页面（不恢复游戏）
  await key('Escape', 'Escape', 27);
  await waitFor(`document.querySelector('.pause-screen') !== null`, 2000, 'Esc 返回暂停主页面');
  await sleep(140);
  const backPause = await evaluate(`(() => ({ pause: !!document.querySelector('.pause-screen'), key: !!document.querySelector('.key-screen'), phase: window.__geo.getState().phase }))()`);
  ok(backPause.pause && !backPause.key && backPause.phase === 'paused', 'Esc 关闭键位页回到暂停主页面（游戏仍暂停）');
  await shot('22-pause-music-v079');
  await click('[data-action="resume"]');
  await waitFor(phaseIs('playing'), 7000, 'v0.7 检查后恢复游戏');
  await sleep(800);

  // =========================================================================
  // 14. v0.7：背景音乐生命周期（R-02 / A-02：仅开局后播放、暂停不断、结算/回菜单停止）
  // =========================================================================
  const mPlaying = await evaluate(`window.__geo.getMusicState()`);
  ok(mPlaying.wanted === true && mPlaying.paused === false && mPlaying.failed === false && mPlaying.volumePct === 70 && mPlaying.volume != null && Math.abs(mPlaying.volume - 0.385) < 0.04, `局内音乐播放中：音量 70% → 增益 ${(mPlaying.volume ?? 0).toFixed(2)}（目标 0.385 = 70% × 上限 0.55）`);

  // v0.79（H）：顶栏「总倍率 ×N」按钮 —— 局内点击自动暂停并打开倍率详情页
  const entryNow = await evaluate(`document.getElementById('mul-entry-val')?.textContent ?? ''`);
  await click('#topbar .mul-entry');
  await waitFor(`document.querySelector('.mul-detail') !== null && document.querySelector('.mode-mul') !== null`, 2500, '顶栏总倍率入口打开倍率详情');
  await sleep(140);
  const mdPlay = await evaluate(`(() => { const s = ${S}; return { phase: s.phase, cls: document.getElementById('overlay').className, total: document.querySelector('.mul-total-val')?.textContent ?? '', mul: s.multiplier, left: s.levelTimeLeftMs }; })()`);
  await sleep(380);
  const mdPlay2 = await evaluate(`(${S}).levelTimeLeftMs`);
  ok(mdPlay.phase === 'paused' && /mode-pause/.test(mdPlay.cls) && /mode-mul/.test(mdPlay.cls) && mdPlay.total === '×' + mdPlay.mul.toFixed(2) && mdPlay.total === entryNow, `顶栏总倍率入口：点击自动暂停并打开倍率详情（${mdPlay.total} 与顶栏 ${entryNow} 一致）`);
  ok(mdPlay2 === mdPlay.left, `倍率详情打开期间自动暂停且计时不推进（${Math.round(mdPlay.left)} → ${Math.round(mdPlay2)}）`);
  await shot('16c-mul-detail-from-hud-v079');
  await key('Escape', 'Escape', 27);
  await sleep(160);
  ok(await evaluate(`document.querySelector('.pause-screen') !== null && document.querySelector('.mul-detail') === null && ${S}.phase === 'paused'`), 'Esc 从倍率详情回到暂停页（保持暂停，不直接恢复）');
  await click('[data-action="resume"]');
  await waitFor(phaseIs('playing'), 7000, '倍率详情返回后恢复游戏');
  await sleep(420);
  await key('KeyP', 'p', 80);
  await waitFor(phaseIs('paused'), 2500, '音乐检查：暂停');
  await sleep(450);
  const mPaused = await evaluate(`window.__geo.getMusicState()`);
  ok(mPaused.wanted === true && mPaused.paused === false, '暂停时背景音乐继续播放（可在暂停页调音量/开关）');
  await click('[data-action="toggle-music"]');
  await sleep(320);
  const mOff = await evaluate(`window.__geo.getMusicState()`);
  ok(mOff.enabled === false && mOff.paused === true, '暂停页关闭音乐：立即停止播放');
  await click('[data-action="toggle-music"]');
  await sleep(650);
  const mOn = await evaluate(`window.__geo.getMusicState()`);
  ok(mOn.enabled === true && mOn.wanted === true && mOn.paused === false && Math.abs((mOn.volume ?? 0) - 0.385) < 0.04, '暂停页重新开启音乐：淡入恢复播放（音量 70% → 0.385）');
  await click('[data-action="resume"]');
  await waitFor(phaseIs('playing'), 7000, '音乐检查后恢复游戏');
  await sleep(250);
  await evaluate(`(() => { window.__geo.dispatch({ type: 'toMenu' }); return true; })()`);
  await waitFor(`document.querySelector('#overlay.mode-menu .menu-screen') !== null`, 4000, '回主菜单（音乐停止检查）');
  await sleep(700);
  const mMenu = await evaluate(`window.__geo.getMusicState()`);
  ok(mMenu.wanted === false && mMenu.paused === true, '返回主菜单：背景音乐淡出停止（主菜单保持安静）');

  await sleep(200);

  // =========================================================================
  // 15. v0.79（F）：选牌取消 / 跳过（空槽跳过本次选牌 / 满槽取消不替换）
  // =========================================================================
  await evaluate(`(() => { window.__geo.dispatch({ type: 'start' }); return true; })()`);
  await waitFor(phaseIs('playing'), 9000, '取消选牌检查：新开一局');
  // 空槽：跳过本次选牌
  await evaluate(`(() => { const s = ${S}; s.phase = 'cardPick'; s.levelIndex = 2; s.offer = ['g1', 'g4', 'f2']; s.cards = { owned: [], slots: 4 }; s.rerollsLeft = 3; return true; })()`);
  await waitFor(`document.querySelector('.pick-screen') !== null`, 2500, '空槽选牌页');
  await sleep(160);
  const emptyCancelUi = await evaluate(`(() => { const b = document.querySelector('.pick-actions .pick-cancel'); const r = b?.getBoundingClientRect(); const a = document.querySelector('.pick-actions [data-action="reroll"]')?.getBoundingClientRect(); return { main: b?.querySelector('.pick-cancel-main')?.textContent ?? '', sub: b?.querySelector('.pick-cancel-sub')?.textContent ?? '', action: b?.dataset.action ?? '', visible: getComputedStyle(b).display !== 'none' && getComputedStyle(b).visibility !== 'hidden' && !b.disabled, sameRow: !!r && !!a && Math.abs((a.top + a.bottom) / 2 - (r.top + r.bottom) / 2) < 24, inView: !!r && r.width > 40 && r.height > 24 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight }; })()`);
  ok(emptyCancelUi.action === 'cancel-pick' && emptyCancelUi.main === '跳过本次选牌' && /不选牌，直接进入下一关/.test(emptyCancelUi.sub) && emptyCancelUi.visible && emptyCancelUi.sameRow && emptyCancelUi.inView, `空槽选牌页有显眼可点的「跳过本次选牌」按钮（紧邻刷新、与表单同排、完整可见）`);
  await shot('23-pick-cancel-empty-v079');
  await click('.pick-actions [data-action="cancel-pick"]');
  await waitFor(phaseIs('countdown'), 2500, '空槽取消后转场下一关');
  const emptyCancelled = await evaluate(`(() => { const s = ${S}; return { lv: s.levelIndex, owned: s.cards.owned.length, offer: s.offer.length, rerolls: s.rerollsLeft, phase: s.phase }; })()`);
  ok(emptyCancelled.lv === 2 && emptyCancelled.owned === 0 && emptyCancelled.offer === 0 && emptyCancelled.rerolls === 3 && emptyCancelled.phase === 'countdown', `空槽取消：不选牌、不加牌、不返还刷新（owned=${emptyCancelled.owned}，刷新 ${emptyCancelled.rerolls}），按正常转场进入下一关`);
  await waitFor(phaseIs('playing'), 7000, '取消后进入第 2 关');
  await sleep(220);
  const emptyPlaying = await evaluate(`(() => { const s = ${S}; return { lv: s.levelIndex, owned: s.cards.owned.length, rerolls: s.rerollsLeft, slots: document.querySelectorAll('.card-slot').length, empty: document.querySelectorAll('.card-slot.is-empty').length, cardsCount: document.querySelector('.cards-count')?.textContent ?? '', left: s.levelTimeLeftMs }; })()`);
  ok(emptyPlaying.lv === 2 && emptyPlaying.owned === 0 && emptyPlaying.slots === 4 && emptyPlaying.empty === 4 && emptyPlaying.cardsCount === '0/4' && emptyPlaying.rerolls === 3 && emptyPlaying.left > 170000, `空槽跳过选牌后进入下一关：卡槽保持 0/4，刷新次数不返还（${emptyPlaying.cardsCount}，刷新 ${emptyPlaying.rerolls}）`);

  // 满槽：取消（不替换），卡槽/层数/顺序完全不变
  await evaluate(`(() => { const s = ${S}; s.phase = 'cardPick'; s.levelIndex = 3; s.offer = ['g1', 'g4', 'f2']; s.cards = { owned: [{ id: 'f1', stack: 1 }, { id: 'm3', stack: 1 }, { id: 'g1', stack: 1 }, { id: 'c1', stack: 1 }], slots: 4 }; s.rerollsLeft = 2; return true; })()`);
  await waitFor(`document.querySelector('.pick-screen') !== null`, 2500, '满槽选牌页');
  await sleep(160);
  const fullCancelUi = await evaluate(`(() => { const b = document.querySelector('.pick-actions .pick-cancel'); return { main: b?.querySelector('.pick-cancel-main')?.textContent ?? '', sub: b?.querySelector('.pick-cancel-sub')?.textContent ?? '', action: b?.dataset.action ?? '', hint: document.querySelector('.pick-hint')?.textContent ?? '' }; })()`);
  ok(fullCancelUi.action === 'cancel-pick' && fullCancelUi.main === '取消（不替换）' && fullCancelUi.sub === '保留当前卡组' && /卡牌槽已满/.test(fullCancelUi.hint), `满槽选牌页：「取消（不替换）」+「保留当前卡组」（${fullCancelUi.main} · ${fullCancelUi.sub}）`);
  await shot('24-pick-cancel-full-v079');
  await click('.pick-actions [data-action="cancel-pick"]');
  await waitFor(phaseIs('countdown'), 2500, '满槽取消后转场下一关');
  const fullCancelled = await evaluate(`(() => { const s = ${S}; return { lv: s.levelIndex, owned: s.cards.owned.map((c) => c.id + 'x' + c.stack).join(','), offer: s.offer.length, rerolls: s.rerollsLeft, boost: s.buffs.lineMul4 }; })()`);
  ok(fullCancelled.lv === 3 && fullCancelled.owned === 'f1x1,m3x1,g1x1,c1x1' && fullCancelled.offer === 0 && fullCancelled.rerolls === 2 && fullCancelled.boost === 0, `满槽取消：不改卡槽/层数/顺序、不返还刷新、不触发加牌加成（${fullCancelled.owned}，刷新 ${fullCancelled.rerolls}）`);
  await waitFor(phaseIs('playing'), 7000, '满槽取消后进入第 3 关');
  await sleep(220);
  const fullPlaying = await evaluate(`(() => { const s = ${S}; return { lv: s.levelIndex, owned: s.cards.owned.map((c) => c.id).join(','), tags: Array.from(document.querySelectorAll('.card-slot:not(.is-empty)')).map((e) => e.querySelector('.card-tag')?.textContent + ':' + e.querySelector('.card-name')?.textContent), cardsCount: document.querySelector('.cards-count')?.textContent ?? '', rerolls: s.rerollsLeft }; })()`);
  ok(fullPlaying.lv === 3 && fullPlaying.owned === 'f1,m3,g1,c1' && fullPlaying.cardsCount === '4/4' && fullPlaying.tags.join('|') === '关键:刀尖舔血|支撑:装填|通用:额外刷新|关键:续拍' && fullPlaying.rerolls === 2, `满槽取消后按原卡组 4/4 进入下一关（${fullPlaying.tags.join(' / ')}）`);

  console.log(checks.join('\n'));
  if (errors.length) {
    console.log(`\n❌ UI 冒烟失败（${errors.length} 项）：\n` + errors.map((e) => ' - ' + e).join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`\n✅ v0.79 浏览器端到端冒烟通过（${checks.length} 项检查、零 JS 异常；截图见 ${shotDir}）`);
  }
} catch (e) {
  console.log(checks.join('\n'));
  console.error('\n❌ UI 冒烟中断：' + (e?.stack ?? e));
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  try { browser.kill(); } catch { /* ignore */ }
  await sleep(400);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
}
