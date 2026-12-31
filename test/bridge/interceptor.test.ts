// test/bridge/interceptor.test.ts — 图片降级拦截器集成测试（在真实构建产物上运行）
// 目的：直接把「内联后的 client.js」工厂放进一个最小浏览器沙箱（node:vm）执行，
// 模拟握手 + 附件捕获 + 被拒响应，验证 v0.3.0 图片降级的新行为（用户验收口径）：
//   ① 非视觉模型被拒 → 保存图片、改为「原文+图片地址」重发、用重发成功响应顶替被拒响应
//      （DSH 不再显示"不支持图像输入"报错），且不向上发任何 imageFallback 通知；
//   ② 视觉模型（成功响应）→ 原样透传，完全不动；
//   ③ 被拒但无落盘（未打开工作区）→ 回退原生被拒响应，绝不吞错误。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildBridgeClient } from '../../scripts/bridge-build.mjs';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** vm 沙箱内创建的对象原型来自另一个 realm：转成纯 JSON 值再做 deepEqual */
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

const REJECT_BODY = {
  rpcId: 'orig-1',
  result: {
    ok: false,
    error: {
      code: 'attachment-error',
      message: 'Model "x" does not support image input.',
      details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
    },
  },
};
const ACCEPT_BODY = { rpcId: 'orig-1', result: { ok: true, value: { accepted: true } } };

/** 构造并加载桥接工厂，返回可调用的沙箱句柄 */
function loadBridge(opts: {
  fetch: (input: unknown, init: any) => Promise<Response>
  openTimeout?: (expire: () => void) => void
  intervals?: {
    now?: () => number
    setInterval: (cb: () => void, ms: number) => number
    clearInterval: (id: number) => void
  }
  warn?: (...args: unknown[]) => void
  /** 「本轮改动」清单缓存桩：扩展宿主按 key 返回缓存 payload（undefined = 无缓存） */
  summaryCache?: (key: string) => unknown
  /** 模拟扩展对 snapshotTurn 的保存回执（indices = 实际保存的文件下标） */
  autoSnapshotAck?: boolean
  /** 模拟扩展对 snapshotStateQuery 的元数据回执（没有快照返回 []） */
  snapshotIndices?: (sessionId: string, seq: number) => number[]
  /** 模拟 DSH 客户端根上下文（uiWorkspace.selection / sessions.list 等），用于 cwd 相关测试 */
  ctx?: unknown
}) {
  const outDir = join(tmpdir(), 'dsh-bridge-it-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  // 静默构建（buildBridgeClient 会 console.log 一行，避免污染 node --test 的 TAP 流——
  // 与其它测试并行时可能导致 runner 反序列化失败（Unable to deserialize cloned data））
  const origLog = console.log;
  console.log = () => {};
  let built: string;
  try {
    built = buildBridgeClient({
      coreSource: join(process.cwd(), 'bridge-client', 'lib', 'core.js'),
      clientTemplate: join(process.cwd(), 'bridge-client', 'lib', 'client.js'),
      outDir,
    });
  } finally {
    console.log = origLog;
  }
  const code = readFileSync(built, 'utf8');

  // —— 最小浏览器沙箱 ——
  const windowListeners: Map<string, Set<(...a: any[]) => void>> = new Map();
  const docListeners: Map<string, Set<(...a: any[]) => void>> = new Map();
  const parentMessages: any[] = [];
  // document.getElementById 的桩注册表：ChangedFiles 卡片按 id 从隐藏 span 取路径
  const docElements = new Map<string, any>();
  let loadedPlugin: any = null;

  const emitWin = (type: string, data: unknown, source: unknown = parent, origin = 'vscode-webview://current') => {
    for (const fn of windowListeners.get(type) ?? []) fn({ data, source, origin });
  };
  const emitDoc = (type: string, ev: unknown) => {
    for (const fn of docListeners.get(type) ?? []) fn(ev);
  };

  // 父页面（扩展宿主）桩：落盘 saveImage 即回执 saveImageAck（模拟扩展写盘后回路径）。
  const parent = {
    postMessage(msg: any, _o?: string) {
      parentMessages.push(msg);
      if (msg?.kind === 'saveImage') {
        emitWin('message', { kind: 'saveImageAck', requestId: msg.requestId, ok: true, path: '/ws/' + msg.name });
      } else if (msg?.kind === 'deleteImages') {
        emitWin('message', { kind: 'deleteImagesAck', requestId: msg.requestId, ok: true });
      } else if (msg?.kind === 'cacheSummaryGet' && typeof msg.requestId === 'string') {
        // 「本轮改动」清单缓存：扩展宿主桩按 key 回放（无缓存时省略 payload）
        const cached = opts.summaryCache?.(msg.key);
        emitWin('message', cached === undefined
          ? { kind: 'cacheSummaryAck', requestId: msg.requestId }
          : { kind: 'cacheSummaryAck', requestId: msg.requestId, payload: cached });
      } else if (msg?.kind === 'snapshotTurn' && opts.autoSnapshotAck) {
        // 模拟扩展保存完一轮快照后的回执：之后点击应走快路径（不再向 Host 取 diff）
        emitWin('message', {
          kind: 'snapshotTurnAck', sessionId: msg.sessionId, seq: msg.seq,
          indices: Array.isArray(msg.files) ? msg.files.map((f: any) => f.index) : [],
        });
      } else if (msg?.kind === 'snapshotStateQuery' && typeof msg.requestId === 'string') {
        const indices = opts.snapshotIndices === undefined ? [] : opts.snapshotIndices(msg.sessionId, msg.seq);
        emitWin('message', {
          kind: 'snapshotStateAck', requestId: msg.requestId, sessionId: msg.sessionId, seq: msg.seq,
          indices: Array.isArray(indices) ? indices : [],
        });
      }
    },
  };

  const fakeWindow: Record<string, any> = {
    __ModuleLoader__: { load(cfg: any) { loadedPlugin = cfg; } },
    fetch: opts.fetch,
    __dshVscodeBridgeReady: false,
    addEventListener(type: string, fn: (...a: any[]) => void) {
      (windowListeners.get(type) ?? (windowListeners.set(type, new Set()).get(type)!)).add(fn);
    },
    removeEventListener(type: string, fn: (...a: any[]) => void) {
      windowListeners.get(type)?.delete(fn);
    },
    getSelection() { return null; },
    innerWidth: 1280,
    innerHeight: 800,
    // 「本轮改动」清单缓存按 location 解析相对 URL（DSH 客户端用 document 相对地址 fetch）
    location: { href: 'http://127.0.0.1:3080/?token=test', ancestorOrigins: ['vscode-webview://current'] },
    // 测试默认把「模型看完即删」的 TTL 设为 30ms：批次自动快速删除，避免测试结束时残留定时器
    __dshBridgeImageTtlMs: 30,
  };
  const fakeDocument: Record<string, any> = {
    addEventListener(type: string, fn: (...a: any[]) => void) {
      (docListeners.get(type) ?? (docListeners.set(type, new Set()).get(type)!)).add(fn);
    },
    removeEventListener(type: string, fn: (...a: any[]) => void) {
      docListeners.get(type)?.delete(fn);
    },
    activeElement: null,
    // ChangedFiles 卡片点击：文件绝对路径在 aria-describedby 指向的隐藏 span 里，
    // 桥接用 document.getElementById 取；测试按 id 注册桩元素。
    getElementById(id: string) { return docElements.get(id) ?? null; },
    // undo/redo 返回 false：模拟「React 受控输入框原生撤销栈为空」，强制走桥接手动手栈
    execCommand(cmd: string) { return cmd !== 'undo' && cmd !== 'redo'; },
    createElement() { return { textContent: '', style: {}, append() {}, setAttribute() {}, addEventListener() {} }; },
    head: { append() {} },
    body: { append() {} },
  };

  const sandbox: Record<string, any> = {
    window: fakeWindow,
    document: fakeDocument,
    navigator: { clipboard: {} },
    parent,
    btoa: (globalThis as any).btoa?.bind(globalThis),
    atob: (globalThis as any).atob?.bind(globalThis),
    Response: globalThis.Response,
    fetch: globalThis.fetch,
    // 浏览器原生 URL 在 vm 新上下文里不是内建全局：协议白名单（http/https/mailto）
    // 与「本轮改动」清单的 URL 解析都要用到 new URL(...)
    URL: globalThis.URL,
    // turn 快照 diff 的查询串用 URLSearchParams 构造，vm 沙箱同样不是内建全局
    URLSearchParams: globalThis.URLSearchParams,
    setTimeout: (cb: () => void, ms: number) =>
      ms === 10000 && opts.openTimeout ? opts.openTimeout(cb) : setTimeout(cb, ms),
    clearTimeout,
    setInterval: opts.intervals?.setInterval ?? setInterval,
    clearInterval: opts.intervals?.clearInterval ?? clearInterval,
    ...(opts.intervals?.now ? { Date: { now: opts.intervals.now } } : {}),
    // —— 撤销/重做测试用 DOM 桩 ——
    Event,
    HTMLTextAreaElement: {
      prototype: (() => {
        const proto: any = {};
        Object.defineProperty(proto, 'value', { get() { return this._v; }, set(v: string) { this._v = v; } });
        return proto;
      })(),
    },
    HTMLInputElement: {
      prototype: (() => {
        const proto: any = {};
        Object.defineProperty(proto, 'value', { get() { return this._v; }, set(v: string) { this._v = v; } });
        return proto;
      })(),
    },
    // 沙箱内 console：桥接的降级诊断行照常转发到 node console（调试可见），但
    // 用简单对象包裹，避免跨 realm console 对象参与 runner 的结果序列化
    console: {
      log: (...a: unknown[]) => console.log(...a),
      warn: opts.warn ?? ((...a: unknown[]) => console.warn(...a)),
      error: (...a: unknown[]) => console.error(...a),
    },
  };
  const ctx = createContext(sandbox);
  runInContext(code, ctx);

  assert.ok(loadedPlugin, '工厂应被 load 捕获');
  assert.equal(loadedPlugin.id, 'dsh-vscode-bridge');
  assert.ok(typeof loadedPlugin.factory === 'function');

  return {
    outDir,
    window: fakeWindow,
    document: fakeDocument,
    clipboard: sandbox.navigator.clipboard,
    windowListeners,
    docListeners,
    docElements,
    parentMessages,
    reapply: (mod: any) => mod.apply(opts.ctx),
    emitWin,
    emitDoc,
    /** 执行 factory 并返回 module.exports（应用实例）；opts.ctx 存在时同时调用 apply(ctx) 注入 DSH 上下文 */
    apply() {
      const req = (id: string) => { throw new Error('unexpected require: ' + id); };
      const mod = loadedPlugin.factory(req);
      if (opts.ctx !== undefined && mod && typeof mod.apply === 'function') mod.apply(opts.ctx);
      return mod;
    },
  };
}

// Node 没有浏览器的用户输入源。在原生 Event 实例上模拟浏览器分派的目标和可信标志。
function activation(type = 'click', extra: Record<string, unknown> = {}) {
  const event = new Event(type, { cancelable: true });
  const target = { closest: (selector: string) => selector.startsWith('button') ? target : null };
  for (const [key, value] of Object.entries({ target, isTrusted: true, button: 0, ...extra })) {
    Object.defineProperty(event, key, { value });
  }
  return event;
}

test('同 token 和根的重复 hello、重握手和插件重挂只注册并打开一次工作区', async () => {
  const calls: string[] = [];
  let dispose!: () => void;
  const services = new Map<string, unknown>([
    ['workspaces', { create: async ({ path }: { path: string }) => {
      calls.push('create ' + path);
      return { workspaceId: 'one' };
    } }],
    ['uiWorkspace', { openWorkspace: async (id: string) => { calls.push('open ' + id); } }],
  ]);
  const b = loadBridge({
    fetch: async () => jsonResponse({}),
    ctx: {
      get: (name: string) => services.get(name),
      effect(register: () => () => void) { dispose = register(); },
    },
  });
  try {
    const mod = b.apply();
    const hello = { kind: 'bridgeHello', token: 't', generation: 't:1', workspaceRoot: '/proj', bootstrapWorkspace: true };
    // 列表就绪后、发起注册前卸载，重挂时仍须处理同一绑定请求。
    b.emitWin('message', hello);
    dispose();
    b.reapply(mod);
    b.emitWin('message', hello);
    b.emitWin('message', hello);
    await new Promise(resolve => setImmediate(resolve));
    b.emitWin('message', { ...hello, generation: 't:2' });
    dispose();
    b.reapply(mod);
    b.emitWin('message', { ...hello, generation: 't:3' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['create /proj', 'open one']);
    assert.equal(b.parentMessages.filter(m => m.kind === 'workspaceBootstrapAck').length, 1);
    b.emitWin('message', { ...hello, token: 'next', generation: 'next:1' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['create /proj', 'open one', 'create /proj', 'open one']);
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('注册和打开工作区期间分别重挂，只由当前挂载接续操作和回执', async (t) => {
  let register!: (view: { workspaceId: string }) => void;
  const registration = new Promise<{ workspaceId: string }>(resolve => { register = resolve; });
  let finish!: () => void;
  const opening = new Promise<void>(resolve => { finish = resolve; });
  const calls: string[] = [];
  let dispose!: () => void;
  const services = new Map<string, unknown>([
    ['workspaces', { create() { calls.push('create'); return registration; } }],
    ['uiWorkspace', { openWorkspace() { calls.push('旧挂载打开'); } }],
  ]);
  const b = loadBridge({
    fetch: async () => jsonResponse({}),
    ctx: {
      get: (name: string) => services.get(name),
      effect(register: () => () => void) { dispose = register(); },
    },
  });
  t.after(() => { dispose(); rmSync(b.outDir, { recursive: true, force: true }); });
  const mod = b.apply();
  const hello = () => b.emitWin('message', {
    kind: 'bridgeHello', token: 't', workspaceRoot: '/proj', bootstrapWorkspace: true,
  });
  const acks = () => b.parentMessages.filter(m => m.kind === 'workspaceBootstrapAck');
  hello();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['create']);
  dispose();
  services.set('uiWorkspace', { openWorkspace(id: string) { calls.push('open ' + id); return opening; } });
  b.reapply(mod);
  hello();
  hello();
  register({ workspaceId: 'one' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['create', 'open one']);
  assert.equal(acks().length, 0);
  dispose();
  b.reapply(mod);
  hello();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(acks().length, 0);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plain(acks()), [{ kind: 'workspaceBootstrapAck', ok: true }]);
  hello();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['create', 'open one']);
  assert.equal(acks().length, 1);
});

test('同页替换工厂接续注册与导航，只有当前挂载回执，取消后不抢回选择', async (t) => {
  for (const canceled of [false, true]) {
    let register!: (view: { workspaceId: string }) => void;
    const registration = new Promise<{ workspaceId: string }>(resolve => { register = resolve; });
    let finish!: () => void;
    const opening = new Promise<void>(resolve => { finish = resolve; });
    let dispose!: () => void;
    let selected = 'previous';
    const calls: string[] = [];
    const services = new Map<string, unknown>([
      ['workspaces', { create() { calls.push('create'); return registration; } }],
      ['uiWorkspace', { openWorkspace() { calls.push('stale'); } }],
    ]);
    const b = loadBridge({
      fetch: async () => jsonResponse({}),
      ctx: {
        get: (name: string) => services.get(name),
        effect(register: () => () => void) { dispose = register(); },
      },
    });
    t.after(() => { dispose(); rmSync(b.outDir, { recursive: true, force: true }); });
    const hello = () => b.emitWin('message', {
      kind: 'bridgeHello', token: 't', workspaceRoot: '/proj', bootstrapWorkspace: true,
    });
    const acks = () => b.parentMessages.filter(m => m.kind === 'workspaceBootstrapAck');
    b.apply();
    hello();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['create']);
    dispose();
    services.set('uiWorkspace', {
      selection: { getSnapshot: () => ({ sessionId: selected }) },
      connectWorkspace() { throw new Error('不得绕开导航直接连接'); },
      async openWorkspace(...[id, beforeOpen]: [string, (id: string) => void]) {
        calls.push('open ' + id);
        await opening;
        if (canceled) return;
        beforeOpen('blank');
        selected = 'blank';
      },
    });
    b.apply();
    hello();
    register({ workspaceId: 'one' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['create', 'open one']);
    assert.equal(acks().length, 0);
    dispose();
    // 即使接手的是旧版接口，也须使用发起导航的服务所给出的结果。
    services.set('uiWorkspace', { openWorkspace() { calls.push('duplicate'); } });
    b.apply();
    hello();
    hello();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(acks().length, 0);
    if (canceled) selected = 'user-choice';
    finish();
    if (canceled) {
      dispose();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(acks().length, 0, '没有当前挂载时不得回执');
      services.delete('uiWorkspace'); // 已发起的导航即使没有新服务也只接续原结果。
      b.apply();
      hello();
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(selected, canceled ? 'user-choice' : 'blank');
    assert.deepEqual(plain(acks()), [canceled
      ? { kind: 'workspaceBootstrapAck', ok: false, reason: 'workspace navigation canceled' }
      : { kind: 'workspaceBootstrapAck', ok: true }]);
    hello();
    dispose();
    b.apply();
    hello();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['create', 'open one']);
    assert.equal(acks().length, 1);
  }
});

test('同页新工厂接手注册后，导航只用当前服务与已包含目标的就绪列表', async (t) => {
  for (const stage of ['列表替换', '列表超时', '仅替换导航服务', '服务缺失后注入']) {
    let register!: (view: { workspaceId: string }) => void;
    const registration = new Promise<{ workspaceId: string }>(resolve => { register = resolve; });
    const calls: string[] = [];
    const services = new Map<string, object>([
      ['workspaces', { create() { calls.push('create'); return registration; } }],
      ['uiWorkspace', { openWorkspace() { calls.push('stale'); } }],
    ]);
    let dispose!: () => void;
    let inject!: () => void;
    let now = 0;
    let nextId = 0;
    const timers = new Map<number, () => void>();
    const tick = () => { for (const cb of [...timers.values()]) cb(); };
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    const b = loadBridge({
      fetch: async () => jsonResponse({}),
      intervals: {
        now: () => now,
        setInterval(cb, ms) {
          assert.equal(ms, 100);
          timers.set(++nextId, cb);
          return nextId;
        },
        clearInterval(id) { timers.delete(id); },
      },
      ctx: {
        get(name: string) {
          const service = services.get(name);
          return service && { ...service }; // Cordis 不保证多次读取返回同一个代理。
        },
        inject(_names: string[], ready: () => void) { inject = ready; },
        effect(register: () => () => void) { dispose = register(); },
      },
    });
    t.after(() => { dispose(); rmSync(b.outDir, { recursive: true, force: true }); });
    const hello = () => b.emitWin('message', {
      kind: 'bridgeHello', token: 't', workspaceRoot: '/proj', bootstrapWorkspace: true,
    });
    const mount = () => {
      b.apply();
      hello();
    };
    const acks = () => b.parentMessages.filter(m => m.kind === 'workspaceBootstrapAck');
    const assertPending = () => {
      assert.deepEqual(calls, ['create'], stage);
      assert.equal(acks().length, 0, stage);
    };
    mount();
    await flush();
    assertPending();
    dispose();
    const waitForLists = stage.startsWith('列表');
    let phase = waitForLists ? 'pending' : 'ready';
    let items = [{ workspaceId: 'one' }];
    services.set('workspaces', {
      list: { getSnapshot: () => ({ phase, items }) },
      create() { calls.push('duplicate'); return registration; },
    });
    mount();
    await flush();
    const navigation = { openWorkspace(id: string) { calls.push('open ' + id); } };
    if (stage === '仅替换导航服务') services.set('uiWorkspace', navigation);
    if (stage === '服务缺失后注入') services.delete('uiWorkspace');
    register({ workspaceId: 'one' });
    await flush();
    if (waitForLists) {
      assertPending();
      assert.equal(timers.size, 1);
      phase = 'ready';
      items = [{ workspaceId: 'other' }];
      tick();
      await flush();
      assertPending();
      // 轮询读到目标后、等待方恢复前，另一个服务又被替换。
      now = 3900;
      items = [{ workspaceId: 'one' }];
      tick();
      let sessionPhase = 'pending';
      services.set('sessions', { list: { getSnapshot: () => ({ phase: sessionPhase }) } });
      services.set('uiWorkspace', navigation);
      inject();
      inject();
      await flush();
      assertPending();
      assert.equal(timers.size, 1);
      if (stage === '列表超时') {
        now = 4000;
        tick();
        await flush();
        assert.equal(timers.size, 0);
        assert.deepEqual(calls, ['create']);
        assert.deepEqual(plain(acks()), [{ kind: 'workspaceBootstrapAck', ok: false, reason: 'workspace lists not ready' }]);
        sessionPhase = 'ready';
        inject();
        inject();
        await flush();
        assert.deepEqual(calls, ['create']);
        assert.equal(acks().length, 1);
        hello();
        await flush();
        assert.deepEqual(calls, ['create', 'open one']);
        assert.deepEqual(acks().map(m => m.ok), [false, true]);
        continue;
      }
      sessionPhase = 'ready';
      tick();
    } else if (stage === '服务缺失后注入') {
      assertPending();
      services.set('uiWorkspace', navigation);
      inject();
      inject();
    }
    await flush();
    assert.equal(timers.size, 0, stage);
    assert.deepEqual(calls, ['create', 'open one'], stage);
    assert.deepEqual(plain(acks()), [{ kind: 'workspaceBootstrapAck', ok: true }], stage);
  }
});

test('工作区绑定按页面、token 和根目录隔离，旧版单参数导航仍可完成', async (t) => {
  for (let page = 0; page < 2; page++) {
    const calls: string[] = [];
    let dispose!: () => void;
    const services = new Map<string, unknown>([
      ['workspaces', { create({ path }: { path: string }) { calls.push('create ' + path); return { workspaceId: path }; } }],
      ['uiWorkspace', { openWorkspace(id: string) { calls.push('open ' + id); } }],
    ]);
    const b = loadBridge({
      fetch: async () => jsonResponse({}),
      ctx: {
        get: (name: string) => services.get(name),
        effect(register: () => () => void) { dispose = register(); },
      },
    });
    t.after(() => { dispose(); rmSync(b.outDir, { recursive: true, force: true }); });
    const targets = page === 0 ? [['t', '/proj']] : [['t', '/proj'], ['next', '/proj'], ['next', '/other']];
    for (const [token, workspaceRoot] of targets) {
      if (calls.length) dispose();
      b.apply();
      b.emitWin('message', { kind: 'bridgeHello', token, workspaceRoot, bootstrapWorkspace: true });
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(calls, targets.flatMap(([, root]) => ['create ' + root, 'open ' + root]));
    const acks = b.parentMessages.filter(m => m.kind === 'workspaceBootstrapAck');
    assert.deepEqual(acks.map(m => m.ok), targets.map(() => true));
  }
});

test('工作区注册或打开失败后仅重试失败步骤，过期请求不得打开或回执', async (t) => {
  let register!: (view: { workspaceId: string }) => void;
  const pending = new Promise<{ workspaceId: string }>(resolve => { register = resolve; });
  let creates = 0;
  const opened: string[] = [];
  const services = new Map<string, unknown>([
    ['workspaces', { async create() {
      if (++creates === 1) return pending;
      if (creates === 2) throw new Error('registration failed');
      return { workspaceId: 'new' };
    } }],
    ['uiWorkspace', { async openWorkspace(id: string) {
      opened.push(id);
      if (opened.length <= 2) throw new Error('open failed');
    } }],
  ]);
  let dispose!: () => void;
  let inject!: () => void;
  const b = loadBridge({
    fetch: async () => jsonResponse({}),
    ctx: {
      get: (name: string) => services.get(name),
      inject(_names: string[], ready: () => void) { inject = ready; },
      effect(register: () => () => void) { dispose = register(); },
    },
  });
  t.after(() => { dispose(); rmSync(b.outDir, { recursive: true, force: true }); });
  b.apply();
  const hello = (token: string) => b.emitWin('message', {
    kind: 'bridgeHello', token, workspaceRoot: '/proj', bootstrapWorkspace: true,
  });
  const acks = () => b.parentMessages.filter(m => m.kind === 'workspaceBootstrapAck');
  hello('old');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creates, 1);
  hello('new');
  register({ workspaceId: 'old' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, []);
  assert.deepEqual(plain(acks()), [{ kind: 'workspaceBootstrapAck', ok: false, reason: 'Error: registration failed' }]);
  inject();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creates, 2);
  assert.deepEqual(opened, []);
  assert.equal(acks().length, 1);
  hello('new');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creates, 3);
  assert.deepEqual(opened, ['new']);
  assert.deepEqual(plain(acks()[1]), { kind: 'workspaceBootstrapAck', ok: false, reason: 'Error: open failed' });
  inject();
  inject();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creates, 3);
  assert.deepEqual(opened, ['new']);
  assert.equal(acks().length, 2);
  hello('new');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creates, 3);
  assert.deepEqual(opened, ['new', 'new']);
  assert.deepEqual(plain(acks()[2]), { kind: 'workspaceBootstrapAck', ok: false, reason: 'Error: open failed' });
  dispose();
  b.apply();
  hello('new');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creates, 3);
  assert.deepEqual(opened, ['new', 'new', 'new']);
  assert.deepEqual(acks().map(m => m.ok), [false, false, false, true]);
});

test('精确打开相对路径时，已选会话缺少 cwd 不得回落到工作区根', (t) => {
  let selected = 'B';
  const byId: Record<string, { cwd: string }> = { A: { cwd: '/A' } };
  let service: any;
  let dispose!: () => void;
  const b = loadBridge({
    fetch: async () => jsonResponse({}),
    openTimeout: () => {},
    ctx: {
      uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: selected }) } },
      sessions: { list: { getSnapshot: () => ({ byId }) } },
      reflect: { provide(_name: string, value: unknown) { service = value; return () => {}; } },
      effect(register: () => () => void) { dispose = register(); },
    },
  });
  t.after(() => { dispose(); rmSync(b.outDir, { recursive: true, force: true }); });
  b.apply();
  b.emitWin('message', { kind: 'bridgeHello', token: 't', generation: 't:1', exactOpenFile: 1, workspaceRoot: '/A' });
  const relative = { kind: 'file', path: 'same.ts' };
  const opens = () => b.parentMessages.filter(m => m.kind === 'openFile');
  const event = activation('keydown', { key: 'Enter' });
  assert.equal(service.tryOpen(relative, event), false);
  assert.equal(event.defaultPrevented, false);
  assert.equal(service.tryOpen({ ...relative, sessionId: 'B' }, activation()), false);
  assert.equal(opens().length, 0);
  assert.equal(service.tryOpen({ ...relative, cwd: '/explicit' }, activation()), true);
  assert.equal(service.tryOpen({ ...relative, path: '/abs/same.ts' }, activation()), true);
  byId.B = { cwd: '/B' };
  assert.equal(service.tryOpen(relative, event), true);
  selected = '';
  assert.equal(service.tryOpen(relative, activation()), true);
  assert.deepEqual(opens().map(m => m.request.cwd), ['/explicit', undefined, '/B', undefined]);
  for (const { requestId } of opens()) b.emitWin('message', { kind: 'openFileAck', generation: 't:1', requestId, ok: true });
});

test('Cordis 注册抛错时恢复工厂绑定，同一模块可重新挂载和卸载', (t) => {
  const fetch = async () => jsonResponse({});
  const b = loadBridge({ fetch });
  t.after(() => rmSync(b.outDir, { recursive: true, force: true }));
  const writeText = b.clipboard.writeText = async () => {};
  const mod = b.apply();
  const conflict = new Error('service already registered');
  let fail = true;
  let dispose!: () => void;
  let service: any;
  const ctx = {
    reflect: { provide(_name: string, value: unknown) {
      if (fail) throw conflict;
      service = value;
      return () => { service = undefined; };
    } },
    effect(register: () => () => void) { dispose = register(); },
  };
  const assertRestored = () => {
    assert.equal(b.window.fetch, fetch);
    assert.equal(b.clipboard.writeText, writeText);
    for (const listeners of [...b.windowListeners.values(), ...b.docListeners.values()]) assert.equal(listeners.size, 0);
  };
  assert.notEqual(b.window.fetch, fetch);
  assert.notEqual(b.clipboard.writeText, writeText);
  assert.throws(() => mod.apply(ctx), (err: unknown) => err === conflict);
  assertRestored();
  fail = false;
  mod.apply(ctx);
  assert.equal(service.version, 1);
  assert.notEqual(b.window.fetch, fetch);
  assert.notEqual(b.clipboard.writeText, writeText);
  assert.equal(b.windowListeners.get('message')?.size, 1);
  assert.equal(b.docListeners.get('click')?.size, 1);
  dispose();
  assert.equal(service, undefined);
  assertRestored();
});

test('Cordis 跨插件可选服务：握手、可信激活、ACK/超时单次结算、卸载', () => {
  const services = new Map<string, any>();
  const consumer = { get: (name: string) => services.get(name) };
  const get = () => consumer.get('dshLocalFileOpenerV1');
  let dispose!: () => void;
  let timeout!: () => void;
  const warnings: unknown[][] = [];
  const b = loadBridge({
    fetch: async () => jsonResponse({}),
    warn: (...args) => warnings.push(args),
    openTimeout: fn => { timeout = fn; },
    ctx: {
      reflect: { provide(name: string, service: unknown) {
        services.set(name, service);
        return () => services.delete(name);
      } },
      effect(register: () => () => void) { dispose = register(); },
    },
  });
  try {
    assert.equal(get(), undefined);
    const originalFetch = b.window.fetch;
    const mod = b.apply();
    const service = get();
    assert.equal(service.version, 1);
    const request = { kind: 'file', path: 'a.ts', cwd: '/ws', sessionId: 's', line: 2, column: 4 };
    const click = activation();
    const hello = { kind: 'bridgeHello', token: 't', generation: 't:1', exactOpenFile: 1 };
    assert.equal(service.tryOpen(request, click), false);
    b.emitWin('message', hello, {});
    b.emitWin('message', hello, undefined, 'vscode-webview://other');
    b.emitWin('message', hello, undefined, 'https://example.com');
    assert.equal(service.tryOpen(request, click), false);
    b.emitWin('message', { kind: 'bridgeHello', token: 't' });
    assert.equal(service.tryOpen(request, click), false);
    b.emitWin('message', hello);
    assert.equal(service.tryOpen(request), false);
    assert.equal(service.tryOpen(request, { type: 'click', button: 0, isTrusted: true, target: click.target }), false);
    const forged = Object.create(Event.prototype, Object.getOwnPropertyDescriptors({
      type: 'click', button: 0, isTrusted: true, target: click.target, currentTarget: null,
    }));
    assert.equal(service.tryOpen(request, forged), false);
    assert.equal(service.tryOpen(request, new Event('click')), false);
    for (const extra of [{ isTrusted: false }, { button: 1 }, { ctrlKey: true }, { type: 'mousemove' },
      { target: { closest: (selector: string) => selector === '[aria-haspopup]' } }]) {
      assert.equal(service.tryOpen(request, activation('click', extra)), false);
    }
    for (const extra of [{ repeat: true }, { shiftKey: true }, { target: null }, { key: 'Escape' },
      { target: { closest: () => true } }, { target: { closest: () => null } }]) {
      assert.equal(service.tryOpen(request, activation('keydown', { key: 'Enter', ...extra })), false);
    }
    assert.equal(service.tryOpen({ ...request, endLine: 4 }, click), false);
    const opens = () => b.parentMessages.filter(m => m.kind === 'openFile');
    assert.equal(opens().length, 0);
    assert.equal(service.tryOpen(request, click), true);
    const first = opens()[0];
    assert.equal(first.version, 2);
    assert.deepEqual(plain(first.request), request);
    const ack = { kind: 'openFileAck', generation: 't:1', requestId: first.requestId, ok: false, error: 'denied' };
    b.emitWin('message', { ...ack, generation: 'old' });
    assert.equal(warnings.length, 0);
    b.emitWin('message', ack);
    b.emitWin('message', ack);
    timeout();
    assert.equal(warnings.length, 1);
    const enter = activation('keydown', { key: 'Enter' });
    assert.equal(service.tryOpen({ kind: 'image', path: '/ws/photo' }, enter), true);
    assert.ok(enter.defaultPrevented);
    assert.equal(service.tryOpen(request, enter), false);
    timeout();
    b.emitWin('message', { ...ack, requestId: opens()[1].requestId });
    assert.equal(warnings.length, 2);
    const space = activation('keydown', { key: ' ' });
    assert.equal(service.tryOpen(request, space), true);
    assert.ok(space.defaultPrevented);
    assert.equal(service.tryOpen(request, space), false);
    b.emitWin('message', { ...ack, requestId: opens()[2].requestId, ok: true });
    timeout();
    assert.equal(warnings.length, 2);
    assert.equal(opens().length, 3);
    b.emitWin('pagehide', {});
    assert.equal(service.tryOpen(request, activation()), false);
    dispose();
    assert.equal(get(), undefined);
    assert.equal(b.window.fetch, originalFetch);
    for (const listeners of [...b.windowListeners.values(), ...b.docListeners.values()]) assert.equal(listeners.size, 0);
    const count = b.parentMessages.length;
    b.emitWin('message', hello);
    assert.equal(b.parentMessages.length, count);
    b.reapply(mod);
    assert.equal(b.parentMessages.at(-1).kind, 'bridgeReady');
    assert.equal(get().tryOpen(request, activation()), false);
    assert.equal(b.docListeners.get('click')?.size, 1);
    assert.equal(b.windowListeners.get('message')?.size, 1);
    b.emitWin('message', { ...hello, generation: 't:2' });
    assert.equal(service.tryOpen(request, activation()), false);
    assert.equal(get().tryOpen(request, activation()), true);
    assert.equal(opens().length, 4);
    b.emitWin('message', { ...ack, generation: 't:2', requestId: opens()[3].requestId, ok: true });
    dispose();
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('被拒（非视觉模型）→ 保存图片、图片改为地址重发、返回成功响应且无通知', async () => {
  const calls: { input: unknown; init: any }[] = [];
  let servedOriginal = false;
  const fakeRealFetch = async (input: unknown, init: any) => {
    calls.push({ input, init });
    if (!servedOriginal) {
      servedOriginal = true;
      return jsonResponse(REJECT_BODY); // 第 1 次：原始含图请求 → 被拒
    }
    return jsonResponse(ACCEPT_BODY);   // 第 2 次：降级重发 → 成功
  };

  const b = loadBridge({ fetch: fakeRealFetch });
  try {
    b.apply(); // 执行工厂：完成所有监听绑定与 fetch 接管

    // 握手：携带 imageFallback=true 激活降级
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    assert.equal(b.parentMessages.length, 1, '握手应回执 bridgeAck');
    assert.equal(b.parentMessages[0].kind, 'bridgeAck');

    // 捕获一张图片（模拟对话框选择文件）
    const file = {
      name: 'photo.png',
      size: 3,
      lastModified: 42,
      type: 'image/png',
      arrayBuffer: async () => new Uint8Array([1, 2, 3]),
    };
    b.emitDoc('change', { target: { files: [file] } });
    await new Promise((r) => setTimeout(r, 10)); // 等 btoa 微任务完成

    // 模拟 DSH 发送含图 prompt（父页面桩会自动回执 saveImageAck）
    const promptBody = JSON.stringify({
      type: 'client-request',
      rpcId: 'orig-1',
      method: 'session.prompt',
      payload: {
        sessionId: 's1',
        mode: 'queue',
        content: [{ type: 'text', text: '这是什么？' }, { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'a.png' }],
      },
    });
    const out = await b.window.fetch('http://127.0.0.1:3080/api/prompt', { method: 'POST', body: promptBody, headers: { 'content-type': 'application/json' } });

    // ① 返回给 DSH 的是「成功」响应（顶替被拒），且 rpcId 回写为原请求
    const json = await out.json();
    assert.equal(json.rpcId, 'orig-1', '交回响应的 rpcId 应为原请求');
    assert.equal(json.result.ok, true, '交回响应应为成功（不再报"不支持图像输入"）');
    assert.equal(json.result.value.accepted, true);
    assert.equal(out.status, 200);

    // ② DSH 侧应发起两次真实 fetch：原始（含图）+ 降级重发（纯文本图片地址）
    assert.equal(calls.length, 2, '应恰好一次原始 + 一次重发');
    const originalBody = JSON.parse(calls[0].init.body);
    const resendBody = JSON.parse(calls[1].init.body);
    // 原始请求不被篡改（仍是原 rpcId + 图片块）
    assert.equal(originalBody.type, 'client-request');
    assert.equal(originalBody.method, 'session.prompt');
    assert.equal(originalBody.rpcId, 'orig-1');
    assert.ok(originalBody.payload.content.some((x: any) => x.type === 'image'));
    // 重发：保留线格式 type/method（否则服务器 bad-request 拒绝）、新 rpcId、保留 sessionId/mode、内容为「原文 + 图片：路径」且不再含图片块
    assert.equal(resendBody.type, 'client-request', '重发必须保留 type=client-request');
    assert.equal(resendBody.method, 'session.prompt', '重发必须保留 method=session.prompt');
    assert.match(resendBody.rpcId, /^vsc-fb-/);
    assert.equal(resendBody.payload.sessionId, 's1');
    assert.equal(resendBody.payload.mode, 'queue');
    assert.ok(Array.isArray(resendBody.payload.content) && resendBody.payload.content.length === 1);
    assert.equal(resendBody.payload.content[0].type, 'text');
    assert.ok(resendBody.payload.content[0].text.includes('这是什么？'), '应保留用户原文');
    assert.match(resendBody.payload.content[0].text, /图片一：\S+dsh-imgcache-\S+\.png/, '应以「图片一：<绝对路径>」形式随消息发出');

    // ③ 请求过 saveImage 落盘（带图像数据，父桩回执了路径）
    const saveReqs = b.parentMessages.filter((m) => m.kind === 'saveImage');
    assert.equal(saveReqs.length, 1);
    assert.ok(typeof saveReqs[0].dataB64 === 'string' && saveReqs[0].dataB64.length > 0);
    assert.match(saveReqs[0].name, /^dsh-imgcache-/);

    // ④ 绝不向上发 imageFallback 通知（全程无感）
    assert.ok(!b.parentMessages.some((m) => m.kind === 'imageFallback'), '不应发送 imageFallback 通知');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('视觉模型（成功响应）→ 原样透传，不重发、不落盘、不通知', async () => {
  const calls: { input: unknown; init: any }[] = [];
  const fakeRealFetch = async (input: unknown, init: any) => {
    calls.push({ input, init });
    return jsonResponse(ACCEPT_BODY); // 模型支持图像 → 成功
  };
  const b = loadBridge({ fetch: fakeRealFetch });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const promptBody = JSON.stringify({
      type: 'client-request', rpcId: 'orig-9', method: 'session.prompt',
      payload: { sessionId: 's2', content: [{ type: 'image' }, { type: 'text', text: '看图' }] },
    });
    const out = await b.window.fetch('/api/prompt', { method: 'POST', body: promptBody });
    const json = await out.json();
    assert.equal(json.result.ok, true);
    assert.equal(calls.length, 1, '成功路径不应触发重发');
    assert.ok(!b.parentMessages.some((m) => m.kind === 'saveImage'), '成功路径不应落盘');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('被拒但无图片缓存（未打开工作区）→ 回退原生被拒响应，不吞错误', async () => {
  const fakeRealFetch = async (_input: unknown, _init: any) => jsonResponse(REJECT_BODY);
  const b = loadBridge({ fetch: fakeRealFetch });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    // 未捕获任何图片（imageCache 为空）直接发含图请求
    const promptBody = JSON.stringify({
      type: 'client-request', rpcId: 'orig-3', method: 'session.prompt',
      payload: { sessionId: 's3', content: [{ type: 'image' }] },
    });
    const out = await b.window.fetch('/api/prompt', { method: 'POST', body: promptBody });
    const json = await out.json();
    // 保持原生：返回的是被拒响应（用户在 DSH 里能看到原始报错，不静默吞掉）
    assert.equal(json.result.ok, false);
    assert.equal(json.result.error.code, 'attachment-error');
    assert.ok(!b.parentMessages.some((m) => m.kind === 'saveImage'), '无缓存不应落盘');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('多条历史缓存时只降级本条消息的图片：按序标注 图片一/图片二、用后消费，不再重复引用', async () => {
  const calls: { input: unknown; init: any }[] = [];
  // 模拟服务端：含图请求被拒（非视觉模型），纯文本重发成功
  const fakeRealFetch = async (input: unknown, init: any) => {
    calls.push({ input, init });
    let body: any = {};
    try { body = JSON.parse(init.body || '{}'); } catch {}
    const content = body.payload && body.payload.content;
    const hasImage = Array.isArray(content) && content.some((c: any) => c && c.type === 'image');
    return jsonResponse(hasImage ? REJECT_BODY : ACCEPT_BODY);
  };
  const b = loadBridge({ fetch: fakeRealFetch });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    // 捕获 3 张（A/B/C）
    const mkFile = (name: string) => ({ name, size: name.length, lastModified: 1, type: 'image/png', arrayBuffer: async () => new Uint8Array([1, 2, 3]) });
    b.emitDoc('change', { target: { files: [mkFile('A.png'), mkFile('B.png'), mkFile('C.png')] } });
    await new Promise((r) => setTimeout(r, 20));

    // 第 1 次发送：本条消息只含 A、B 两张
    const body1 = JSON.stringify({
      type: 'client-request', rpcId: 'm1', method: 'session.prompt',
      payload: { sessionId: 's1', mode: 'queue',
        content: [{ type: 'text', text: '看看' }, { type: 'image', name: 'A.png', data: 'x' }, { type: 'image', name: 'B.png', data: 'y' }] },
    });
    const out1 = await b.window.fetch('/api/prompt', { method: 'POST', body: body1 });
    assert.equal((await out1.json()).result.ok, true);
    // 恰好 2 次 fetch：原始(含图) + 重发(纯文本)
    assert.equal(calls.length, 2);
    const text1 = JSON.parse(calls[1].init.body).payload.content[0].text;
    assert.match(text1, /图片一：\S*dsh-imgcache-[^\n]*\.png/m, '应按序标为图片一');
    assert.match(text1, /图片二：\S*dsh-imgcache-[^\n]*\.png/m, '应按序标为图片二');
    assert.ok(!/图片[三四五]/m.test(text1), '不应引用本条消息外的图片');
    const saves1 = b.parentMessages.filter((m) => m.kind === 'saveImage');
    assert.equal(saves1.length, 2, '只应落盘本条消息的 2 张');

    // 第 2 次发送：只含 C —— A/B 已被消费，不应再被重复引用
    const body2 = JSON.stringify({
      type: 'client-request', rpcId: 'm2', method: 'session.prompt',
      payload: { sessionId: 's1', mode: 'queue',
        content: [{ type: 'text', text: '再发' }, { type: 'image', name: 'C.png', data: 'z' }] },
    });
    const out2 = await b.window.fetch('/api/prompt', { method: 'POST', body: body2 });
    assert.equal((await out2.json()).result.ok, true);
    assert.equal(calls.length, 4);
    const text2 = JSON.parse(calls[3].init.body).payload.content[0].text;
    assert.match(text2, /图片一：\S*dsh-imgcache-[^\n]*\.png/m, 'C 应标为图片一');
    assert.ok(!/图片二/m.test(text2), 'C 只有一张，不应出现第二行');
    // 不重复引用第 1 次落盘的 A/B 文件
    for (const s of saves1) {
      assert.ok(!text2.includes(s.name), '不得重复引用上一轮已消费的临时文件 ' + s.name);
    }
    assert.equal(b.parentMessages.filter((m) => m.kind === 'saveImage').length, 3, '本轮新增只落盘 1 张');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('会话新建/切换时删除上一对话已落盘的临时图片（对话终止清理）', async () => {
  const calls: { input: unknown; init: any }[] = [];
  // 含图请求被拒（触发降级落盘），纯文本/其它成功
  const fakeRealFetch = async (input: unknown, init: any) => {
    calls.push({ input, init });
    let body: any = {};
    try { body = JSON.parse(init.body || '{}'); } catch {}
    const content = body.payload && body.payload.content;
    const hasImage = Array.isArray(content) && content.some((c: any) => c && c.type === 'image');
    return jsonResponse(hasImage ? REJECT_BODY : ACCEPT_BODY);
  };
  const b = loadBridge({ fetch: fakeRealFetch });
  try {
    // TTL 放大（须在工厂执行前设置，工厂在 apply 时读取该覆盖值），
    // 避免测试期间定时器自动删除干扰「会话新建触发删除」的计数断言
    b.window.__dshBridgeImageTtlMs = 60000;
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    // 会话 s1：发一张图 → 被拒 → 落盘 1 张到工作区
    const mkFile = (name: string) => ({ name, size: 3, lastModified: 7, type: 'image/png', arrayBuffer: async () => new Uint8Array([1, 2, 3]) });
    b.emitDoc('change', { target: { files: [mkFile('s1.png')] } });
    await new Promise((r) => setTimeout(r, 20));
    const bodyP = JSON.stringify({
      type: 'client-request', rpcId: 'p1', method: 'session.prompt',
      payload: { sessionId: 's1', content: [{ type: 'text', text: 'hi' }, { type: 'image', name: 's1.png', data: 'x' }] },
    });
    const out1 = await b.window.fetch('/api/prompt', { method: 'POST', body: bodyP });
    assert.equal((await out1.json()).result.ok, true);
    const saves = b.parentMessages.filter((m) => m.kind === 'saveImage');
    assert.equal(saves.length, 1);
    const savedPath = '/ws/' + saves[0].name;

    // 新建会话 → 应删除上一对话（s1）已落盘的临时图片
    const createBody = JSON.stringify({
      type: 'client-request', rpcId: 'c1', method: 'session.create', payload: { workspaceId: 'w' },
    });
    await b.window.fetch('/api/session.create', { method: 'POST', body: createBody });
    const dels = b.parentMessages.filter((m) => m.kind === 'deleteImages');
    assert.equal(dels.length, 1, '会话新建时应发起一次删除清理');
    assert.ok(Array.isArray(dels[0].paths) && dels[0].paths.includes(savedPath), '应删除上一对话落盘的临时图片 ' + savedPath);
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('模型看完即删：下一条消息只删除更早批次（保留最新批）；TTL 到期自动删除', async () => {
  const calls: { input: unknown; init: any }[] = [];
  const fakeRealFetch = async (input: unknown, init: any) => {
    calls.push({ input, init });
    let body: any = {};
    try { body = JSON.parse(init.body || '{}'); } catch {}
    // 两代线格式都要能识别含图请求（≤0.1.1 payload.content / ≥0.1.2 payload.args.request.content）
    const content = body?.payload?.args?.request?.content ?? body?.payload?.content;
    const hasImage = Array.isArray(content) && content.some((c: any) => c && c.type === 'image');
    return jsonResponse(hasImage ? REJECT_BODY : ACCEPT_BODY);
  };
  const b = loadBridge({ fetch: fakeRealFetch });
  try {
    // 本用例把 TTL 放大到 300ms（须在工厂执行前设置），既验证 TTL 自动删，又避免与断言竞态
    b.window.__dshBridgeImageTtlMs = 300;
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const mkFile = (name: string, size: number) => ({ name, size, lastModified: 7, type: 'image/png', arrayBuffer: async () => new Uint8Array(size) });
    const sendImage = async (rpcId: string, name: string, data: string) => {
      const body = JSON.stringify({
        type: 'client-request', rpcId, method: 'session.prompt',
        payload: { sessionId: 's9', content: [{ type: 'image', name, data }] },
      });
      const out = await b.window.fetch('/api/prompt', { method: 'POST', body });
      assert.equal((await out.json()).result.ok, true);
      const saves = b.parentMessages.filter((m) => m.kind === 'saveImage');
      return '/ws/' + saves[saves.length - 1].name;
    };
    // 批 1
    b.emitDoc('change', { target: { files: [mkFile('m1.png', 3)] } });
    await new Promise((r) => setTimeout(r, 20));
    const p1 = await sendImage('q1', 'm1.png', 'x');
    // 批 2
    b.emitDoc('change', { target: { files: [mkFile('m2.png', 4)] } });
    await new Promise((r) => setTimeout(r, 20));
    const p2 = await sendImage('q2', 'm2.png', 'y');
    // 消息 3（纯文本）→ 删除更早批次（批 1），保留最新批（批 2）：
    // DSH ≥0.1.2 的 queue 模式允许模型仍在跑时继续发消息，最新批可能仍在被读取
    const body3 = JSON.stringify({
      type: 'client-request', rpcId: 'q3', method: 'session.prompt',
      payload: { sessionId: 's9', content: [{ type: 'text', text: '继续' }] },
    });
    await b.window.fetch('/api/prompt', { method: 'POST', body: body3 });
    const dels = b.parentMessages.filter((m) => m.kind === 'deleteImages');
    assert.ok(dels.some((d) => d.paths.includes(p1)), '更早批次应被删除 ' + p1);
    assert.ok(!dels.some((d) => d.paths.includes(p2)), '最新批必须保留（可能仍在被模型读取）' + p2);
    // TTL（300ms）到期 → 最新批自动删除
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(
      b.parentMessages.some((m) => m.kind === 'deleteImages' && m.paths.includes(p2)),
      'TTL 到期应自动删除最新批 ' + p2,
    );
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('DSH ≥0.1.2 线格式全链路：payload.args.request.content + session/attachment-invalid 拒绝码 → 落盘并重发（新格式）', async () => {
  const calls: { input: unknown; init: any }[] = [];
  const MODERN_REJECT = {
    type: 'server-response',
    rpcId: 'orig-1',
    result: {
      ok: false,
      error: {
        code: 'session/attachment-invalid',
        message: 'Model "x" does not support image input.',
        details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
      },
    },
  };
  const fakeRealFetch = async (input: unknown, init: any) => {
    calls.push({ input, init });
    let body: any = {};
    try { body = JSON.parse(init.body || '{}'); } catch {}
    const content = body?.payload?.args?.request?.content;
    const hasImage = Array.isArray(content) && content.some((c: any) => c && c.type === 'image');
    return jsonResponse(hasImage ? MODERN_REJECT : { type: 'server-response', rpcId: 'x', result: { ok: true, value: { accepted: true } } });
  };
  const b = loadBridge({ fetch: fakeRealFetch });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const imgB64 = Buffer.from([9, 8, 7]).toString('base64');
    b.emitDoc('change', {
      target: { files: [{ name: 'modern.png', size: 3, lastModified: 11, type: 'image/png', arrayBuffer: async () => new Uint8Array([9, 8, 7]) }] },
    });
    await new Promise((r) => setTimeout(r, 20));
    // 0.1.2 请求：斜杠端点 + payload.args.request
    const promptBody = JSON.stringify({
      type: 'client-request', rpcId: 'modern-1', method: 'session/prompt',
      payload: { args: { request: {
        requestId: 'req-1', sessionId: 's-modern', mode: 'queue',
        content: [{ type: 'image', mediaType: 'image/png', data: imgB64, name: 'modern.png' }, { type: 'text', text: '看看这张' }],
      } } },
    });
    const out = await b.window.fetch('/api/session/prompt', { method: 'POST', body: promptBody });
    const json = await out.json();
    assert.equal(json.result.ok, true, '应返回重发成功响应（DSH 视为发送成功）');
    assert.equal(json.rpcId, 'modern-1', '响应 rpcId 应改写回原请求');
    assert.equal(calls.length, 2, '应触发一次重发');
    // 落盘：内容应为捕获到的图片字节
    const saves = b.parentMessages.filter((m) => m.kind === 'saveImage');
    assert.equal(saves.length, 1, '0.1.2 格式的图片应被落盘');
    assert.equal(saves[0].dataB64, imgB64, '落盘内容应为本条消息的图片字节');
    // 重发体：仍是斜杠端点 + args.request，content 替换为纯文本（含图片路径），其余字段保留
    const resent = JSON.parse(calls[1].init.body);
    assert.equal(resent.method, 'session/prompt', '重发必须保留 0.1.2 的斜杠端点');
    assert.equal(resent.payload.args.request.sessionId, 's-modern', '业务字段应保留');
    assert.equal(resent.payload.args.request.requestId, 'req-1', 'requestId 必须保留（DSH 靠它观测 echo）');
    assert.equal(resent.payload.args.request.mode, 'queue');
    assert.equal(resent.payload.args.request.content.length, 1);
    assert.equal(resent.payload.args.request.content[0].type, 'text');
    assert.ok(resent.payload.args.request.content[0].text.includes('/ws/'), '重发文本应包含落盘路径');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('Critical 回归：视觉成功路径消费缓存后，同名新图不会被旧缓存顶替（静默发错图）', async () => {
  const calls: { input: unknown; init: any }[] = [];
  const fakeRealFetch = async (input: unknown, init: any) => {
    calls.push({ input, init });
    let body: any = {};
    try { body = JSON.parse(init.body || '{}'); } catch {}
    const content = body?.payload?.content ?? body?.payload?.args?.request?.content;
    const hasImage = Array.isArray(content) && content.some((c: any) => c && c.type === 'image');
    // 第一条（视觉模型）：成功；第二条（切到非视觉模型）：拒绝
    return jsonResponse(hasImage && calls.length > 1 ? REJECT_BODY : ACCEPT_BODY);
  };
  const b = loadBridge({ fetch: fakeRealFetch });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const OLD = Buffer.from([1, 1, 1]).toString('base64');
    const NEW = Buffer.from([2, 2, 2, 2]).toString('base64');
    // 第一次上传 dup.png（旧内容）→ 视觉模型成功 → 缓存应被消费
    b.emitDoc('change', {
      target: { files: [{ name: 'dup.png', size: 3, lastModified: 1, type: 'image/png', arrayBuffer: async () => new Uint8Array([1, 1, 1]) }] },
    });
    await new Promise((r) => setTimeout(r, 20));
    const first = JSON.stringify({
      type: 'client-request', rpcId: 'd1', method: 'session.prompt',
      payload: { sessionId: 's-dup', content: [{ type: 'image', name: 'dup.png', data: OLD }] },
    });
    assert.equal((await (await b.window.fetch('/api/prompt', { method: 'POST', body: first })).json()).result.ok, true);
    // 第二次上传同名 dup.png（新内容，size 不同）→ 非视觉模型被拒 → 落盘内容必须是「新内容」
    b.emitDoc('change', {
      target: { files: [{ name: 'dup.png', size: 4, lastModified: 2, type: 'image/png', arrayBuffer: async () => new Uint8Array([2, 2, 2, 2]) }] },
    });
    await new Promise((r) => setTimeout(r, 20));
    const second = JSON.stringify({
      type: 'client-request', rpcId: 'd2', method: 'session.prompt',
      payload: { sessionId: 's-dup', content: [{ type: 'image', name: 'dup.png', data: NEW }] },
    });
    const out2 = await b.window.fetch('/api/prompt', { method: 'POST', body: second });
    assert.equal((await out2.json()).result.ok, true, '第二次应走降级重发');
    const saves = b.parentMessages.filter((m) => m.kind === 'saveImage');
    assert.equal(saves.length, 1, '只应落盘一次（第二次的新图）');
    assert.equal(saves[0].dataB64, NEW, '必须落盘新图片字节，绝不能命中同名旧缓存（静默发错图）');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('右键先交给 DSH，编辑菜单在卸载和重挂后不会残留或重复', (t) => {
  let dispose!: () => void;
  const ctx = { effect(register: () => () => void) { dispose = register(); } };
  const b = loadBridge({
    fetch: async () => jsonResponse(ACCEPT_BODY),
    ctx,
  });
  t.after(() => rmSync(b.outDir, { recursive: true, force: true }));
  const capture = new Set<(ev: Event) => void>();
  const { addEventListener, removeEventListener } = b.window;
  b.window.addEventListener = (type: string, fn: any, useCapture: boolean) => {
    if (type === 'contextmenu' && useCapture) capture.add(fn);
    else addEventListener(type, fn);
  };
  b.window.removeEventListener = (type: string, fn: any, useCapture: boolean) => {
    if (type === 'contextmenu' && useCapture) capture.delete(fn);
    else removeEventListener(type, fn);
  };
  const menus: any[] = [];
  const styles: any[] = [];
  const appendTo = (nodes: any[]) => (node: any) => {
    nodes.push(node);
    node.remove = () => {
      const i = nodes.indexOf(node);
      if (i >= 0) nodes.splice(i, 1);
    };
  };
  b.document.body.append = appendTo(menus);
  b.document.head.append = appendTo(styles);
  const create = b.document.createElement;
  b.document.createElement = () => ({
    ...create(), removeEventListener() {}, getBoundingClientRect: () => ({ width: 100, height: 100 }),
  });
  const dispatch = (target?: (ev: Event) => void) => {
    const ev = new Event('contextmenu', { bubbles: true, cancelable: true });
    for (const fn of capture) fn(ev);
    if (!ev.cancelBubble) target?.(ev);
    if (!ev.cancelBubble) b.windowListeners.get('contextmenu')?.forEach(fn => fn(ev));
    return ev.defaultPrevented;
  };

  const mod = b.apply();
  assert.equal(dispatch(), false, '未握手时保留浏览器菜单');
  const hello = () => b.emitWin('message', { kind: 'bridgeHello', token: 'test' });
  hello();
  let opened = 0;
  for (const stop of [true, false]) {
    dispatch(ev => {
      opened++;
      ev.preventDefault();
      if (stop) ev.stopPropagation();
    });
  }
  assert.equal(opened, 2, '图片菜单和仅调用 preventDefault 的菜单都能收到事件');
  assert.equal(menus.length, 0);
  b.document.activeElement = { tagName: 'TEXTAREA' };
  assert.equal(dispatch(), true);
  assert.equal(menus.length, 1);
  assert.equal(styles.length, 1);
  dispose();
  assert.equal(b.windowListeners.get('contextmenu')?.size, 0);
  assert.equal(menus.length, 0);
  assert.equal(styles.length, 0);
  b.reapply(mod);
  hello();
  assert.equal(capture.size, 0);
  assert.equal(b.windowListeners.get('contextmenu')?.size, 1);
  assert.equal(dispatch(), true);
  assert.equal(menus.length, 1);
  assert.equal(styles.length, 1);
  assert.equal(menus[0].style.display, 'block');
  b.windowListeners.get('keydown')?.forEach(fn => fn({ key: 'Escape' }));
  assert.equal(menus[0].style.display, 'none');
});

test('issue：点击邮箱（mailto）链接 → 阻止 iframe 导航并交给扩展打开；未白名单协议只阻止导航', async () => {
  const b = loadBridge({ fetch: async () => jsonResponse(ACCEPT_BODY) });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });

    // 模拟点击 <a>：记录 preventDefault 是否被调用
    const click = (href: string, download = false) => {
      let prevented = false;
      const anchor: any = {
        href,
        protocol: new URL(href).protocol,
        origin: new URL(href).origin,
        hasAttribute: (name: string) => name === 'download' && download,
        closest: (sel: string) => (sel === 'a' ? anchor : null),
      };
      b.emitDoc('click', { target: anchor, preventDefault: () => { prevented = true; }, stopPropagation: () => {} });
      return prevented;
    };
    const opened = () => b.parentMessages.filter((m: any) => m.kind === 'openExternal');

    // mailto：必须阻止默认导航，并向上转发 openExternal（绝不留在 iframe 里导航成空白页）
    assert.equal(click('mailto:312780179@qq.com'), true, 'mailto 必须 preventDefault');
    assert.equal(opened().length, 1);
    assert.equal(opened()[0].url, 'mailto:312780179@qq.com');

    // http(s) 行为不变：拦截并转发
    assert.equal(click('https://example.com/a'), true);
    assert.equal(opened().length, 2);
    assert.equal(opened()[1].url, 'https://example.com/a');

    // DSH 将原图读为同源 Blob，再点击带 download 的链接。
    b.window.location.origin = new URL(b.window.location.href).origin;
    const blob = 'blob:http://127.0.0.1:3080/image';
    assert.equal(click(blob, true), false, '允许浏览器下载原图');
    assert.equal(click(blob), true, '仍阻止直接导航到 Blob');
    assert.equal(click('blob:https://example.com/image', true), true);
    assert.equal(click('data:text/html,x', true), true);
    assert.equal(click('javascript:alert(1)', true), true);

    // 未列入白名单的显式协议：只阻止导航，不转发
    assert.equal(click('tel:10086'), true, 'tel: 必须 preventDefault');
    assert.equal(click('file:///C:/passwd'), true, 'file: 必须 preventDefault');
    assert.equal(click('javascript:alert(1)'), true, 'javascript: 必须 preventDefault');
    assert.equal(opened().length, 2, '未白名单协议不应转发 openExternal');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('issue #6：Cmd+Z 撤销 / Cmd+Shift+Z 重做（原生 execCommand 失效时用手动栈兜底）', async () => {
  const fakeRealFetch = async (_input: unknown, _init: any) => jsonResponse(ACCEPT_BODY);
  const b = loadBridge({ fetch: fakeRealFetch });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });

    // 假输入框（React 受控 textarea 的简化）：值存 _v，由桥接的 value setter 写入
    const ta: any = {
      tagName: 'TEXTAREA',
      _v: '',
      isContentEditable: false,
      isConnected: true,
      selectionStart: 0,
      selectionEnd: 0,
      setSelectionRange() {},
      dispatchEvent() {},
    };
    Object.defineProperty(ta, 'value', {
      get() { return this._v; },
      set(v: string) { this._v = v; },
    });
    b.document.activeElement = ta;

    // 模拟输入两段文本（第二段与第一段间隔 > 归组窗口，产生两条撤销记录）。
    // 时序对齐真实浏览器：beforeinput 在改动前触发（此时 value 还是旧值），随后再应用改动。
    const type = (text: string) => {
      b.emitDoc('beforeinput', { target: ta }); // 改动前：此时 _v 为旧值，记录撤销点
      ta._v = text;                             // 应用改动
      b.emitDoc('input', { target: ta });       // 改动后：更新 last
    };
    type('hello');
    await new Promise((r) => setTimeout(r, 600)); // 超过 400ms 归组窗口
    type('hello world');

    const keydown = (k: any) => b.windowListeners.get('keydown')?.forEach((fn) => fn(k));

    // Cmd+Z：原生 execCommand('undo') 返回 false → 手动栈撤销一步 → hello
    keydown({ key: 'z', metaKey: true, ctrlKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {} });
    assert.equal(ta._v, 'hello', '第一次撤销应回到 hello');
    // 再 Cmd+Z：回到输入前空串
    keydown({ key: 'z', metaKey: true, ctrlKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {} });
    assert.equal(ta._v, '', '第二次撤销应回到输入前空串');
    // Cmd+Shift+Z：重做一步 → hello
    keydown({ key: 'z', metaKey: true, ctrlKey: false, shiftKey: true, preventDefault() {}, stopPropagation() {} });
    assert.equal(ta._v, 'hello', '重做应恢复 hello');
    // 重做第二段 → hello world
    keydown({ key: 'z', metaKey: true, ctrlKey: false, shiftKey: true, preventDefault() {}, stopPropagation() {} });
    assert.equal(ta._v, 'hello world', '再次重做应恢复 hello world');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('issue：点击「本轮改动」（ChangedFiles）文件行 → 用 VS Code diff 打开，而不是 DSH 内置 review', async () => {
  const b = loadBridge({ fetch: async () => jsonResponse(ACCEPT_BODY) });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    // DSH 把文件绝对路径放在按钮 aria-describedby 指向的隐藏 span 里：
    // <button aria-describedby="p0">…</button><span id="p0" hidden>/ws/src/a.ts</span>
    b.docElements.set('path-p0', { textContent: '/ws/src/a.ts' });

    const clickRow = (attrs: Record<string, string>) => {
      let prevented = false;
      const button: any = {
        getAttribute: (name: string) => attrs[name] ?? null,
        closest: (sel: string) => (sel === 'a' ? null : button),
      };
      b.emitDoc('click', { target: button, preventDefault: () => { prevented = true; }, stopPropagation: () => {} });
      return prevented;
    };
    const opened = (kind: string) => b.parentMessages.filter((m: any) => m.kind === kind);

    // 文件行：阻止 DSH 打开 review，改为转发 openDiff（扩展侧用 git HEAD 基线开 VS Code diff）
    assert.equal(clickRow({ 'aria-describedby': 'path-p0' }), true, '文件行必须 preventDefault');
    await new Promise((r) => setTimeout(r, 20)); // openChangedEntry 是先查 turn 快照的异步链路
    assert.equal(opened('openDiff').length, 1);
    assert.equal(opened('openDiff')[0].path, '/ws/src/a.ts');
    assert.equal(opened('openFile').length, 0, '不应再退回普通打开');

    // 多文件卡头没有 aria-describedby（打开的是整轮 review），保持 DSH 行为：不拦截
    assert.equal(clickRow({}), false, '多文件卡头不应被拦截');
    // 折叠开关同理
    assert.equal(clickRow({ 'aria-expanded': 'false' }), false, '折叠开关不应被拦截');
    assert.equal(opened('openDiff').length, 1, '解析不出路径时不应转发 openDiff');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('issue：点击工具行（chat 过程 / trajectory）里的文件链接 → 只读工具用 VS Code 打开文件', async () => {
  const b = loadBridge({ fetch: async () => jsonResponse(ACCEPT_BODY) });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    // ToolRow 的文件链接：<div data-tool="read"><button class="fileLink_xxx">src/a.ts</button></div>
    // 路径就是按钮文案（DSH 已按 cwd 相对化；扩展侧再按会话 cwd 拼绝对路径）
    const clickFileLink = (tool: string) => {
      let prevented = false;
      const row = { getAttribute: (name: string) => (name === 'data-tool' ? tool : null) };
      const button: any = {
        textContent: 'src/a.ts',
        getAttribute: () => null,
        closest: (sel: string) => {
          if (sel === 'a') return null;
          if (sel === '[data-tool]') return row;
          return button; // FILE_ENTRY_SELECTOR 里的 fileLink 按钮
        },
      };
      b.emitDoc('click', { target: button, preventDefault: () => { prevented = true; }, stopPropagation: () => {} });
      return prevented;
    };
    const messages = (kind: string) => b.parentMessages.filter((m: any) => m.kind === kind);

    // read 等只读工具：打开文件（不弹 diff）
    assert.equal(clickFileLink('read'), true, '工具行文件链接必须 preventDefault');
    assert.equal(messages('openFile').length, 1);
    assert.equal(messages('openFile')[0].path, 'src/a.ts');
    assert.equal(messages('openDiff').length, 0);
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('issue：点击修改类工具行（write/edit/apply_patch）的文件链接 → 打开 VS Code diff', async () => {
  const b = loadBridge({ fetch: async () => jsonResponse(ACCEPT_BODY) });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const clickFileLink = (tool: string) => {
      let prevented = false;
      const row = { getAttribute: (name: string) => (name === 'data-tool' ? tool : null) };
      const button: any = {
        textContent: 'src/a.ts',
        getAttribute: () => null,
        closest: (sel: string) => {
          if (sel === 'a') return null;
          if (sel === '[data-tool]') return row;
          return button;
        },
      };
      b.emitDoc('click', { target: button, preventDefault: () => { prevented = true; }, stopPropagation: () => {} });
      return prevented;
    };
    const diffs = () => b.parentMessages.filter((m: any) => m.kind === 'openDiff');

    assert.equal(clickFileLink('write'), true, 'write 行文件链接必须 preventDefault');
    await new Promise((r) => setTimeout(r, 20)); // openChangedEntry 是先查 turn 快照的异步链路
    assert.equal(diffs().length, 1);
    assert.equal(diffs()[0].path, 'src/a.ts');
    assert.equal(b.parentMessages.filter((m: any) => m.kind === 'openFile').length, 0, '修改类工具不应只打开文件');

    // edit / apply_patch 同理
    clickFileLink('edit');
    clickFileLink('apply_patch');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(diffs().length, 3);
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('「本轮改动」清单：成功响应写入缓存；重启后 404 用缓存回放 200，无缓存保持 404', async () => {
  const SUMMARY = {
    turn: 1, total: 1, added: 1, deleted: 0,
    files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 0 }],
  };
  const url = 'http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7';

  // ① 成功响应 → 把 summary 交给父页面（扩展宿主）缓存
  const ok = loadBridge({ fetch: async () => jsonResponse(SUMMARY) });
  try {
    ok.apply();
    ok.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const res = await ok.window.fetch(url);
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 20)); // 等 clone().json() 的异步缓存投递
    const puts = ok.parentMessages.filter((m: any) => m.kind === 'cacheSummaryPut');
    assert.equal(puts.length, 1, '成功 summary 应写入缓存');
    assert.equal(puts[0].key, 's1:7');
    assert.deepEqual(puts[0].payload, SUMMARY);
  } finally {
    rmSync(ok.outDir, { recursive: true, force: true });
  }

  // ② Host 重启后 404 + 有缓存 → 合成 200，让卡片重新渲染
  const miss = loadBridge({
    fetch: async () => jsonResponse({}, 404),
    summaryCache: (key) => (key === 's1:7' ? SUMMARY : undefined),
  });
  try {
    miss.apply();
    miss.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const res = await miss.window.fetch(url);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), SUMMARY);
  } finally {
    rmSync(miss.outDir, { recursive: true, force: true });
  }

  // ③ 404 且无缓存 → 保持 404（不改变 DSH 原有行为）
  const bare = loadBridge({ fetch: async () => jsonResponse({}, 404) });
  try {
    bare.apply();
    bare.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const res = await bare.window.fetch(url);
    assert.equal(res.status, 404);
  } finally {
    rmSync(bare.outDir, { recursive: true, force: true });
  }
});

test('「本轮改动」turn 快照：点击修改类工具行 → 取 /api/changes.diff 并转发带 hunk 的 openDiff', async () => {
  const SUMMARY = {
    turn: 1, total: 1, added: 1, deleted: 0,
    files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 0 }],
  };
  const DIFF = {
    kind: 'text', path: 'src/a.ts', display: 'src/a.ts', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
  };
  const b = loadBridge({
    fetch: async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/changes.summary')) return jsonResponse(SUMMARY);
      if (url.includes('/api/changes.diff')) return jsonResponse(DIFF);
      return jsonResponse({}, 404);
    },
  });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    // 卡片挂载时会拉 summary：记录坐标（sessionId + seq + 文件清单）
    await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7');
    await new Promise((r) => setTimeout(r, 20));

    const row = { getAttribute: (name: string) => (name === 'data-tool' ? 'write' : null) };
    const button: any = {
      textContent: 'src/a.ts',
      getAttribute: () => null,
      closest: (sel: string) => {
        if (sel === 'a') return null;
        if (sel === '[data-tool]') return row;
        return button;
      },
    };
    let prevented = false;
    b.emitDoc('click', { target: button, preventDefault: () => { prevented = true; }, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(prevented, true);
    const diffs = b.parentMessages.filter((m: any) => m.kind === 'openDiff');
    assert.equal(diffs.length, 1, '应转发带 turn 快照的 openDiff');
    assert.equal(diffs[0].path, 'src/a.ts');
    assert.deepEqual(diffs[0].diff, DIFF, 'diff 应原样带上 DSH 的 hunk');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('「本轮改动」turn 快照：diff 请求失败 → 退回不带 diff 的 openDiff（git 基线）', async () => {
  const SUMMARY = {
    turn: 1, total: 1, added: 1, deleted: 0,
    files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 0 }],
  };
  const b = loadBridge({
    fetch: async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/changes.summary')) return jsonResponse(SUMMARY);
      return jsonResponse({}, 404);
    },
  });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7');
    await new Promise((r) => setTimeout(r, 20));

    const row = { getAttribute: (name: string) => (name === 'data-tool' ? 'write' : null) };
    const button: any = {
      textContent: 'src/a.ts',
      getAttribute: () => null,
      closest: (sel: string) => {
        if (sel === 'a') return null;
        if (sel === '[data-tool]') return row;
        return button;
      },
    };
    b.emitDoc('click', { target: button, preventDefault() {}, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 50));

    const diffs = b.parentMessages.filter((m: any) => m.kind === 'openDiff');
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0].diff, undefined, '取不到快照时不应带 diff（扩展退回 git 基线）');
    assert.equal(diffs[0].path, 'src/a.ts');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('快照预采集：summary 成功 → 立即抓本轮每个文件的 diff 并转发 snapshotTurn', async () => {
  const SUMMARY = {
    turn: 5, cwd: '/ws', total: 2, added: 2, deleted: 1,
    files: [
      { path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 1 },
      { path: 'src/b.ts', display: 'src/b.ts', added: 1, deleted: 0 },
    ],
  };
  const DIFF_A = {
    kind: 'text', path: 'src/a.ts', display: 'src/a.ts', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
  };
  const b = loadBridge({
    fetch: async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/changes.summary')) return jsonResponse(SUMMARY);
      if (url.includes('/api/changes.diff') && url.includes('index=0')) return jsonResponse(DIFF_A);
      return jsonResponse({}, 404);
    },
  });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7');
    await new Promise((r) => setTimeout(r, 80));
    const snaps = b.parentMessages.filter((m: any) => m.kind === 'snapshotTurn');
    assert.equal(snaps.length, 1);
    assert.equal(snaps[0].sessionId, 's1');
    assert.equal(snaps[0].seq, 7);
    assert.equal(snaps[0].turn, 5);
    assert.equal(snaps[0].cwd, '/ws');
    // 只转发取到 diff 的文件（index=1 的 404 文件不在里面）
    assert.deepEqual(plain(snaps[0].files), [{ index: 0, path: 'src/a.ts', display: 'src/a.ts', diff: DIFF_A }]);

    // 同一轮不会重复发起采集
    await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(b.parentMessages.filter((m: any) => m.kind === 'snapshotTurn').length, 1);
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('点击改动入口：带 data-chat-turn 的轮次 → openDiff 携带精确快照坐标（sessionId/seq/index/turn）', async () => {
  const SUMMARY = {
    turn: 5, cwd: '/ws', total: 1, added: 1, deleted: 0,
    files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 0 }],
  };
  const DIFF = {
    kind: 'text', path: 'src/a.ts', display: 'src/a.ts', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
  };
  const b = loadBridge({
    fetch: async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/changes.summary')) return jsonResponse(SUMMARY);
      if (url.includes('/api/changes.diff')) return jsonResponse(DIFF);
      return jsonResponse({}, 404);
    },
  });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7');
    await new Promise((r) => setTimeout(r, 60));

    const turnNode = { getAttribute: (name: string) => (name === 'data-chat-turn' ? '5' : null) };
    const row = { getAttribute: (name: string) => (name === 'data-tool' ? 'edit' : null) };
    const button: any = {
      textContent: 'src/a.ts',
      getAttribute: () => null,
      closest: (sel: string) => {
        if (sel === 'a') return null;
        if (sel === '[data-tool]') return row;
        if (sel === '[data-chat-turn]') return turnNode;
        return button;
      },
    };
    b.emitDoc('click', { target: button, preventDefault() {}, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 50));

    const diffs = b.parentMessages.filter((m: any) => m.kind === 'openDiff');
    assert.equal(diffs.length, 1);
    assert.deepEqual(plain(diffs[0].snapshot), { sessionId: 's1', seq: 7, index: 0, turn: 5 });
    assert.equal(diffs[0].path, 'src/a.ts');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('同一文件多轮改动：按点击所在 turn 匹配对应轮次坐标，而不是最近一轮', async () => {
  const summary = (turn: number) => ({
    turn, cwd: '/ws', total: 1, added: 1, deleted: 0,
    files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 0 }],
  });
  const DIFF = {
    kind: 'text', path: 'src/a.ts', display: 'src/a.ts', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
  };
  const b = loadBridge({
    fetch: async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/changes.summary')) {
        const seq = Number(new URL(url).searchParams.get('seq'));
        return jsonResponse(summary(seq === 7 ? 5 : 6));
      }
      if (url.includes('/api/changes.diff')) return jsonResponse(DIFF);
      return jsonResponse({}, 404);
    },
  });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    // 先开旧轮（turn 5 / seq 7），再开新轮（turn 6 / seq 9），两轮都改了 src/a.ts
    await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7');
    await new Promise((r) => setTimeout(r, 40));
    await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=9');
    await new Promise((r) => setTimeout(r, 40));

    const clickInTurn = (turn: string) => {
      const turnNode = { getAttribute: (name: string) => (name === 'data-chat-turn' ? turn : null) };
      const row = { getAttribute: (name: string) => (name === 'data-tool' ? 'write' : null) };
      const button: any = {
        textContent: 'src/a.ts',
        getAttribute: () => null,
        closest: (sel: string) => {
          if (sel === 'a') return null;
          if (sel === '[data-tool]') return row;
          if (sel === '[data-chat-turn]') return turnNode;
          return button;
        },
      };
      b.emitDoc('click', { target: button, preventDefault() {}, stopPropagation() {} });
      return button;
    };
    clickInTurn('5');
    await new Promise((r) => setTimeout(r, 50));
    clickInTurn('6');
    await new Promise((r) => setTimeout(r, 50));

    const diffs = b.parentMessages.filter((m: any) => m.kind === 'openDiff');
    assert.equal(diffs.length, 2);
    assert.deepEqual(plain(diffs[0].snapshot), { sessionId: 's1', seq: 7, index: 0, turn: 5 });
    assert.deepEqual(plain(diffs[1].snapshot), { sessionId: 's1', seq: 9, index: 0, turn: 6 });
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('summary 404 回放缓存后仍能按 turn 定位快照坐标（DSH 重启后的历史卡片可用）', async () => {
  const SUMMARY = {
    turn: 5, cwd: '/ws', total: 1, added: 1, deleted: 0,
    files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 0 }],
  };
  const b = loadBridge({
    fetch: async () => jsonResponse({}, 404),
    summaryCache: (key: string) => (key === 's1:7' ? SUMMARY : undefined),
  });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const res = await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7');
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 40));

    const turnNode = { getAttribute: (name: string) => (name === 'data-chat-turn' ? '5' : null) };
    const row = { getAttribute: (name: string) => (name === 'data-tool' ? 'write' : null) };
    const button: any = {
      textContent: 'src/a.ts',
      getAttribute: () => null,
      closest: (sel: string) => {
        if (sel === 'a') return null;
        if (sel === '[data-tool]') return row;
        if (sel === '[data-chat-turn]') return turnNode;
        return button;
      },
    };
    b.emitDoc('click', { target: button, preventDefault() {}, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 50));

    const diffs = b.parentMessages.filter((m: any) => m.kind === 'openDiff');
    assert.equal(diffs.length, 1);
    assert.deepEqual(plain(diffs[0].snapshot), { sessionId: 's1', seq: 7, index: 0, turn: 5 });
    assert.equal(diffs[0].diff, undefined, 'Host 已不提供 diff 时仍带坐标，扩展侧可读持久化全文快照');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('点击快路径：扩展回执快照已保存后，点击不再向 Host 请求 /api/changes.diff', async () => {
  const SUMMARY = {
    turn: 5, cwd: '/ws', total: 1, added: 1, deleted: 0,
    files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 0 }],
  };
  const DIFF = {
    kind: 'text', path: 'src/a.ts', display: 'src/a.ts', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
  };
  let diffRequests = 0;
  const b = loadBridge({
    autoSnapshotAck: true,
    fetch: async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/changes.summary')) return jsonResponse(SUMMARY);
      if (url.includes('/api/changes.diff')) { diffRequests += 1; return jsonResponse(DIFF); }
      return jsonResponse({}, 404);
    },
  });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7');
    await new Promise((r) => setTimeout(r, 80)); // 等预采集 + 回执
    const beforeClick = diffRequests;
    assert.ok(beforeClick >= 1, '预采集阶段应取过一次 diff');

    const turnNode = { getAttribute: (name: string) => (name === 'data-chat-turn' ? '5' : null) };
    const row = { getAttribute: (name: string) => (name === 'data-tool' ? 'edit' : null) };
    const button: any = {
      textContent: 'src/a.ts',
      getAttribute: () => null,
      closest: (sel: string) => {
        if (sel === 'a') return null;
        if (sel === '[data-tool]') return row;
        if (sel === '[data-chat-turn]') return turnNode;
        return button;
      },
    };
    b.emitDoc('click', { target: button, preventDefault() {}, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(diffRequests, beforeClick, '点击时不应再向 Host 请求 diff');
    const diffs = b.parentMessages.filter((m: any) => m.kind === 'openDiff');
    assert.equal(diffs.length, 1);
    assert.deepEqual(plain(diffs[0].snapshot), { sessionId: 's1', seq: 7, index: 0, turn: 5 });
    assert.equal(diffs[0].diff, undefined, '快路径只带坐标，由扩展直接读本地全文快照');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('点击快路径：页面重开（summary 走缓存回放）时通过 snapshotStateQuery 回执仍可跳过 Host diff', async () => {
  const SUMMARY = {
    turn: 5, cwd: '/ws', total: 1, added: 1, deleted: 0,
    files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 0 }],
  };
  let diffRequests = 0;
  const b = loadBridge({
    fetch: async (input: unknown) => {
      if (String(input).includes('/api/changes.diff')) diffRequests += 1;
      return jsonResponse({}, 404);
    },
    summaryCache: (key: string) => (key === 's1:7' ? SUMMARY : undefined),
    snapshotIndices: (sessionId: string, seq: number) => (sessionId === 's1' && seq === 7 ? [0] : []),
  });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const res = await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7');
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 40)); // 等询问快照下标 + 回执

    const turnNode = { getAttribute: (name: string) => (name === 'data-chat-turn' ? '5' : null) };
    const row = { getAttribute: (name: string) => (name === 'data-tool' ? 'write' : null) };
    const button: any = {
      textContent: 'src/a.ts',
      getAttribute: () => null,
      closest: (sel: string) => {
        if (sel === 'a') return null;
        if (sel === '[data-tool]') return row;
        if (sel === '[data-chat-turn]') return turnNode;
        return button;
      },
    };
    b.emitDoc('click', { target: button, preventDefault() {}, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(diffRequests, 0, 'Host 已重启时也应直接走本地快照，不请求 diff');
    const diffs = b.parentMessages.filter((m: any) => m.kind === 'openDiff');
    assert.equal(diffs.length, 1);
    assert.deepEqual(plain(diffs[0].snapshot), { sessionId: 's1', seq: 7, index: 0, turn: 5 });
    assert.equal(diffs[0].diff, undefined);
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('页面获得焦点或指针交互时向父页面发送 panelFocus（200ms 节流）', () => {
  const b = loadBridge({ fetch: async () => jsonResponse({}) });
  try {
    b.apply();
    b.emitWin('focus', {});
    b.emitDoc('pointerdown', {});
    const focuses = b.parentMessages.filter((m: any) => m.kind === 'panelFocus');
    assert.equal(focuses.length, 1, '节流窗口内只发送一次 panelFocus');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('跨文件夹历史会话：点击文件链接按「当前显示会话」的 cwd 解析，而不是空/旧会话或 VS Code 工作区根', async () => {
  const byId = {
    'old-session': { cwd: '/old/folder' },
    's-other': { cwd: '/other/project' },
  };
  const ctx = {
    sessions: { list: { getSnapshot: () => ({ byId }) } },
    get: (name: string) => {
      if (name === 'uiWorkspace') return { selection: { getSnapshot: () => ({ sessionId: 's-other' }) } };
      if (name === 'sessions') return { list: { getSnapshot: () => ({ byId }) } };
      return undefined;
    },
  };
  const b = loadBridge({ fetch: async () => jsonResponse({}), ctx });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    // 没有 prompt、也没有 summary 请求 → lastSeenSessionId 仍是空串（复现 bug 场景）
    const clickTool = (tool: string) => {
      const row = { getAttribute: (name: string) => (name === 'data-tool' ? tool : null) };
      const button: any = {
        textContent: 'src/a.ts',
        getAttribute: () => null,
        closest: (sel: string) => {
          if (sel === 'a') return null;
          if (sel === '[data-tool]') return row;
          return button;
        },
      };
      b.emitDoc('click', { target: button, preventDefault() {}, stopPropagation() {} });
    };
    clickTool('read');
    await new Promise((r) => setTimeout(r, 20));
    const files = b.parentMessages.filter((m: any) => m.kind === 'openFile');
    assert.equal(files.length, 1);
    assert.equal(files[0].path, 'src/a.ts');
    assert.equal(files[0].cwd, '/other/project', '应使用当前显示会话的 cwd，而不是 lastSeenSessionId');

    clickTool('edit');
    await new Promise((r) => setTimeout(r, 30));
    const diffs = b.parentMessages.filter((m: any) => m.kind === 'openDiff');
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0].cwd, '/other/project');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('跨文件夹历史会话：DOM 的 data-conversation-session 优先于 uiWorkspace/lastSeen 取 cwd（sessions 属性访问抛错时走 ctx.get）', async () => {
  const byId = {
    'dom-session': { cwd: '/dom/project' },
    's-other': { cwd: '/other/project' },
  };
  const ctx = {
    // 复现 cordis 真实行为：未 inject 的插件上下文访问 ctx.sessions 属性会抛错
    get sessions(): never { throw new Error('cannot get property "sessions" without inject'); },
    get: (name: string) => {
      if (name === 'uiWorkspace') return { selection: { getSnapshot: () => ({ sessionId: 's-other' }) } };
      if (name === 'sessions') return { list: { getSnapshot: () => ({ byId }) } };
      return undefined;
    },
  };
  const b = loadBridge({ fetch: async () => jsonResponse({}), ctx });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const convNode = { getAttribute: (name: string) => (name === 'data-conversation-session' ? 'dom-session' : null) };
    const row = { getAttribute: (name: string) => (name === 'data-tool' ? 'read' : null) };
    const button: any = {
      textContent: 'src/a.ts',
      getAttribute: () => null,
      closest: (sel: string) => {
        if (sel === 'a') return null;
        if (sel === '[data-tool]') return row;
        if (sel === '[data-conversation-session]') return convNode;
        return button;
      },
    };
    b.emitDoc('click', { target: button, preventDefault() {}, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    const files = b.parentMessages.filter((m: any) => m.kind === 'openFile');
    assert.equal(files.length, 1);
    assert.equal(files[0].cwd, '/dom/project', '点击所在会话的 DOM 归属优先');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('焦点环：DSH 页面获得/失去焦点时向父页面发 iframeFocus（未握手不上报）', () => {
  const b = loadBridge({ fetch: async () => jsonResponse({}) });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'unexpected' }, {});
    assert.equal(b.parentMessages.some((m: any) => m.kind === 'bridgeAck'), false);
    b.emitWin('focus', {});
    assert.equal(b.parentMessages.filter((m: any) => m.kind === 'iframeFocus').length, 0, '未握手不上报');
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    b.emitWin('focus', {});
    let msgs = b.parentMessages.filter((m: any) => m.kind === 'iframeFocus');
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].focused, true);
    b.emitWin('blur', {});
    msgs = b.parentMessages.filter((m: any) => m.kind === 'iframeFocus');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].focused, false);
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('对话图片点击：拦截 MessageImage 按钮、读取 blob 字节并以 data URL 发给扩展（不改走 iframe 内 lightbox）', async () => {
  const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const fetched: string[] = [];
  const b = loadBridge({
    fetch: async (input: unknown) => {
      fetched.push(String(input));
      if (String(input).startsWith('blob:')) {
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return jsonResponse({});
    },
  });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const img = {
      currentSrc: 'blob:http://127.0.0.1:3080/abc',
      src: 'blob:http://127.0.0.1:3080/abc',
      getAttribute: (n: string) => (n === 'alt' ? 'screenshot.png' : null),
    };
    const button = {
      getAttribute: (n: string) => (n === 'data-variant' ? 'single' : n === 'aria-label' ? 'Open screenshot.png' : null),
      querySelector: (sel: string) => (sel === 'img' ? img : null),
    };
    const target = { closest: (sel: string) => (sel.includes('button[data-variant]') ? button : null) };
    let prevented = 0;
    let stopped = 0;
    b.emitDoc('click', { target, preventDefault() { prevented += 1; }, stopPropagation() { stopped += 1; } });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(prevented, 1, '应阻止 DSH 自己的 lightbox 打开');
    assert.equal(stopped, 1);
    assert.equal(fetched.includes('blob:http://127.0.0.1:3080/abc'), true, '应在 iframe 内 fetch blob URL');
    const msgs = b.parentMessages.filter((m: any) => m.kind === 'openImage');
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].alt, 'screenshot.png');
    assert.match(msgs[0].dataUrl, /^data:image\/png;base64,/);
    const bytes = Buffer.from(msgs[0].dataUrl.split(',')[1], 'base64');
    assert.deepEqual([...bytes], [...pngBytes]);
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('对话 Markdown 图片点击：imageButton 同样发给扩展在 VS Code 打开（不弹 iframe lightbox）', async () => {
  const b = loadBridge({ fetch: async () => jsonResponse({}) });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
    const img = { currentSrc: dataUrl, src: dataUrl, getAttribute: (n: string) => (n === 'alt' ? 'CUA 截图' : null) };
    const button = {
      className: 'imageButton_abc123',
      getAttribute: () => null,
      querySelector: (sel: string) => (sel === 'img' ? img : null),
    };
    const target = { closest: (sel: string) => (sel.includes('imageButton') ? button : null) };
    let prevented = 0;
    b.emitDoc('click', { target, preventDefault() { prevented += 1; }, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(prevented, 1, '应阻止 DSH 自己的 lightbox 打开');
    const msgs = b.parentMessages.filter((m: any) => m.kind === 'openImage');
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].dataUrl, dataUrl);
    assert.equal(msgs[0].alt, 'CUA 截图');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('Reload 恢复：hello 带 restoreSessionId 时用 uiWorkspace.openSession 切回该会话（不触发工作区空白会话绑定）', async () => {
  let current = 'blank-session';
  const opened: string[] = [];
  let created = 0;
  const sessionsList = {
    phase: 'ready',
    ids: ['blank-session', 'target-session'],
    byId: { 'blank-session': { id: 'blank-session', cwd: '/ws' }, 'target-session': { id: 'target-session', cwd: '/ws' } },
  };
  const uiWorkspace = {
    selection: { getSnapshot: () => ({ sessionId: current }) },
    openSession(id: string) { opened.push(id); current = id; },
    async openWorkspace() { opened.push('open-workspace'); },
  };
  const ctx = {
    inject: (_names: string[], cb: () => void) => cb(),
    get: (name: string) => {
      if (name === 'workspaces') {
        return {
          list: { getSnapshot: () => ({ phase: 'ready', items: [] }) },
          create: async () => { created += 1; return { workspaceId: 'w1' }; },
        };
      }
      if (name === 'uiWorkspace') return uiWorkspace;
      if (name === 'sessions') return { list: { getSnapshot: () => sessionsList } };
      return undefined;
    },
  };
  const b = loadBridge({ fetch: async () => jsonResponse({}), ctx });
  try {
    b.apply();
    b.emitWin('message', {
      kind: 'bridgeHello', token: 'tok', imageFallback: true,
      workspaceRoot: '/ws', bootstrapWorkspace: true, restoreSessionId: 'target-session',
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(opened, ['target-session'], '应调用 openSession 切回目标会话，而不是 openWorkspace 打开空白会话');
    assert.equal(created, 0, '有恢复目标时不得触发工作区绑定（空白会话）');
    const active = b.parentMessages.filter((m: any) => m.kind === 'activeSession').map((m: any) => m.sessionId);
    assert.ok(active.includes('target-session'), '恢复后上报当前活跃会话：' + JSON.stringify(active));
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('Reload 恢复：等待列表或选择期间卸载并重挂，旧服务不得切换会话', async () => {
  for (const stage of ['列表等待', '选择等待', '选择就绪后立即卸载']) {
    let phase = stage === '列表等待' ? 'pending' : 'ready';
    let current = '';
    const opened: string[] = [];
    let dispose!: () => void;
    let nextId = 0;
    const timers = new Map<number, () => void>();
    const intervals = {
      setInterval(cb: () => void, ms: number) {
        assert.equal(ms, 100);
        timers.set(++nextId, cb);
        return nextId;
      },
      clearInterval(id: number) { timers.delete(id); },
    };
    const tick = () => { for (const cb of [...timers.values()]) cb(); };
    const services = new Map<string, unknown>([
      ['workspaces', { list: { getSnapshot: () => ({ phase }) } }],
      ['uiWorkspace', {
        selection: { getSnapshot: () => ({ sessionId: current }) },
        openSession: (id: string) => opened.push('旧 ' + id),
      }],
    ]);
    const ctx = {
      get: (name: string) => services.get(name),
      effect(register: () => () => void) { dispose = register(); },
    };
    const b = loadBridge({ fetch: async () => jsonResponse({}), ctx, intervals });
    try {
      const mod = b.apply();
      const hello = { kind: 'bridgeHello', token: 'tok', restoreSessionId: 'target' };
      b.emitWin('message', hello);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(timers.size, 1, stage);
      phase = 'ready';
      current = 'blank';
      if (stage === '选择就绪后立即卸载') tick();
      dispose();
      assert.equal(timers.size, 0, stage);
      services.set('uiWorkspace', {
        selection: { getSnapshot: () => ({ sessionId: current }) },
        openSession: (id: string) => opened.push('新 ' + id),
      });
      b.reapply(mod);
      b.emitWin('message', hello);
      for (let i = 0; i < 50; i++) tick();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(opened, ['新 target'], stage);
      assert.equal(timers.size, 0, stage);
    } finally {
      dispose();
      rmSync(b.outDir, { recursive: true, force: true });
    }
  }
});

test('桥接上报当前显示会话（activeSession），扩展据此持久化供下次 Reload 恢复', () => {
  const ctx = {
    get: (name: string) => (name === 'uiWorkspace'
      ? { selection: { getSnapshot: () => ({ sessionId: 's-current' }) } }
      : name === 'workspaces'
        ? { list: { getSnapshot: () => ({ phase: 'ready', items: [] }) } }
        : name === 'sessions'
          ? { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }) } }
          : undefined),
  };
  const b = loadBridge({ fetch: async () => jsonResponse({}), ctx });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    const reports = b.parentMessages.filter((m: any) => m.kind === 'activeSession');
    assert.equal(reports.length, 1);
    assert.equal(reports[0].sessionId, 's-current');
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});

test('快照采集：扩展已确认存在的文件跳过 /api/changes.diff（Reload 重放历史 summary 不重抓旧快照）', async () => {
  const SUMMARY = {
    turn: 5, cwd: '/ws', total: 2, added: 2, deleted: 1,
    files: [
      { path: 'src/a.ts', display: 'src/a.ts', added: 1, deleted: 1 },
      { path: 'src/b.ts', display: 'src/b.ts', added: 1, deleted: 0 },
    ],
  };
  const DIFF_B = {
    kind: 'text', path: 'src/b.ts', display: 'src/b.ts', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' a', '+b'] }],
  };
  const diffUrls: string[] = [];
  const b = loadBridge({
    fetch: async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/changes.summary')) return jsonResponse(SUMMARY);
      if (url.includes('/api/changes.diff')) {
        diffUrls.push(url);
        if (url.includes('index=1')) return jsonResponse(DIFF_B);
        return jsonResponse({}, 404);
      }
      return jsonResponse({}, 404);
    },
    snapshotIndices: () => [0],
  });
  try {
    b.apply();
    b.emitWin('message', { kind: 'bridgeHello', token: 'tok', imageFallback: true });
    await b.window.fetch('http://127.0.0.1:3080/api/changes.summary?sessionId=s1&seq=7');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(diffUrls.length, 1, '只应对没有快照的文件请求 diff：' + JSON.stringify(diffUrls));
    assert.ok(diffUrls[0].includes('index=1'), '应跳过已有快照的 index=0');
    const snaps = b.parentMessages.filter((m: any) => m.kind === 'snapshotTurn');
    assert.equal(snaps.length, 1);
    assert.deepEqual((plain(snaps[0].files) as any[]).map((f) => f.index), [1]);
  } finally {
    rmSync(b.outDir, { recursive: true, force: true });
  }
});
