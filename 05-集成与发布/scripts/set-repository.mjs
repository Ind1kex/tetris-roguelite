#!/usr/bin/env node
/**
 * 把仓库内所有 OWNER 占位链接替换为真实 GitHub 账号与仓库名（只在本地修改文件，不执行任何 git push）。
 *
 * 用法：
 *   node 05-集成与发布/scripts/set-repository.mjs <owner> <repo>
 *   node 05-集成与发布/scripts/set-repository.mjs <owner>/<repo>
 *
 * 例：
 *   node 05-集成与发布/scripts/set-repository.mjs octocat tetris-roguelite
 *
 * 说明：
 *  - 只替换「占位链接」（`OWNER/tetris-roguelite`、`OWNER.github.io/tetris-roguelite`、`github.com/OWNER` 等），
 *    不改动文档里对占位机制本身的文字说明。
 *  - 不猜测、不请求任何 GitHub 凭据；不创建远端、不推送。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');

const argv = process.argv.slice(2).filter((a) => !a.startsWith('--'));
let owner;
let repo;
if (argv.length === 1 && argv[0].includes('/')) {
  [owner, repo] = argv[0].split('/');
} else {
  [owner, repo] = argv;
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
if (!owner || !repo) {
  console.error('用法：node 05-集成与发布/scripts/set-repository.mjs <owner> <repo>  或  <owner>/<repo>');
  process.exit(1);
}
if (!OWNER_RE.test(owner) || owner.endsWith('-')) {
  console.error(`[set-repository] owner 不合法：${owner}（GitHub 用户名/组织名仅含字母、数字、连字符，且不以连字符开头或结尾）`);
  process.exit(1);
}
if (!REPO_RE.test(repo) || repo === '.' || repo === '..') {
  console.error(`[set-repository] repo 不合法：${repo}（仅含字母、数字、点、下划线、连字符）`);
  process.exit(1);
}

const slug = `${owner}/${repo}`;

/** 需要替换的文本文件（相对仓库根，使用 /）。 */
const targets = [
  'README.md',
  '05-集成与发布/site/site.config.json',
];
// 根目录其它 Markdown（未来新增）也一并处理
for (const name of readdirSync(root)) {
  if (/\.md$/i.test(name) && !targets.includes(name)) targets.push(name);
}

let totalChanges = 0;
const changedFiles = [];
const missing = [];

for (const rel of targets) {
  const abs = resolve(root, rel);
  if (!existsSync(abs)) {
    if (['README.md', '05-集成与发布/site/site.config.json'].includes(rel)) missing.push(rel);
    continue;
  }
  let text = readFileSync(abs, 'utf8');
  const original = text;

  if (rel === '05-集成与发布/site/site.config.json') {
    const cfg = JSON.parse(text);
    if (cfg.repository !== slug) {
      cfg.repository = slug;
      text = JSON.stringify(cfg, null, 2) + '\n';
    }
  } else {
    // 顺序重要：只替换「占位 URL」，保留文档里对 OWNER 占位机制本身的文字说明（如本清单、交付说明）。
    // 例如 README 的 https://github.com/OWNER/tetris-roguelite、https://OWNER.github.io/tetris-roguelite/play/ 等。
    text = text.replace(/OWNER\.github\.io\/tetris-roguelite/g, `${owner}.github.io/${repo}`);
    text = text.replace(/OWNER\/tetris-roguelite/g, slug);
    text = text.replace(/github\.com\/OWNER(?![A-Za-z0-9_-])/g, `github.com/${owner}`);
    text = text.replace(/OWNER\.github\.io(?![A-Za-z0-9_-])/g, `${owner}.github.io`);
  }

  if (text !== original) {
    writeFileSync(abs, text, 'utf8');
    const count = Math.max(1, (original.match(/OWNER\.github\.io|OWNER\/tetris-roguelite|github\.com\/OWNER/g) ?? []).length);
    totalChanges += count;
    changedFiles.push(rel);
    console.log(`[set-repository] 已更新 ${rel}（替换 ${count} 处占位链接）`);
  }
}

// 校验：目标文件不再残留占位链接（纯文字说明中的 OWNER 字样保留，不计为残留）
const PLACEHOLDER_URL = /OWNER\.github\.io|OWNER\/tetris-roguelite|github\.com\/OWNER|https?:\/\/[^\s)`"']*OWNER/;
let leftovers = 0;
for (const rel of targets) {
  const abs = resolve(root, rel);
  if (!existsSync(abs)) continue;
  const text = readFileSync(abs, 'utf8');
  const lines = text.split('\n').filter((line) => PLACEHOLDER_URL.test(line));
  if (lines.length) {
    leftovers += lines.length;
    console.warn(`[set-repository] 仍有占位链接：${rel} × ${lines.length}`);
  }
}

if (missing.length) {
  console.warn(`[set-repository] 注意：以下目标文件尚未创建：${missing.join(', ')}`);
}
if (leftovers > 0) {
  console.error(`[set-repository] 失败：仍有 ${leftovers} 处 OWNER 占位链接未替换，请手动检查。`);
  process.exit(1);
}

console.log(`[set-repository] 仓库地址：https://github.com/${slug}`);
console.log(`[set-repository] Pages 预计：https://${owner.toLowerCase()}.github.io/${repo}/`);
if (changedFiles.length === 0) {
  console.log('[set-repository] 没有文件变化（可能已经替换过，或 site.config.json 已是目标值）。');
} else {
  console.log(`[set-repository] 共更新 ${changedFiles.length} 个文件、${totalChanges} 处占位。`);
  console.log('[set-repository] 提示：本地修改未提交。请 git add -A && git commit -m "chore: set repository to ' + slug + '" 后再推送；不要在此脚本中提交凭据。');
}
console.log('[set-repository] 说明：工作流使用 github.repository 动态注入仓库地址，无需修改。');
