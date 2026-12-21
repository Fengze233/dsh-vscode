# Contributing to DSH for VS Code

**English** · [简体中文](CONTRIBUTING.zh.md) · [Development handbook](docs/development.md)

A focused fix, a reproducible bug report, and a better translation are all useful. [Browse open issues](https://github.com/Fengze233/dsh-vscode/issues) or start with something you hit while using the extension.

## First pull request

1. Fork the repository on GitHub. Clone your fork, replace USER below, and branch from upstream **Next**.
2. Use Node.js 22 and VS Code 1.91+. Install dependencies from the lockfile.

```sh
git clone https://github.com/USER/dsh-vscode.git
cd dsh-vscode
git remote add upstream https://github.com/Fengze233/dsh-vscode.git
git fetch upstream
git switch -c fix/panel-focus upstream/Next
npm ci
npm run compile
```

3. Press **F5** in VS Code to run an Extension Development Host. Install DSH on that host for interactive testing. Add a regression test for changed behavior.
4. Run the [local checks](docs/development.md). Commit a single purpose, push to your fork, and open a PR targeting **Fengze233/dsh-vscode:Next**.

```sh
git add -p
git commit -m "fix: 修复面板失焦后的边框提示"
git push -u origin HEAD
```

Stage new files explicitly. Choose `feat/`, `fix/`, `docs/`, `test/`, `refactor/` or `chore/` for your branch. Use Conventional Commits with Chinese descriptions and comments.

## What helps reviewers

- Explain the user-visible effect and how to reproduce it. Include screenshots for UI changes and platform versions for Windows or remote work. Report skips and limitations.
- Keep both languages in sync. Update the guides, runtime dictionary and static translations when relevant. Put functional notes under `[Unreleased]`. CI reports test counts.
- Leave versions, dates, tags and release headings to maintainers. Exclude builds, credentials and personal logs.
- Discuss new dependencies, architecture, launch, authentication and installation changes first. Explain any trust boundary affected. See [security reporting](SECURITY.md) and [community expectations](CODE_OF_CONDUCT.md).

Maintainers review the diff and test evidence, request focused changes when needed, then merge green PRs into Next. Only a release PR from this repository’s Next targets main.
