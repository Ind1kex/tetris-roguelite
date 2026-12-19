#!/usr/bin/env node
/**
 * 本地 / 发布前 Pages 站点验证：
 *  - 用内置静态服务器把构建产物挂在子路径（模拟 GitHub Pages 的 /<repo>/）；
 *  - 无头 Chrome 打开落地页与 /play/，检查图片加载、无横向溢出、无外部资源请求、无 404、无 JS 异常；
 *  - 输出桌面 / 手机截图到 05-集成与发布/site-verify/。
 * 用法：node 05-集成与发布/scripts/site-verify.mjs --dir <组装后的站点目录> --base /tetris-roguelite/ [--out <截图目录>]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i].startsWith('--')) args[process.argv[i].slice(2)] = process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[++i] : 'true';
}
const siteDir = resolve(args.dir || '05-集成与发布/site-dist');
const base = (args.base || '/tetris-roguelite/').replace(/\/?$/, '/');
const outDir = resolve(args.out || '05-集成与发布/site-verify');
const CHROME = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find((p) => existsSync(p));
if (!CHROME) throw new Error('找不到 Chrome / Edge，可设置 CHROME_PATH');
if (!existsSync(join(siteDir, 'index.html'))) throw new Error(`站点目录缺少 index.html：${siteDir}`);

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

const server = createServer((req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    let p = decodeURIComponent(url.pathname);
    if (!p.startsWith(base)) { res.writeHead(404); res.end('not under base'); return; }
    let rel = p.slice(base.length);
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const file = normalize(join(siteDir, rel));
    if (!file.startsWith(siteDir + sep) && file !== siteDir) { res.writeHead(403); res.end('forbidden'); return; }
    if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end('404'); return; }
    res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': statSync(file).size });
    res.end(readFileSync(file));
  } catch (e) {
    res.writeHead(500); res.end(String(e));
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;

const profile = mkdtempSync(join(tmpdir(), 'site-verify-'));
const debugPort = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error('Chrome 调试端口未就绪');
}

const ws = new WebSocket(await getWsUrl());
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
let msgId = 0;
const pending = new Map();
const listeners = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { res, rej } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
  } else if (m.method) {
    for (const fn of listeners.get(m.method) ?? []) fn(m.params);
  }
});
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++msgId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const on = (method, fn) => { if (!listeners.has(method)) listeners.set(method, []); listeners.get(method).push(fn); };
const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('evaluate: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails));
  return r.result.value;
};

await send('Page.enable');
await send('Runtime.enable');
await send('Network.enable');

const results = [];
const failures = [];
const ok = (cond, msg) => { results.push({ ok: !!cond, msg }); if (!cond) failures.push(msg); console.log(`${cond ? '  ✓' : '  ✗'} ${msg}`); };

async function openPage(url, width, height, mobile) {
  const errors = [];
  const badResponses = [];
  const external = [];
  const recordErr = (p) => errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
  const recordResp = (p) => {
    if (p.response.status >= 400) badResponses.push(`${p.response.status} ${p.response.url}`);
    if (!p.response.url.startsWith(origin) && !p.response.url.startsWith('data:')) external.push(p.response.url);
  };
  on('Runtime.exceptionThrown', recordErr);
  on('Network.responseReceived', recordResp);
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile: !!mobile });
  await send('Page.navigate', { url });
  await sleep(1600);
  return { errors, badResponses, external, cleanup: () => {
    for (const m of ['Runtime.exceptionThrown']) { const arr = listeners.get(m); if (arr) arr.splice(arr.indexOf(recordErr), 1); }
    const arr = listeners.get('Network.responseReceived'); if (arr) arr.splice(arr.indexOf(recordResp), 1);
  } };
}

async function forceImagesAndShot(name) {
  await evaluate(`(async () => {
    for (const i of document.images) { i.loading = 'eager'; try { await i.decode?.(); } catch {} }
    window.scrollTo(0, document.body.scrollHeight);
    await new Promise((r) => setTimeout(r, 900));
    window.scrollTo(0, 0);
    await new Promise((r) => setTimeout(r, 250));
    return true;
  })()`);
  await shot(name);
}

async function shot(name) {
  const metrics = await send('Page.getLayoutMetrics');
  const w = Math.ceil(metrics.cssContentSize.width);
  const h = Math.ceil(metrics.cssContentSize.height);
  const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: w, height: h, scale: 1 } });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, name), Buffer.from(r.data, 'base64'));
  console.log(`  截图 ${name} (${w}×${h})`);
}

try {
  // ---------- 1. 落地页（桌面） ----------
  console.log(`站点验证：${origin}${base}（${siteDir}）`);
  let ctx = await openPage(`${origin}${base}`, 1280, 900, false);
  const desktop = await evaluate(`(() => {
    const imgs = [...document.images].map(i => ({ src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0, w: i.naturalWidth, h: i.naturalHeight }));
    const res = performance.getEntriesByType('resource').map(r => r.name);
    const anchors = [...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href'));
    return {
      title: document.title,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      imgs, res, anchors,
      text: document.body.innerText,
      h: document.documentElement.scrollHeight,
    };
  })()`);
  ok(desktop.title.includes('方块肉鸽') && desktop.title.includes('0.79.0'), '落地页 <title> 含项目名与版本 0.79.0');
  ok(desktop.imgs.length >= 5 && desktop.imgs.every((i) => i.ok), `落地页图片全部加载成功（${desktop.imgs.length} 张，含 4 张截图 + 图标）`);
  ok(desktop.overflow <= 1, `桌面 1280px 无横向溢出（scrollWidth - innerWidth = ${desktop.overflow}）`);
  ok(desktop.res.some((u) => u.endsWith('/styles.css')) && desktop.res.some((u) => u.endsWith('.webp')), '样式与 WebP 截图走本地相对路径加载');
  ok(!desktop.res.some((u) => !u.startsWith(origin)), '桌面页面没有外部资源请求（无 CDN / 外链脚本 / 统计）');
  ok(desktop.anchors.includes('https://github.com/tetris-demo/tetris-roguelite/releases/latest'), '「下载 Windows 版」指向 releases/latest（未硬编码安装包文件名）');
  ok(desktop.anchors.includes('https://github.com/tetris-demo/tetris-roguelite/issues/new/choose'), '反馈入口指向 Issues 新建模板页');
  ok(desktop.anchors.includes('./play/'), '在线试玩入口指向相对 ./play/');
  ok(!desktop.text.includes('{{') && !/OWNER\/tetris/.test(desktop.text), '页面没有未替换模板变量 / OWNER 占位');
  ok(/Voxel Revolution[\s\S]*Kevin MacLeod[\s\S]*CC BY 4\.0|Kevin MacLeod[\s\S]*Voxel Revolution[\s\S]*Attribution 4\.0/.test(desktop.text), '页脚含音乐 CC BY 4.0 署名');
  ok(/Orbitron[\s\S]*SIL Open Font License|SIL Open Font License[\s\S]*Orbitron/.test(desktop.text), '页脚/许可含 Orbitron OFL 1.1 声明');
  ok(desktop.text.includes('0.79.0'), '页面显示版本 0.79.0');
  ok(ctx.badResponses.length === 0 && ctx.external.length === 0 && ctx.errors.length === 0, `落地页无 404 / 外部请求 / JS 异常（${ctx.badResponses.length}/${ctx.external.length}/${ctx.errors.length}${ctx.badResponses.length ? '：' + ctx.badResponses[0] : ''}）`);
  await forceImagesAndShot('site-desktop-v079.png');
  ctx.cleanup();

  // ---------- 2. 落地页（手机 390px） ----------
  ctx = await openPage(`${origin}${base}`, 390, 844, true);
  const mobile = await evaluate(`(async () => {
    for (const i of document.images) { i.loading = 'eager'; try { await i.decode?.(); } catch {} }
    window.scrollTo(0, document.body.scrollHeight);
    await new Promise((r) => setTimeout(r, 900));
    window.scrollTo(0, 0);
    await new Promise((r) => setTimeout(r, 250));
    return { overflow: document.documentElement.scrollWidth - window.innerWidth, h: document.documentElement.scrollHeight, imgs: [...document.images].every(i => i.complete && i.naturalWidth > 0) };
  })()`);
  ok(mobile.overflow <= 1, `手机 390px 无横向溢出（scrollWidth - innerWidth = ${mobile.overflow}）`);
  ok(mobile.imgs, '手机视口图片全部加载');
  ok(ctx.badResponses.length === 0 && ctx.external.length === 0 && ctx.errors.length === 0, '手机视口无 404 / 外部请求 / JS 异常');
  await shot('site-mobile-v079.png');
  ctx.cleanup();

  // ---------- 3. /play/ 游戏页（子路径） ----------
  ctx = await openPage(`${origin}${base}play/`, 1280, 800, false);
  await sleep(1200);
  const play = await evaluate(`(() => {
    const layer = document.querySelector('#hud-layer');
    return {
      canvas: !!document.querySelector('#app #game'),
      hudLayer: !!layer,
      hudNodes: layer ? layer.querySelectorAll('*').length : 0,
      brand: layer?.querySelector('.brand')?.textContent?.trim() ?? '',
      title: document.title,
      res: performance.getEntriesByType('resource').map(r => r.name),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      canvasSize: (() => { const c = document.querySelector('#game'); return c ? c.width + '×' + c.height : ''; })(),
    };
  })()`);
  ok(play.canvas && play.hudLayer && play.hudNodes > 20 && play.brand.includes('方块肉鸽'), `/play/ 游戏正常渲染（canvas=${play.canvasSize}，HUD 节点 ${play.hudNodes}，品牌「${play.brand}」）`);
  ok(play.title.includes('0.79'), '/play/ 页面标题为 v0.79 构建');
  ok(play.res.some((u) => u.includes('/play/assets/index-')) && play.res.every((u) => u.startsWith(origin)), '/play/ 资源全部从子路径本地加载（JS/CSS/字体/音乐）');
  ok(play.overflow <= 1, `/play/ 无横向溢出（scrollWidth - innerWidth = ${play.overflow}）`);
  ok(ctx.badResponses.length === 0 && ctx.external.length === 0 && ctx.errors.length === 0, `/play/ 无 404 / 外部请求 / JS 异常（${ctx.badResponses.length}/${ctx.external.length}/${ctx.errors.length}${ctx.badResponses.length ? '：' + ctx.badResponses[0] : ''}）`);
  await shot('site-play-v079.png');
  ctx.cleanup();

  console.log(`\n${failures.length === 0 ? '✅' : '❌'} 站点验证：${results.length} 项检查，${failures.length} 项失败`);
  if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }
} finally {
  try { ws.close(); } catch {}
  try { chrome.kill(); } catch {}
  server.close();
  await sleep(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
