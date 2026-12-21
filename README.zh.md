![DSH for VS Code](docs/screenshots/banner.zh.png)

# DSH for VS Code

[English](README.md) · **简体中文**

[![VS Code Marketplace](https://img.shields.io/badge/Marketplace-DSH-4D6BFE?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel)
[![Installs](https://img.shields.io/visual-studio-marketplace/i/Fengze233.dsh-vscode-panel?color=4D6BFE)](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel)
[![Stars](https://img.shields.io/github/stars/Fengze233/dsh-vscode?style=flat&color=4D6BFE)](https://github.com/Fengze233/dsh-vscode/stargazers)
[![Latest release](https://img.shields.io/github/v/release/Fengze233/dsh-vscode?label=release&color=4D6BFE)](https://github.com/Fengze233/dsh-vscode/releases)
[![CI](https://github.com/Fengze233/dsh-vscode/actions/workflows/ci.yml/badge.svg)](https://github.com/Fengze233/dsh-vscode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

**选中代码提问，在回复里打开文件，直接在编辑器里检查每一轮改动。**

把 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 放进侧边栏，或同时打开几个独立的对话标签页。DSH 负责运行智能体，这个社区插件把它接入你的 VS Code 工作区。

[**安装插件**](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel) · [下载 VSIX](https://github.com/Fengze233/dsh-vscode/releases) · [59 秒演示](https://www.bilibili.com/video/BV1p8bD6dE18) · [使用指南](docs/guide.zh.md)

![在编辑器旁并排打开两个 DSH 会话](docs/screenshots/overview.png)

## 第一次用代码提问

需要 **VS Code 1.91+**，并在扩展运行的机器上安装 DSH。Windows 用户如果已装 DSH Desktop，先运行 `dsh --version`，可用就跳过 npm 安装。

```sh
npm i -g @deepseek-ai/dsh@latest
dsh --version
code --install-extension Fengze233.dsh-vscode-panel
```

1. 打开项目文件夹，在命令面板运行 **DSH: 打开面板**，按 DSH 引导配置模型。
2. 选中一个函数，右键选择 **将所选内容添加到 DSH 中**，试着问「这个函数有哪些输入边界需要测试？」
3. 从回复中打开文件，或点击改动卡片，在 VS Code 中逐行检查差异。

![从资源管理器右键添加文件到对话](docs/screenshots/context-menu-add-to-chat.png)

## 从提问到检查改动

| 你想做什么 | 在 VS Code 里怎么做 |
| --- | --- |
| 同时排查两个问题 | 点击编辑器标题栏的鲸鱼图标，为第二个问题新建独立对话。 |
| 回看几轮前的修改 | 点击历史改动卡片。只要快照仍在，即使文件又被修改，也能查看当时的差异。 |
| 连接已启动的服务 | 运行 **DSH: 连接外部实例**。启动网址含登录凭据，请勿公开。 |
| 在远程环境写代码 | 在 WSL、SSH 或容器中运行 DSH，参阅[设置与排障指南](docs/guide.zh.md)。 |

**V0.5.5** 修复了远程端口转发出现 403、历史会话打开错误路径的问题。面板边框会提示键盘焦点，点击目录也能看到查看改动的指引。[完整更新记录](CHANGELOG.md)

## 一起完善 DSH

第一次贡献可以从改进报错、补一条回归测试或完善双语指南开始。[浏览开放问题](https://github.com/Fengze233/dsh-vscode/issues)，从 **Next** 创建分支。[贡献指南](CONTRIBUTING.zh.md) · [开发与发布流程](docs/development.md) · [安全反馈](SECURITY.md)

如果这款插件让你少切换了几次窗口，欢迎给项目 [Star](https://github.com/Fengze233/dsh-vscode)，也欢迎告诉我们你希望支持的工作流。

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

---

**现在就可以试：** 从 [Marketplace](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel) 安装，或下载 [VSIX](https://github.com/Fengze233/dsh-vscode/releases)。如果 DSH 成为你日常的一部分，Marketplace 上的评分能让更多开发者发现这个插件；GitHub Star 则能帮项目被更多贡献者看到。
