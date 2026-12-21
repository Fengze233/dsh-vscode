// test/manager.test.ts — 服务管理器状态机的单元测试（假探测 + 假子进程）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ServiceManager, isNoOpenStderr, type ManagerDeps } from '../src/service/manager';
import type { ProbeResult } from '../src/service/detect';
import type { ChildProcessLike, ProcessRunner } from '../src/service/process';

/** 假子进程（同 process.test.ts 的 FakeChild） */
class FakeChild implements ChildProcessLike {
  pid = 1234;
  killed: string[] = [];
  exitCbs: ((code: number | null) => void)[] = [];
  errorCbs: ((err: Error) => void)[] = [];
  stdout = { on: (_e: 'data', _cb: (chunk: Buffer) => void): void => {
    if (_e === 'data') this.stdoutDataCb = _cb;
  } };
  stdoutDataCb: ((chunk: Buffer) => void) | null = null;
  stderrDataCb: ((chunk: Buffer) => void) | null = null;
  stderr = { on: (_e: 'data', _cb: (chunk: Buffer) => void): void => {
    if (_e === 'data') this.stderrDataCb = _cb;
  } };
  on(event: 'exit' | 'error', cb: (...args: never[]) => void): void {
    if (event === 'exit') this.exitCbs.push(cb as (code: number | null) => void);
    else this.errorCbs.push(cb as (err: Error) => void);
  }
  kill(signal?: NodeJS.Signals): boolean {
    this.killed.push(signal ?? 'SIGTERM');
    return true;
  }
  emitExit(code: number | null = null): void {
    for (const cb of [...this.exitCbs]) cb(code);
  }
  emitStdout(text: string): void {
    this.stdoutDataCb?.(Buffer.from(text));
  }
  emitStderr(text: string): void {
    this.stderrDataCb?.(Buffer.from(text));
  }
}

/** 轮询等待条件成立（异步时序测试用） */
async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface Harness {
  manager: ServiceManager;
  probeQueue: ProbeResult[];   // 探测结果队列，取完后循环最后一个
  child: FakeChild | null;
  spawnCount: number;
  spawnProfiles: (string | undefined)[];
  spawnOpenInBrowser: boolean[]; // 每次 startDsh 传入的 openInBrowser（用于断言 --no-open 兜底）
  probeCount: number;           // 探测调用次数，用于断言定时器已清理
  states: string[];             // 记录状态变化序列
}

function makeHarness(opts?: Partial<Parameters<ServiceManager['reconfigure']>[0]>, depsOpts?: Partial<ManagerDeps>): Harness {
  const h: Harness = {
    manager: null as unknown as ServiceManager,
    probeQueue: [],
    child: null,
    spawnCount: 0,
    spawnProfiles: [],
    spawnOpenInBrowser: [],
    probeCount: 0,
    states: [],
  };
  const probeService = async (_host: string, _port: number): Promise<ProbeResult> => {
    h.probeCount += 1;
    return h.probeQueue.length > 1 ? h.probeQueue.shift()! : h.probeQueue[0];
  };
  const processRunner: ProcessRunner = {
    startDsh: (o) => {
      h.spawnCount += 1;
      h.spawnProfiles.push(o.profile);
      h.spawnOpenInBrowser.push(o?.openInBrowser ?? false);
      h.child = new FakeChild();
      return h.child;
    },
    stopChild: async (c) => {
      c.kill('SIGTERM');
      c.kill('SIGKILL');
    },
    lastChild: null,
    // 模拟真实 runner 记录启动命令（manager 据此写「启动命令」日志）
    lastStart: { command: 'node', args: ['bin.js', 'web', '--host', '127.0.0.1', '--port', '3080'] },
  };
  h.manager = new ServiceManager(
    {
      host: '127.0.0.1', port: 3080, extraArgs: [], autoStart: true,
      timeoutMs: 100, pollMs: 5,
      // 测试统一用很短的启动超时（50ms）：默认 45s 会让超时用例等太久（issue #23 起可配）
      startTimeoutMs: 50,
      ...opts,
    },
    { probeService, processRunner, log: () => {}, ...depsOpts },
  );
  h.manager.onChange((s) => h.states.push(s.state));
  return h;
}

test('探测到 dsh：直接复用（owned=false），不启动子进程', async () => {
  const h = makeHarness();
  h.probeQueue = ['dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false);
  assert.equal(s.url, 'http://127.0.0.1:3080/');
  assert.equal(h.spawnCount, 0);
  assert.deepEqual(h.states, ['detecting', 'ready']);
  h.manager.dispose();
});

test('探测到外来服务：failed + err.portOccupied', async () => {
  const h = makeHarness();
  h.probeQueue = ['foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.portOccupied');
  assert.equal(h.spawnCount, 0);
  h.manager.dispose();
});

test('端口被占用：自动临时替换端口、弹窗通知、用新端口启动就绪', async () => {
  const logs: string[] = [];
  const fallbackCalls: [number, number][] = [];
  const h = makeHarness(undefined, {
    log: (line) => logs.push(line),
    onPortFallback: (a, b) => fallbackCalls.push([a, b]),
  });
  // 初始探测 foreign → 候选 3081 探测 down → spawn 后等待循环探测 dsh
  h.probeQueue = ['foreign', 'down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.error, null);
  assert.equal(s.url, 'http://127.0.0.1:3081/'); // 运行时替换为临时端口
  assert.deepEqual(fallbackCalls, [[3080, 3081]]); // 弹窗通知（requested, fallback）
  assert.ok(logs.some((l) => l.includes('临时改用端口 3081')));
  assert.ok(logs.some((l) => l.includes('启动命令'))); // 记录实际启动命令
  h.manager.dispose();
});

test('端口被占用且候选端口全部被占用：failed + err.portOccupied，不弹窗', async () => {
  const fallbackCalls: [number, number][] = [];
  const h = makeHarness(undefined, { onPortFallback: (a, b) => fallbackCalls.push([a, b]) });
  h.probeQueue = ['foreign']; // 全部候选（50 个）探测循环返回 foreign
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.portOccupied');
  assert.equal(h.spawnCount, 0);
  assert.equal(fallbackCalls.length, 0);
  h.manager.dispose();
});

test('端口被占用且 autoStart=false：直接报占用，不替换端口', async () => {
  const fallbackCalls: [number, number][] = [];
  const h = makeHarness({ autoStart: false }, { onPortFallback: (a, b) => fallbackCalls.push([a, b]) });
  h.probeQueue = ['foreign'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.portOccupied');
  assert.equal(h.spawnCount, 0);
  assert.equal(fallbackCalls.length, 0);
  h.manager.dispose();
});

test('服务未运行且 autoStart=false：failed + err.notRunning', async () => {
  const h = makeHarness({ autoStart: false });
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.notRunning');
  assert.equal(h.spawnCount, 0);
  h.manager.dispose();
});

test('自动启动成功：down,down,dsh → ready(owned=true)，状态序列正确', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(h.spawnCount, 1);
  assert.deepEqual(h.states, ['detecting', 'starting', 'waiting', 'ready']);
  h.manager.dispose();
});

test('启动超时：failed + err.startTimeout，并停掉自己拉起的子进程（避免下次复用陈旧实例）', async () => {
  const h = makeHarness();
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.startTimeout');
  assert.equal(s.errorVars?.seconds, 0); // startTimeoutMs=50 → round(50/1000)=0（dsh.startTimeoutMs 默认 45 秒）
  assert.ok(h.child !== null && h.child.killed.length > 0, '超时后应收掉子进程（否则下次启动会复用它、拿不到 launch URL）');
  h.manager.dispose();
});

// ——— issue #23：启动总超时可配（默认 45s，可经 dsh.startTimeoutMs 调整） ———
test('启动超时可经 ManagerOptions.startTimeoutMs 配置（issue #23）', async () => {
  // harness 默认 50ms；这里用 options 覆盖成 2500ms，验证配置真的驱动超时判定与文案秒数
  const h = makeHarness({ startTimeoutMs: 2500 });
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.startTimeout');
  // 报错文案里的秒数取自生效的超时值：2500ms → 3 秒（round 到最近整数秒）
  assert.equal(s.errorVars?.seconds, 3);
  h.manager.dispose();
});

test('ManagerOptions.startTimeoutMs 优先于 deps 注入值（配置必须能覆盖测试默认）', async () => {
  // 语义：配置（options）优先，deps 只作默认。
  // 反向实现（deps 优先）会让 dsh.startTimeoutMs 永远不生效——issue #23 实现时踩过。
  const h = makeHarness({ startTimeoutMs: 1500 }, { startTimeoutMs: 600 });
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.startTimeout');
  assert.equal(s.errorVars?.seconds, 2); // options 的 1500ms 生效（round→2），而非 deps 的 600ms（round→1）
  h.manager.dispose();
});

test('等待中子进程退出且换端口无望（候选全被占）：failed + err.startCrashed', async () => {
  const h = makeHarness();
  // 初始探测 down → spawn；崩溃后自愈探测 down；findFreePort 候选探测 foreign（全被占）→ 报启动崩溃
  h.probeQueue = ['down', 'down', 'foreign'];
  const p = h.manager.ensureRunning();
  // 第一次探测后子进程已 spawn，模拟崩溃
  await new Promise((r) => setTimeout(r, 1));
  h.child?.emitExit(1);
  const s = await p;
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.startCrashed');
  h.manager.dispose();
});

test('等待中子进程退出且端口被抢占（非 dsh）：自动换端口重启 → ready', async () => {
  const logs: string[] = [];
  const fallbackCalls: [number, number][] = [];
  const h = makeHarness(undefined, {
    log: (line) => logs.push(line),
    onPortFallback: (a, b) => fallbackCalls.push([a, b]),
  });
  // 初始探测 down → spawn#1；首轮轮询 down；崩溃后自愈探测 down；findFreePort 候选 3081 down → 换端口；
  // 递归 doStart 探测 3081 down → spawn#2；等待循环探测 dsh → ready
  h.probeQueue = ['down', 'down', 'down', 'down', 'down', 'dsh'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  h.child?.emitExit(1); // 模拟启动期间端口被抢占（如 WSL/Windows localhost 共享冲突）
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.error, null);
  assert.equal(s.url, 'http://127.0.0.1:3081/'); // 运行时替换为临时端口
  assert.deepEqual(fallbackCalls, [[3080, 3081]]); // 弹窗通知
  assert.equal(h.spawnCount, 2); // 换端口后重新启动一次
  assert.ok(logs.some((l) => l.includes('启动期间被抢占') && l.includes('3081')));
  h.manager.dispose();
});

test('等待中子进程退出但端口已有 dsh（残留实例自愈）：复用 → ready(owned=false)', async () => {
  const h = makeHarness();
  // 第一次探测 down → spawn；等待循环首轮轮询 down；子进程崩溃后的自愈探测命中 dsh
  h.probeQueue = ['down', 'down', 'dsh'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  h.child?.emitExit(1); // 模拟新实例因 EADDRINUSE 崩溃退出
  const s = await p;
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false); // 复用外部（残留）服务，插件不拥有它
  assert.equal(s.error, null);
  h.manager.dispose();
});

test('ready 后子进程意外退出：回到 idle（面板据此显示已断开）', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  await h.manager.ensureRunning();
  assert.equal(h.manager.getSnapshot().state, 'ready');
  h.child?.emitExit(1);
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.equal(h.manager.getSnapshot().url, null);
  h.manager.dispose();
});

test('spawn 报 ENOENT：failed + err.dshNotFound（不空等超时）', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'down', 'down'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  // 模拟 dsh 命令不存在
  const err = Object.assign(new Error('spawn dsh ENOENT'), { code: 'ENOENT' });
  for (const cb of h.child!.errorCbs) cb(err);
  const s = await p;
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.dshNotFound');
  h.manager.dispose();
});

test('error 事件报 EINVAL：failed + err.spawnEinval 且带 cwd（不空等超时）', async () => {
  const h = makeHarness({ cwd: '\\\\wsl.localhost\\Ubuntu\\home' });
  h.probeQueue = ['down', 'down', 'down'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1));
  // 模拟 Windows 上非法 spawn 参数（EINVAL 同步异常经 error 事件异步到达）
  const err = Object.assign(new Error('spawn dsh.cmd EINVAL'), { code: 'EINVAL' });
  for (const cb of h.child!.errorCbs) cb(err);
  const s = await p;
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.spawnEinval');
  assert.equal(s.errorVars?.cwd, '\\\\wsl.localhost\\Ubuntu\\home');
  h.manager.dispose();
});

test('startDsh 同步抛 EINVAL：failed + err.spawnEinval（doStart catch 分支）', async () => {
  const logs: string[] = [];
  const h = makeHarness({ cwd: '\\\\wsl.localhost\\Ubuntu\\home' }, {
    processRunner: {
      startDsh: () => {
        throw Object.assign(new Error('spawn dsh.cmd EINVAL'), { code: 'EINVAL' });
      },
      stopChild: async () => {},
      lastChild: null,
    },
    log: (line) => logs.push(line),
  });
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.spawnEinval');
  assert.equal(s.errorVars?.cwd, '\\\\wsl.localhost\\Ubuntu\\home');
  // 日志应记录 code 与 cwd，且不再误报「未找到命令」
  assert.ok(logs.some((l) => l.includes('code=EINVAL') && l.includes('cwd=\\\\wsl.localhost\\Ubuntu\\home')));
  h.manager.dispose();
});

test('startDsh 抛 NODE_NOT_FOUND（Windows 找不到 node.exe）：failed + err.nodeNotFound', async () => {
  const h = makeHarness(undefined, {
    processRunner: {
      startDsh: () => {
        throw Object.assign(new Error('node.exe not found in PATH (dsh shim at C:\\npm\\dsh.cmd)'), { code: 'NODE_NOT_FOUND' });
      },
      stopChild: async () => {},
      lastChild: null,
    },
  });
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.nodeNotFound'); // 与「未找到 dsh」区分，提示安装/加 PATH Node.js
  h.manager.dispose();
});

test('stop() 只停插件自启的子进程', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  await h.manager.ensureRunning();
  await h.manager.stop();
  assert.deepEqual(h.child!.killed, ['SIGTERM', 'SIGKILL']);
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('复用外部服务时 stop() 不杀任何进程', async () => {
  const h = makeHarness();
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  await h.manager.stop();
  assert.equal(h.spawnCount, 0);
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('ensureRunning 并发幂等：只 spawn 一次', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  const [a, b] = await Promise.all([h.manager.ensureRunning(), h.manager.ensureRunning()]);
  assert.equal(a.state, 'ready');
  assert.equal(b.state, 'ready');
  assert.equal(h.spawnCount, 1);
  h.manager.dispose();
});

test('issue #61：connectExternal 只探测目标，即使 autoStart=true 也不启动子进程', async () => {
  const h = makeHarness();
  h.probeQueue = ['dsh'];
  const s = await h.manager.connectExternal('127.0.0.1', 4000);
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, false);
  assert.equal(h.spawnCount, 0);
  assert.deepEqual(h.manager.getTarget(), { host: '127.0.0.1', port: 4000 });
  assert.equal(s.url, 'http://127.0.0.1:4000/');
  h.manager.dispose();
});

test('issue #61：connectExternal 目标无服务时直接失败，不换端口也不自启', async () => {
  const h = makeHarness();
  h.probeQueue = ['down'];
  const s = await h.manager.connectExternal('127.0.0.1', 4000);
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.notRunning');
  assert.equal(h.spawnCount, 0);
  h.manager.dispose();
});

test('issue #61：从自启实例切换到外部实例时收掉旧子进程，外部进程不被管理', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  await h.manager.ensureRunning();
  const oldChild = h.child!;
  h.probeQueue = ['dsh'];
  const s = await h.manager.connectExternal('127.0.0.1', 4000);
  assert.equal(s.state, 'ready');
  assert.ok(oldChild.killed.length > 0, '旧的自启子进程必须停止');
  assert.equal(h.manager.getSnapshot().owned, false);
  // 停止外部连接只回到 idle，不会误以为外部进程归自己管
  await h.manager.stop();
  assert.equal(h.manager.getSnapshot().state, 'idle');
  h.manager.dispose();
});

test('issue #61：无关配置变更保留外部目标；host/port 变更后按新目标重新探测', async () => {
  const h = makeHarness();
  h.probeQueue = ['dsh'];
  await h.manager.connectExternal('127.0.0.1', 4000);
  await h.manager.reconfigure({
    profile: 'custom', host: '127.0.0.1', port: 3080, extraArgs: [], autoStart: true, timeoutMs: 100, pollMs: 5,
  });
  assert.deepEqual(h.manager.getTarget(), { host: '127.0.0.1', port: 4000 }, 'profile 变更不能把外部目标改回配置端口');
  assert.equal(h.manager.getSnapshot().state, 'ready');

  h.probeQueue = ['dsh'];
  const s = await h.manager.reconfigure({
    host: '127.0.0.1', port: 5000, extraArgs: [], autoStart: false, timeoutMs: 100, pollMs: 5,
  });
  assert.equal(s.state, 'ready');
  assert.deepEqual(h.manager.getTarget(), { host: '127.0.0.1', port: 5000 });
  assert.equal(s.url, 'http://127.0.0.1:5000/');
  h.manager.dispose();
});

test('issue #63：双面板并发启动超时只留一个子进程，重试时可重新启动', async () => {
  const h = makeHarness();
  h.probeQueue = ['down'];
  const [a, b] = await Promise.all([h.manager.ensureRunning(), h.manager.ensureRunning()]);
  assert.equal(a.state, 'failed');
  assert.equal(a.error, 'err.startTimeout');
  assert.equal(b.error, 'err.startTimeout');
  assert.equal(h.spawnCount, 1, '并发调用只能拉起一个子进程');
  assert.ok(h.child!.killed.length > 0, '超时后必须收掉子进程');

  h.probeQueue = ['down', 'dsh'];
  const retry = await h.manager.ensureRunning();
  assert.equal(retry.state, 'ready');
  assert.equal(h.spawnCount, 2, '重试应重新拉起一个子进程，而不是复用超时残留实例');
  h.manager.dispose();
});

test('reconfigure 换端口或 profile：自启服务按新目标重启', async () => {
  for (const target of [{ port: 4000 }, { profile: 'custom-profile' }]) {
    const h = makeHarness();
    h.probeQueue = ['down', 'dsh'];
    await h.manager.ensureRunning();
    assert.deepEqual(h.spawnProfiles, [undefined]);
    const oldChild = h.child!;
    h.probeQueue = ['down', 'dsh'];
    const s = await h.manager.reconfigure({
      host: '127.0.0.1', port: 3080, extraArgs: [], autoStart: true, timeoutMs: 100, pollMs: 5,
      ...target,
    });
    assert.equal(s.state, 'ready');
    assert.ok(oldChild.killed.length > 0);
    assert.equal(h.manager.getTarget().port, target.port ?? 3080);
    assert.equal(h.spawnCount, 2);
    assert.equal(h.spawnProfiles[1], target.profile);
    h.manager.dispose();
  }
  const h = makeHarness();
  h.probeQueue = ['down', 'dsh'];
  await h.manager.ensureRunning();
  await h.manager.reconfigure({
    profile: 'web', host: '127.0.0.1', port: 3080, extraArgs: [], autoStart: true, timeoutMs: 100, pollMs: 5,
  });
  assert.equal(h.spawnCount, 1, '回退到默认 web 不应重启服务');
  h.manager.dispose();
});

test('启动等待阶段 stop()：立即停掉子进程、流程以 idle 结束（不误报崩溃）', async () => {
  const h = makeHarness();
  h.probeQueue = ['down', 'down', 'down'];
  const p = h.manager.ensureRunning();
  await new Promise((r) => setTimeout(r, 1)); // 子进程已 spawn，进入 waiting
  await h.manager.stop();
  h.child?.emitExit(1); // 模拟真实 kill 触发的 exit 事件竞态
  const s = await p;
  assert.equal(s.state, 'idle'); // stopRequested 判定先于 childExited，不误报 startCrashed
  assert.equal(h.manager.getSnapshot().state, 'idle');
  assert.ok(h.child!.killed.length > 0); // 子进程被停掉，无孤儿
  h.manager.dispose();
});

test('复用外部服务失联：健康探测发现后回到 idle（面板显示已断开）', async () => {
  const h = makeHarness({}, { healthIntervalMs: 30 });
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  assert.equal(h.manager.getSnapshot().state, 'ready');
  try {
    h.probeQueue = ['down', 'down', 'dsh', 'down', 'down', 'down'];
    const before = h.probeCount;
    await waitFor(() => h.manager.getSnapshot().state === 'idle');
    assert.equal(h.probeCount - before, 6, '成功探测应重置连续失败次数');
  } finally { h.manager.dispose(); }
});

test('端口变成其他服务时不等待三次超时', async () => {
  const h = makeHarness({}, { healthIntervalMs: 10 });
  try {
    h.probeQueue = ['dsh', 'foreign'];
    await h.manager.ensureRunning();
    await waitFor(() => h.manager.getSnapshot().state === 'idle');
    assert.equal(h.probeCount, 2);
  } finally { h.manager.dispose(); }
});

test('Windows spawn 带 cwd 同步抛 EINVAL 时自动去掉 cwd 重试一次并成功', async () => {
  const logs: string[] = [];
  const receivedCwds: (string | undefined)[] = []; // 记录每次 startDsh 收到的 cwd
  const h = makeHarness({ cwd: 'D:\\work\\项目' }, {
    processRunner: {
      startDsh: (opts) => {
        h.spawnCount += 1;
        receivedCwds.push(opts.cwd);
        if (opts.cwd !== undefined) {
          // 第一次（带 cwd）同步抛 EINVAL，模拟 Windows 上 .cmd 带 cwd 的已知问题
          throw Object.assign(new Error('spawn dsh.cmd EINVAL'), { code: 'EINVAL' });
        }
        // 第二次（去掉 cwd）成功返回子进程
        h.child = new FakeChild();
        return h.child;
      },
      stopChild: async (c) => {
        c.kill('SIGTERM');
        c.kill('SIGKILL');
      },
      lastChild: null,
    },
    log: (line) => logs.push(line),
  });
  h.probeQueue = ['down', 'dsh'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'ready');
  assert.equal(s.owned, true);
  assert.equal(h.spawnCount, 2); // 第一次抛、第二次成功
  assert.deepEqual(receivedCwds, ['D:\\work\\项目', undefined]); // 第二次 cwd 为 undefined
  assert.ok(logs.some((l) => l.includes('回退'))); // 日志应含「回退」相关字样
  h.manager.dispose();
});

test('去掉 cwd 重试仍抛 EINVAL 时置 err.spawnEinval', async () => {
  const logs: string[] = [];
  const receivedCwds: (string | undefined)[] = [];
  const h = makeHarness({ cwd: '\\\\wsl.localhost\\Ubuntu\\home' }, {
    processRunner: {
      startDsh: (opts) => {
        receivedCwds.push(opts.cwd);
        // 无论是否带 cwd 都抛 EINVAL → 降级重试后仍然失败，最终 err.spawnEinval
        throw Object.assign(new Error('spawn dsh.cmd EINVAL'), { code: 'EINVAL' });
      },
      stopChild: async () => {},
      lastChild: null,
    },
    log: (line) => logs.push(line),
  });
  h.probeQueue = ['down'];
  const s = await h.manager.ensureRunning();
  assert.equal(s.state, 'failed');
  assert.equal(s.error, 'err.spawnEinval');
  assert.equal(s.errorVars?.cwd, '\\\\wsl.localhost\\Ubuntu\\home');
  assert.deepEqual(receivedCwds, ['\\\\wsl.localhost\\Ubuntu\\home', undefined]); // 重试时 cwd 为 undefined
  h.manager.dispose();
});

test('复用外部服务 stop()：清理健康定时器并回到 idle', async () => {
  const h = makeHarness({}, { healthIntervalMs: 30 });
  h.probeQueue = ['dsh'];
  await h.manager.ensureRunning();
  assert.equal(h.manager.getSnapshot().state, 'ready');
  await h.manager.stop();
  assert.equal(h.manager.getSnapshot().state, 'idle');
  // 停止后不应再有探测发生：若定时器泄漏，30ms 间隔会在 90ms 内触发约 3 次探测
  const probesBefore = h.probeCount;
  h.probeQueue = ['foreign'];
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(h.probeCount, probesBefore); // 无新增探测 = 定时器已清理
  h.manager.dispose();
});
test('旧版 dsh 不支持 --no-open：识别 stderr 后去掉该参数原端口重启（不级联换端口）', async () => {
  const h = makeHarness({ openInBrowser: false, pollMs: 1 });
  // 探测队列：先给足 'down' 让首次启动进入 waiting（不提前命中 dsh），崩溃后二次启动再命中 'dsh'
  h.probeQueue = ['down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'dsh'];
  const done = h.manager.ensureRunning();

  // 轮询等待首次 spawn（最长 500ms），确保已进入 waiting 且子进程处理器已挂载
  const deadline = Date.now() + 500;
  while (h.spawnCount < 1 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(h.spawnCount, 1, '首次应启动子进程');
  assert.equal(h.spawnOpenInBrowser[0], false, '首次传 openInBrowser=false → 追加 --no-open');
  // stderr 先到（commander 报错），随后子进程退出 —— 模拟真实崩溃顺序
  h.child?.emitStderr("error: unknown option '--no-open'");
  h.child?.emitExit(1);

  const s = await done;
  assert.equal(s.state, 'ready', '应自动去掉 --no-open 后原端口重启并就绪');
  assert.equal(h.spawnCount, 2, '应恰好重试一次（第二次不再带 --no-open）');
  assert.equal(h.spawnOpenInBrowser[1], true, '重试时 openInBrowser=true → 不追加 --no-open');
  h.manager.dispose();
});
test('isNoOpenStderr：仅当 stderr 含 "unknown option" 且 "-no-open" 时判定为 --no-open 不支持（纯函数）', () => {
  assert.equal(isNoOpenStderr("error: unknown option '--no-open'"), true, '旧版 dsh 崩溃文本应命中');
  assert.equal(isNoOpenStderr("Error: listen EADDRINUSE: address already in use"), false, '真实端口占用不误判');
  assert.equal(isNoOpenStderr("dsh: 服务启动失败"), false, '无关报错不误判');
  assert.equal(isNoOpenStderr(""), false);
  assert.equal(isNoOpenStderr("--other --option --no-open is fine"), false, '需同时含 unknown option 才是崩溃标记');
});

test('启动子进程 stdout 打印 dsh web 启动网址（0.1.2 带 token）→ onLaunchUrl 收到匹配端口的 URL', async () => {
  const launchUrls: string[] = [];
  const h = makeHarness(undefined, { onLaunchUrl: (u) => launchUrls.push(u) });
  // foreign → 换端口 3081 → spawn → 等待就绪（dsh）
  h.probeQueue = ['foreign', 'down', 'dsh'];
  const done = h.manager.ensureRunning();
  await waitFor(() => h.child !== null); // spawn 已发生
  // 模拟 dsh 输出：0.1.2 的鉴权就绪行（含 LAN 后缀同行）
  h.child!.emitStdout(
    'dsh web: http://127.0.0.1:3081/?token=ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI (LAN: http://192.168.1.5:3081/?token=ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI)\n',
  );
  // 噪音行不应触发回调
  h.child!.emitStdout('[stdout] some noise line\n');
  const s = await done;
  assert.equal(s.state, 'ready');
  assert.equal(s.url, 'http://127.0.0.1:3081/'); // 换端口后 URL 同步
  assert.deepEqual(launchUrls, ['http://127.0.0.1:3081/?token=ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI']);
  h.manager.dispose();
});

test('启动网址行跨 chunk 分片（无换行边界）仍能完整解析', async () => {
  const launchUrls: string[] = [];
  const h = makeHarness(undefined, { onLaunchUrl: (u) => launchUrls.push(u) });
  h.probeQueue = ['foreign', 'down', 'dsh'];
  const done = h.manager.ensureRunning();
  await waitFor(() => h.child !== null);
  const url = 'http://127.0.0.1:3081/?token=ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI';
  // 第一片不带换行：解析器须缓存残行
  h.child!.emitStdout(`dsh web: ${url.slice(0, 30)}`);
  h.child!.emitStdout(`${url.slice(30)}\n`);
  const s = await done;
  assert.equal(s.state, 'ready');
  assert.deepEqual(launchUrls, [url]);
  h.manager.dispose();
});

test('stdout 网址端口与当前目标端口不一致（如残留旧端口输出）→ 不触发回调', async () => {
  const launchUrls: string[] = [];
  const h = makeHarness(undefined, { onLaunchUrl: (u) => launchUrls.push(u) });
  h.probeQueue = ['foreign', 'down', 'dsh'];
  const done = h.manager.ensureRunning();
  await waitFor(() => h.child !== null);
  h.child!.emitStdout('dsh web: http://127.0.0.1:3999/?token=abc123\n'); // 端口 3999 ≠ 3081
  const s = await done;
  assert.equal(s.state, 'ready');
  assert.deepEqual(launchUrls, []);
  h.manager.dispose();
});

test('stdout 打印 --public-url 公网启动网址 → 改写到当前本地目标后交给 onLaunchUrl', async () => {
  const launchUrls: string[] = [];
  const h = makeHarness(undefined, { onLaunchUrl: (u) => launchUrls.push(u) });
  h.probeQueue = ['foreign', 'down', 'dsh'];
  const done = h.manager.ensureRunning();
  await waitFor(() => h.child !== null);
  const token = 'ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI';
  h.child!.emitStdout(`dsh web: https://example.com/?token=${token}\n`);
  const s = await done;
  assert.equal(s.state, 'ready');
  assert.deepEqual(launchUrls, [`http://127.0.0.1:3081/?token=${token}`]);
  h.manager.dispose();
});

test('stdout 日志打码 token（日志零明文），onLaunchUrl 回调仍收原文', async () => {
  const logs: string[] = [];
  const launchUrls: string[] = [];
  const h = makeHarness(undefined, { log: (l) => logs.push(l), onLaunchUrl: (u) => launchUrls.push(u) });
  h.probeQueue = ['foreign', 'down', 'dsh'];
  const done = h.manager.ensureRunning();
  await waitFor(() => h.child !== null);
  h.child!.emitStdout('dsh web: http://127.0.0.1:3081/?tok');
  h.child!.emitStdout('en=SECRETTOKEN0123456789 (LAN: http://192.168.1.5:3081/?token=SECRETTOKEN0123456789)\n');
  h.child!.emitStderr('URL ?token=SECRET');
  h.child!.emitStderr('TOKEN0123456789\n');
  const s = await done;
  assert.equal(s.state, 'ready');
  assert.equal(launchUrls.length, 1);
  assert.ok(launchUrls[0].includes('token=SECRETTOKEN0123456789'), '解析回调必须使用原文 token');
  assert.ok(logs.some(l => l.includes('[stderr] URL ?token=***')));
  assert.ok(!logs.some((l) => l.includes('TOKEN0123456789')), '输出日志不得出现明文 token');
  h.manager.dispose();
});

// ——— issue #23：设置项改动后超时值必须立即生效（走 reconfigure 路径） ———
test('reconfigure 会同步新的 startTimeoutMs（改设置后无需重载窗口）', async () => {
  const h = makeHarness({ startTimeoutMs: 50 });
  h.probeQueue = ['down'];
  const before = await h.manager.ensureRunning();
  assert.equal(before.error, 'err.startTimeout');
  assert.equal(before.errorVars?.seconds, 0); // 50ms → round→0

  // 模拟用户在设置里把超时改成 1500ms 后触发的配置变更
  await h.manager.reconfigure({
    host: '127.0.0.1', port: 3080, extraArgs: [], autoStart: true,
    timeoutMs: 100, pollMs: 5, startTimeoutMs: 1500,
  });
  h.probeQueue = ['down'];
  const after = await h.manager.ensureRunning();
  assert.equal(after.error, 'err.startTimeout');
  assert.equal(after.errorVars?.seconds, 2, '新超时值应已生效（1500ms → round→2）');
  h.manager.dispose();
});
