/**
 * 生成单文件离线试玩版（双击即玩，无需服务器、无需网络）。
 * 把 dist 的 JS / CSS / 字体 / 背景音乐内联进一个 HTML，输出到 05-集成与发布/。
 *
 * 注意：
 *  - 去掉 type="module"，否则 file:// 下会被 CORS 拦截；构建产物会作为普通 script 执行；
 *  - Vite 对 ?url 资源会生成 `new URL("<file>", import.meta.url).href`（classic script 不支持 import.meta），
 *    此处将其替换为 data URI；CSS 里的字体 url(...) 同样替换为 data URI；
 *  - 资源内嵌后请确认输出 HTML 体积（音乐约 2.6MB → base64 约 3.5MB）。
 */
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, extname } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, 'dist');
const project = resolve(here, '..');
const outDir = resolve(project, '05-集成与发布');

if (!existsSync(resolve(dist, 'index.html'))) {
  console.error('[standalone] 缺少 dist/，请先运行 npm run build');
  process.exit(1);
}

const assetsDir = resolve(dist, 'assets');
const files = readdirSync(assetsDir);
const jsFile = files.find((f) => /^index-.*\.js$/.test(f)) ?? files.find((f) => f.endsWith('.js'));
const cssFile = files.find((f) => /^index-.*\.css$/.test(f)) ?? files.find((f) => f.endsWith('.css'));
if (!jsFile || !cssFile) {
  console.error('[standalone] dist/assets 缺少 js 或 css');
  process.exit(1);
}
let js = readFileSync(resolve(assetsDir, jsFile), 'utf-8');
let css = readFileSync(resolve(assetsDir, cssFile), 'utf-8');

const MIME = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

// 内联 JS / CSS 引用的媒体与字体资源
let inlined = 0;
let inlinedBytes = 0;
for (const f of files) {
  if (f === jsFile || f === cssFile) continue;
  const mime = MIME[extname(f).toLowerCase()];
  if (!mime) continue;
  const full = resolve(assetsDir, f);
  const buf = readFileSync(full);
  const dataUri = `data:${mime};base64,${buf.toString('base64')}`;
  const escaped = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // JS: new URL("<file>", import.meta.url).href / new URL('<file>', import.meta.url).href
  const beforeJs = js;
  js = js.replace(new RegExp(`new URL\\((["'])${escaped}\\1\\s*,\\s*import\\.meta\\.url\\)\\.href`, 'g'), JSON.stringify(dataUri));
  // 兜底：字符串中的 "./<file>" / "/assets/<file>"
  js = js.split(`./${f}`).join(dataUri);
  // CSS: url(./<file>) / url("./<file>") / url(/assets/<file>)
  css = css.split(`url(./${f})`).join(`url("${dataUri}")`);
  css = css.split(`url("./${f}")`).join(`url("${dataUri}")`);
  css = css.split(`url(/assets/${f})`).join(`url("${dataUri}")`);
  if (js !== beforeJs) { inlined++; inlinedBytes += buf.length; }
}

// 残留的 import.meta 在 classic script 中会直接语法错误：显式报错，避免产出坏包
if (/import\.meta/.test(js)) {
  console.error('[standalone] 警告：产物中仍含 import.meta，classic script 下可能无法运行（请检查资源内联规则）');
}
// 残留的外部 assets/ 引用检查
const leftover = js.match(/["'`](\.?\/?assets\/[^"'`]+)["'`]/);
if (leftover) console.warn(`[standalone] 提示：JS 中仍有外部资源引用 ${leftover[1]}`);

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>方块肉鸽 · TetrisRoguelite v0.79.0 · 离线试玩版</title>
<!--
  单文件离线构建：所有逻辑、样式、Orbitron 字体（SIL OFL 1.1）与背景音乐
  「Voxel Revolution」Kevin MacLeod（CC BY 4.0）均已内联，无外部依赖、无网络请求。
  源码：02-前端/src/ ｜ 规则内核：02-前端/src/core/（零 DOM）
  音频署名：见游戏内「帮助 / 规则 → 音乐」；许可文件：04-美化/fonts/OFL.txt、背景音乐/授权证明/
  构建时间：${new Date().toISOString()}
-->
<style>
${css}
</style>
</head>
<body>
<div id="app" class="stage">
  <canvas id="game" width="1280" height="720"></canvas>
  <div id="hud"></div>
</div>
<script>
${js}
</script>
</body>
</html>
`;

mkdirSync(outDir, { recursive: true });
const out = resolve(outDir, '方块肉鸽-v0.79-离线试玩.html');
writeFileSync(out, html, 'utf-8');
const kb = (statSync(out).size / 1024).toFixed(1);
console.log(`[standalone] 已生成：${out}`);
console.log(`[standalone] 体积：${kb} KB（内联资源 ${inlined} 个，原始 ${(inlinedBytes / 1024).toFixed(1)} KB）`);
