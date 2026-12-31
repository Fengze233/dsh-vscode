// test/bridge/host.test.ts — 桥接消息处理与路径解析单测
// 覆盖：resolveBridgePath 的绝对/相对/危险协议分支；handleBridgeMessage 的外链白名单
// 转发、危险协议拒绝、文件跳转路径解析、打开失败与路径无法解析的用户提示。
// 生产侧接 vscode API，这里注入假实现验证纯逻辑（showWarning 一并注入以断言提示文案）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveBridgePath, handleBridgeMessage, saveImageToCwd, deleteImageFiles, cleanupAllImageCaches, cleanupStaleImageCaches, createImageRegistry } from '../../src/bridge/host';

import { join, resolve } from 'node:path';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { BridgeMessageDeps } from '../../src/bridge/host';

// 跨平台绝对路径：Windows 上 '/x' 不是绝对路径（isAbsolute 返回 false），
// 会被生产逻辑当作相对路径或拒绝；测试统一用 resolve 生成平台真绝对路径。
const abs = (p: string): string => resolve(p);
const PROJ = abs('/proj');
const WS = abs('/ws');
const VAULT = abs('/vault');
const ROOT = abs('/root');
const WS_ROOT = join(WS, 'root');
const IMG0 = join(WS, 'dsh-imgcache-a-0.png');
const IMG1 = join(WS, 'dsh-imgcache-a-1.jpg');

// 模拟旧测试中的虚拟文件树，仍走与真实磁盘完全相同的授权检查。
function fakeDisk(missing = false, directory = false) {
  const workspaceRoots = [WS, PROJ, VAULT];
  return {
    workspaceRoots,
    localFs: {
      async realpath(path: string) {
        if (missing && [join(VAULT, 'Fig1.png'), join(VAULT, 'figures', 'Fig1.png')].includes(path)) {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        }
        return path;
      },
      async stat(path: string) {
        const dir = directory || workspaceRoots.includes(path);
        return { isDirectory: () => dir, isFile: () => !dir };
      },
    },
  };
}

test('精确请求和旧绝对路径缺失都不能触发按名查找', async () => {
  let searches = 0;
  const warnings: string[] = [];
  const replies: any[] = [];
  const deps: BridgeMessageDeps = {
    workspaceRoot: process.cwd(),
    workspaceRoots: [process.cwd()],
    openExternal: async () => false,
    openTextDocument: async () => assert.fail('不应打开'),
    findFilesByName: async () => { searches++; return ['same.ts']; },
    showWarning: message => warnings.push(message),
    reply: async message => { replies.push(message); },
  };
  const path = join('missing-folder', 'same.ts');
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: resolve(path) }, deps);
  await handleBridgeMessage({ type: 'bridgeOpenFile', version: 2, generation: 'g',
    requestId: '1', kind: 'file', path }, deps);
  assert.equal(searches, 0);
  assert.equal(warnings.length, 2);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].ok, false);
  assert.match(replies[0].error, /ENOENT/);
});

test('仅允许 VS Code 与 DSH 已登记根内的普通文件，拒绝伪造 cwd、越界和链接逃逸', async t => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-exact-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const work = join(base, 'QuantWork');
  const agents = join(base, 'agents');
  const outside = join(base, 'agents-other');
  for (const root of [work, agents, outside]) {
    await mkdir(root);
    await writeFile(join(root, 'file.ts'), 'test');
  }
  await symlink(outside, join(agents, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const opened: unknown[] = [];
  const directories: string[] = [];
  const replies: any[] = [];
  const deps: BridgeMessageDeps = {
    workspaceRoot: work,
    workspaceRoots: [work],
    registeredRoots: async () => [agents],
    openExternal: async () => false,
    openTextDocument: async (p, req) => { opened.push([p, req?.line]); },
    openDirectory: async p => { directories.push(p); },
    showWarning: () => {},
    reply: async m => { replies.push(m); },
  };
  const request = { type: 'bridgeOpenFile', version: 2, generation: 'g', kind: 'file',
    requestId: 'id', cwd: agents, path: 'file.ts', line: 2 } as const;
  await handleBridgeMessage(request, deps);
  await handleBridgeMessage({ ...request, path: join(work, 'file.ts') }, deps);
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: join(agents, 'file.ts') }, deps);
  assert.deepEqual(opened, [[await realpath(join(agents, 'file.ts')), 2],
    [await realpath(join(work, 'file.ts')), 2], [await realpath(join(agents, 'file.ts')), undefined]]);
  assert.deepEqual(replies.map(r => r.ok), [true, true]);
  for (const extra of [{ cwd: outside }, { path: agents }, { path: join(outside, 'file.ts') },
    { path: 'escape/file.ts' }, { path: '../agents/file.ts' }, { path: 'file:///a' }, { path: 'http://x' },
    { path: '\\\\server\\share' }, { path: '//server/share' }, { path: '\\\\?\\C:\\x' },
    { path: '\\\\.\\C:\\x' }, { path: 'file.ts:stream' }, { path: 'file.ts\0' },
    { endLine: 1 }, { column: 0 }, { endLine: 3, column: 1 }]) {
    const count = replies.length;
    await handleBridgeMessage({ ...request, ...extra }, deps);
    assert.equal(replies.length, count + 1);
    assert.equal(replies[count].ok, false, JSON.stringify(extra));
    assert.ok(replies[count].error);
  }
  assert.equal(opened.length, 3);

  for (const position of [{ line: 1 }, { line: 2, column: 3 }, { line: 2, endLine: 4 }]) {
    const count = replies.length;
    await handleBridgeMessage({ ...request, path: work, ...position }, deps);
    assert.equal(replies.length, count + 1);
    assert.equal(replies[count].ok, false);
    assert.match(replies[count].error, /目录不支持行列定位/);
  }
  assert.deepEqual(directories, []);
  assert.equal(opened.length, 3);
  deps.findFilesByName = async () => { assert.fail('精确目录不得按名查找'); };
  for (const path of [work, agents, outside, join(agents, 'escape'), 'missing']) {
    await handleBridgeMessage({ ...request, line: undefined, path }, deps);
  }
  assert.deepEqual(directories, [await realpath(work), await realpath(agents)]);
  assert.deepEqual(replies.slice(-5).map(r => r.ok), [true, true, false, false, false]);
});

test('旧入口先验证 cwd，唯一命中和 diff 均不得通过目录联接越界', async t => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-legacy-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'trusted');
  const other = join(base, 'private');
  await mkdir(root);
  await mkdir(other);
  await writeFile(join(other, 'secret.ts'), 'private');
  await symlink(other, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const escaped = join(root, 'link', 'secret.ts');
  const log: string[] = [];
  const warnings: string[] = [];
  const deps: BridgeMessageDeps = {
    workspaceRoot: root, workspaceRoots: [root],
    openExternal: async () => false,
    showWarning: message => warnings.push(message),
    openTextDocument: async () => { log.push('open'); },
    readFileText: async () => { log.push('read'); return null; },
    readGitOriginal: async () => { log.push('git'); return null; },
    openDiff: async () => { log.push('diff'); },
    findFilesByName: async () => { log.push('search'); return [{ fsPath: escaped }]; },
  };
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'secret.ts', cwd: other }, {
    ...deps, localFs: {
      realpath: async p => { log.push('realpath'); return p; },
      stat: async () => { log.push('stat'); return { isFile: () => false, isDirectory: () => true }; },
    },
  });
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'secret.ts' }, {
    ...deps, workspaceRoots: [], workspaceRoot: other,
  });
  assert.deepEqual(log, []);
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'secret.ts' }, deps);
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: escaped }, deps);
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: escaped }, { ...deps, openDiff: undefined });
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: escaped,
    snapshot: { sessionId: 's', seq: 1, index: 0 } }, {
    ...deps, findTurnSnapshot: async () => ({ path: escaped, before: 'x', after: 'x' }),
  });
  assert.deepEqual(log, ['search']);
  assert.equal(warnings.length, 6);
  assert.ok(warnings.slice(2).every(message => message.includes('越出工作区')));
});

const deletion = {
  kind: 'text' as const, before: true, after: false, coarse: false,
  hunks: [{ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0, lines: ['-one', '-two'] }],
};

function deletionDeps(root: string, calls: string[]): BridgeMessageDeps {
  return {
    workspaceRoots: [root], workspaceRoot: root,
    openExternal: async () => false,
    showWarning: () => { calls.push('warning'); },
    openTextDocument: async () => { calls.push('open'); },
    readFileText: async () => { calls.push('read'); return null; },
    readGitOriginal: async () => { calls.push('git'); return null; },
  };
}

test('已删除文件预采集从 hunk 保存全文快照，拒绝越界父目录和不完整 hunk', async t => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-deletion-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  await mkdir(root);
  await symlink(base, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const calls: string[] = [];
  const saved: unknown[] = [];
  const untrusted = { ...deletion, hunks: [{ ...deletion.hunks[0],
    get lines() { calls.push('未授权就读取 hunk'); return ['-one', '-two']; },
  }] };
  await handleBridgeMessage({ type: 'bridgeSnapshotTurn', sessionId: 's', seq: 2, files: [
    { index: 0, path: 'gone/a.ts', diff: deletion },
    { index: 1, path: 'escape/gone/b.ts', diff: untrusted },
    { index: 2, path: '../outside.ts', diff: deletion },
    { index: 3, path: 'bad.ts', diff: { ...deletion, hunks: [] } },
    { index: 4, path: 'short.ts', diff: { ...deletion, hunks: [{ ...deletion.hunks[0], lines: ['-one'] }] } },
  ] }, {
    ...deletionDeps(root, calls),
    saveTurnSnapshot: async turn => { saved.push(...turn.files); },
  });
  assert.deepEqual(saved, [{ index: 0, path: 'gone/a.ts', absolutePath: join(root, 'gone', 'a.ts'),
    before: 'one\ntwo', after: '' }]);
  assert.deepEqual(calls, []);
});

test('已删除文件首次点击无持久快照时展示空右侧，不读文件或回退直开', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-deletion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const opened: unknown[] = [];
  const deps: BridgeMessageDeps = {
    ...deletionDeps(root, calls),
    findTurnSnapshot: async () => { calls.push('lookup'); return null; },
    openDiff: async args => { opened.push(args); },
  };
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: 'a.ts', diff: deletion,
    snapshot: { sessionId: 's', seq: 2, index: 0 } }, deps);
  assert.deepEqual(calls, ['lookup']);
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: 'bad.ts', diff: { ...deletion, after: true } }, deps);
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: root, diff: deletion }, deps);
  assert.deepEqual(calls, ['lookup', 'warning', 'warning']);
  assert.deepEqual(opened, [{ name: 'a.ts', path: join(root, 'a.ts'), before: 'one\ntwo', after: '' }]);
});

test('resolveBridgePath 处理绝对/相对/危险协议', () => {
  // 绝对路径直接采用（忽略 cwd 与工作区根）
  assert.deepEqual(resolveBridgePath(abs('/a/b.ts'), undefined, '/proj'), { kind: 'abs', path: abs('/a/b.ts') });
  // 相对路径优先按会话 cwd 解析（工作区根不同也不影响）
  assert.deepEqual(resolveBridgePath('src/main.ts', '/proj', '/other'), { kind: 'abs', path: resolve(PROJ, 'src/main.ts') });
  // 会话 cwd 缺失时回退工作区根
  assert.deepEqual(resolveBridgePath('src/main.ts', undefined, '/proj'), { kind: 'abs', path: resolve(PROJ, 'src/main.ts') });
  // 无任何基准的相对路径：无法解析
  assert.deepEqual(resolveBridgePath('..\\evil.ts', undefined, undefined), { kind: 'invalid' });
  // 协议串（URL）：一律拒绝
  assert.deepEqual(resolveBridgePath('https://x.com/a', undefined, '/proj'), { kind: 'invalid' });
});

test('handleBridgeMessage 转发 openExternal 到外部浏览器', async () => {
  // 记录被转发的 URL，验证 http/https 外链原样透传
  const calls: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenExternal', url: 'https://a.b' }, {
    openExternal: async (u) => { calls.push(u); return true; },
    openTextDocument: async () => {},
    showWarning: () => {},
  });
  assert.deepEqual(calls, ['https://a.b']);
});

test('handleBridgeMessage 转发 mailto 外链（交给系统邮件客户端，issue：点邮箱面板空白）', async () => {
  const calls: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenExternal', url: 'mailto:312780179@qq.com' }, {
    openExternal: async (u) => { calls.push(u); return true; },
    openTextDocument: async () => {},
    showWarning: () => {},
  });
  assert.deepEqual(calls, ['mailto:312780179@qq.com']);
});

test('handleBridgeMessage 拒绝危险协议的 openExternal', async () => {
  // javascript: 协议不允许走 openExternal（纵深防御，即使桥接侧已过滤）
  let called = false;
  await handleBridgeMessage({ type: 'bridgeOpenExternal', url: 'javascript:alert(1)' }, {
    openExternal: async () => { called = true; return true; },
    openTextDocument: async () => {},
    showWarning: () => {},
  });
  assert.equal(called, false);
});

test('handleBridgeMessage openExternal 抛错时提示用户', async () => {
  // 假 openExternal 抛错 → 应调用 showWarning（文案含 URL 与错误摘要），且不抛未处理异常
  const warnings: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenExternal', url: 'https://a.b/c' }, {
    openExternal: async () => { throw new Error('no default browser'); },
    openTextDocument: async () => {},
    showWarning: (m) => { warnings.push(m); },
  });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('https://a.b/c'), `提示应含链接，实际：${warnings[0]}`);
  assert.ok(warnings[0].includes('no default browser'), `提示应含错误摘要，实际：${warnings[0]}`);
});

test('handleBridgeMessage openFile 调用打开文档', async () => {
  // 相对路径 + cwd → 解析为绝对路径后交给 openTextDocument
  const opened: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'src/main.ts', cwd: PROJ }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async (p) => { opened.push(p); },
    showWarning: () => {},
    workspaceRoot: PROJ,
  });
  assert.deepEqual(opened, [join(PROJ, 'src', 'main.ts')]);
});

test('handleBridgeMessage bridgeOpenDiff：git HEAD 基线 + 当前文本 → 打开 VS Code diff', async () => {
  // 「本轮改动」卡片：readGitOriginal 给基线，readFileText 给改后侧，交给 openDiff（扩展侧 vscode.diff）
  const opened: unknown[] = [];
  let warned = 0;
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: join(WS, 'src', 'a.ts') }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async (p) => { opened.push(p); },
    showWarning: () => { warned += 1; },
    readFileText: async () => 'after\n',
    readGitOriginal: async () => 'before\n',
    openDiff: async (args) => { opened.push(args); },
  });
  assert.equal(warned, 0);
  assert.deepEqual(opened, [{ path: join(WS, 'src', 'a.ts'), before: 'before\n', name: 'a.ts' }]);
});

test('handleBridgeMessage bridgeOpenDiff：非 git 工作区（readGitOriginal 为 null）回退打开文件', async () => {
  // 不在 git 工作区 / 读不到文本：必须继续走「直接打开文件」，不能让点击变哑
  const opened: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: join(WS, 'a.ts') }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async (p) => { opened.push(p); },
    showWarning: () => {},
    readFileText: async () => 'x',
    readGitOriginal: async () => null,
    openDiff: async () => { throw new Error('should not open diff'); },
  });
  assert.deepEqual(opened, [join(WS, 'a.ts')]);
});

test('handleBridgeMessage bridgeOpenDiff：相对路径无基准时给出可执行提示', async () => {
  // 与 bridgeOpenFile 同口径：说明缺哪个基准、怎么解决，而不是静默无反应
  const warnings: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: 'src/a.ts' }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: (m) => { warnings.push(m); },
  });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('src/a.ts'), `提示应含路径，实际：${warnings[0]}`);
  assert.ok(warnings[0].includes('未打开文件夹'), `提示应说明缺哪个基准，实际：${warnings[0]}`);
});

test('handleBridgeMessage bridgeOpenDiff：diff 打开抛错时提示，不冒未处理异常', async () => {
  const warnings: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: join(WS, 'a.ts') }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: (m) => { warnings.push(m); },
    readFileText: async () => 'x',
    readGitOriginal: async () => 'y',
    openDiff: async () => { throw new Error('vscode.diff failed'); },
  });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('vscode.diff failed'), `提示应含错误摘要，实际：${warnings[0]}`);
});

test('handleBridgeMessage bridgeOpenDiff：git HEAD 基线 + 当前文本 → 打开 VS Code diff', async () => {
  // 「本轮改动」卡片：readGitOriginal 给基线，readFileText 给改后侧，交给 openDiff（扩展侧 vscode.diff）
  const opened: unknown[] = [];
  let warned = 0;
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: '/ws/src/a.ts' }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async (p) => { opened.push(p); },
    showWarning: () => { warned += 1; },
    readFileText: async () => 'after\n',
    readGitOriginal: async () => 'before\n',
    openDiff: async (args) => { opened.push(args); },
  });
  assert.equal(warned, 0);
  assert.deepEqual(opened, [{ path: '/ws/src/a.ts', before: 'before\n', name: 'a.ts' }]);
});

test('handleBridgeMessage bridgeOpenDiff：非 git 工作区（readGitOriginal 为 null）回退打开文件', async () => {
  // 不在 git 工作区 / 读不到文本：必须继续走「直接打开文件」，不能让点击变哑
  const opened: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: '/ws/a.ts' }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async (p) => { opened.push(p); },
    showWarning: () => {},
    readFileText: async () => 'x',
    readGitOriginal: async () => null,
    openDiff: async () => { throw new Error('should not open diff'); },
  });
  assert.deepEqual(opened, ['/ws/a.ts']);
});

test('handleBridgeMessage bridgeOpenDiff：带 DSH turn 快照时按 hunk 还原两侧文本（不依赖 git）', async () => {
  const opened: unknown[] = [];
  await handleBridgeMessage({
    type: 'bridgeOpenDiff', path: '/ws/a.ts',
    diff: {
      kind: 'text', before: true, after: true, coarse: false,
      hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
    },
  }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async () => { throw new Error('should not open file'); },
    showWarning: () => {},
    readFileText: async () => 'a\nc\n',
    readGitOriginal: async () => { throw new Error('git should not be used'); },
    openDiff: async (args) => { opened.push(args); },
  });
  assert.deepEqual(opened, [{ path: '/ws/a.ts', before: 'a\nb\n', after: 'a\nc\n', name: 'a.ts' }]);
});

test('handleBridgeMessage bridgeOpenDiff：本轮新增文件 → 改前为空、改后为当前内容', async () => {
  const opened: unknown[] = [];
  await handleBridgeMessage({
    type: 'bridgeOpenDiff', path: '/ws/new.ts',
    diff: {
      kind: 'text', before: false, after: true, coarse: false,
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+x'] }],
    },
  }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    readFileText: async () => 'x\n',
    openDiff: async (args) => { opened.push(args); },
  });
  assert.deepEqual(opened, [{ path: '/ws/new.ts', before: '', after: 'x\n', name: 'new.ts' }]);
});

test('handleBridgeMessage bridgeOpenDiff：快照 hunk 与磁盘对不上时退回 git 基线', async () => {
  const opened: unknown[] = [];
  await handleBridgeMessage({
    type: 'bridgeOpenDiff', path: '/ws/a.ts',
    diff: {
      kind: 'text', before: true, after: true, coarse: false,
      hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
    },
  }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    readFileText: async () => 'a\nzzz\n',
    readGitOriginal: async () => 'g\n',
    openDiff: async (args) => { opened.push(args); },
  });
  // 退回 git：before = HEAD，after 缺省（由真实文件提供）
  assert.deepEqual(opened, [{ path: '/ws/a.ts', before: 'g\n', name: 'a.ts' }]);
});

test('handleBridgeMessage bridgeOpenDiff：相对 git HEAD 无改动时不打开空 diff，改为打开文件并提示', async () => {
  // 改动已提交时 git HEAD 与磁盘一致：空 diff 没有信息量，用户会以为「没效果」
  const opened: unknown[] = [];
  const warnings: string[] = [];
  let diffCalled = false;
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: '/ws/a.ts' }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async (p) => { opened.push(p); },
    showWarning: (m) => { warnings.push(m); },
    readFileText: async () => 'same\n',
    readGitOriginal: async () => 'same\n',
    openDiff: async () => { diffCalled = true; },
  });
  assert.equal(diffCalled, false, '无改动时不应打开空 diff');
  assert.deepEqual(opened, ['/ws/a.ts']);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('没有改动'), `提示应说明无改动，实际：${warnings[0]}`);
});

test('handleBridgeMessage bridgeOpenDiff：相对路径无基准时给出可执行提示', async () => {
  // 与 bridgeOpenFile 同口径：说明缺哪个基准、怎么解决，而不是静默无反应
  const warnings: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: 'src/a.ts' }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: (m) => { warnings.push(m); },
  });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('src/a.ts'), `提示应含路径，实际：${warnings[0]}`);
  assert.ok(warnings[0].includes('未打开文件夹'), `提示应说明缺哪个基准，实际：${warnings[0]}`);
});

test('handleBridgeMessage bridgeOpenDiff：diff 打开抛错时提示，不冒未处理异常', async () => {
  const warnings: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: '/ws/a.ts' }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: (m) => { warnings.push(m); },
    readFileText: async () => 'x',
    readGitOriginal: async () => 'y',
    openDiff: async () => { throw new Error('vscode.diff failed'); },
  });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('vscode.diff failed'), `提示应含错误摘要，实际：${warnings[0]}`);
});

test('handleBridgeMessage bridgeCacheSummaryPut：把 summary 写进宿主清单缓存', async () => {
  // 「本轮改动」清单：页面成功拿到 summary 后交给扩展持久化（重启后回放）
  const saved: Array<[string, unknown]> = [];
  await handleBridgeMessage({ type: 'bridgeCacheSummaryPut', key: 's1:7', payload: { turn: 1 } }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    saveCachedSummary: async (k, p) => { saved.push([k, p]); },
  });
  assert.deepEqual(saved, [['s1:7', { turn: 1 }]]);
});

test('handleBridgeMessage bridgeCacheSummaryGet：有缓存回执 payload，无缓存只回执', async () => {
  const replies: unknown[] = [];
  const deps = {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    reply: async (m: unknown) => { replies.push(m); },
    loadCachedSummary: async (k: string) => (k === 's1:7' ? { turn: 1, files: [] } : undefined),
  };
  await handleBridgeMessage({ type: 'bridgeCacheSummaryGet', key: 's1:7', requestId: 'r1' }, deps);
  await handleBridgeMessage({ type: 'bridgeCacheSummaryGet', key: 's1:9', requestId: 'r2' }, deps);
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[0], { type: 'bridgeCacheSummaryAck', requestId: 'r1', payload: { turn: 1, files: [] } });
  assert.deepEqual(replies[1], { type: 'bridgeCacheSummaryAck', requestId: 'r2' });
});

test('handleBridgeMessage bridgeCacheSummaryGet：未注入缓存依赖也立即回执（bridge 不必等 3s 超时）', async () => {
  const replies: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeCacheSummaryGet', key: 's1:7', requestId: 'r1' }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    reply: async (m: unknown) => { replies.push(m); },
  });
  assert.deepEqual(replies, [{ type: 'bridgeCacheSummaryAck', requestId: 'r1' }]);
});

test('handleBridgeMessage openFile 打开失败时提示用户', async () => {
  // 假 openTextDocument 抛错 → 应调用 showWarning，文案含解析后的路径与错误摘要，且不抛未处理异常
  const warnings: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'missing.ts', cwd: PROJ }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async () => { throw new Error('ENOENT: no such file'); },
    showWarning: (m) => { warnings.push(m); },
    workspaceRoot: PROJ,
  });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(join(PROJ, 'missing.ts')), `提示应含路径，实际：${warnings[0]}`);
  assert.ok(warnings[0].includes('ENOENT'), `提示应含错误摘要，实际：${warnings[0]}`);
});

test('handleBridgeMessage openFile 路径无法解析时提示用户', async () => {
  // 危险协议（无基准可解析）→ invalid 分支应调用 showWarning（替代原 vscode 硬编码告警）
  const warnings: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'https://x.com/a' }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: (m) => { warnings.push(m); },
    workspaceRoot: PROJ,
  });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('https://x.com/a'), `提示应含原始路径，实际：${warnings[0]}`);
});

// 真机反馈（0.4.3-test4）：点纯文件名 a.png 时只看到「无法解析路径：a.png」，无法判断缺什么。
// 现在提示必须写明「缺哪个基准 + 桥接侧的诊断原因 + 出路」。
test('handleBridgeMessage openFile 无法解析时提示缺哪个基准（含桥接诊断原因）', async () => {
  const warnings: string[] = [];
  await handleBridgeMessage(
    { type: 'bridgeOpenFile', path: 'a.png', missReason: 'no-ctx' },
    {
      openExternal: async () => true,
      openTextDocument: async () => {},
      showWarning: (m) => { warnings.push(m); },
      // workspaceRoot 未提供：模拟 VS Code 没打开文件夹（真机日志里就是「工作区: (无)」）
    },
  );
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('a.png'), `应含原始路径：${warnings[0]}`);
  assert.ok(warnings[0].includes('未打开文件夹'), `应说明工作区根缺失：${warnings[0]}`);
  assert.ok(warnings[0].includes('no-ctx'), `应带桥接侧诊断原因：${warnings[0]}`);
  assert.ok(warnings[0].includes('绝对路径'), `应给出路：${warnings[0]}`);
});
// —— issue #43：页面只给得出文件名时，按名在工作区里唯一定位 ——
test('handleBridgeMessage openFile：目标存在时照旧打开，不触发按名查找', async () => {
  // 关键回归：绝不能让「搜索」抢在「存在性判断」前面，否则 cwd 里的真文件会被同名文件顶掉
  const opened: unknown[] = [];
  let searched = 0;
  await handleBridgeMessage(
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: VAULT },
    {
      ...fakeDisk(),
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: () => {},
      workspaceRoot: VAULT,
      findFilesByName: async () => { searched += 1; return []; },
    },
  );
  assert.deepEqual(opened, [join(VAULT, 'Fig1.png')]);
  assert.equal(searched, 0);
});

test('handleBridgeMessage openFile：目标不存在时按基名唯一匹配后打开（图片链接场景）', async () => {
  // DSH 对图片链接不写 title，桥接退回按钮文案 → 只剩文件名 → 拼出的路径不存在
  const opened: unknown[] = [];
  const warnings: string[] = [];
  const asked: string[] = [];
  const hit = { fsPath: '/vault/ws/figs/Fig1.png', toString: () => 'vscode-remote://x/vault/ws/figs/Fig1.png' };
  await handleBridgeMessage(
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: VAULT },
    {
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: (m) => { warnings.push(m); },
      workspaceRoot: VAULT,
      ...fakeDisk(true),
      findFilesByName: async (n) => { asked.push(n); return [hit]; },
    },
  );
  assert.deepEqual(asked, ['Fig1.png']);
  // 打开的是句柄本身（保留 scheme），不是 fsPath 字符串
  assert.deepEqual(opened, [hit]);
  assert.deepEqual(warnings, []);
});

test('handleBridgeMessage openFile：带目录的错路径也按基名兜底', async () => {
  const opened: unknown[] = [];
  await handleBridgeMessage(
    { type: 'bridgeOpenFile', path: 'figures/Fig1.png', cwd: VAULT },
    {
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: () => {},
      workspaceRoot: VAULT,
      ...fakeDisk(true),
      findFilesByName: async (n) => {
        assert.equal(n, 'Fig1.png', '应只拿基名去搜');
        return [{ fsPath: '/vault/ws/figs/Fig1.png', toString: () => 'x' }];
      },
    },
  );
  assert.equal(opened.length, 1);
});

test('handleBridgeMessage openFile：同名多个时不猜，给出候选提示', async () => {
  const opened: unknown[] = [];
  const warnings: string[] = [];
  await handleBridgeMessage(
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: VAULT },
    {
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: (m) => { warnings.push(m); },
      workspaceRoot: VAULT,
      ...fakeDisk(true),
      findFilesByName: async () => [
        { fsPath: '/vault/a/Fig1.png', toString: () => 'x' },
        { fsPath: '/vault/b/Fig1.png', toString: () => 'x' },
      ],
    },
  );
  assert.deepEqual(opened, []);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('2 个'), `应报数量：${warnings[0]}`);
  assert.ok(warnings[0].includes('/vault/a/Fig1.png'), `应给候选：${warnings[0]}`);
});

test('handleBridgeMessage openFile：零命中时明确提示，不去开不存在的路径', async () => {
  const opened: unknown[] = [];
  const warnings: string[] = [];
  await handleBridgeMessage(
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: VAULT },
    {
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: (m) => { warnings.push(m); },
      workspaceRoot: VAULT,
      ...fakeDisk(true),
      findFilesByName: async () => [],
    },
  );
  assert.deepEqual(opened, []);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('找不到文件'), `应给明确提示：${warnings[0]}`);
  assert.ok(warnings[0].includes('Fig1.png'), `应回显路径：${warnings[0]}`);
});

test('handleBridgeMessage openFile：按名查找抛错时提示，不冒未处理异常', async () => {
  const warnings: string[] = [];
  await handleBridgeMessage(
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: VAULT },
    {
      openExternal: async () => true,
      openTextDocument: async () => {},
      showWarning: (m) => { warnings.push(m); },
      workspaceRoot: VAULT,
      ...fakeDisk(true),
      findFilesByName: async () => { throw new Error('search exploded'); },
    },
  );
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('search exploded'), `应含错误摘要：${warnings[0]}`);
});

test('handleBridgeMessage openFile：deps 未提供 findFilesByName 时保持原行为', async () => {
  // 老调用方（未注入新依赖）不受影响
  const opened: unknown[] = [];
  await handleBridgeMessage(
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: VAULT },
    {
      ...fakeDisk(),
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: () => {},
      workspaceRoot: VAULT,
    },
  );
  assert.deepEqual(opened, [join(VAULT, 'Fig1.png')]);
});

// —— v0.3.0 图片缓存落盘/删除（路径安全） ——
test('saveImageToCwd：合法写入并登记，返回绝对路径', async () => {
  const written: string[] = [];
  const reg = createImageRegistry();
  const ok = await saveImageToCwd(
    { writeFile: async (p: string, _b: string) => { written.push(p); }, rmFile: async () => {} },
    { cwd: WS, name: 'dsh-imgcache-a-0.png', dataB64: 'AAAA' },
    reg,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.path, IMG0);
  assert.equal(written.length, 1);
  assert.ok(reg.has(IMG0), '落盘后登记进注册表');
});

test('saveImageToCwd：无 cwd/相对 cwd/穿越文件名/非法扩展名/空数据一律拒绝且不写入', async () => {
  const written: string[] = [];
  const deps = { writeFile: async (p: string) => { written.push(p); }, rmFile: async () => {} };
  assert.equal((await saveImageToCwd(deps, { cwd: undefined, name: 'dsh-imgcache-a-0.png', dataB64: 'x' })).ok, false);
  assert.equal((await saveImageToCwd(deps, { cwd: 'rel/ws', name: 'dsh-imgcache-a-0.png', dataB64: 'x' })).ok, false);
  assert.equal((await saveImageToCwd(deps, { cwd: WS, name: '../dsh-imgcache-a-0.png', dataB64: 'x' })).ok, false);
  assert.equal((await saveImageToCwd(deps, { cwd: WS, name: 'dsh-imgcache-a-0.exe', dataB64: 'x' })).ok, false);
  assert.equal((await saveImageToCwd(deps, { cwd: WS, name: 'dsh-imgcache-a-0.png', dataB64: '' })).ok, false);
  assert.equal(written.length, 0, '任何拒绝都不落盘');
});

test('cleanupAllImageCaches：全量删除注册表内所有缓存路径并清空', async () => {
  const reg = createImageRegistry();
  reg.add(IMG0);
  reg.add(IMG1);
  const deleted: string[] = [];
  const deps = { writeFile: async () => {}, rmFile: async (p: string) => { deleted.push(p); } };
  await cleanupAllImageCaches(deps, reg);
  assert.deepEqual(deleted.sort(), [IMG0, IMG1]);
  assert.equal(reg.all().length, 0, '清理后注册表应清空');
});

test('cleanupStaleImageCaches：按目录扫描只删 dsh-imgcache-* 白名单孤儿，不依赖注册表', async () => {
  const removed: string[] = [];
  // 目录里既有我们的临时图，也有用户自己的文件；只删 dsh-imgcache-* 白名单
  const n = await cleanupStaleImageCaches(
    async () => ['dsh-imgcache-1710000000-0.png', 'dsh-imgcache-1710000000-1.jpg', 'README.md', 'photo.png', 'dsh-imgcache-1710000000-2.exe'],
    async (p: string) => { removed.push(p); },
    [WS_ROOT, 'not-absolute', ''],
  );
  assert.equal(n, 2);
  assert.deepEqual(removed.sort(), [join(WS_ROOT, 'dsh-imgcache-1710000000-0.png'), join(WS_ROOT, 'dsh-imgcache-1710000000-1.jpg')]);
  // 目录不可读（readDir 抛错）→ 跳过，不影响删除计数
  const n2 = await cleanupStaleImageCaches(async () => { throw new Error('ENOENT'); }, async () => {}, [abs('/missing')]);
  assert.equal(n2, 0);
});

test('deleteImageFiles：只删除注册表中的缓存文件，任意路径被忽略', async () => {
  const reg = createImageRegistry();
  reg.add(IMG0);
  const deleted: string[] = [];
  const deps = { writeFile: async () => {}, rmFile: async (p: string) => { deleted.push(p); } };
  await deleteImageFiles(deps, { paths: [IMG0, join(WS, 'user.txt'), abs('/etc/passwd')] }, reg);
  assert.deepEqual(deleted, [IMG0], '只删注册过的缓存文件');
  assert.ok(!reg.has(IMG0), '删除后移出注册表');
});

test('handleBridgeMessage bridgeSaveImage：无 sessionCwd 时回退到 workspaceRoot', async () => {
  const acks: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeSaveImage', requestId: 's9', name: 'dsh-imgcache-a-0.png', dataB64: 'AAAA' }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    workspaceRoot: ROOT,
    writeFile: async () => {},
    rmFile: async () => {},
    reply: async (m: unknown) => { acks.push(m); },
  });
  assert.equal(acks.length, 1);
  assert.equal((acks[0] as { type: string; ok: boolean; path: string }).path, join(ROOT, 'dsh-imgcache-a-0.png'));
});

test('handleBridgeMessage 处理 bridgeSaveImage：回执 saveImageAck（ok+path）', async () => {
  const acks: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeSaveImage', requestId: 's1', name: 'dsh-imgcache-a-0.png', dataB64: 'AAAA', sessionCwd: WS }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    writeFile: async () => {},
    rmFile: async () => {},
    reply: async (m: unknown) => { acks.push(m); },
  });
  assert.equal(acks.length, 1);
  const a = acks[0] as { type: string; ok: boolean; path: string };
  assert.equal(a.type, 'bridgeSaveImageAck');
  assert.equal(a.ok, true);
  assert.equal(a.path, IMG0);
});

test('handleBridgeMessage 处理 bridgeDeleteImages：回执 deleteImagesAck', async () => {
  const acks: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeDeleteImages', requestId: 'd1', paths: [] }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    writeFile: async () => {},
    rmFile: async () => {},
    reply: async (m: unknown) => { acks.push(m); },
  });
  assert.equal(acks.length, 1);
  assert.equal((acks[0] as { type: string }).type, 'bridgeDeleteImagesAck');
  assert.equal((acks[0] as { ok: boolean }).ok, true);
});

test('handleBridgeMessage bridgeSnapshotTurn：用当前磁盘 + hunk 还原两侧全文并交给快照存储', async () => {
  const saved: unknown[] = [];
  await handleBridgeMessage({
    type: 'bridgeSnapshotTurn',
    sessionId: 's1', seq: 7, turn: 2, cwd: WS,
    files: [{
      index: 0, path: 'a.ts', display: 'a.ts',
      diff: {
        kind: 'text', before: true, after: true, coarse: false,
        hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
      },
    }],
  }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    readFileText: async () => 'a\nc\n',
    saveTurnSnapshot: async (turn) => { saved.push(turn); },
  });
  assert.deepEqual(saved, [{
    sessionId: 's1', seq: 7, turn: 2, cwd: WS,
    files: [{
      index: 0, path: 'a.ts', display: 'a.ts', absolutePath: join(WS, 'a.ts'),
      before: 'a\nb\n', after: 'a\nc\n',
    }],
  }]);
});

test('handleBridgeMessage bridgeSnapshotTurn：hunk 与磁盘对不上 / 没有净改动 / 读不到当前文件的文件跳过', async () => {
  const saved: unknown[] = [];
  const diffReplace = {
    kind: 'text' as const, before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
  };
  await handleBridgeMessage({
    type: 'bridgeSnapshotTurn',
    sessionId: 's1', seq: 7, cwd: WS,
    files: [
      // 磁盘对不上 → 跳过
      { index: 0, path: 'mismatch.ts', diff: diffReplace },
      // hunk 无变化（before === after）→ 不收藏
      {
        index: 1, path: 'same.ts',
        diff: {
          kind: 'text', before: true, after: true, coarse: false,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [' a'] }],
        },
      },
      // 修改类 hunk 但当前文件已不存在 → 无法还原改前
      { index: 2, path: 'missing.ts', diff: diffReplace },
    ],
  }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    readFileText: async (p) => {
      if (p.endsWith('mismatch.ts')) return 'a\nzzz\n';
      if (p.endsWith('same.ts')) return 'a\n';
      return null;
    },
    saveTurnSnapshot: async (turn) => { saved.push(turn); },
  });
  assert.equal(saved.length, 0);
});

test('handleBridgeMessage bridgeOpenDiff：命中持久化快照时直接用「当时」全文，不读当前磁盘也不走 git', async () => {
  const opened: unknown[] = [];
  let readCalls = 0;
  await handleBridgeMessage({
    type: 'bridgeOpenDiff', path: 'a.ts', cwd: WS,
    snapshot: { sessionId: 's1', seq: 7, index: 0, turn: 2 },
  }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    readFileText: async () => { readCalls += 1; return 'current-changed\n'; },
    readGitOriginal: async () => { throw new Error('should not read git'); },
    openDiff: async (args) => { opened.push(args); },
    // 历史文件现已被同名目录取代，仍须打开存储的差异。
    ...fakeDisk(false, true),
    findTurnSnapshot: async (ref) => {
      assert.deepEqual(ref, { sessionId: 's1', seq: 7, index: 0 });
      return { before: 'a\nb\n', after: 'a\nc\n', path: join(WS, 'a.ts') };
    },
  });
  assert.equal(readCalls, 0);
  assert.deepEqual(opened, [{
    path: join(WS, 'a.ts'), before: 'a\nb\n', after: 'a\nc\n', name: 'a.ts',
  }]);
});

test('handleBridgeMessage bridgeOpenDiff：快照未命中时退回 msg.diff（当前磁盘 + hunk）', async () => {
  const opened: unknown[] = [];
  await handleBridgeMessage({
    type: 'bridgeOpenDiff', path: 'a.ts', cwd: WS,
    snapshot: { sessionId: 's1', seq: 7, index: 0 },
    diff: {
      kind: 'text', before: true, after: true, coarse: false,
      hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
    },
  }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    readFileText: async () => 'a\nc\n',
    readGitOriginal: async () => { throw new Error('git should not be used'); },
    openDiff: async (args) => { opened.push(args); },
    findTurnSnapshot: async () => null,
  });
  assert.deepEqual(opened, [{
    path: join(WS, 'a.ts'), before: 'a\nb\n', after: 'a\nc\n', name: 'a.ts',
  }]);
});

test('handleBridgeMessage bridgeSnapshotTurn：保存后回执快照下标（点击快路径用）', async () => {
  const replies: unknown[] = [];
  await handleBridgeMessage({
    type: 'bridgeSnapshotTurn',
    sessionId: 's1', seq: 7, cwd: WS,
    files: [{
      index: 0, path: 'a.ts', display: 'a.ts',
      diff: {
        kind: 'text', before: true, after: true, coarse: false,
        hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
      },
    }],
  }, {
    ...fakeDisk(),
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    readFileText: async () => 'a\nc\n',
    saveTurnSnapshot: async () => {},
    snapshotIndices: async () => [0, 3],
    reply: async (m) => { replies.push(m); },
  });
  assert.deepEqual(replies, [{ type: 'bridgeSnapshotTurnAck', sessionId: 's1', seq: 7, indices: [0, 3] }]);
});

test('handleBridgeMessage bridgeSnapshotStateQuery：按元数据回执已存快照下标（无/出错回空）', async () => {
  const base = {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
  };
  const replies: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeSnapshotStateQuery', requestId: 'q1', sessionId: 's1', seq: 7 }, {
    ...base,
    snapshotIndices: async () => [2, 0],
    reply: async (m) => { replies.push(m); },
  });
  assert.deepEqual(replies, [
    { type: 'bridgeSnapshotStateAck', requestId: 'q1', sessionId: 's1', seq: 7, indices: [2, 0] },
  ]);

  const failed: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeSnapshotStateQuery', requestId: 'q2', sessionId: 's1', seq: 7 }, {
    ...base,
    snapshotIndices: async () => { throw new Error('boom'); },
    reply: async (m) => { failed.push(m); },
  });
  assert.deepEqual(failed, [
    { type: 'bridgeSnapshotStateAck', requestId: 'q2', sessionId: 's1', seq: 7, indices: [] },
  ]);

  // 没注入 snapshotIndices（旧扩展）时也回空回执，桥接不会一直等
  const noDep: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeSnapshotStateQuery', requestId: 'q3', sessionId: 's1', seq: 7 }, {
    ...base,
    reply: async (m) => { noDep.push(m); },
  });
  assert.deepEqual(noDep, [
    { type: 'bridgeSnapshotStateAck', requestId: 'q3', sessionId: 's1', seq: 7, indices: [] },
  ]);
});

test('bridgeOpenDiff：目标是嵌套 git 仓库目录时给出明确提示（含最近提交），不尝试当文件/diff 打开', async () => {
  const warnings: string[] = [];
  const opened: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: join(WS, 'sub'), cwd: WS }, {
    openExternal: async () => true,
    openTextDocument: async (p) => { opened.push(p); },
    showWarning: (m) => { warnings.push(m); },
    openDiff: async () => { opened.push('diff'); },
    ...fakeDisk(false, true),
    describeGitRepo: async () => ({ head: '4ed4005', subject: 'chore: cleanup' }),
  });
  assert.deepEqual(opened, [], '不应再尝试 openTextDocument / vscode.diff 打开目录');
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('Git repository'), `应说明是嵌套仓库，实际：${warnings[0]}`);
  assert.ok(warnings[0].includes('4ed4005'), `应带最近提交哈希，实际：${warnings[0]}`);
  assert.ok(warnings[0].includes('chore: cleanup'), `应带提交说明，实际：${warnings[0]}`);
});

test('bridgeOpenDiff / bridgeOpenFile：普通目录给出目录提示，不尝试打开', async () => {
  const warnings: string[] = [];
  const opened: unknown[] = [];
  const base = {
    openExternal: async () => true,
    openTextDocument: async (p: unknown) => { opened.push(p); },
    showWarning: (m: string) => { warnings.push(m); },
    ...fakeDisk(false, true),
  };
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: join(WS, 'dir'), cwd: WS }, {
    ...base,
    openDiff: async () => { opened.push('diff'); },
    describeGitRepo: async () => null,
  });
  assert.deepEqual(opened, []);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('directory'), `应提示是目录，实际：${warnings[0]}`);

  await handleBridgeMessage({ type: 'bridgeOpenFile', path: process.cwd() }, { ...base, workspaceRoots: [process.cwd()] });
  assert.deepEqual(opened, []);
  assert.equal(warnings.length, 2);
  assert.ok(warnings[1].includes('directory'), `应提示是目录，实际：${warnings[1]}`);
});

test('bridgeOpenFile：目标是目录且有 openDirectory 时在 VS Code 资源管理器打开而不是报错；bridgeOpenDiff 仍只提示目录', async () => {
  const warnings: string[] = [];
  const openedDir: string[] = [];
  const openedDoc: unknown[] = [];
  const base = {
    openExternal: async () => true,
    openTextDocument: async (p: unknown) => { openedDoc.push(p); },
    showWarning: (m: string) => { warnings.push(m); },
    ...fakeDisk(false, true),
    openDirectory: async (p: string) => { openedDir.push(p); },
  };
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: join(WS, 'icons'), cwd: WS }, base);
  assert.equal(openedDir.length, 1, '应把目录交给 openDirectory 打开');
  assert.equal(openedDir[0], join(WS, 'icons'));
  assert.equal(openedDoc.length, 0, '不应尝试把目录当文本文件打开');
  assert.equal(warnings.length, 0, '不应再弹不能打开目录的警告');

  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: join(WS, 'sub'), cwd: WS }, {
    ...base,
    openDiff: async () => { openedDoc.push('diff'); },
    describeGitRepo: async () => null,
  });
  assert.equal(openedDir.length, 1, '改动卡片的目录条目不应触发打开目录');
  assert.equal(openedDoc.length, 0);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('directory'), `改动卡片仍应提示目录，实际：${warnings[0]}`);
});
