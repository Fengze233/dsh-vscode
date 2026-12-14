// test/config.test.ts — 配置规范化与回环地址校验的单元测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeConfig,
  isLoopbackHost,
  DEFAULTS,
  MIN_START_TIMEOUT_MS,
  MAX_START_TIMEOUT_MS,
  buildChildEnv,
  PANEL_ZOOM_LEVELS,
} from '../src/config';

test('合法配置原样通过', () => {
  const { config, errors } = normalizeConfig({
    host: 'localhost', port: 4000, autoStart: false, stopOnExit: false, extraArgs: ['--trusted-host', 'x:1'],
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(config, {
    profile: 'web',
    host: 'localhost', port: 4000, autoStart: false, stopOnExit: false, extraArgs: ['--trusted-host', 'x:1'],
    bridgeEnabled: true, workspaceRootIndex: 0, workspaceAutoOpen: true, silenceWarning: false, executablePath: '',
    openInBrowser: false, remoteEnabled: false, imageFallback: true,
    // issue #23：启动总超时改为可配，默认 45s（旧硬编码 15s 会把已就绪的服务判超时）
    startTimeoutMs: 45000,
    // issue #18：子进程环境变量注入（默认关闭/为空，保持既有行为）
    env: {}, useEnvProxy: false,
    // issue #8：面板缩放（默认 1 = 不缩放）
    panelZoomLevel: 1, language: 'auto',
    // v0.4.3：启动来源首选（auto = npm 优先，没有再桌面端）与桌面端命令路径（空 = 自动探测）
    launchPreference: 'auto', desktopCommandPath: '',
  });
});

test('launchPreference：默认 auto，非法值回退 auto 并记错误', () => {
  assert.equal(normalizeConfig({}).config.launchPreference, 'auto');
  assert.equal(normalizeConfig({ launchPreference: 'desktop' }).config.launchPreference, 'desktop');
  assert.equal(normalizeConfig({ launchPreference: 'npm' }).config.launchPreference, 'npm');
  const bad = normalizeConfig({ launchPreference: 'nope' });
  assert.equal(bad.config.launchPreference, 'auto');
  assert.ok(bad.errors.some((e) => e.includes('dsh.launchPreference')));
});

test('desktopCommandPath：默认空串；非字符串静默回退；相对路径记错误并视为空', () => {
  assert.equal(normalizeConfig({}).config.desktopCommandPath, '');
  assert.equal(normalizeConfig({ desktopCommandPath: 'C:\\x\\dsh.cmd' }).config.desktopCommandPath, 'C:\\x\\dsh.cmd');
  assert.equal(normalizeConfig({ desktopCommandPath: 'C:\\x\\dsh.cmd' }).errors.length, 0);
  assert.equal(normalizeConfig({ desktopCommandPath: 42 as never }).config.desktopCommandPath, '');
  assert.equal(normalizeConfig({ desktopCommandPath: 42 as never }).errors.length, 0);
  const rel = normalizeConfig({ desktopCommandPath: 'tools\\dsh.cmd' });
  assert.equal(rel.config.desktopCommandPath, '');
  assert.ok(rel.errors.some((e) => e.includes('dsh.desktopCommandPath')));
});

test('缺省值回退默认，profile 默认 web，支持自定义 profile', () => {
  const { config } = normalizeConfig({});
  assert.deepEqual(config, DEFAULTS);
  assert.equal(config.profile, 'web');
  assert.equal(normalizeConfig({ profile: 'web' }).config.profile, 'web');
  const custom = normalizeConfig({ profile: 'custom-profile' });
  assert.equal(custom.config.profile, 'custom-profile');
  assert.deepEqual(custom.errors, []);
  const trimmed = normalizeConfig({ profile: ' custom-profile ' });
  assert.equal(trimmed.config.profile, 'custom-profile');
  assert.deepEqual(trimmed.errors, []);
  for (const profile of ['a', 'profile_2', '.custom', 'test.profile-3']) {
    assert.equal(normalizeConfig({ profile }).config.profile, profile);
  }
  for (const profile of ['', ' ', '.', '..', '../other', 'a/b', 'a\\b', 'a\0b', '--help', '-custom', 'custom profile', 'C:profile', 42]) {
    const invalid = normalizeConfig({ profile: profile as string });
    assert.equal(invalid.config.profile, 'web');
    assert.equal(invalid.errors.length, 1);
  }
});

test('非回环地址回退默认并记录错误', () => {
  const { config, errors } = normalizeConfig({ host: '192.168.1.5' });
  assert.equal(config.host, DEFAULTS.host);
  assert.equal(errors.length, 1);
});

test('端口非法（越界/非整数）回退默认并记录错误', () => {
  for (const bad of [-1, 65536, 1.5, NaN]) {
    const { config, errors } = normalizeConfig({ port: bad });
    assert.equal(config.port, DEFAULTS.port);
    assert.equal(errors.length, 1);
  }
});

test('extraArgs 非字符串元素被过滤', () => {
  const { config } = normalizeConfig({ extraArgs: ['--a', 1 as unknown as string, '--b'] });
  assert.deepEqual(config.extraArgs, ['--a', '--b']);
});

test('回环地址识别', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('192.168.0.1'), false);
  assert.equal(isLoopbackHost('example.com'), false);
});

test('normalizeConfig 处理桥接新设置项的缺省与非法值', () => {
  // 缺省值：bridgeEnabled 默认 true、workspaceRootIndex 默认 0、silenceWarning 默认 false
  const r1 = normalizeConfig({});
  assert.equal(r1.config.bridgeEnabled, true);
  assert.equal(r1.config.workspaceRootIndex, 0);
  assert.equal(r1.config.silenceWarning, false);
  // 合法值原样通过
  const r2 = normalizeConfig({ bridgeEnabled: false, workspaceRootIndex: 2, silenceWarning: true });
  assert.equal(r2.config.bridgeEnabled, false);
  assert.equal(r2.config.workspaceRootIndex, 2);
  assert.equal(r2.config.silenceWarning, true);
  // 非法值回退默认并记录错误
  const r3 = normalizeConfig({ workspaceRootIndex: -1 });
  assert.equal(r3.config.workspaceRootIndex, 0); // 非法回退默认
  assert.equal(r3.errors.length, 1);
});

test('workspaceAutoOpen 默认开，仅显式布尔值生效', () => {
  assert.equal(DEFAULTS.workspaceAutoOpen, true);
  assert.equal(normalizeConfig({}).config.workspaceAutoOpen, true);
  assert.equal(normalizeConfig({ workspaceAutoOpen: false }).config.workspaceAutoOpen, false);
  // 非布尔（手改 settings.json 的脏值）静默回退默认，不阻塞其它设置
  const dirty = normalizeConfig({ workspaceAutoOpen: 'yes' as unknown as boolean });
  assert.equal(dirty.config.workspaceAutoOpen, true);
  assert.deepEqual(dirty.errors, []);
});

test('workspaceRootIndex 非法分支逐类回退并记录错误', () => {
  // 非整数（1.5 / NaN）与类型错误（字符串）都必须回退 0 并记录 error
  const r1 = normalizeConfig({ workspaceRootIndex: 1.5 });
  assert.equal(r1.config.workspaceRootIndex, 0);
  assert.equal(r1.errors.length, 1);
  const r2 = normalizeConfig({ workspaceRootIndex: Number.NaN });
  assert.equal(r2.config.workspaceRootIndex, 0);
  assert.equal(r2.errors.length, 1);
  const r3 = normalizeConfig({ workspaceRootIndex: '2' as unknown as number });
  assert.equal(r3.config.workspaceRootIndex, 0);
  assert.equal(r3.errors.length, 1);
});

test('executablePath：缺省回退空串', () => {
  const { config } = normalizeConfig({});
  assert.equal(config.executablePath, '');
});

test('executablePath：非字符串静默回退空串', () => {
  const r1 = normalizeConfig({ executablePath: 123 as unknown as string });
  assert.equal(r1.config.executablePath, '');
  assert.equal(r1.errors.length, 0); // 静默回退，不记录错误
  const r2 = normalizeConfig({ executablePath: undefined });
  assert.equal(r2.config.executablePath, '');
});

test('executablePath：合法值原样通过（含空串）', () => {
  assert.equal(normalizeConfig({ executablePath: 'C:\\tools\\dsh.cmd' }).config.executablePath, 'C:\\tools\\dsh.cmd');
  assert.equal(normalizeConfig({ executablePath: '' }).config.executablePath, '');
});

// —— v0.3.0 新设置：openInBrowser / remoteEnabled / imageFallback ——
test('v0.3.0 新设置缺省值：openInBrowser=false / remoteEnabled=false / imageFallback=true', () => {
  const r = normalizeConfig({});
  assert.equal(r.config.openInBrowser, false);
  assert.equal(r.config.remoteEnabled, false);
  assert.equal(r.config.imageFallback, true);
  assert.deepEqual(r.config, DEFAULTS);
});

test('v0.3.0 新设置合法值原样通过', () => {
  const r1 = normalizeConfig({ openInBrowser: true, remoteEnabled: true, imageFallback: false });
  assert.equal(r1.config.openInBrowser, true);
  assert.equal(r1.config.remoteEnabled, true);
  assert.equal(r1.config.imageFallback, false);
  assert.equal(r1.errors.length, 0);
});

test('v0.3.0 新设置非布尔值回退默认（不记错误）', () => {
  const r2 = normalizeConfig({ openInBrowser: 'yes' as unknown as boolean });
  assert.equal(r2.config.openInBrowser, false);
  const r3 = normalizeConfig({ remoteEnabled: 1 as unknown as boolean });
  assert.equal(r3.config.remoteEnabled, false);
  const r4 = normalizeConfig({ imageFallback: 0 as unknown as boolean });
  assert.equal(r4.config.imageFallback, true);
  assert.equal(r2.errors.length, 0);
  assert.equal(r3.errors.length, 0);
  assert.equal(r4.errors.length, 0);
});

// ——— issue #23：启动总超时可配 ———
// 背景：Windows 冷启动实测 17–23s，旧的硬编码 15s 会让已就绪的服务被判「未就绪」。
test('startTimeoutMs 默认 45 秒（issue #23：替代原先 15s 硬编码）', () => {
  const r = normalizeConfig({});
  assert.equal(r.config.startTimeoutMs, 45000);
  assert.equal(DEFAULTS.startTimeoutMs, 45000);
});

test('startTimeoutMs 合法值(含边界)原样保留且不报错', () => {
  for (const ok of [MIN_START_TIMEOUT_MS, 45000, MAX_START_TIMEOUT_MS]) {
    const r = normalizeConfig({ startTimeoutMs: ok });
    assert.equal(r.config.startTimeoutMs, ok, `ok=${ok}`);
    assert.deepEqual(r.errors, [], `ok=${ok}`);
  }
});

test('startTimeoutMs 越界/非整数 → 回退默认并记录错误', () => {
  for (const bad of [MIN_START_TIMEOUT_MS - 1, MAX_START_TIMEOUT_MS + 1, 15000.5, -1, NaN]) {
    const r = normalizeConfig({ startTimeoutMs: bad });
    assert.equal(r.config.startTimeoutMs, 45000, `bad=${bad}`);
    assert.ok(r.errors.length > 0, `bad=${bad} 应记录错误`);
  }
});

test('startTimeoutMs 非数字类型 → 回退默认并记录错误', () => {
  const r = normalizeConfig({ startTimeoutMs: '45000' as unknown as number });
  assert.equal(r.config.startTimeoutMs, 45000);
  assert.ok(r.errors.length > 0);
});

// ——— issue #18：dsh.env / dsh.useEnvProxy ———
test('env 默认空对象、合法键值原样保留（issue #18）', () => {
  const r1 = normalizeConfig({});
  assert.deepEqual(r1.config.env, {});
  assert.equal(r1.config.useEnvProxy, false);

  const r2 = normalizeConfig({ env: { NODE_OPTIONS: '--use-env-proxy', HTTPS_PROXY: 'http://127.0.0.1:11888' } });
  assert.deepEqual(r2.config.env, { NODE_OPTIONS: '--use-env-proxy', HTTPS_PROXY: 'http://127.0.0.1:11888' });
  assert.deepEqual(r2.errors, []);
});

test('env 非法条目被跳过并记录错误（值非字符串 / 键含 = 或为空）', () => {
  const r = normalizeConfig({
    env: { GOOD: '1', BAD_NUM: 2 as unknown as string, 'A=B': 'x', '': 'y' },
  });
  assert.deepEqual(r.config.env, { GOOD: '1' });
  assert.equal(r.errors.length, 3);
});

test('env 非对象（数组/字符串/null）→ 回退空对象并记录错误', () => {
  for (const bad of [[], 'x', null, 42] as unknown[]) {
    const r = normalizeConfig({ env: bad as Record<string, string> });
    assert.deepEqual(r.config.env, {}, `bad=${JSON.stringify(bad)}`);
    assert.ok(r.errors.length > 0, `bad=${JSON.stringify(bad)} 应记录错误`);
  }
});

test('useEnvProxy 非布尔 → 静默回退 false（不记错误）', () => {
  const r = normalizeConfig({ useEnvProxy: 'yes' as unknown as boolean });
  assert.equal(r.config.useEnvProxy, false);
  assert.deepEqual(r.errors, []);
});

test('buildChildEnv：useEnvProxy=false 时不改动 NODE_OPTIONS', () => {
  assert.deepEqual(buildChildEnv({}, false), {});
  assert.deepEqual(buildChildEnv({ NODE_OPTIONS: '--max-old-space-size=4096' }, false), {
    NODE_OPTIONS: '--max-old-space-size=4096',
  });
});

test('buildChildEnv：useEnvProxy=true 时注入 --use-env-proxy', () => {
  // 原先没有 NODE_OPTIONS → 直接设为该标志
  assert.deepEqual(buildChildEnv({}, true), { NODE_OPTIONS: '--use-env-proxy' });
  // 已有其它选项 → 追加而不是覆盖
  assert.deepEqual(buildChildEnv({ NODE_OPTIONS: '--max-old-space-size=4096' }, true), {
    NODE_OPTIONS: '--max-old-space-size=4096 --use-env-proxy',
  });
  // 已包含该标志（含经由 dsh.env 显式设置的情况）→ 不重复追加
  assert.deepEqual(buildChildEnv({ NODE_OPTIONS: '--use-env-proxy' }, true), {
    NODE_OPTIONS: '--use-env-proxy',
  });
  assert.deepEqual(buildChildEnv({ NODE_OPTIONS: '--max-old-space-size=4096 --use-env-proxy' }, true), {
    NODE_OPTIONS: '--max-old-space-size=4096 --use-env-proxy',
  });
});

test('buildChildEnv：不改动入参对象（纯函数）', () => {
  const input = { NODE_OPTIONS: '--a' };
  buildChildEnv(input, true);
  assert.deepEqual(input, { NODE_OPTIONS: '--a' });
});

// ——— issue #8：面板缩放（范围 0.5–1.5，支持自定义值） ———
test('panelZoomLevel 默认 1；档位与自定义值都合法', () => {
  assert.equal(normalizeConfig({}).config.panelZoomLevel, 1);
  for (const lv of [...PANEL_ZOOM_LEVELS, 1.15, 0.55, 1.5, 0.5]) {
    const r = normalizeConfig({ panelZoomLevel: lv });
    assert.equal(r.config.panelZoomLevel, lv, `level=${lv}`);
    assert.deepEqual(r.errors, [], `level=${lv} 不应报错`);
  }
});

test('panelZoomLevel 越界或非数字 → 回退默认并记录错误', () => {
  for (const bad of [0, 0.3, 0.49, 1.51, 3, -1, NaN, Infinity]) {
    const r = normalizeConfig({ panelZoomLevel: bad });
    assert.equal(r.config.panelZoomLevel, 1, `bad=${bad}`);
    assert.ok(r.errors.length > 0, `bad=${bad} 应记录错误`);
  }
});

test('panelZoomLevel 非数字类型 → 回退默认并记录错误', () => {
  const r = normalizeConfig({ panelZoomLevel: '1.25' as unknown as number });
  assert.equal(r.config.panelZoomLevel, 1);
  assert.ok(r.errors.length > 0);
});

test('language：默认 auto，接受 en/zh-cn，非法值回退 auto 并记错误', () => {
  assert.equal(normalizeConfig({}).config.language, 'auto');
  assert.equal(normalizeConfig({ language: 'en' }).config.language, 'en');
  assert.equal(normalizeConfig({ language: 'zh-cn' }).config.language, 'zh-cn');
  const bad = normalizeConfig({ language: 'fr' });
  assert.equal(bad.config.language, 'auto');
  assert.ok(bad.errors.some((e) => e.includes('dsh.language')));
});
