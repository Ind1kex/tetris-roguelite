/**
 * 资源同步：04-美化/ 是权威资源目录，02-前端/src/assets/ 是构建副本。
 * 修改美化资源后运行 `npm run assets` 同步；禁止直接改 assets/ 下的文件。
 */
import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const project = resolve(root, '..');
const pairs = [
  ['04-美化/themes/themes.json', '02-前端/src/assets/themes.json'],
  ['04-美化/fx/particles.json', '02-前端/src/assets/particles.json'],
  ['04-美化/sfx/sfx.json', '02-前端/src/assets/sfx.json'],
];
mkdirSync(resolve(root, 'src/assets'), { recursive: true });
for (const [from, to] of pairs) {
  const src = resolve(project, from);
  const dst = resolve(project, to);
  if (!existsSync(src)) {
    console.error(`[sync-assets] 缺少权威资源: ${from}`);
    process.exitCode = 1;
    continue;
  }
  copyFileSync(src, dst);
  console.log(`[sync-assets] ${from} -> ${to}`);
}
