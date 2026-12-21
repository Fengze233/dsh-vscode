# ![DSH for VS Code](docs/screenshots/whale.jpg)

[English](README.md) · **简体中文**

[![Installs](https://img.shields.io/visual-studio-marketplace/i/Fengze233.dsh-vscode-panel?color=4D6BFE)](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel)
[![Stars](https://img.shields.io/github/stars/Fengze233/dsh-vscode?style=flat&color=4D6BFE)](https://github.com/Fengze233/dsh-vscode/stargazers)
[![CI](https://github.com/Fengze233/dsh-vscode/actions/workflows/ci.yml/badge.svg)](https://github.com/Fengze233/dsh-vscode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

## 从一段代码，到一份可以检查的改动

在 VS Code 里选中一个函数，让 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 帮你找出遗漏的边界条件。等它写好测试，点击对话里的改动卡片，就能在编辑器中逐行检查差异。

[**安装插件**](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel)　·　[观看 59 秒演示](https://www.bilibili.com/video/BV1p8bD6dE18)　·　[下载 VSIX](https://github.com/Fengze233/dsh-vscode/releases)　·　[使用指南](docs/guide.zh.md)

![两个独立的 DSH 会话并排显示在 VS Code 编辑区](docs/screenshots/overview.png)

*点击编辑器标题栏的鲸鱼图标，新建一个对话标签页。也可以把 DSH 放在侧边栏，给代码留出更多空间。*

## 第一次运行

这是一个社区维护的 VS Code 扩展。它负责启动或连接 DSH，模型和智能体由 DSH 提供。需要 **VS Code 1.91 或更高版本**。

1. **检查 DSH。** 在扩展运行的环境中执行 `dsh --version`。如果还没有安装，可运行 `npm i -g @deepseek-ai/dsh@latest`。已安装 DSH Desktop 的 Windows 用户，命令可用即可跳过这一步。
2. **安装扩展。** 在扩展商店搜索 `Fengze233.dsh-vscode-panel`，或在终端执行下面的命令。
3. **打开项目文件夹。** 从命令面板运行 **DSH: 打开面板**，按页面提示完成模型配置。

```sh
code --install-extension Fengze233.dsh-vscode-panel
```

## 试一次有明确结果的提问

选中一个处理日期的函数，右键选择 **将所选内容添加到 DSH 中**，再把对应的测试文件从资源管理器添加到同一对话。

![在资源管理器中右键选择将文件添加到 DSH 对话](docs/screenshots/context-menu-add-to-chat.png)

> 对照已有测试，检查这个函数如何处理闰日、跨年和无效日期。只补缺失的测试，先别改实现。运行相关测试，告诉我哪些结果与预期不同。

点回复里的文件名可以跳到代码。点改动卡片可以查看这一轮新增的测试。即使后来又改过文件，只要该轮快照仍在，你也能回看当时的差异。

### 日常使用

| 遇到的情况 | 可以这样做 |
| --- | --- |
| 面板边缘出现蓝框 | 键盘焦点在 DSH 里。边框颜色跟随主题，点击代码编辑器即可切回。 |
| 已经启动了 DSH | 运行 **DSH: 连接外部实例**。启动网址可能包含登录凭据，请勿公开。 |
| 项目在 WSL、SSH 或容器中 | 在扩展宿主所在环境检查 `dsh --version`。SSH 和容器还需开启 `dsh.remote.enabled` 并重载窗口。 |
| 面板没有打开 | 运行 **DSH: 查看日志**，对照[常见问题](docs/guide.zh.md#-常见问题)检查启动命令和端口。 |

[命令速查](docs/guide.zh.md#-命令) · [设置](docs/guide.zh.md#-设置) · [工作原理](docs/guide.zh.md#-工作原理) · [版本记录](CHANGELOG.md)

## 把你的用法带进项目

一次具体的反馈就能改进工作流。[#66](https://github.com/Fengze233/dsh-vscode/pull/66) 修复了远程转发端口改变后的 403，[#67](https://github.com/Fengze233/dsh-vscode/pull/67) 让历史对话里的文件在正确的项目中打开，[#68](https://github.com/Fengze233/dsh-vscode/pull/68) 带来了键盘焦点提示。

- **发现问题**　[提交可复现的反馈](https://github.com/Fengze233/dsh-vscode/issues/new/choose)，附上系统、VS Code、DSH 版本和脱敏后的日志。
- **第一次提交 PR**　从 `Next` 分支开始。补一个回归测试、改进一条报错或完善一处翻译都很有帮助。先看[中文贡献指南](CONTRIBUTING.zh.md)。
- **日常在用**　欢迎在 [GitHub](https://github.com/Fengze233/dsh-vscode) 点亮 Star，或在 [Marketplace](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel) 分享你的使用体验。

[开放问题](https://github.com/Fengze233/dsh-vscode/issues) · [开发与测试](docs/development.md) · [私下报告安全问题](SECURITY.md)

## 🙏 贡献者与致谢

<details>
<summary><b>社区贡献</b></summary>

本扩展的许多改进来自社区（编号对应该 issue/PR）：

**代码贡献**

| 贡献者 | 贡献内容 | 关联 |
|---|---|---|
| [@ligengxs](https://github.com/ligengxs) | 远程端口转发修复 | [#66](https://github.com/Fengze233/dsh-vscode/pull/66) |
| [@G-Yong](https://github.com/G-Yong) | 历史会话路径、焦点环与仓库提示 | [#67](https://github.com/Fengze233/dsh-vscode/pull/67) · [#68](https://github.com/Fengze233/dsh-vscode/pull/68) |
| [@jubeater](https://github.com/jubeater) | 可配置 DSH profile 与多 profile 桥接清理；停止状态文案与状态栏修复 | #35、#40 |
| [@log-li](https://github.com/log-li) | 图片链接打不开的根因分析与补丁（先判存在、再按文件名兜底） | #45 |

**问题报告**

| 报告者 | 报告内容 | 关联 |
|---|---|---|
| [@Donarli](https://github.com/Donarli) | DSH Desktop 装在非默认盘符（`H:\`）时报 ENOENT，附完整根因分析与修复建议 | #41 |
| [@log-li](https://github.com/log-li) | 聊天里的图片链接必然打不开：定位到 DSH 不写 `title`、桥接退回按钮文案，附生产包实测证据 | #43 |
| [@Joshuayang228](https://github.com/Joshuayang228) | Shift+拖动文件无法进入 webview：定位到 VS Code 回归与 Lexical 第二层原因 | #37 |
| [@AAAwoshi](https://github.com/AAAwoshi) | 切换活动编辑器导致面板整页重载：定位到 `refreshContextBar()` 里多余的 `render()` 与每次渲染重生成 nonce，并附日志采样证据、最小补丁与补丁后复测数据 | #27 |
| [@Joshuayang228](https://github.com/Joshuayang228) | 点文件不转发到编辑器：定位到 CSS Module 哈希类名根因，并附完整实测证据与修法 | #22 |
| [@lizhuoyuan41-droid](https://github.com/lizhuoyuan41-droid) | 桥接包被写进 DSH Desktop 私有命令目录导致桌面启动失败：给出根因与白名单建议 | #20 |
| [@Minelenbolan](https://github.com/Minelenbolan) | `cordis.patch.yml` 桥接条目重复导致插件树崩溃 | #19 |
| [@HafenYin](https://github.com/HafenYin) | Windows 冷启动超过 15 秒被误报超时（附完整启动日志） | #23 |
| [@NOIPJohnny](https://github.com/NOIPJohnny) | 代理环境下 DSH 无法请求模型，建议注入子进程环境变量 | #18 |
| [@ThinBuffalo](https://github.com/ThinBuffalo) | 面板内网页缩放需求 | #8 |
| [@smallshieh](https://github.com/smallshieh) | 编辑器上下文注入需求（当前文件/选区随消息发送） | #10 |
| [@Tsechiyuan](https://github.com/Tsechiyuan) | 选中代码直接发送到会话的需求 | #7 |
| [@sseryling](https://github.com/sseryling) | WSL Remote 下面板白屏与桥接握手失败：附实测修复方案 | #13 |
| [@Zanford](https://github.com/Zanford) | VS Code 中 DSH 无法正常拉起 | #12 |

</details>

<details>
<summary><b>上游问题</b></summary>

- 窄视口下 CJK 输入光标问题（#9）定位到 DSH 前端 composer；上游已改用 Lexical 编辑器。
- 资源管理器 Shift+拖拽是 VS Code 回归（[#339278](https://github.com/microsoft/vscode/issues/339278) / [#339036](https://github.com/microsoft/vscode/issues/339036)），上游修复跟踪于 [microsoft/vscode#344153](https://github.com/microsoft/vscode/pull/344153)。

</details>

## 📄 License

[MIT](./LICENSE) © 2026 Fengze233
