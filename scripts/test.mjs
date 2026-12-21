// scripts/test.mjs — 跨平台跑测试的入口
// 为什么不用 `node --test "out/test/**/*.test.js"`：glob 由 shell 或 Node ≥22 的
// --test 自己展开，Node 20（VS Code 1.91 的宿主版本，也是 CI 主矩阵）会把它当字面路径，
// 报 "Could not find …**"。这里自己递归收集再显式传参，Linux/Windows 行为一致。
import { appendFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = 'out/test';

/** 递归收集目录下全部 .test.js（手写递归，避开 recursive readdir 的版本差异） */
function collect(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collect(full));
    else if (entry.name.endsWith('.test.js')) out.push(full);
  }
  return out.sort();
}

const files = collect(ROOT);
if (files.length === 0) {
  console.error(`未在 ${ROOT} 下找到测试文件，先跑 node scripts/build.mjs --test`);
  process.exit(1);
}
// CI 从测试运行器的 TAP 汇总读取实际执行数，只写入数字。
const summary = process.env.GITHUB_STEP_SUMMARY;
const result = spawnSync(process.execPath, ['--test', ...(summary ? ['--test-reporter=tap'] : []), ...files],
  { stdio: summary ? ['ignore', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
if (summary) {
  process.stdout.write(result.stdout ?? '');
  const stats = result.stdout?.match(/^# (?:tests|pass|fail|cancelled|skipped|todo) \d+$/gm) ?? [];
  appendFileSync(summary, '### Node ' + process.version + ' · ' + process.platform + '\n\n' +
    stats.map(line => '- ' + line.slice(2)).join('\n') + '\n');
}
if (result.error) throw result.error;
process.exit(result.status ?? 1);
