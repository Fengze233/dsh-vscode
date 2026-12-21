// test/bridge/git-original.test.ts — diff 基线解析：读 git HEAD 版本
// 覆盖「已跟踪/未跟踪/非 git 目录/仓库外路径」四类分支；无 git 可执行文件的环境整组跳过。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeNestedGitRepo, readGitOriginal } from '../../src/bridge/git-original';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const git = (dir: string, args: string[]): string =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

/** 建一个临时仓库并返回目录；调用方负责 rmSync 清理 */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-git-original-'));
  git(dir, ['init', '-q']);
  return dir;
}

test('已提交文件返回 HEAD 文本（磁盘上的修改不影响基线）', { skip: !hasGit }, async () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), 'v1\n');
    git(dir, ['add', 'a.txt']);
    git(dir, ['commit', '-qm', 'v1']);
    // 磁盘上改掉：diff 基线仍应是 HEAD 的 v1
    writeFileSync(join(dir, 'a.txt'), 'v2\n');
    assert.equal(await readGitOriginal(join(dir, 'a.txt')), 'v1\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('未跟踪文件返回空串（按新增处理）', { skip: !hasGit }, async () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'untracked.txt'), 'hello\n');
    assert.equal(await readGitOriginal(join(dir, 'untracked.txt')), '', 'HEAD 里没有该文件时应视为新增');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('非 git 目录返回 null（调用方回退直接打开）', { skip: !hasGit }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-git-plain-'));
  try {
    writeFileSync(join(dir, 'x.txt'), 'x\n');
    assert.equal(await readGitOriginal(join(dir, 'x.txt')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('仓库外的绝对路径返回 null（不越界读别的仓库）', { skip: !hasGit }, async () => {
  const repo = makeRepo();
  const outside = mkdtempSync(join(tmpdir(), 'dsh-git-outside-'));
  try {
    writeFileSync(join(repo, 'a.txt'), 'v1\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-qm', 'v1']);
    mkdirSync(join(outside, 'nested'));
    writeFileSync(join(outside, 'nested', 'b.txt'), 'b\n');
    assert.equal(await readGitOriginal(join(outside, 'nested', 'b.txt')), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('describeNestedGitRepo：只认本身是工作区根的目录，返回 HEAD 短哈希与提交说明', { skip: !hasGit }, async () => {
  const outer = makeRepo();
  try {
    const inner = join(outer, 'nested');
    mkdirSync(inner);
    git(inner, ['init', '-q']);
    writeFileSync(join(inner, 'a.txt'), 'x\n');
    git(inner, ['add', 'a.txt']);
    git(inner, ['commit', '-qm', 'inner commit']);
    const head = git(inner, ['rev-parse', '--short', 'HEAD']).trim();
    assert.deepEqual(await describeNestedGitRepo(inner), { head, subject: 'inner commit' });
    // 外层仓库里的普通子目录不是工作区根 → null（避免误把外层仓库当嵌套仓库）
    const sub = join(outer, 'sub');
    mkdirSync(sub);
    assert.equal(await describeNestedGitRepo(sub), null);
    // 非 git 目录 → null
    const plain = mkdtempSync(join(tmpdir(), 'dsh-git-plain2-'));
    try {
      assert.equal(await describeNestedGitRepo(plain), null);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});
