![DSH for VS Code](docs/screenshots/banner.png)

# DSH for VS Code

**English** · [简体中文](README.zh.md)

[![VS Code Marketplace](https://img.shields.io/badge/Marketplace-DSH-4D6BFE?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel)
[![Installs](https://img.shields.io/visual-studio-marketplace/i/Fengze233.dsh-vscode-panel?color=4D6BFE)](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel)
[![Stars](https://img.shields.io/github/stars/Fengze233/dsh-vscode?style=flat&color=4D6BFE)](https://github.com/Fengze233/dsh-vscode/stargazers)
[![Latest release](https://img.shields.io/github/v/release/Fengze233/dsh-vscode?label=release&color=4D6BFE)](https://github.com/Fengze233/dsh-vscode/releases)
[![CI](https://github.com/Fengze233/dsh-vscode/actions/workflows/ci.yml/badge.svg)](https://github.com/Fengze233/dsh-vscode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

**Ask about a selection, follow the agent’s edits, and review the diff beside your code.**

Run [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) in a side panel or open separate editor tabs for independent conversations. DSH runs the agent. This community extension connects it to your workspace.

[**Install in VS Code**](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel) · [Download VSIX](https://github.com/Fengze233/dsh-vscode/releases) · [Watch 59 seconds](https://www.bilibili.com/video/BV1p8bD6dE18) · [User guide](docs/guide.md)

![Two DSH conversations next to the editor](docs/screenshots/overview.png)

## Your first conversation

Use VS Code **1.91+** and a working `dsh` command on the machine hosting the extension. If you already use DSH Desktop on Windows, check `dsh --version` and skip the npm install.

```sh
npm i -g @deepseek-ai/dsh@latest
dsh --version
code --install-extension Fengze233.dsh-vscode-panel
```

1. Open a folder. Run **DSH: Open Panel** from the Command Palette and complete model setup in DSH.
2. Select a function, right-click **Add Selection to DSH**, and ask *“Which inputs should I test for this function?”*
3. Open a file from the reply or click a change card to review the diff in VS Code.

![Add a file from Explorer to the conversation](docs/screenshots/context-menu-add-to-chat.png)

## Work where your code lives

| Task | In VS Code |
| --- | --- |
| Keep two investigations separate | Click the whale in the editor title bar to open another conversation. |
| Revisit an earlier edit | Open a saved turn diff even after later changes to the file, while the snapshot is retained. |
| Use an existing server | Run **DSH: Connect to External Instance**. Keep launch URLs private. |
| Code remotely | Run DSH in WSL, SSH or a container. See the [setup and troubleshooting guide](docs/guide.md). |

**V0.5.5** fixes forwarded-port 403 errors and paths in older conversations. A focus ring shows when DSH has the keyboard. Directory links now explain where to inspect changes. [Full changelog](CHANGELOG.md)

## Build with us

A useful first PR can be a clearer error message, a regression test, or a fix to either guide. [Browse open issues](https://github.com/Fengze233/dsh-vscode/issues) and branch from **Next**. [Contributor guide](CONTRIBUTING.md) · [Development and release checks](docs/development.md) · [Security](SECURITY.md)

If this saves you a trip back to the browser, [star the project](https://github.com/Fengze233/dsh-vscode) or share a workflow we should support.

## 🙏 Contributors & acknowledgements

<details>
<summary><b>Community contributions</b></summary>

Many improvements here came from the community (IDs link to the corresponding issue/PR):

**Code contributions**

| Contributor | Contribution | Ref |
|---|---|---|
| [@ligengxs](https://github.com/ligengxs) | Remote port forwarding | [#66](https://github.com/Fengze233/dsh-vscode/pull/66) |
| [@G-Yong](https://github.com/G-Yong) | Session-aware paths, focus ring and repository hints | [#67](https://github.com/Fengze233/dsh-vscode/pull/67) · [#68](https://github.com/Fengze233/dsh-vscode/pull/68) |
| [@jubeater](https://github.com/jubeater) | Configurable DSH profile and multi-profile bridge cleanup; accurate stopping-state UX | #35, #40 |
| [@log-li](https://github.com/log-li) | Root-cause analysis and patch for image links that could not be opened (existence-first, filename fallback) | #45 |

**Issue reports**

| Reporter | Report | Ref |
|---|---|---|
| [@Donarli](https://github.com/Donarli) | DSH Desktop installed on a non-default drive (`H:\`) failing with ENOENT, with complete root-cause analysis and a suggested fix | #41 |
| [@log-li](https://github.com/log-li) | Image links in chat never opening: traced it to DSH omitting `title` on image links plus the bridge falling back to button text, with production evidence | #43 |
| [@Joshuayang228](https://github.com/Joshuayang228) | Shift+drag from the Explorer not reaching the webview: identified the VS Code regression and the Lexical second layer | #37 |
| [@AAAwoshi](https://github.com/AAAwoshi) | Panel reloading on every active-editor switch: traced it to the redundant `render()` and regenerated nonce, with log evidence and a minimal patch | #27 |
| [@Joshuayang228](https://github.com/Joshuayang228) | File clicks not forwarded to the editor: pinpointed the CSS Module hashed class name and provided reproduction evidence and a fix sketch | #22 |
| [@lizhuoyuan41-droid](https://github.com/lizhuoyuan41-droid) | Bridge package written into DSH Desktop's private command directory, breaking desktop startup: root cause plus an allow-list suggestion | #20 |
| [@Minelenbolan](https://github.com/Minelenbolan) | Duplicate bridge entry in `cordis.patch.yml` crashing the plugin tree | #19 |
| [@HafenYin](https://github.com/HafenYin) | Windows cold start exceeding the hard-coded 15 s timeout (with full startup log) | #23 |
| [@NOIPJohnny](https://github.com/NOIPJohnny) | DSH unable to reach the model API behind a proxy; suggested injecting child-process environment variables | #18 |
| [@ThinBuffalo](https://github.com/ThinBuffalo) | Request for zoom control of the embedded page | #8 |
| [@smallshieh](https://github.com/smallshieh) | Request for editor context injection (send the active file/selection with a message) | #10 |
| [@Tsechiyuan](https://github.com/Tsechiyuan) | Request to send the current selection straight into the conversation | #7 |
| [@sseryling](https://github.com/sseryling) | WSL Remote blank panel and bridge handshake failure: provided measured fixes | #13 |
| [@Zanford](https://github.com/Zanford) | DSH failing to start from VS Code | #12 |

</details>

<details>
<summary><b>Upstream notes</b></summary>

- The narrow-viewport CJK caret issue (#9) was traced to the DSH frontend composer; upstream rewrote it as a Lexical editor.
- Shift+drag from the Explorer is a VS Code regression ([#339278](https://github.com/microsoft/vscode/issues/339278) / [#339036](https://github.com/microsoft/vscode/issues/339036)); the upstream fix is tracked in [microsoft/vscode#344153](https://github.com/microsoft/vscode/pull/344153).

</details>

## 📄 License

[MIT](./LICENSE) © 2026 Fengze233

---

**Try it now:** install from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel), or grab the [VSIX](https://github.com/Fengze233/dsh-vscode/releases). If DSH becomes part of your daily loop, a Marketplace rating is what helps other developers find this extension; a GitHub star helps contributors find the repo.
