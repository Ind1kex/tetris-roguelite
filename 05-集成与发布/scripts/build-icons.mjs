/**
 * 从原创 icon.svg 生成 Windows 多尺寸 ICO 与 PNG 图标。
 * 用法：node 05-集成与发布/scripts/build-icons.mjs
 * 依赖：本机 Chrome / Edge（无头渲染 SVG 为透明 PNG，不引入额外 npm 依赖）。
 * 产物：src-tauri/icons/icon.ico（16/32/48/64/128/256 内嵌 PNG 帧）
 *       icon.png（256）、icon-1024.png、32x32.png、128x128.png、128x128@2x.png
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const iconDir = resolve(here, '../src-tauri/icons');
const svgPath = resolve(iconDir, 'icon.svg');
const ICO_SIZES = [16, 32, 48, 64, 128, 256];

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('找不到 Chrome / Edge；可设置环境变量 CHROME_PATH 后重试');
}

const browser = findBrowser();
const work = mkdtempSync(join(tmpdir(), 'tetris-icons-'));
const svgUrl = 'file:///' + encodeURI(svgPath.replace(/\\/g, '/'));

function renderPng(size) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}img{display:block;width:${size}px;height:${size}px}</style></head><body><img src="${svgUrl}" alt=""></body></html>`;
  const htmlPath = join(work, `render-${size}.html`);
  writeFileSync(htmlPath, html, 'utf-8');
  const out = join(work, `icon-${size}.png`);
  execFileSync(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--default-background-color=00000000',
      '--force-device-scale-factor=1',
      `--window-size=${size},${size}`,
      `--user-data-dir=${join(work, 'profile')}`,
      `--screenshot=${out}`,
      'file:///' + encodeURI(htmlPath.replace(/\\/g, '/')),
    ],
    { stdio: 'ignore', timeout: 60_000 },
  );
  const buf = readFileSync(out);
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(16) !== size || buf.readUInt32BE(20) !== size) {
    throw new Error(`渲染结果不是期望尺寸的 PNG：${size}`);
  }
  return buf;
}

function buildIco(frames) {
  const count = frames.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  const entries = [];
  let offset = 6 + count * 16;
  for (const { size, png } of frames) {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0);
    e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt8(0, 2);
    e.writeUInt8(0, 3);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(png.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...frames.map((f) => f.png)]);
}

const pngs = new Map();
for (const size of [...ICO_SIZES, 1024]) {
  pngs.set(size, renderPng(size));
}

writeFileSync(resolve(iconDir, 'icon.ico'), buildIco(ICO_SIZES.map((size) => ({ size, png: pngs.get(size) }))));
writeFileSync(resolve(iconDir, 'icon.png'), pngs.get(256));
writeFileSync(resolve(iconDir, 'icon-1024.png'), pngs.get(1024));
writeFileSync(resolve(iconDir, '32x32.png'), pngs.get(32));
writeFileSync(resolve(iconDir, '128x128.png'), pngs.get(128));
writeFileSync(resolve(iconDir, '128x128@2x.png'), pngs.get(256));

const ico = readFileSync(resolve(iconDir, 'icon.ico'));
const n = ico.readUInt16LE(4);
const sizes = [];
for (let i = 0; i < n; i++) {
  const w = ico.readUInt8(6 + i * 16);
  sizes.push(w === 0 ? 256 : w);
}
console.log(`[icons] icon.ico ${ico.length} 字节，${n} 个尺寸帧：${sizes.join(' / ')}`);
console.log('[icons] 已生成 icon.png、icon-1024.png、32x32.png、128x128.png、128x128@2x.png');
rmSync(work, { recursive: true, force: true });
