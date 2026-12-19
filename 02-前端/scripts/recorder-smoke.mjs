/**
 * 对局记录插件端到端冒烟（recorder v1.0 · v0.79 离线入口，无第三方依赖）
 *
 * 覆盖真实离线入口：
 *   主菜单开启 → 开局（REC 标识）→ 操作/强制时间到 → 自动保存 → 结算页备注
 *   → 导出 JSON / Markdown（拦截下载内容校验）→ 刷新页面确认偏好与 IndexedDB 记录仍在。
 *
 * 运行：cd 02-前端 && node scripts/recorder-smoke.mjs
 * 前置：npm run build && npm run standalone
 * 截图：05-集成与发布/smoke-v0.79/21-result-record-v079.png、22-menu-record-on-v079.png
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
const checks = [];
function ok(cond, msg) {
  checks.push(`${cond ? '✅' : '❌'} ${msg}`);
  if (!cond) errors.push(msg);
}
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
if (!existsSync(htmlPath)) {
  console.error(`[recorder-smoke] 未找到离线试玩 HTML：${htmlPath}`);
  process.exit(1);
}
mkdirSync(shotDir, { recursive: true });

const port = 9900 + Math.floor(Math.random() * 90);
const profile = mkdtempSync(resolve(tmpdir(), 'geo-recorder-smoke-'));
const url = `${pathToFileURL(htmlPath).href}?debug=1`;
const browser = spawn(findBrowser(), [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  '--autoplay-policy=no-user-gesture-required', '--allow-file-access-from-files',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1400,960', url,
], { stdio: 'ignore' });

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
  if (r.exceptionDetails) throw new Error(`evaluate 异常：${r.exceptionDetails.text}`);
  return r.result?.value;
}
async function waitFor(expr, timeoutMs, desc) {
  const t0 = Date.now();
  for (;;) {
    let v = false;
    try { v = await evaluate(expr); } catch { v = false; }
    if (v) return true;
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时（${timeoutMs}ms）：${desc}`);
    await sleep(100);
  }
}
async function click(sel) {
  const done = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  if (!done) throw new Error(`点击失败：${sel}`);
  await sleep(120);
}
async function shot(name) {
  const r = await evaluate(`(() => { const r = document.getElementById('app').getBoundingClientRect(); return { x: Math.max(0, r.left), y: Math.max(0, r.top), w: r.width, h: r.height }; })()`);
  const res = await send('Page.captureScreenshot', { format: 'png', clip: { x: r.x, y: r.y, width: r.w, height: r.h, scale: 1 } });
  writeFileSync(resolve(shotDir, `${name}.png`), Buffer.from(res.data, 'base64'));
}
const S = 'window.__geo && window.__geo.getState()';
const phaseIs = (p) => `(() => { const s = ${S}; return !!s && s.phase === ${JSON.stringify(p)}; })()`;

/** 在页面内读取记录：优先 IndexedDB（indexedDB.databases 存在时才探测），否则 localStorage 降级。 */
const READ_HELPER = `(() => {
  window.__readRecorderStore = async () => {
    const name = 'tetris-roguelite-recorder';
    let backend = 'localstorage';
    let records = [];
    try {
      const dbs = indexedDB.databases ? await indexedDB.databases() : [];
      if (dbs.some((d) => d.name === name)) {
        const db = await new Promise((res, rej) => {
          const r = indexedDB.open(name);
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        if (db.objectStoreNames.contains('records')) {
          backend = 'indexeddb';
          records = await new Promise((res, rej) => {
            const tx = db.transaction('records', 'readonly');
            const r = tx.objectStore('records').getAll();
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
          });
        }
        db.close();
      }
    } catch { /* 继续尝试 localStorage */ }
    if (backend !== 'indexeddb') {
      try {
        const raw = localStorage.getItem('tetris-roguelite/recorder/records/v1');
        records = raw ? JSON.parse(raw) : [];
      } catch { records = []; }
    }
    records.sort((a, b) => (b.finishedAt || '').localeCompare(a.finishedAt || ''));
    const rec = records[0] || null;
    return {
      backend, count: records.length,
      record: rec ? {
        id: rec.id, runId: rec.runId, mode: rec.mode, complete: rec.complete, stopReason: rec.stopReason, note: rec.note, flow: rec.flow,
        seed: rec.seed, game: rec.game,
        levels: rec.levels.map((l) => ({ level: l.level, target: l.target, source: l.initial.source, boardRows: l.initial.board.rows.length, boardWidth: l.initial.board.width, nextQueue: l.initial.nextQueue.length, endSource: l.end?.source, levelRecord: l.end?.levelRecord })),
        bagCount: rec.bag.length, bagFirst: rec.bag[0], bagAllMapped: rec.bag.every((b) => b.bagIndex !== null),
        inputTypes: rec.inputs.map((i) => i.type), eventTypes: [...new Set(rec.events.map((e) => e.type))],
        tofuCastEvents: (rec.events || []).filter((e) => e.type === 'tofuCast').map((e) => e.data || null),
        rules: { gameVersion: rec.rules?.gameVersion, thresholds: rec.rules?.thresholds, skillGaugeTarget: rec.rules?.skillGaugeTarget },
        cardCatalogCount: rec.cardCatalog?.length,
        summary: rec.summary ? { result: rec.summary.result && { cause: rec.summary.result.cause, score: rec.summary.result.score }, levelCount: rec.summary.levels?.length, inputsTotal: rec.summary.inputs?.total, eventsTotal: rec.summary.events?.total, bagMappingKnown: rec.summary.bag?.mappingKnown, cards: rec.summary.cards, skill: rec.summary.skill } : null,
        cardDecisions: (rec.cardDecisions || []).map((c) => ({ kind: c.kind, afterLevel: c.afterLevel, cardId: c.cardId ?? null, replaceIndex: c.replaceIndex ?? null, slotFull: c.slotFull ?? null, accepted: c.accepted ?? null, ownedBefore: c.ownedBefore ?? null, rerollsLeftAfter: c.rerollsLeftAfter ?? null, offeredCount: c.offered?.length ?? 0 })),
        finalBoardRows: rec.finalBoard?.rows?.length ?? null,
      } : null,
    };
  };
  return true;
})()`;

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
  await evaluate(READ_HELPER);

  await waitFor(`document.querySelector('#overlay.mode-menu .menu-screen') !== null`, 15000, '主菜单渲染');
  await waitFor(`!!window.__geo && !!window.__geo.getRecorderStatus`, 8000, '记录调试钩子可用');
  await sleep(350);

  const initial = await evaluate(`(() => { const s = window.__geo.getRecorderStatus(); const b = document.querySelector('.record-switch'); return { s, off: b?.getAttribute('aria-pressed'), hint: document.querySelector('.menu-record-hint')?.textContent ?? '' }; })()`);
  ok(initial.s && initial.s.enabled === false && initial.s.active === false && initial.s.recordCount === 0, '新会话默认：记录关闭、无历史记录');
  ok(initial.off === 'false' && /不会采集/.test(initial.hint), '主菜单记录开关默认关，并说明不会采集');

  await click('.record-switch');
  await waitFor(`(() => { const b = document.querySelector('.record-switch'); const s = window.__geo.getRecorderStatus(); return b && b.getAttribute('aria-pressed') === 'true' && s.enabled === true; })()`, 3000, '主菜单开启记录');
  const afterToggle = await evaluate(`(() => { const b = document.querySelector('.record-switch'); return { pressed: b.getAttribute('aria-pressed'), on: b.classList.contains('on'), pref: localStorage.getItem('tetris-roguelite/recorder/enabled/v1') }; })()`);
  ok(afterToggle.pressed === 'true' && afterToggle.on && afterToggle.pref === '1', '点击后开关变开，且写入本机偏好');

  await click('[data-action="start"]');
  await waitFor(phaseIs('playing'), 7000, '开局并进入 playing');
  await sleep(350);
  const playing = await evaluate(`(() => { const s = window.__geo.getRecorderStatus(); const pill = document.getElementById('rec-pill'); return { s, pillHidden: pill.hidden, pillText: pill.textContent }; })()`);
  ok(playing.s.active === true && playing.s.partial === false, '开局后记录器处于完整采集状态');
  ok(playing.pillHidden === false && /记录中/.test(playing.pillText), `局内显示 REC 标识（${playing.pillText}）`);

  // 语义操作：左右移动 / 旋转；通过 debug dispatch 走 app 层的唯一入口。
  await evaluate(`(() => { window.__geo.dispatch({ type: 'left' }); window.__geo.dispatch({ type: 'right' }); window.__geo.dispatch({ type: 'rotateCW' }); return true; })()`);
  await sleep(200);

  // 强制时间到，触发 gameOver 自动保存，而不是等待 180 秒。
  await evaluate(`(() => { const s = ${S}; s.levelTimeLeftMs = 120; return true; })()`);
  await waitFor(phaseIs('gameOver'), 4000, '时间到 gameOver');
  await waitFor(`document.querySelector('#record-note') !== null`, 6000, '结算页出现记录区');
  await waitFor(`(() => { const s = window.__geo.getRecorderStatus(); return s && !s.active && s.enabled && s.recordCount === 1 && !!s.latestRunId && s.latestPartial === false; })()`, 6000, '记录落盘并刷新状态');

  const resultUi = await evaluate(`(() => {
    const card = document.querySelector('.result-card');
    const note = document.getElementById('record-note');
    const btnJ = document.querySelector('[data-action="export-latest-json"]');
    const btnM = document.querySelector('[data-action="export-latest-md"]');
    return {
      hasRecord: !!document.querySelector('.result-record .record-saved'),
      off: !!document.querySelector('.result-record.is-off'),
      hasNote: !!note, hasJson: !!btnJ, hasMd: !!btnM,
      text: document.querySelector('.result-record')?.innerText ?? '',
      cardScroll: card.scrollHeight, cardClient: card.clientHeight,
    };
  })()`);
  ok(resultUi.hasRecord && !resultUi.off && resultUi.hasNote && resultUi.hasJson && resultUi.hasMd, '结算页显示本局记录区、备注输入与 JSON/MD 导出按钮');
  ok(resultUi.cardScroll <= resultUi.cardClient + 1, `含记录区的结算页不出现纵向滚动（${resultUi.cardScroll}/${resultUi.cardClient}）`);
  await shot('21-result-record-v079');

  // 备注：输入事件经 HUD → main → recorder，需同时更新内存状态与存储。
  await evaluate(`(() => { const el = document.getElementById('record-note'); el.value = '浏览器自动化备注'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await waitFor(`window.__geo.getRecorderStatus().latestNote === '浏览器自动化备注'`, 2000, '备注写入内存');
  await waitFor(`(async () => { const info = await window.__readRecorderStore(); return info.record && info.record.note === '浏览器自动化备注'; })()`, 3000, '备注写入存储');

  const info = await evaluate(`window.__readRecorderStore()`);
  ok(info.count === 1 && info.record, `本机存储可读（backend=${info.backend}, count=${info.count}）`);
  ok(info.record?.mode === 'full' && info.record?.complete === true && info.record?.stopReason === 'run-ended', '完整对局：从开局采集、到达 gameOver、结束原因 run-ended');
  ok(info.record?.flow === 'flat' && info.record?.game?.version === '0.79.0', '元信息记录流派与 game 版本 0.79.0');
  ok(info.record?.levels?.[0]?.source === 'run-start' && info.record?.levels?.[0]?.boardRows === 20 && info.record?.levels?.[0]?.boardWidth === 10, '第一关初始盘面：run-start / 20×10 字符矩阵');
  ok(info.record?.levels?.[0]?.nextQueue === 7 && info.record?.levels?.[0]?.target === 3200, '第一关初始 NEXT 队列与阈值 3,200 已记录');
  ok(info.record?.levels?.[0]?.endSource === 'run-end' && info.record?.levels?.[0]?.levelRecord?.endedBy === 'timeUp', '时间到未达标时补记本关终局与时间到结束方式');
  ok(info.record?.bagCount >= 1 && info.record?.bagAllMapped && typeof info.record?.bagFirst?.bagIndex === 'number', '7-bag 发放记录已生成并按袋位映射（bagIndex/slot）');
  ok(info.record?.inputTypes?.includes('start') && info.record?.inputTypes?.includes('left') && info.record?.inputTypes?.includes('rotateCW'), '用户语义输入纳入记录（start/left/rotateCW）');
  ok(info.record?.eventTypes?.includes('spawn') && info.record?.eventTypes?.includes('gameOver'), '引擎事件纳入记录（spawn/gameOver）');
  ok(info.record?.rules?.gameVersion === '0.79.0' && info.record?.rules?.thresholds?.length === 6 && info.record?.rules?.skillGaugeTarget === 6, '规则快照：版本 0.79.0 / 6 个阈值 / 技能槽 6');
  ok(info.record?.cardCatalogCount === 20, '20 张卡牌定义快照纳入记录');
  ok(info.record?.summary?.result?.cause === 'timeUpUnqualified' && info.record?.summary?.levelCount === 1, `摘要表：timeUpUnqualified / 1 关（${info.record?.summary?.result?.cause}）`);
  ok(info.record?.summary?.cards && info.record.summary.cards.skips === 0 && info.record.summary.cards.picks === 0 && (info.record?.cardDecisions?.length ?? 0) === 0, `摘要 cards 含 skips 字段（本次无选牌/取消：skips=${info.record?.summary?.cards?.skips}）`);
  ok(info.record?.finalBoardRows === 20, '终局盘面已保存');
  ok(/已保存/.test(resultUi.text) && /仅本机/.test(resultUi.text), '结算页明确记录仅本机保存');

  // 导出：拦截 Blob URL + 锚点 click，验证真实 content 而不落盘。
  await evaluate(`(() => {
    window.__downloads = [];
    const realCreate = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => { window.__downloads.push({ blob, filename: '' }); return realCreate(blob); };
    HTMLAnchorElement.prototype.click = function () {
      const last = window.__downloads[window.__downloads.length - 1];
      if (last) last.filename = this.download;
    };
    return true;
  })()`);
  await click('[data-action="export-latest-json"]');
  await waitFor(`window.__downloads && window.__downloads.length >= 1`, 4000, '点击导出 JSON 触发下载');
  const jsonDl = await evaluate(`(async () => { const d = window.__downloads[0]; return { filename: d.filename, text: await d.blob.text() }; })()`);
  const jsonObj = JSON.parse(jsonDl.text);
  ok(/^tetris-roguelite-run-.*\.json$/.test(jsonDl.filename), `JSON 文件名（${jsonDl.filename}）`);
  ok(jsonObj.schema === 'tetris-roguelite.record-bundle' && jsonObj.records?.length === 1 && jsonObj.records[0].note === '浏览器自动化备注', '导出 JSON 为合法 bundle，包含 1 局与备注');

  await click('[data-action="export-latest-md"]');
  await waitFor(`window.__downloads && window.__downloads.length >= 2`, 4000, '点击导出摘要 MD');
  const mdDl = await evaluate(`(async () => { const d = window.__downloads[1]; return { filename: d.filename, text: await d.blob.text() }; })()`);
  ok(/^tetris-roguelite-run-.*\.md$/.test(mdDl.filename), `摘要 MD 文件名（${mdDl.filename}）`);
  ok(mdDl.text.includes('方块肉鸽 · 对局记录') && mdDl.text.includes('7-bag 发放顺序') && mdDl.text.includes('浏览器自动化备注') && mdDl.text.includes('时间到未达标') && mdDl.text.includes('取消/跳过次数：0'), '摘要 MD 含标题 / 7-bag / 备注 / 中文结果 / 取消跳过计数');

  // 刷新页面：验证开关偏好与记录跨会话仍在（不只内存）。
  await send('Page.reload', { ignoreCache: true });
  await waitFor(`document.querySelector('#overlay.mode-menu .menu-screen') !== null`, 15000, '刷新后主菜单');
  await waitFor(`!!window.__geo && window.__geo.getRecorderStatus() && window.__geo.getRecorderStatus().recordCount === 1`, 8000, '刷新后记录数量恢复');
  await sleep(350);
  const reloaded = await evaluate(`(() => { const s = window.__geo.getRecorderStatus(); const b = document.querySelector('.record-switch'); return { s, pressed: b?.getAttribute('aria-pressed'), links: !!document.querySelector('.menu-record-links') }; })()`);
  ok(reloaded.s.enabled === true && reloaded.pressed === 'true', '刷新后记录开关偏好仍为开');
  ok(reloaded.s.recordCount === 1 && reloaded.links, '刷新后本机记录数量与历史导出入口仍存在');
  await shot('22-menu-record-on-v079');

  // 刷新后重新注入读取器，确认备注也持久化；随后验证暂停面板的开关行为。
  await evaluate(READ_HELPER);
  const persisted = await evaluate(`window.__readRecorderStore()`);
  ok(persisted.count === 1 && persisted.record?.note === '浏览器自动化备注', '刷新后备注仍持久化在本机记录中');

  await click('[data-action="start"]');
  await waitFor(phaseIs('playing'), 7000, '第二局开局');
  await sleep(250);

  // v0.75：取消/跳过选牌（空槽）→ 记录为独立 skip 决策（不计入 pick）
  await evaluate(`(() => { const s = ${S}; s.phase = 'cardPick'; s.levelIndex = 2; s.offer = ['g1', 'g4', 'f2']; s.cards = { owned: [], slots: 4 }; s.rerollsLeft = 3; return true; })()`);
  await waitFor(`document.querySelector('.pick-actions .pick-cancel') !== null`, 2500, '选牌取消按钮出现（记录测试）');
  await sleep(140);
  const btnText = await evaluate(`document.querySelector('.pick-actions .pick-cancel')?.innerText ?? ''`);
  ok(/跳过本次选牌/.test(btnText), `空槽选牌页取消按钮文案（${btnText.replace(/\s+/g, ' ')}）`);
  await click('.pick-actions .pick-cancel');
  await waitFor(phaseIs('countdown'), 2500, '取消选牌后进入下一关转场');
  await waitFor(phaseIs('playing'), 7000, '取消选牌后进入第 2 关');
  await sleep(220);

  // v0.79：豆腐工程施法事件（tofuCast，约 420ms 生成→下坠→落稳门控）进入记录
  await evaluate(`(() => { const s = ${S}; s.gravityMs = 1e9; s.skills = { gauge: 0, points: 1 };
    const w = s.board.width; const rows = Array.from({ length: 20 }, () => new Array(w).fill(0));
    for (let x = 0; x < w; x++) rows[19][x] = 1;
    rows[19][4] = 0;
    for (let x = 3; x <= 5; x++) rows[18][x] = 1;
    s.board = { ...s.board, cells: rows };
    window.__geo.dispatch({ type: 'useSkill', skill: 'tofu' });
    return true; })()`);
  await sleep(100);
  const tofuRecMid = await evaluate(`(() => { const s = ${S}; return { cast: !!s.tofuCast, phase: s.tofuCast?.phase ?? '', durMs: s.tofuCast?.durMs ?? -1, points: s.skills.points, totalLines: s.totalLines }; })()`);
  ok(tofuRecMid.cast === true && tofuRecMid.points === 0 && tofuRecMid.durMs === 420 && tofuRecMid.totalLines === 0, `记录测试：豆腐工程施法段生效（约 420ms 门控中已扣点、尚未清行；phase=${tofuRecMid.phase}）`);
  await sleep(400);
  const tofuRecDone = await evaluate(`(() => { const s = ${S}; return { cast: !!s.tofuCast, totalLines: s.totalLines, points: s.skills.points }; })()`);
  ok(tofuRecDone.cast === false && tofuRecDone.totalLines >= 1 && tofuRecDone.points === 0, '记录测试：约 420ms（生成→下坠→落稳）后消行结算完成');
  await sleep(160);

  await click('[data-action="pause"]');
  await waitFor(`document.querySelector('.pause-screen') !== null`, 2500, '暂停面板出现');
  const pauseRec = await evaluate(`(() => { const b = document.querySelector('.pause-screen .toggle-btn[data-action="toggle-record"]'); return { on: b?.classList.contains('on'), pressed: b?.getAttribute('aria-pressed'), note: document.querySelector('.settings-note')?.textContent ?? '' }; })()`);
  ok(pauseRec.on === true && pauseRec.pressed === 'true', '暂停面板的「对局记录」开关与本局采集状态同步为开');
  await click('.pause-screen .toggle-btn[data-action="toggle-record"]');
  await waitFor(`(() => { const s = window.__geo.getRecorderStatus(); return s.enabled === false && s.active === false && s.recordCount === 2 && s.latestPartial === true; })()`, 4000, '暂停中关闭记录并保存部分段落');
  const pausedStore = await evaluate(`window.__readRecorderStore()`);
  ok(pausedStore.record?.complete === false && pausedStore.record?.stopReason === 'record-disabled', '暂停中关闭：保存部分段落且 stopReason=record-disabled');
  ok(pausedStore.record?.mode === 'full' && pausedStore.record?.levels?.[0]?.source === 'run-start', '中途关闭仍保留本局从开局采集的初始盘面');
  const rec2 = pausedStore.record;
  const skipDecision = rec2?.cardDecisions?.find((c) => c.kind === 'skip');
  ok(!!skipDecision && skipDecision.slotFull === false && skipDecision.accepted === true && skipDecision.ownedBefore === 0 && skipDecision.afterLevel === 1 && skipDecision.offeredCount === 3, '取消选牌记录为独立 kind=skip 决策（空槽 slotFull=false、accepted=true、保留原卡组）');
  ok(rec2?.cardDecisions?.filter((c) => c.kind === 'pick').length === 0 && rec2?.summary?.cards?.skips === 1 && rec2?.summary?.cards?.picks === 0, `取消选牌不计入 picks，摘要 skips=${rec2?.summary?.cards?.skips} / picks=${rec2?.summary?.cards?.picks}`);
  ok(rec2?.eventTypes?.includes('cardSkipped') && rec2?.eventTypes?.includes('tofuCast') && rec2?.eventTypes?.includes('skillUsed'), `新事件进入记录：cardSkipped / tofuCast / skillUsed（${(rec2?.eventTypes ?? []).filter((t) => ['cardSkipped', 'tofuCast', 'skillUsed'].includes(t)).join(', ')}）`);
  ok(rec2?.inputTypes?.includes('skipCard') && rec2?.inputTypes?.includes('useSkill'), '取消选牌与豆腐施法输入进入输入轨迹（skipCard / useSkill）');
  const tofuEv = (rec2?.tofuCastEvents ?? []).find((d) => d && Array.isArray(d.cells) && d.cells.length === 1);
  ok(!!tofuEv && tofuEv.cells[0]?.x === 4 && tofuEv.cells[0]?.y === 19 && tofuEv.durMs === 420, `记录的 tofuCast 事件含 cells 与 durMs=420（${JSON.stringify(tofuEv)}）`);
  const pausedMd = await evaluate(`(async () => { const i = await window.__readRecorderStore(); return JSON.stringify(i.record?.summary?.cards ?? null); })()`);
  ok(pausedMd.includes('"skips":1'), `持久化摘要包含取消跳过次数（${pausedMd}）`);
  await waitFor(`/本机现有 2 局记录/.test(document.querySelector('.settings-note')?.textContent ?? '')`, 2000, '暂停页记录数量刷新');
  ok(/本机现有 2 局记录/.test(await evaluate(`document.querySelector('.settings-note')?.textContent ?? ''`)), '暂停页关闭后记录计数刷新为本机 2 局');
  await shot('23-pause-record-off-v079');

  // 返回菜单，验证“清空记录”的二次确认、取消与真正清空。
  await evaluate(`window.__geo.dispatch({ type: 'toMenu' })`);
  await waitFor(`document.querySelector('#overlay.mode-menu .menu-screen') !== null`, 3000, '返回主菜单');
  await sleep(250);
  const menuWithRecords = await evaluate(`(() => ({ links: !!document.querySelector('.menu-record-links'), countText: document.querySelector('.menu-record-hint')?.textContent ?? '' }))()`);
  ok(menuWithRecords.links, '主菜单记录区出现历史导出/清空入口');
  await click('[data-action="clear-records"]');
  await waitFor(`document.querySelector('.record-clear-confirm') !== null`, 2500, '清空记录二次确认');
  const confirmUi = await evaluate(`document.querySelector('.record-clear-confirm')?.textContent ?? ''`);
  ok(/确认清空全部 \d+ 局/.test(confirmUi) && /确认清空/.test(confirmUi) && /取消/.test(confirmUi), '清空记录需要二次确认，确认与取消按钮齐全');
  await shot('24-menu-record-confirm-v079');
  await click('[data-action="cancel-clear-records"]');
  await waitFor(`document.querySelector('.record-clear-confirm') === null`, 2000, '取消清空');
  ok((await evaluate(`window.__readRecorderStore().then((i) => i.count)`)) === 2, '取消后本机记录不受影响');
  await click('[data-action="clear-records"]');
  await waitFor(`document.querySelector('.record-clear-confirm') !== null`, 2500, '再次进入清空确认');
  await click('[data-action="clear-records"]');
  await waitFor(`window.__geo.getRecorderStatus().recordCount === 0`, 3000, '确认清空后计数归零');
  const cleared = await evaluate(`(async () => { const i = await window.__readRecorderStore(); return { count: i.count, links: !!document.querySelector('.menu-record-links'), confirm: !!document.querySelector('.record-clear-confirm'), pref: localStorage.getItem('tetris-roguelite/recorder/enabled/v1') }; })()`);
  ok(cleared.count === 0 && !cleared.links && !cleared.confirm, '确认清空后存储与菜单入口归零');
  ok(cleared.pref === null, '清空记录不改变（此处已关闭的）记录开关偏好');

  await sleep(150);
  console.log(checks.join('\n'));
  if (errors.length) {
    console.log(`\n❌ 记录插件冒烟失败（${errors.length} 项）：\n` + errors.map((e) => ' - ' + e).join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`\n✅ 记录插件端到端冒烟通过（v0.79 · ${checks.length} 项检查、零 JS 异常；backend=${info.backend}）`);
  }
} catch (e) {
  console.log(checks.join('\n'));
  console.error('\n❌ 记录插件冒烟中断：' + (e?.stack ?? e));
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  try { browser.kill(); } catch { /* ignore */ }
  await sleep(400);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
}
