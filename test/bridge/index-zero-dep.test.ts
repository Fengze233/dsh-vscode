// test/bridge/index-zero-dep.test.ts — 桥接 host 插件「零外部依赖」约束防回归测试
// 背景（Windows 实测根因，见 bridge-zero-dep 修复）：
// VS Code 扩展宿主 spawn 的 dsh 进程对 include 条目走「裸 ESM import」解析路径，
// 桥接包会从 npm 全局顶层 node_modules 被加载；而 cordis 等依赖嵌套在
// @deepseek-ai/dsh/node_modules 内部，顶层解析不到——index.js 里任何外部 import
// （如 import { Service } from "@deepseek-ai/cordis"）都会在该场景抛
// ERR_MODULE_NOT_FOUND 使整个插件树加载失败。
// 因此 index.js 不得 import 任何外部包（Node 内置 node:* 模块除外），
// 且保持 cordis 函数式插件，
// 本测试锁死这一约束，防止未来无意中加回外部依赖。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// @ts-expect-error host 侧桥接是零依赖 JS 插件，没有类型声明文件
import plugin from '../../bridge-client/lib/index.js';

/** 读取 bridge-client/lib/index.js 源码 */
function readIndexSource(): string {
  return readFileSync(join(process.cwd(), 'bridge-client', 'lib', 'index.js'), 'utf8');
}

test('连接鉴权内的只读路由只返回当前登记的工作区根', async () => {
  const rows = [{ path: '/agents', title: 'private' }];
  let route: any;
  plugin({ inject(deps: string[], mount: (scope: unknown) => void) {
    if (!deps.includes('connection')) return;
    mount({
      workspaceRegistry: { list: () => rows },
      connection: { fetch: { register(value: unknown) { route = value; } } },
      effect: (register: () => void) => register(),
    });
  } });
  assert.equal(route.path, '/api/vscode.workspaces');
  assert.deepEqual(route.methods, ['GET']);
  assert.deepEqual(await (await route.fetch()).json(), { roots: ['/agents'] });
  rows.pop();
  assert.deepEqual(await (await route.fetch()).json(), { roots: [] });
});

test('index.js 零外部依赖：只允许 node:* 内置 import，不含 require/动态 import/外部 re-export', () => {
  const code = readIndexSource();
  // 移除注释后再做文本检测（注释里的「不得 import」说明文字不算依赖）
  const noComments = code.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const hasDynamicImport = noComments.includes('import(');
  const hasRequire = noComments.includes('require(');
  assert.equal(hasDynamicImport, false, '不得出现动态 import()');
  assert.equal(hasRequire, false, '不得出现 require()');
  const staticImports = [...noComments.matchAll(/^\s*import\s+.+?\s+from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  const externalImports = staticImports.filter((s) => !s.startsWith('node:'));
  assert.deepEqual(externalImports, [], '不得 import 外部包（会让 VS Code 场景插件树加载失败）');
  const reExports = [...noComments.matchAll(/^\s*export\s+.+?\s+from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.deepEqual(reExports.filter((s) => !s.startsWith('node:')), [], '不得 re-export 外部包');
});

test('index.js 为 cordis 函数式插件且插件名与包名一致', () => {
  const code = readIndexSource();
  // 函数式插件：export default 一个函数（cordis registry.plugin 对 typeof === "function" 直接支持）
  assert.ok(/export default\s+\w+;/.test(code), '应为 export default 具名函数插件');
  assert.ok(/function\s+\w+\s*\(\s*ctx\s*\)/.test(code), '应为接收 ctx 的函数式插件');
  // 插件名须用 Object.defineProperty 设置（ESM 严格模式下函数 name 只读，直接赋值会抛 TypeError）
  assert.ok(/Object\.defineProperty\(\s*plugin\s*,\s*"name"\s*,\s*\{\s*value:\s*"dsh-vscode-bridge"\s*\}\s*\)/.test(code), '插件名应通过 Object.defineProperty 设为包名 dsh-vscode-bridge');
  // 移除注释后，运行代码不得引用 @deepseek-ai/cordis 包
  const codeWithoutComments = code.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!codeWithoutComments.includes('@deepseek-ai/cordis'), '运行代码不得引用 @deepseek-ai/cordis');
});

test('index.js host 插件：entry-url 事件把 dsh web 启动网址写入按端口区分的 0600 文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-discovery-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  try {
    let listener: ((baseUrl: string, entries: Array<{ label: string; url: string }>) => void) | undefined;
    const webCtx = {
      webServer: { port: 3080, host: '127.0.0.1' },
      on: (event: string, cb: typeof listener): void => {
        if (event === 'webserver/entry-url') listener = cb;
      },
    };
    plugin({
      inject: (deps: string[], fn: (ctx: typeof webCtx) => void): void => {
        if (deps.includes('workspaceRegistry')) return;
        assert.deepEqual(deps, ['webServer']);
        fn(webCtx);
      },
    } as never);
    assert.ok(listener, '应注册 webserver/entry-url 监听');
    const entries: Array<{ label: string; url: string }> = [];
    listener!('http://127.0.0.1:3080/', entries);
    // 监听顺序可能早于 auth-token：同一轮事件派发中后追加的条目也要能被微任务读到
    entries.push({ label: 'other', url: 'http://unused' });
    entries.push({ label: 'dsh web', url: 'https://example.com/?token=TESTTOKEN' });
    await Promise.resolve();
    const file = join(dir, '.vscode-launch-url-3080.json');
    const record = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(record, { url: 'https://example.com/?token=TESTTOKEN', port: 3080 });
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600, '启动网址文件必须是 0600');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
