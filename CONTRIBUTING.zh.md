# 参与 DSH for VS Code 开发

[English](CONTRIBUTING.md) · **简体中文** · [开发手册](docs/development.md)

欢迎贡献一个小修复、一份可复现的反馈或一处翻译改进。可以从[开放的问题](https://github.com/Fengze233/dsh-vscode/issues)开始，也可以解决使用时遇到的困扰。

## 第一次提交 PR

1. 在 GitHub 上 Fork 仓库。把下方 USER 换成你的用户名，从上游 **Next** 创建分支。
2. 使用 Node.js 22、VS Code 1.91 或更高版本，按锁文件安装依赖。

```sh
git clone https://github.com/USER/dsh-vscode.git
cd dsh-vscode
git remote add upstream https://github.com/Fengze233/dsh-vscode.git
git fetch upstream
git switch -c fix/panel-focus upstream/Next
npm ci
npm run compile
```

3. 在 VS Code 按 **F5** 打开扩展开发宿主。交互测试需要在宿主环境安装 DSH。行为变更新增回归测试。
4. 运行[本地检查](docs/development.md)，提交一个主题的改动，推送到自己的 Fork，向 **Fengze233/dsh-vscode:Next** 提交 PR。

```sh
git add -p
git commit -m "fix: 修复面板失焦后的边框提示"
git push -u origin HEAD
```

新建文件需要单独暂存。分支前缀使用 `feat/`、`fix/`、`docs/`、`test/`、`refactor/` 或 `chore/`。提交遵循 Conventional Commits，描述和代码注释用中文。

## 让审查更顺利

- 描述用户能看到的变化和复现方法。界面变更附截图，Windows 或远程变更写明环境版本。列出跳过项和限制。
- 按需同步双语文档、运行时词典和静态翻译。功能变化写到 `[Unreleased]`，测试数由 CI 统计。
- 版本、日期、标签和正式发布标题由维护者处理。排除构建产物、凭据和个人日志。
- 新依赖、架构、启动、鉴权及安装流程变更先讨论，说明影响的信任边界。请阅读[安全反馈说明](SECURITY.md)和[社区行为准则](CODE_OF_CONDUCT.md)。

维护者核对代码及测试证据，必要时提出修改意见。检查通过后合入 Next，仅由本仓库的 Next 向 main 发起发布 PR。
