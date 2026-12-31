// test/panel/provider.test.ts — 面板 provider 的重渲染入口与消息路由
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { DshPanelProvider, selectChatTarget } from '../../src/panel/provider';
import { initI18n, t } from '../../src/i18n';
import * as vscodeStub from '../vscode-stub';

/** 假 ServiceManager(仅 provider 用到的接口) */
function fakeManager() {
  const listeners = new Set<(s: unknown) => void>();
  return {
    onChange: (cb: (s: unknown) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getSnapshot: () => ({ state: 'ready', url: 'http://127.0.0.1:3080/', error: null, owned: false }),
    getTarget: () => ({ host: '127.0.0.1', port: 3080 }),
    ensureRunning: async () => ({}),
  };
}

/** 假 webview view(仅 provider 触碰的成员) */
function fakeView() {
  const received: Array<{ (msg: unknown): void }> = [];
  const posted: unknown[] = [];
  let onDispose: (() => void) | undefined;
  return {
    onDidDispose: (cb: () => void) => { onDispose = cb; },
    dispose: () => onDispose?.(),
    webview: {
      options: {} as Record<string, unknown>,
      cspSource: 'vscode-webview:',
      html: '',
      postMessage: (m: unknown) => posted.push(m),
      onDidReceiveMessage: (cb: (msg: unknown) => void) => {
        received.push(cb);
        return { dispose: () => { received.splice(received.indexOf(cb), 1); } };
      },
    },
    received,
    posted,
    fire: (msg: unknown) => {
      for (const cb of received) cb(msg);
    },
  };
}

// 自审回归：缩放档位等"渲染期读取"的设置项依赖 refreshContextBar 重渲染。
// 该入口在 v0.4.2 起不再与"上下文工具条"绑定，任何情况下都必须重渲染，
// 否则改设置后要重载窗口才生效。
test('refreshContextBar 重渲染并让新的缩放档位即时生效', () => {
  let zoom = 1;
  const provider = new DshPanelProvider(
    fakeManager() as never,
    undefined, undefined,
    () => '/proj', () => true, () => false,
    async (u) => u, () => true,
    { zoomLevel: () => zoom }, // ui：只接线缩放
  );
  const view = fakeView();
  provider.resolveWebviewView(view as never);
  // 注意口径：CSS 里定义了 --dshv-zoom 的默认值，所以要看"元素上有没有写入内联缩放变量"
  assert.ok(!view.webview.html.includes('style="--dshv-zoom'), '默认 1 档不写内联缩放变量');
  zoom = 0.8;
  provider.refreshContextBar();
  assert.ok(view.webview.html.includes('style="--dshv-zoom:0.8'), '重渲染后应写入新的内联缩放变量');
  assert.equal(view.posted.length, 0, '重渲染不应顺带发任何下行消息');
});

test('未打开面板时 refreshContextBar 安全返回(不抛异常)', () => {
  const provider = new DshPanelProvider(fakeManager() as never);
  provider.refreshContextBar(); // 无 view：内部判空直接返回
});

test('issue #61：autoStart 关闭的失败页渲染连接按钮，点击后调用 dsh.connectExternal', async (t) => {
  initI18n('en');
  const manager = {
    ...fakeManager(),
    getSnapshot: () => ({ state: 'failed', url: null, error: 'err.notRunning', errorVars: null, owned: false }),
  };
  let called = false;
  t.mock.method(vscodeStub.commands, 'executeCommand', async (...args: unknown[]) => {
    if (args[0] === 'dsh.connectExternal') called = true;
    return undefined;
  });
  const provider = new DshPanelProvider(
    manager as never,
    undefined, undefined,
    () => '/proj', () => true, () => false,
    async (u) => u, () => true,
    { autoStart: () => false },
  );
  const view = fakeView();
  provider.resolveWebviewView(view as never);
  assert.ok(view.webview.html.includes('data-action="connectExternal"'));
  view.fire({ type: 'connectExternal' });
  await Promise.resolve();
  assert.equal(called, true);
});

// 文案回归：点击「停止服务」后 manager 进入 stopping，面板不能仍显示「正在启动」。
test('stopping 状态的面板显示「正在停止」而不是「正在启动」', () => {
  initI18n('en');
  const manager = {
    ...fakeManager(),
    getSnapshot: () => ({ state: 'stopping', url: null, error: null, owned: true }),
  };
  const provider = new DshPanelProvider(manager as never);
  const view = fakeView();
  provider.resolveWebviewView(view as never);
  assert.ok(view.webview.html.includes(t('panel.stopping')));
  assert.ok(!view.webview.html.includes(t('panel.loading')));
});

// issue #33：交付物（图片/PDF/未知二进制）必须用 vscode.open 打开。
// 锁定的是 provider 里真实装配的依赖实现，而不是测试自造的替身——
// 否则「打开方式」这条契约（showTextDocument vs vscode.open）测不到。
test('精确文本定位按文档行数和行长截断，图片和归档交给 vscode.open', async t => {
  const shown: unknown[] = [];
  const commands: unknown[] = [];
  const lines = ['hello', 'a', 'end'];
  let reads = 0;
  t.mock.method(vscodeStub.workspace, 'openTextDocument', async () => {
    reads++;
    return { lineCount: lines.length, lineAt: (i: number) => ({ text: lines[i] }) };
  });
  t.mock.method(vscodeStub.window, 'showTextDocument', async () => ({
    revealRange: (range: unknown) => shown.push(range),
  }));
  t.mock.method(vscodeStub.commands, 'executeCommand', async (cmd: string) => { commands.push(cmd); });
  const provider = new DshPanelProvider(fakeManager() as never);
  const deps = Reflect.get(provider, 'bridgeDeps').call(provider);
  for (const pos of [{ line: 2 }, { line: 1, column: 3 }, { line: 99, column: 999 },
    { line: 1, endLine: 2 }, { line: 2, endLine: 999 }]) {
    await deps.openTextDocument('task.ts', { kind: 'file', ...pos });
  }
  const Selection = vscodeStub.Selection;
  assert.deepEqual(shown, [new Selection(1, 0, 1, 0), new Selection(0, 2, 0, 2),
    new Selection(2, 3, 2, 3), new Selection(0, 0, 1, 1), new Selection(1, 0, 2, 3)]);
  for (const name of ['image', 'pic.PNG', 'bundle.tgz', 'bundle.zip']) {
    await deps.openTextDocument(name, { line: 2, kind: name === 'image' ? 'image' : 'file' });
  }
  await deps.openTextDocument('icon.svg', { kind: 'image', line: 3 });
  await deps.openTextDocument('icon.svg', { kind: 'file' });
  await deps.openTextDocument('icon.svg', { kind: 'file', line: 3 });
  assert.deepEqual(shown[5], new Selection(2, 0, 2, 0));
  assert.equal(reads, 6);
  assert.deepEqual(commands, Array(6).fill('vscode.open'));
});

test('showTextDocument 等待期间面板重载，旧请求不能滚动或修改选区', async t => {
  const provider = new DshPanelProvider(fakeManager() as never);
  const deps = Reflect.get(provider, 'bridgeDeps').call(provider);
  const editor = { selection: null, revealRange: () => assert.fail('stale reveal') };
  t.mock.method(vscodeStub.workspace, 'openTextDocument', async () => ({
    lineCount: 1, lineAt: () => ({ text: 'x' }),
  }));
  t.mock.method(vscodeStub.window, 'showTextDocument', async () => {
    Reflect.set(provider, 'openGeneration', 'new');
    return editor;
  });
  await assert.rejects(deps.openTextDocument('x.ts', { line: 1, kind: 'file' }), /重载/);
  assert.equal(editor.selection, null);
});

test('虚拟工作区的解析基准不能授予本机路径权限', () => {
  const workspace = vscodeStub.workspace;
  Reflect.set(workspace, 'workspaceFolders', [{ uri: { scheme: 'memfs', fsPath: process.cwd() } }]);
  try {
    const provider = new DshPanelProvider(fakeManager() as never, undefined, undefined, () => process.cwd());
    const deps = Reflect.get(provider, 'bridgeDeps').call(provider);
    assert.equal(deps.workspaceRoot, process.cwd());
    assert.deepEqual(deps.workspaceRoots, []);
  } finally {
    Reflect.deleteProperty(workspace, 'workspaceFolders');
  }
});

test('旧入口保留当前远端文件的 URI，排除虚拟文件和其他远端', async () => {
  const folder = { uri: { scheme: 'vscode-remote', authority: 'ssh-remote+host', fsPath: '/repo' } };
  const remote = { ...folder.uri, fsPath: '/repo/a.ts' };
  const workspace = vscodeStub.workspace;
  const previous = vscodeStub.env.remoteName;
  Reflect.set(vscodeStub.env, 'remoteName', 'ssh-remote');
  Reflect.set(workspace, 'workspaceFolders', [folder]);
  Reflect.set(workspace, 'getWorkspaceFolder', () => folder);
  Reflect.set(workspace, 'findFiles', async () => [
    remote, { ...remote, scheme: 'memfs' }, { ...remote, authority: 'ssh-remote+other' },
  ]);
  try {
    const provider = new DshPanelProvider(fakeManager() as never);
    const deps = Reflect.get(provider, 'bridgeDeps').call(provider);
    assert.deepEqual(deps.workspaceRoots, ['/repo']);
    const hits = await deps.findFilesByName('a.ts');
    assert.equal(hits.length, 1);
    assert.equal(hits[0], remote);
  } finally {
    Reflect.set(vscodeStub.env, 'remoteName', previous);
    for (const key of ['workspaceFolders', 'getWorkspaceFolder', 'findFiles']) Reflect.deleteProperty(workspace, key);
  }
});

test('宿主在重载和解绑时撤销握手，过期 ACK 不能重新授权', () => {
  const provider = new DshPanelProvider(fakeManager() as never);
  const view = fakeView();
  provider.resolveWebview(view.webview as never);
  provider.resolveWebview(view.webview as never);
  assert.equal(view.received.length, 1);
  const token = Reflect.get(provider, 'bridgeToken');
  const ack = { type: 'bridgeAck', generation: token + ':0', ok: true };
  view.fire(ack);
  assert.equal(Reflect.get(provider, 'openGeneration'), ack.generation);
  view.fire({ type: 'bridgeReset', generation: token + ':1' });
  view.fire(ack);
  assert.equal(Reflect.get(provider, 'openGeneration'), undefined);
  view.fire({ ...ack, generation: token + ':1' });
  assert.equal(Reflect.get(provider, 'openGeneration'), token + ':1');
  provider.detach(view.webview as never);
  assert.equal(view.received.length, 0);
  view.fire({ ...ack, generation: token + ':1' });
  assert.equal(Reflect.get(provider, 'openGeneration'), undefined);
});

test('侧栏销毁撤销握手，等待读取文档或显示编辑器的请求不得继续定位', async t => {
  useWorkspace(t);
  const provider = new DshPanelProvider(fakeManager() as never, undefined, undefined,
    () => '/proj', undefined, undefined, undefined, undefined, { bootstrapWorkspace: () => true });
  const editor = { selection: null, revealRange: () => assert.fail('销毁后不应滚动') };
  let view: ReturnType<typeof fakeView>;
  let shown = 0;
  const read = t.mock.method(vscodeStub.workspace, 'openTextDocument', async () => ({
    lineCount: 1, lineAt: () => ({ text: 'x' }),
  }));
  t.mock.method(vscodeStub.window, 'showTextDocument', async () => {
    shown++;
    view.dispose();
    return editor;
  });
  for (const stage of ['read', 'show']) {
    view = fakeView();
    provider.resolveWebviewView(view as never);
    assert.ok(view.webview.html.includes('const BOOTSTRAP_WORKSPACE = true;'));
    view.fire({ type: 'bridgeWorkspaceBootstrapAck', ok: true });
    const generation = Reflect.get(provider, 'bridgeToken') + ':0';
    view.fire({ type: 'bridgeAck', generation, ok: true });
    assert.equal(Reflect.get(provider, 'openGeneration'), generation);
    const deps = Reflect.get(provider, 'bridgeDeps').call(provider);
    const pending = deps.openTextDocument('x.ts', { line: 1, kind: 'file' });
    if (stage === 'read') view.dispose();
    await assert.rejects(pending, /重载/);
    assert.equal(read.mock.callCount(), stage === 'read' ? 1 : 2);
    assert.equal(shown, stage === 'read' ? 0 : 1);
    assert.equal(editor.selection, null);
    assert.equal(view.received.length, 0);
    assert.equal(provider.isSurfaceVisible(), false);
    assert.equal(Reflect.get(provider, 'openGeneration'), undefined);
    assert.equal(Reflect.get(provider, 'webview'), null);
  }
});

test('旧侧栏延迟销毁和回执不影响已绑定的新侧栏或编辑区面板', async () => {
  for (const sidebar of [true, false]) {
    const provider = new DshPanelProvider(fakeManager() as never);
    const old = fakeView();
    const current = fakeView();
    provider.resolveWebviewView(old as never);
    const previous = Reflect.get(provider, 'bridgeToken') + ':0';
    old.fire({ type: 'bridgeAck', generation: previous, ok: true });
    const deps = Reflect.get(provider, 'bridgeDeps').call(provider);
    if (sidebar) provider.resolveWebviewView(current as never);
    else provider.resolveWebview(current.webview as never);
    const generation = Reflect.get(provider, 'bridgeToken') + ':0';
    current.fire({ type: 'bridgeAck', generation, ok: true });
    old.dispose();
    await deps.reply({ type: 'bridgeOpenFileAck', generation: previous, requestId: 'old', ok: false });
    assert.deepEqual(current.posted, []);
    assert.equal(provider.isSurfaceVisible(), true);
    assert.equal(current.received.length, 1);
    assert.equal(Reflect.get(provider, 'openGeneration'), generation);
    assert.equal(Reflect.get(provider, 'webview'), current.webview);
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function openRequestFixture(t: TestContext, root = process.cwd(), proxy?: string) {
  useWorkspace(t, 'file', root);
  const warnings: string[] = [];
  t.mock.method(vscodeStub.window, 'showWarningMessage', async (m: string) => { warnings.push(m); });
  const provider = new DshPanelProvider(fakeManager() as never, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, proxy ? {
      frameBaseOverride: () => proxy, authState: () => 'ok', hasAuthenticatedSession: () => true,
    } : {});
  const bind = () => {
    const view = fakeView();
    provider.resolveWebviewView(view as never);
    const generation = Reflect.get(provider, 'bridgeToken') + ':0';
    view.fire({ type: 'bridgeAck', generation, ok: true });
    return { view, generation };
  };
  return { root, warnings, bind };
}

for (const state of ['dispose', 'replace', 'current']) {
  test(`V2 目录等待系统打开返回 false，仅当前视图可回退和回执（${state}）`, async t => {
    const root = await realpath('src');
    const target = await realpath('test');
    const proxy = 'http://127.0.0.1:4999';
    const { warnings, bind } = openRequestFixture(t, root, proxy);
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: URL) => {
      calls.push('fetch ' + url.href);
      return Response.json({ roots: [target] });
    });
    const folder = Reflect.get(vscodeStub.workspace, 'workspaceFolders')[0];
    Reflect.set(vscodeStub.workspace, 'getWorkspaceFolder', ({ fsPath }: { fsPath: string }) => {
      calls.push('folder ' + fsPath);
      return fsPath === root || fsPath.startsWith(root + sep) ? folder : undefined;
    });
    t.after(() => { Reflect.deleteProperty(vscodeStub.workspace, 'getWorkspaceFolder'); });
    const { view, generation } = bind();
    const started = deferred<void>();
    const opened = deferred<boolean>();
    t.mock.method(vscodeStub.env, 'openExternal', ({ fsPath }: { fsPath: string }) => {
      calls.push('external ' + fsPath);
      started.resolve();
      return opened.promise;
    });
    const commands: string[] = [];
    t.mock.method(vscodeStub.commands, 'executeCommand', async (name: string) => { commands.push(name); });
    view.fire({ type: 'bridgeOpenFile', version: 2, generation, requestId: 'dir', kind: 'file', path: target });
    await started.promise;
    assert.deepEqual(calls, ['fetch ' + proxy + '/api/vscode.workspaces', 'folder ' + target, 'external ' + target]);
    if (state === 'dispose') view.dispose();
    const next = state === 'replace' ? bind() : undefined;
    opened.resolve(false);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(warnings, []);
    assert.deepEqual(commands, state === 'current' ? ['revealInExplorer'] : []);
    assert.deepEqual(view.posted, state === 'current' ? [
      { type: 'bridgeOpenFileAck', generation, requestId: 'dir', ok: true, error: undefined },
    ] : []);
    if (next) assert.deepEqual(next.view.posted, []);
  });
}

for (const state of ['replace', 'current']) {
  test(`V2 文档等待期间换宿主后静默，当前请求失败仍提示并回执（${state}）`, async t => {
    const { root, warnings, bind } = openRequestFixture(t);
    const { view, generation } = bind();
    const started = deferred<void>();
    const finish = deferred<void>();
    t.mock.method(vscodeStub.workspace, 'openTextDocument', async () => {
      started.resolve();
      await finish.promise;
      if (state === 'current') throw new Error('read failed');
      return { lineCount: 1, lineAt: () => ({ text: 'x' }) };
    });
    const show = t.mock.method(vscodeStub.window, 'showTextDocument');
    view.fire({ type: 'bridgeOpenFile', version: 2, generation, requestId: 'doc', kind: 'file',
      path: join(root, 'src', 'panel', 'provider.ts'), line: 1 });
    await started.promise;
    const next = state === 'replace' ? bind() : undefined;
    finish.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(show.mock.callCount(), 0);
    if (next) {
      assert.deepEqual(warnings, []);
      assert.deepEqual(view.posted, []);
      assert.deepEqual(next.view.posted, []);
    } else {
      assert.equal(warnings.length, 1);
      assert.deepEqual(view.posted, [
        { type: 'bridgeOpenFileAck', generation, requestId: 'doc', ok: false, error: warnings[0] },
      ]);
    }
  });
}

test('跨根仅向本机认证代理查询登记目录且禁止重定向', async t => {
  const provider = new DshPanelProvider(fakeManager() as never, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, { frameBaseOverride: () => 'http://127.0.0.1:4999',
      authState: () => 'ok', hasAuthenticatedSession: () => true });
  t.mock.method(globalThis, 'fetch', async (url: URL, opts: { redirect: string }) => {
    assert.equal(url.href, 'http://127.0.0.1:4999/api/vscode.workspaces');
    assert.equal(opts.redirect, 'error');
    return Response.json({ roots: ['/agents', null] });
  });
  assert.deepEqual(await Reflect.get(provider, 'bridgeDeps').call(provider).registeredRoots(), ['/agents']);
});

test('无认证代理、无有效会话、401/403 或请求中登出均不扩展根', async t => {
  let session = false;
  let proxy: string | null = null;
  let state: 'needed' | 'ok' = 'needed';
  let status = 401;
  let calls = 0;
  const provider = new DshPanelProvider(fakeManager() as never, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, { frameBaseOverride: () => proxy,
      authState: () => state, hasAuthenticatedSession: () => session });
  const roots = () => Reflect.get(provider, 'bridgeDeps').call(provider).registeredRoots();
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (status === 200) session = false;
    return Response.json({ roots: [process.cwd()] }, { status });
  });
  state = 'ok';
  session = true;
  assert.deepEqual(await roots(), []);
  proxy = 'http://127.0.0.1:4999';
  session = false;
  assert.deepEqual(await roots(), []);
  session = true;
  state = 'needed';
  assert.deepEqual(await roots(), []);
  assert.equal(calls, 0);
  state = 'ok';
  await assert.rejects(roots(), /401/);
  status = 403;
  await assert.rejects(roots(), /403/);
  status = 200;
  assert.deepEqual(await roots(), []);
});

test('授权目录在工作区内定位，在工作区外交给系统，重载后拒绝旧请求', async t => {
  const calls: string[] = [];
  Reflect.set(vscodeStub.workspace, 'getWorkspaceFolder', (uri: { fsPath: string }) =>
    uri.fsPath === 'inside' ? {} : undefined);
  t.after(() => { Reflect.deleteProperty(vscodeStub.workspace, 'getWorkspaceFolder'); });
  t.mock.method(vscodeStub.commands, 'executeCommand', async (command: string, uri: { fsPath: string }) => {
    calls.push(command + ' ' + uri.fsPath);
  });
  t.mock.method(vscodeStub.env, 'openExternal', async (uri: { fsPath: string }) => {
    calls.push('external ' + uri.fsPath);
    return true;
  });
  const provider = new DshPanelProvider(fakeManager() as never);
  const deps = Reflect.get(provider, 'bridgeDeps').call(provider);
  await deps.openDirectory('inside');
  await deps.openDirectory('registered');
  Reflect.set(provider, 'openGeneration', 'new');
  await assert.rejects(deps.openDirectory('inside'), /重载/);
  assert.deepEqual(calls, ['revealInExplorer inside', 'external registered']);
});

test('bridgeDeps 的 openTextDocument 走 vscode.open（支持二进制交付物）', async (t) => {
  const executed: unknown[][] = [];
  const shownText: string[] = [];
  t.mock.method(vscodeStub.commands, 'executeCommand', async (...args: unknown[]) => {
    executed.push(args);
    return undefined;
  });
  t.mock.method(vscodeStub.window, 'showTextDocument', async () => {
    shownText.push('called');
    return undefined;
  });
  const provider = new DshPanelProvider(fakeManager() as never);
  const deps = Reflect.get(provider, 'bridgeDeps').call(provider) as {
    openTextDocument: (p: string) => Promise<void>;
  };
  await deps.openTextDocument('C:\\tmp\\kf11_full.png');
  assert.deepEqual(executed[0], ['vscode.open', { fsPath: 'C:\\tmp\\kf11_full.png' }, { preview: false }]);
  assert.equal(shownText.length, 0, '不得再用 window.showTextDocument');
});

// 编辑区标签页（v0.5.0）：WebviewPanel 只提供 webview，没有 WebviewView 外壳，
// 因此 provider 必须能直接绑定一个 Webview 宿主，并与侧边栏共用同一套渲染逻辑。
test('resolveWebview 可直接绑定编辑区面板宿主并渲染 ready 页', () => {
  const provider = new DshPanelProvider(
    fakeManager() as never,
    undefined, undefined,
    () => '/proj', () => true, () => false,
    async (u) => u, () => true,
    {},
  );
  const webview = fakeView().webview;
  provider.resolveWebview(webview as never);
  assert.ok(webview.html.includes('<iframe'), '绑定后应渲染出 DSH 的 iframe');
});

// 关闭编辑区标签页会销毁 webview：detach 之后若仍渲染，会向已销毁宿主写 html。
test('detach 之后不再向旧宿主渲染', () => {
  const provider = new DshPanelProvider(
    fakeManager() as never,
    undefined, undefined,
    () => '/proj', () => true, () => false,
    async (u) => u, () => true,
    {},
  );
  const webview = fakeView().webview;
  provider.resolveWebview(webview as never);
  const rendered = webview.html;
  provider.detach(webview as never);
  provider.refreshContextBar();
  assert.equal(webview.html, rendered, '解绑后 refreshContextBar 不应再写 html');
});

// 资源管理器右键「DSH → 添加到对话」：把已格式化的 @ 引用插入 DSH 输入框
// （v0.5.1 起由扩展侧按 DSH 语法生成文本，provider 只负责下发）
test('insertMentions 下发插入请求，页面回执后返回 true', async () => {
  const provider = new DshPanelProvider(
    fakeManager() as never,
    undefined, undefined,
    () => '/proj', () => true, () => false,
    async (u) => u, () => true,
    {},
  );
  const view = fakeView();
  provider.resolveWebview(view.webview as never);
  const pending = provider.insertMentions(['@src/a.ts', '@test/']);
  view.fire({ type: 'bridgeInsertMentionsAck', ok: true });
  assert.equal(await pending, true);
  assert.deepEqual(view.posted[view.posted.length - 1], {
    type: 'bridgeInsertMentions',
    mentions: ['@src/a.ts', '@test/'],
    // v0.5.0 桥接的旧字段：扩展升级但 DSH 服务未重启时，页面里可能还是旧桥接
    paths: ['src/a.ts', 'test/'],
  });
});

function useWorkspace(t: TestContext, scheme = 'file', fsPath = '/proj') {
  Reflect.set(vscodeStub.workspace, 'workspaceFolders', [{ uri: { scheme, fsPath } }]);
  t.after(() => { Reflect.deleteProperty(vscodeStub.workspace, 'workspaceFolders'); });
}

test('仅虚拟工作区时即使 getter 请求自动绑定，hello 也不下发该路径', t => {
  useWorkspace(t, 'memfs');
  const provider = new DshPanelProvider(fakeManager() as never, undefined, undefined,
    () => '/proj', () => true, undefined, undefined, undefined, { bootstrapWorkspace: () => true });
  const view = fakeView();
  provider.resolveWebview(view.webview as never);
  assert.ok(view.webview.html.includes('const WORKSPACE_ROOT = "";'));
  assert.ok(view.webview.html.includes('const BOOTSTRAP_WORKSPACE = false;'));
  assert.ok(!view.webview.html.includes('/proj'));
});

test('恢复上次对话时保留工作区根并跳过空白会话绑定', t => {
  useWorkspace(t);
  const provider = new DshPanelProvider(fakeManager() as never, undefined, undefined,
    () => '/proj', () => true, undefined, undefined, undefined,
    { bootstrapWorkspace: () => true, lastSessionId: () => 'previous' });
  const view = fakeView();
  provider.resolveWebview(view.webview as never);
  assert.ok(view.webview.html.includes('const WORKSPACE_ROOT = "/proj";'));
  assert.ok(view.webview.html.includes('const RESTORE_SESSION_ID = "previous";'));
  assert.ok(view.webview.html.includes('const BOOTSTRAP_WORKSPACE = false;'));
});

test('新标签页只在绑定完成前请求绑定工作区，回执后重渲染不再请求', t => {
  useWorkspace(t);
  let ackResult: { ok: boolean; reason?: string } | null = null;
  const provider = new DshPanelProvider(
    fakeManager() as never,
    undefined, undefined,
    () => '/proj', () => true, () => false,
    async (u) => u, () => true,
    {
      bootstrapWorkspace: () => true, // 扩展侧：设置开 + 有工作区
      onWorkspaceBootstrapAck: (ok, reason) => { ackResult = { ok, reason }; },
    },
  );
  const view = fakeView();
  provider.resolveWebview(view.webview as never);
  assert.ok(view.webview.html.includes('const WORKSPACE_ROOT = "/proj";'), '应携带工作区根');
  assert.ok(view.webview.html.includes('const BOOTSTRAP_WORKSPACE = true;'), '首次渲染应请求绑定');

  // 桥接完成绑定之后（例如鉴权/代理刷新触发重渲染）：不再重复请求切换工作区。
  // 注意不能用 bridgeAck 做闸门：握手回执远早于绑定完成，提前停发会在页面重载时打断绑定。
  view.fire({ type: 'bridgeWorkspaceBootstrapAck', ok: false, reason: 'boom' });
  assert.deepEqual(ackResult, { ok: false, reason: 'boom' }, '失败原因应回传');
  provider.refreshContextBar();
  assert.ok(view.webview.html.includes('const BOOTSTRAP_WORKSPACE = false;'), '回执后不得再触发');
});

test('侧边栏视图重建后可以再次绑定工作区（新页面重新获得一次机会）', t => {
  useWorkspace(t);
  const provider = new DshPanelProvider(
    fakeManager() as never,
    undefined, undefined,
    () => '/proj', () => true, () => false,
    async (u) => u, () => true,
    { bootstrapWorkspace: () => true },
  );
  const first = fakeView();
  provider.resolveWebview(first.webview as never);
  assert.ok(first.webview.html.includes('const BOOTSTRAP_WORKSPACE = true;'), '首次打开应请求绑定');
  first.fire({ type: 'bridgeWorkspaceBootstrapAck', ok: true });
  provider.refreshContextBar();
  assert.ok(first.webview.html.includes('const BOOTSTRAP_WORKSPACE = false;'), '同一页面不得重复绑定');

  // 视图被重建 = 新 webview（新页面）：应重新获得一次绑定机会
  const second = fakeView();
  provider.resolveWebview(second.webview as never);
  assert.ok(second.webview.html.includes('const BOOTSTRAP_WORKSPACE = true;'), '新页面应再次请求绑定');
});

test('绑定进行中时「添加到对话」先等回执，避免把引用写进即将切走的会话', async t => {
  useWorkspace(t);
  const provider = new DshPanelProvider(
    fakeManager() as never,
    undefined, undefined,
    () => '/proj', () => true, () => false,
    async (u) => u, () => true,
    { bootstrapWorkspace: () => true },
  );
  const view = fakeView();
  provider.resolveWebview(view.webview as never); // 渲染 ready 页 → 记录工作区绑定请求
  const posted = (): Array<{ type?: string }> => view.posted as Array<{ type?: string }>;
  const inserts = (): number => posted().filter((m) => m.type === 'bridgeInsertMentions').length;

  const pending = provider.insertMentions(['@src/a.ts']);
  assert.equal(inserts(), 0, '绑定完成前不得下发插入请求');
  view.fire({ type: 'bridgeWorkspaceBootstrapAck', ok: true }); // 切换完成
  await new Promise((resolve) => setTimeout(resolve, 0)); // 等等待者被唤醒后的微任务
  assert.equal(inserts(), 1, '回执后应正常下发一次');
  view.fire({ type: 'bridgeInsertMentionsAck', ok: true });
  assert.equal(await pending, true);
});

test('insertMentions 在没有绑定 webview 时直接返回 false', async () => {
  const provider = new DshPanelProvider(
    fakeManager() as never,
    undefined, undefined,
    () => '/proj', () => true, () => false,
    async (u) => u, () => true,
    {},
  );
  assert.equal(await provider.insertMentions(['@src/a.ts']), false);
});

test('selectChatTarget：只选可见面板，并优先最近使用的一页', (t) => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const sidebar = new DshPanelProvider(fakeManager() as never);
  const editor = new DshPanelProvider(fakeManager() as never);

  assert.equal(selectChatTarget([sidebar, editor]), null, '都不可见时不能选中任何面板');

  sidebar.setSurfaceVisible(true);
  assert.equal(selectChatTarget([sidebar, editor]), sidebar, '只有侧边栏可见时应选侧边栏');

  editor.setSurfaceVisible(true); // 同一时间戳：数组靠后的编辑区面板优先
  assert.equal(selectChatTarget([sidebar, editor]), editor);

  now = 2_000;
  sidebar.markActive();
  assert.equal(selectChatTarget([sidebar, editor]), sidebar, '最近操作过的侧边栏应胜出');

  editor.setSurfaceVisible(false);
  assert.equal(selectChatTarget([sidebar, editor]), sidebar, '不可见的编辑区不能抢目标');
});

test('侧边栏可见性与 panelFocus 消息都会更新最近活跃时间', (t) => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const provider = new DshPanelProvider(fakeManager() as never);
  const view = fakeView() as ReturnType<typeof fakeView> & {
    visible: boolean;
    onDidChangeVisibility: (cb: () => void) => { dispose: () => void };
  };
  view.visible = false;
  let visibilityChanged: (() => void) | undefined;
  view.onDidChangeVisibility = (cb: () => void) => {
    visibilityChanged = cb;
    return { dispose: () => {} };
  };

  provider.resolveWebviewView(view as never);
  assert.equal(provider.isSurfaceVisible(), false, '隐藏视图不应作为目标');

  view.visible = true;
  visibilityChanged?.();
  assert.equal(provider.isSurfaceVisible(), true);
  assert.equal(provider.getLastActiveAt(), 1_000);

  now = 2_000;
  view.fire({ type: 'panelFocus' });
  assert.equal(provider.getLastActiveAt(), 2_000, '页面获得焦点应刷新活跃时间');
});
