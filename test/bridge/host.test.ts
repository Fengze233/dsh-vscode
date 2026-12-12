// test/bridge/host.test.ts — 桥接消息处理与路径解析单测
// 覆盖：resolveBridgePath 的绝对/相对/危险协议分支；handleBridgeMessage 的外链白名单
// 转发、危险协议拒绝、文件跳转路径解析、打开失败与路径无法解析的用户提示。
// 生产侧接 vscode API，这里注入假实现验证纯逻辑（showWarning 一并注入以断言提示文案）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveBridgePath, handleBridgeMessage, saveImageToCwd, deleteImageFiles, cleanupAllImageCaches, cleanupStaleImageCaches, createImageRegistry } from '../../src/bridge/host';

test('resolveBridgePath 处理绝对/相对/危险协议', () => {
  // 绝对路径直接采用（忽略 cwd 与工作区根）
  assert.deepEqual(resolveBridgePath('/a/b.ts', undefined, '/proj'), { kind: 'abs', path: '/a/b.ts' });
  // 相对路径优先按会话 cwd 解析（工作区根不同也不影响）
  assert.deepEqual(resolveBridgePath('src/main.ts', '/proj', '/other'), { kind: 'abs', path: '/proj/src/main.ts' });
  // 会话 cwd 缺失时回退工作区根
  assert.deepEqual(resolveBridgePath('src/main.ts', undefined, '/proj'), { kind: 'abs', path: '/proj/src/main.ts' });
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

test('handleBridgeMessage 记录点击诊断，并在系统未处理链接时提示（v0.5.2-test2）', async () => {
  const logs: string[] = [];
  const warnings: string[] = [];
  const deps = {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: (m: string) => { warnings.push(m); },
    log: (l: string) => { logs.push(l); },
  };
  // 页面侧点击诊断：原样落日志（带 [page] 前缀，便于与扩展自身日志区分）
  await handleBridgeMessage({ type: 'bridgeLog', text: '[click] a open mailto:x@y.z' }, deps);
  assert.equal(logs[0], '[page] [click] a open mailto:x@y.z');
  // openExternal 返回 false（系统没有该协议的处理程序）：必须给可见提示，不能静默
  await handleBridgeMessage({ type: 'bridgeOpenExternal', url: 'mailto:x@y.z' }, {
    ...deps,
    openExternal: async () => false,
  });
  assert.ok(warnings.some((w) => w.includes('mailto:x@y.z')), `warnings=${warnings.join('|')}`);
  // 非白名单协议：记日志但绝不出网
  let opened = 0;
  await handleBridgeMessage({ type: 'bridgeOpenExternal', url: 'javascript:alert(1)' }, {
    ...deps,
    openExternal: async () => { opened += 1; return true; },
  });
  assert.equal(opened, 0);
});

test('handleBridgeMessage 记录 openDiff 的打开结果（诊断「点击改动卡片无反应」）', async () => {
  const logs: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: '/p/a.md', cwd: '/p' }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    readFileText: async () => '# a',
    readGitOriginal: async () => '',
    openDiff: async () => {},
    log: (l) => { logs.push(l); },
  });
  assert.ok(logs.some((l) => l.includes('已打开 diff') && l.includes('/p/a.md')), `logs=${logs.join('|')}`);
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
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'src/main.ts', cwd: '/proj' }, {
    openExternal: async () => true,
    openTextDocument: async (p) => { opened.push(p); },
    showWarning: () => {},
    workspaceRoot: '/proj',
  });
  assert.deepEqual(opened, ['/proj/src/main.ts']);
});

test('handleBridgeMessage openFile：1-based 行号随打开一起透传（按名兜底也保留）', async () => {
  // read 工具行的目标行号：直接打开与「按文件名兜底」两条路径都必须把 location 传下去
  const calls: Array<{ target: unknown; location: unknown }> = [];
  const deps = {
    openExternal: async () => true,
    openTextDocument: async (target: unknown, location?: unknown) => { calls.push({ target, location }); },
    showWarning: () => {},
    workspaceRoot: '/proj',
    exists: async () => true,
  };
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'src/main.ts', cwd: '/proj', line: 42 }, deps);
  assert.deepEqual(calls[0], { target: '/proj/src/main.ts', location: { line: 42 } });
  // 带结束行（区间高亮）
  calls.length = 0;
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'src/main.ts', cwd: '/proj', line: 7, endLine: 9 }, deps);
  assert.deepEqual(calls[0].location, { line: 7, endLine: 9 });
  // 非法行号（0/负数）按「不定位」处理，仍正常打开
  calls.length = 0;
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'src/main.ts', cwd: '/proj', line: 0 }, deps);
  assert.equal(calls[0].location, undefined);
  // 原路径不存在 → 按文件名兜底，location 不能丢
  calls.length = 0;
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'main.ts', cwd: '/gone', line: 12 }, {
    ...deps,
    exists: async () => false,
    findFilesByName: async () => ['/proj/src/main.ts'],
  });
  assert.deepEqual(calls[0], { target: '/proj/src/main.ts', location: { line: 12 } });
});

test('handleBridgeMessage bridgeOpenDiff：git HEAD 基线 + 当前文本 → 打开 VS Code diff', async () => {
  // 「本轮改动」卡片：readGitOriginal 给基线，readFileText 给改后侧，交给 openDiff（扩展侧 vscode.diff）
  const opened: unknown[] = [];
  let warned = 0;
  await handleBridgeMessage({ type: 'bridgeOpenDiff', path: '/ws/src/a.ts' }, {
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
    openExternal: async () => true,
    openTextDocument: async (p) => { opened.push(p); },
    showWarning: () => {},
    readFileText: async () => 'x',
    readGitOriginal: async () => null,
    openDiff: async () => { throw new Error('should not open diff'); },
  });
  assert.deepEqual(opened, ['/ws/a.ts']);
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

test('handleBridgeMessage openFile 打开失败时提示用户', async () => {
  // 假 openTextDocument 抛错 → 应调用 showWarning，文案含解析后的路径与错误摘要，且不抛未处理异常
  const warnings: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'missing.ts', cwd: '/proj' }, {
    openExternal: async () => true,
    openTextDocument: async () => { throw new Error('ENOENT: no such file'); },
    showWarning: (m) => { warnings.push(m); },
    workspaceRoot: '/proj',
  });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('/proj/missing.ts'), `提示应含路径，实际：${warnings[0]}`);
  assert.ok(warnings[0].includes('ENOENT'), `提示应含错误摘要，实际：${warnings[0]}`);
});

test('handleBridgeMessage openFile 路径无法解析时提示用户', async () => {
  // 危险协议（无基准可解析）→ invalid 分支应调用 showWarning（替代原 vscode 硬编码告警）
  const warnings: string[] = [];
  await handleBridgeMessage({ type: 'bridgeOpenFile', path: 'https://x.com/a' }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: (m) => { warnings.push(m); },
    workspaceRoot: '/proj',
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
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: '/vault' },
    {
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: () => {},
      workspaceRoot: '/vault',
      exists: async () => true,
      findFilesByName: async () => { searched += 1; return []; },
    },
  );
  assert.deepEqual(opened, ['/vault/Fig1.png']);
  assert.equal(searched, 0);
});

test('handleBridgeMessage openFile：目标不存在时按基名唯一匹配后打开（图片链接场景）', async () => {
  // DSH 对图片链接不写 title，桥接退回按钮文案 → 只剩文件名 → 拼出的路径不存在
  const opened: unknown[] = [];
  const warnings: string[] = [];
  const asked: string[] = [];
  const hit = { fsPath: '/vault/ws/figs/Fig1.png', toString: () => 'vscode-remote://x/vault/ws/figs/Fig1.png' };
  await handleBridgeMessage(
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: '/vault' },
    {
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: (m) => { warnings.push(m); },
      workspaceRoot: '/vault',
      exists: async () => false,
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
    { type: 'bridgeOpenFile', path: 'figures/Fig1.png', cwd: '/vault' },
    {
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: () => {},
      workspaceRoot: '/vault',
      exists: async () => false,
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
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: '/vault' },
    {
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: (m) => { warnings.push(m); },
      workspaceRoot: '/vault',
      exists: async () => false,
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
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: '/vault' },
    {
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: (m) => { warnings.push(m); },
      workspaceRoot: '/vault',
      exists: async () => false,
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
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: '/vault' },
    {
      openExternal: async () => true,
      openTextDocument: async () => {},
      showWarning: (m) => { warnings.push(m); },
      workspaceRoot: '/vault',
      exists: async () => false,
      findFilesByName: async () => { throw new Error('search exploded'); },
    },
  );
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('search exploded'), `应含错误摘要：${warnings[0]}`);
});

test('handleBridgeMessage openFile：deps 未提供 exists/findFilesByName 时保持原行为', async () => {
  // 老调用方（未注入新依赖）不受影响
  const opened: unknown[] = [];
  await handleBridgeMessage(
    { type: 'bridgeOpenFile', path: 'Fig1.png', cwd: '/vault' },
    {
      openExternal: async () => true,
      openTextDocument: async (p) => { opened.push(p); },
      showWarning: () => {},
      workspaceRoot: '/vault',
    },
  );
  assert.deepEqual(opened, ['/vault/Fig1.png']);
});

// —— v0.3.0 图片缓存落盘/删除（路径安全） ——
test('saveImageToCwd：合法写入并登记，返回绝对路径', async () => {
  const written: string[] = [];
  const reg = createImageRegistry();
  const ok = await saveImageToCwd(
    { writeFile: async (p: string, _b: string) => { written.push(p); }, rmFile: async () => {} },
    { cwd: '/ws', name: 'dsh-imgcache-a-0.png', dataB64: 'AAAA' },
    reg,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.path, '/ws/dsh-imgcache-a-0.png');
  assert.equal(written.length, 1);
  assert.ok(reg.has('/ws/dsh-imgcache-a-0.png'), '落盘后登记进注册表');
});

test('saveImageToCwd：无 cwd/相对 cwd/穿越文件名/非法扩展名/空数据一律拒绝且不写入', async () => {
  const written: string[] = [];
  const deps = { writeFile: async (p: string) => { written.push(p); }, rmFile: async () => {} };
  assert.equal((await saveImageToCwd(deps, { cwd: undefined, name: 'dsh-imgcache-a-0.png', dataB64: 'x' })).ok, false);
  assert.equal((await saveImageToCwd(deps, { cwd: 'rel/ws', name: 'dsh-imgcache-a-0.png', dataB64: 'x' })).ok, false);
  assert.equal((await saveImageToCwd(deps, { cwd: '/ws', name: '../dsh-imgcache-a-0.png', dataB64: 'x' })).ok, false);
  assert.equal((await saveImageToCwd(deps, { cwd: '/ws', name: 'dsh-imgcache-a-0.exe', dataB64: 'x' })).ok, false);
  assert.equal((await saveImageToCwd(deps, { cwd: '/ws', name: 'dsh-imgcache-a-0.png', dataB64: '' })).ok, false);
  assert.equal(written.length, 0, '任何拒绝都不落盘');
});

test('cleanupAllImageCaches：全量删除注册表内所有缓存路径并清空', async () => {
  const reg = createImageRegistry();
  reg.add('/ws/dsh-imgcache-a-0.png');
  reg.add('/ws/dsh-imgcache-a-1.jpg');
  const deleted: string[] = [];
  const deps = { writeFile: async () => {}, rmFile: async (p: string) => { deleted.push(p); } };
  await cleanupAllImageCaches(deps, reg);
  assert.deepEqual(deleted.sort(), ['/ws/dsh-imgcache-a-0.png', '/ws/dsh-imgcache-a-1.jpg']);
  assert.equal(reg.all().length, 0, '清理后注册表应清空');
});

test('cleanupStaleImageCaches：按目录扫描只删 dsh-imgcache-* 白名单孤儿，不依赖注册表', async () => {
  const removed: string[] = [];
  // 目录里既有我们的临时图，也有用户自己的文件；只删 dsh-imgcache-* 白名单
  const n = await cleanupStaleImageCaches(
    async () => ['dsh-imgcache-1710000000-0.png', 'dsh-imgcache-1710000000-1.jpg', 'README.md', 'photo.png', 'dsh-imgcache-1710000000-2.exe'],
    async (p: string) => { removed.push(p); },
    ['/ws/root', 'not-absolute', ''],
  );
  assert.equal(n, 2);
  assert.deepEqual(removed.sort(), ['/ws/root/dsh-imgcache-1710000000-0.png', '/ws/root/dsh-imgcache-1710000000-1.jpg']);
  // 目录不可读（readDir 抛错）→ 跳过，不影响删除计数
  const n2 = await cleanupStaleImageCaches(async () => { throw new Error('ENOENT'); }, async () => {}, ['/missing']);
  assert.equal(n2, 0);
});

test('deleteImageFiles：只删除注册表中的缓存文件，任意路径被忽略', async () => {
  const reg = createImageRegistry();
  reg.add('/ws/dsh-imgcache-a-0.png');
  const deleted: string[] = [];
  const deps = { writeFile: async () => {}, rmFile: async (p: string) => { deleted.push(p); } };
  await deleteImageFiles(deps, { paths: ['/ws/dsh-imgcache-a-0.png', '/ws/user.txt', '/etc/passwd'] }, reg);
  assert.deepEqual(deleted, ['/ws/dsh-imgcache-a-0.png'], '只删注册过的缓存文件');
  assert.ok(!reg.has('/ws/dsh-imgcache-a-0.png'), '删除后移出注册表');
});

test('handleBridgeMessage bridgeSaveImage：无 sessionCwd 时回退到 workspaceRoot', async () => {
  const acks: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeSaveImage', requestId: 's9', name: 'dsh-imgcache-a-0.png', dataB64: 'AAAA' }, {
    openExternal: async () => true,
    openTextDocument: async () => {},
    showWarning: () => {},
    workspaceRoot: '/root',
    writeFile: async () => {},
    rmFile: async () => {},
    reply: async (m: unknown) => { acks.push(m); },
  });
  assert.equal(acks.length, 1);
  assert.equal((acks[0] as { type: string; ok: boolean; path: string }).path, '/root/dsh-imgcache-a-0.png');
});

test('handleBridgeMessage 处理 bridgeSaveImage：回执 saveImageAck（ok+path）', async () => {
  const acks: unknown[] = [];
  await handleBridgeMessage({ type: 'bridgeSaveImage', requestId: 's1', name: 'dsh-imgcache-a-0.png', dataB64: 'AAAA', sessionCwd: '/ws' }, {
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
  assert.equal(a.path, '/ws/dsh-imgcache-a-0.png');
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

