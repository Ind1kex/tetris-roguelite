#!/usr/bin/env node
/**
 * 组装 GitHub Pages 站点：落地页（index.html + styles.css + assets/）+ /play/（Vite 生产构建）。
 * 仓库地址解析顺序：--repository → 环境变量 GITHUB_REPOSITORY（CI 注入）→ git remote origin → site.config.json。
 * 用法：node 05-集成与发布/site/build-site.mjs --out <输出目录> [--play-dist 02-前端/dist] [--repository owner/repo]
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      out[key] = val;
    }
  }
  return out;
}

function normalizeRepo(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  s = s.replace(/^git@github\.com:/i, '').replace(/^https?:\/\/github\.com\//i, '').replace(/^github\.com\//i, '');
  s = s.replace(/\.git$/i, '').replace(/\/+$/, '');
  const m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

function fromGitRemote() {
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return normalizeRepo(url);
  } catch {
    return null;
  }
}

/** 递归复制目录（不使用 fs.cpSync：在部分 Windows / Node 22 组合下会异常退出） */
function copyDir(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name);
    const d = join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else if (entry.isFile()) copyFileSync(s, d);
  }
}

const args = parseArgs(process.argv.slice(2));
const outDir = resolve(process.cwd(), args.out || '05-集成与发布/site-dist');
const playDist = resolve(root, args['play-dist'] || '02-前端/dist');

// 安全护栏：禁止把输出目录设为仓库根 / 上级 / 过短路径
if (outDir === root || outDir === dirname(root) || outDir.split(sep).filter(Boolean).length < 2) {
  console.error(`[site] 拒绝使用不安全的输出目录：${outDir}`);
  process.exit(1);
}
if (!existsSync(resolve(playDist, 'index.html'))) {
  console.error(`[site] 缺少前端构建产物：${playDist}/index.html，请先运行 npm --prefix 02-前端 run build`);
  process.exit(1);
}

const config = JSON.parse(readFileSync(resolve(here, 'site.config.json'), 'utf8'));
const repository =
  normalizeRepo(args.repository) ||
  normalizeRepo(process.env.GITHUB_REPOSITORY) ||
  fromGitRemote() ||
  normalizeRepo(config.repository);

if (!repository) {
  console.error('[site] 无法解析仓库地址（owner/repo）；请传入 --repository 或设置 GITHUB_REPOSITORY');
  process.exit(1);
}

const [owner, name] = repository.split('/');
const repoUrl = `https://github.com/${repository}`;
const pagesUrl = name.toLowerCase().endsWith('.github.io') ? `https://${owner.toLowerCase()}.github.io/` : `https://${owner.toLowerCase()}.github.io/${name}/`;
const version = JSON.parse(readFileSync(resolve(root, '02-前端/package.json'), 'utf8')).version;

const tokens = {
  '{{REPO_SLUG}}': repository,
  '{{REPO_URL}}': repoUrl,
  '{{RELEASES_URL}}': `${repoUrl}/releases/latest`,
  '{{ISSUES_URL}}': `${repoUrl}/issues/new/choose`,
  '{{PAGES_URL}}': pagesUrl,
  '{{VERSION}}': version,
};

let html = readFileSync(resolve(here, 'index.html'), 'utf8');
for (const [k, v] of Object.entries(tokens)) html = html.split(k).join(v);

const leftovers = [...new Set(html.match(/\{\{[A-Z0-9_]+\}\}/g) ?? [])];
if (leftovers.length) {
  console.error(`[site] 仍有未替换的模板变量：${leftovers.join(', ')}`);
  process.exit(1);
}
const leftoverTicks = html.match(/`[^`<]{1,60}`/g);
if (leftoverTicks) console.warn(`[site] 提示：页面中出现反引号文本，请检查是否误写 Markdown：${leftoverTicks.slice(0, 5).join(' | ')}`);

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
writeFileSync(resolve(outDir, 'index.html'), html, 'utf8');
copyFileSync(resolve(here, 'styles.css'), resolve(outDir, 'styles.css'));
copyDir(resolve(here, 'assets'), resolve(outDir, 'assets'));
copyDir(playDist, resolve(outDir, 'play'));
// 为 /play/ 注入站点图标（Vite 构建本身不带 favicon）；相对路径指向站点 assets
const playIndex = resolve(outDir, 'play/index.html');
let playHtml = readFileSync(playIndex, 'utf8');
if (!playHtml.includes('rel="icon"')) {
  playHtml = playHtml.replace(
    '</head>',
    '    <link rel="icon" href="../assets/favicon.svg" type="image/svg+xml" />\n    <link rel="icon" href="../assets/favicon-32.png" type="image/png" sizes="32x32" />\n  </head>',
  );
  writeFileSync(playIndex, playHtml, 'utf8');
}
// GitHub Pages 默认读取 .nojekyll 时跳过 Jekyll 处理，避免以下划线开头的资源被忽略
writeFileSync(resolve(outDir, '.nojekyll'), '');

console.log(`[site] 已生成：${outDir}`);
console.log(`[site] 版本 ${version} · 仓库 ${repository} · Pages ${pagesUrl}`);
if (owner.toUpperCase() === 'OWNER') {
  console.warn('[site] 注意：当前使用占位仓库 OWNER/tetris-roguelite（仅限仓库创建前的本地预览）；发布前请运行 node 05-集成与发布/scripts/set-repository.mjs <owner>/<repo> 或在 CI 中由 github.repository 注入。');
}
