# Development · 开发与发布

[English contribution guide](../CONTRIBUTING.md) · [中文贡献指南](../CONTRIBUTING.zh.md)

## Architecture · 架构

![DSH architecture](screenshots/architecture.png)

The extension host owns service lifecycle and authentication. A loopback relay forwards the panel’s HTTP and WebSocket traffic. The browser bridge sends editor actions through the webview. Validate input again in the extension host.

扩展入口管理生命周期和命令，service 管理子进程、登录及代理，panel 负责面板和消息转发，bridge 负责安装、文件操作和快照。桥接客户端运行于 DSH 页面，修改模板后重新构建。涉及凭据或文件写入时，验证失败和撤销路径。

## Local checks · 本地检查

Use Node.js 22 and Python 3 (python3 for VSIX checks). Run these commands at the repository root. 先安装依赖，再依次验证。测试会清空 out，调试前重新编译。

```sh
npm ci
npm run typecheck
npm test
npm run check:docs
npm run package
npm run check:vsix
```

Press F5 to inspect the panel. Test both an editor tab and a sidebar. 修改界面后分别检查编辑器标签页与侧边栏。测试桩无法证明真实焦点、系统凭据存储或远程转发行为。

### Real DSH · 真实服务

Use a disposable home in Bash so the suite cannot reuse your login. Install the CLI version pinned in the E2E workflow on PATH first. 以下目录可在测试后清理。

```sh
dsh --version
sandbox="$(mktemp -d)"
mkdir -p "$sandbox/.dsh"
HOME="$sandbox" DSH_HOME="$sandbox/.dsh" npm test
```

Check that both service lifecycle and authentication ran. CI also runs Node.js 20 tests on Windows and Linux. 缺少 DSH 时集成测试可能跳过。检查报告中的跳过原因，真实服务应覆盖启停、复用与鉴权。

## Release · 维护者定版

1. Review accepted changes together on Next. 复审集成代码，检查数据写入、代理、子进程和跨平台行为，整改后再跑完整检查。
2. Align the extension, lockfile, bridge package and BRIDGE_VERSION. 将 Unreleased 整理为版本记录，同步双语文档。仅维护者在 Next 定版。
3. Open Next → main. Require build and both compatibility jobs. 在隔离环境验证真实 DSH，记录无法实测的项目。失败时修复后重新验证。
4. Rebuild from the merged main SHA in a clean checkout. 重新检查包内容，生成 SHA-256 并验证复制件。用独立 VS Code 配置测试安装、升级及卸载。
5. Publish only after manual acceptance. 如需回退，使用独立 revert PR 并重跑检查。已上架版本通过更高补丁版本修复。
