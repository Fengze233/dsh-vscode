// bridge-client/lib/index.js — host 侧桥接插件：注册插件树条目，并把 DSH 的登录启动网址
// 写到一个仅当前用户可读的文件，供 VS Code 扩展在复用外部 DSH 进程时自动发现。
//
// 零外部依赖（重要约束）：本文件不得 import 任何外部包，包括 @deepseek-ai/cordis。
// 背景（Windows 实测根因，见 bridge-zero-dep 修复）：
// VS Code 扩展宿主 spawn 的 dsh 进程拿不到 dsh 内部模块加载 hook，include 条目
// 回退到「裸 ESM import」路径——其解析锚点是 cordis-plugin-loader 自身的文件位置
// （dsh 安装目录内部），因此桥接包会从 npm 全局顶层 node_modules 被加载；
// 而 npm 全局安装的依赖（如 cordis）嵌套在 @deepseek-ai/dsh/node_modules 内部，
// 顶层解析不到。桥接包自身的任何外部 import 都会在此场景抛出
// ERR_MODULE_NOT_FOUND（Cannot find package '@deepseek-ai/cordis'）。
// 解决办法：改用 cordis 官方支持的「函数式插件」（registry.plugin 对
// typeof plugin === "function" 直接作为插件回调，调用时传入 ctx），
// 使本文件成为零外部 import 的单文件，从根上消灭对依赖解析的依赖——
// 无论 dsh 从 profiles 还是 npm 全局顶层加载本包，都不再需要解析任何外部包。
// node:fs / node:os / node:path 是 Node 内置模块，不经过包解析。
import { chmodSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 把本次进程的登录启动网址原子写入 0600 文件；失败只影响自动发现，绝不能让 DSH 启动失败。 */
function writeLaunchUrlFile(port, url) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const file = join(dshHome, `.vscode-launch-url-${port}.json`);
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ url, port })}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch {
    // 清理可能残留的临时凭据文件；异常不能让 host 插件激活失败，扩展会退回手动粘贴登录。
    try {
      unlinkSync(tmp);
    } catch {
      // 忽略清理失败
    }
  }
}

const plugin = function dshVscodeBridge(ctx) {
  // 通过 DSH 已鉴权的 Connection 只读查询当前工作区登记表。
  ctx.inject(['connection', 'workspaceRegistry'], (scope) => {
    scope.effect(() => scope.connection.fetch.register({
      path: '/api/vscode.workspaces',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => Response.json({
        roots: scope.workspaceRegistry.list().map(workspace => workspace.path),
      }, { headers: { 'cache-control': 'no-store' } }),
    }));
  });
  ctx.inject(['webServer'], (webCtx) => {
    // 本监听器可能早于 auth-token 注册（实测 entries 到这里还是空的）。
    // 事件派发是同步的，推迟到微任务再读，等所有监听器都追加完 `dsh web` 地址。
    webCtx.on('webserver/entry-url', (_baseUrl, entries) => {
      if (!Array.isArray(entries)) return;
      queueMicrotask(() => {
        const entry = entries.find((e) => e && e.label === 'dsh web' && typeof e.url === 'string');
        if (entry) writeLaunchUrlFile(webCtx.webServer?.port, entry.url);
      });
    });
  });
};
// 插件名与 package.json 的 name 一致（cordis 以函数对象的 name 属性作为插件名）。
// 注意：ESM 严格模式下函数对象的 name 属性只读（writable: false），直接赋值会抛
// TypeError，必须用 Object.defineProperty 改写（name 属性本身 configurable: true）。
Object.defineProperty(plugin, "name", { value: "dsh-vscode-bridge" });
export default plugin;
