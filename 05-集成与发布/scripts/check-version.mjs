/**
 * 版本一致性检查（CI / 本地发布前）。以 02-前端/package.json 的 version 为唯一来源，
 * 校验桌面壳、页面标题、帮助/关于、记录器、离线构建脚本等落点全部一致。
 * 用法：node 05-集成与发布/scripts/check-version.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const version = JSON.parse(read('02-前端/package.json')).version;
const [maj, min] = version.split('.');
const minor = `${maj}.${min}`; // 0.79.0 → 0.79（离线 HTML 文件名与短标题用）

const checks = [
  ['05-集成与发布/package.json', (t) => JSON.parse(t).version === version],
  ['05-集成与发布/src-tauri/tauri.conf.json', (t) => {
    const c = JSON.parse(t);
    return c.version === version && String(c.app?.windows?.[0]?.title ?? '').includes(`v${minor}`) && c.productName === '方块肉鸽' && c.identifier === 'com.tetrisroguelite.app';
  }],
  ['05-集成与发布/src-tauri/Cargo.toml', (t) => new RegExp(`^version\\s*=\\s*"${version.replace(/\./g, '\\.')}"`, 'm').test(t)],
  ['02-前端/index.html', (t) => t.includes(`v${minor}`)],
  ['02-前端/src/platform/bridge.ts', (t) => (t.match(new RegExp(`'${version.replace(/\./g, '\\.')}'`, 'g')) ?? []).length >= 3],
  ['02-前端/src/plugins/recorder/recorder.ts', (t) => t.includes(`version: '${version}'`)],
  ['02-前端/src/ui/hud.ts', (t) => t.includes(`version: '${version}'`)],
  ['02-前端/build-standalone.mjs', (t) => t.includes(`v${version}`) && t.includes(`方块肉鸽-v${minor}-离线试玩.html`)],
];

let failed = 0;
for (const [file, fn] of checks) {
  let ok = false;
  try {
    ok = fn(read(file));
  } catch (e) {
    console.error(`[version] 读取失败 ${file}: ${e.message}`);
  }
  if (!ok) {
    failed++;
    console.error(`[version] ✗ ${file} 未与 ${version} 对齐`);
  } else {
    console.log(`[version] ✓ ${file}`);
  }
}

if (version !== '0.79.0') console.log(`[version] 提示：当前版本为 ${version}（非 0.79.0）`);
if (failed > 0) {
  console.error(`[version] 版本一致性检查失败：${failed} 处不一致`);
  process.exit(1);
}
console.log(`[version] 全部一致：${version}`);
