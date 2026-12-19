#!/usr/bin/env node
/**
 * v0.5 演算全量跑批器（DEC-114 重定口径）：把 simulate.ts 按采样序号切成 N 个分片并发执行，全部完成后合并出报告。
 * 用法（在 02-前端 或任意目录均可）：
 *   node 05-集成与发布/sim/run-full.mjs [--runs 10000] [--sens-runs 2000] [--ms 1800] [--shards 12]
 * 说明：结果与单进程完全一致（采样种子由「配置/关/样本序号」决定，与分片方式无关）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { cpus } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const frontEnd = resolve(here, '../../02-前端');
const simTs = resolve(here, 'simulate.ts');
const tsxCli = resolve(frontEnd, 'node_modules/tsx/dist/cli.mjs');
const shardDir = resolve(here, 'reports/.shards');

const passthrough = process.argv.slice(2);
function argNum(name, fallback) {
  const i = passthrough.indexOf(`--${name}`);
  return i >= 0 && passthrough[i + 1] ? Number(passthrough[i + 1]) : fallback;
}
const SHARDS = Math.max(1, argNum('shards', Math.min(12, Math.max(1, cpus().length - 6))));
if (!existsSync(tsxCli)) {
  console.error(`[sim] 找不到 tsx：${tsxCli}，请先在 02-前端 执行 npm install`);
  process.exit(1);
}
rmSync(shardDir, { recursive: true, force: true });
mkdirSync(shardDir, { recursive: true });

function run(args) {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(process.execPath, [tsxCli, simTs, ...args], { cwd: frontEnd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); process.stdout.write(d); });
    child.stderr.on('data', (d) => { out += d.toString(); process.stderr.write(d); });
    child.on('error', rejectP);
    child.on('exit', (code) => (code === 0 ? resolveP(out) : rejectP(new Error(`子进程退出码 ${code}\n${out.slice(-2000)}`))));
  });
}

const t0 = Date.now();
console.log(`[sim] 全量跑批启动：${SHARDS} 片并发 · 参数 ${passthrough.filter((a) => a !== '--quick').join(' ') || '（默认）'}`);
let done = 0;
await Promise.all(
  Array.from({ length: SHARDS }, (_, k) =>
    run([...passthrough, '--shard', `${k}/${SHARDS}`]).then(() => {
      done++;
      console.log(`[sim] 进度 ${done}/${SHARDS} 片完成（${((Date.now() - t0) / 1000).toFixed(0)}s）`);
    }),
  ),
);
const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`[sim] 全部分片完成，用时 ${elapsed}s，开始合并出报告…`);
// 默认保留分片（reports/.shards），便于调报告时直接 --merge 复算；确认后可加 --clean 清理
await run([...passthrough, '--merge', '--elapsed', elapsed]);
