# ![DSH for VS Code](docs/screenshots/whale.jpg)

**English** · [简体中文](README.zh.md)

[![Installs](https://img.shields.io/visual-studio-marketplace/i/Fengze233.dsh-vscode-panel?color=4D6BFE)](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel)
[![Stars](https://img.shields.io/github/stars/Fengze233/dsh-vscode?style=flat&color=4D6BFE)](https://github.com/Fengze233/dsh-vscode/stargazers)
[![CI](https://github.com/Fengze233/dsh-vscode/actions/workflows/ci.yml/badge.svg)](https://github.com/Fengze233/dsh-vscode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

## From a selected function to a diff you can review

Select a function in VS Code and ask [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) to find missing edge cases. When it writes the tests, click the change card in the conversation to review the diff in your editor.

[**Install in VS Code**](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel) · [Watch the 59-second demo](https://www.bilibili.com/video/BV1p8bD6dE18) · [Download VSIX](https://github.com/Fengze233/dsh-vscode/releases) · [User guide](docs/guide.md)

![Two independent DSH conversations side by side in the VS Code editor](docs/screenshots/overview.png)

*Click the whale in the editor title bar to open a new conversation. Prefer more room for code? Keep DSH in a sidebar instead.*

## First run

This community extension starts or connects to DSH. DSH runs the agent and manages your model settings. You’ll need **VS Code 1.91 or later**.

1. **Check for DSH.** Run `dsh --version` on the machine hosting the extension. If it’s missing, run `npm i -g @deepseek-ai/dsh@latest`. Windows users with a working DSH Desktop command can skip the npm install.
2. **Install the extension.** Search for `Fengze233.dsh-vscode-panel` in Extensions or run the command below.
3. **Open a project folder.** Run **DSH: Open Panel** from the Command Palette and follow the prompts to configure your model.

```sh
code --install-extension Fengze233.dsh-vscode-panel
```

## Try a small change you can verify

Select a date-handling function and right-click **Add Selection to DSH**. In Explorer, right-click its test file and choose **Add File to DSH Chat**.

![Adding a file to a DSH conversation from Explorer](docs/screenshots/context-menu-add-to-chat.png)

> Check the existing tests for leap days, year boundaries, and invalid dates. Add only the missing tests. Leave the implementation alone for now. Run the relevant tests and tell me which results differ from expectations.

Click a filename in the reply to open it. Click a change card to inspect the tests DSH added in that turn. If you edit the file again, you can still review the earlier diff while its snapshot is retained.

### Everyday shortcuts

| When you see this | What to do |
| --- | --- |
| A blue outline around the panel | DSH has keyboard focus. The outline follows your theme. Click the code editor to move focus back. |
| DSH is already running | Run **DSH: Connect to External Instance**. Launch URLs can contain credentials, so keep them private. |
| Your project is in WSL, SSH, or a container | Check `dsh --version` on the extension host. For SSH and containers, enable `dsh.remote.enabled` and reload the window. |
| The panel won’t open | Run **DSH: Show Logs** and check the launch command and port against the [troubleshooting guide](docs/guide.md#-troubleshooting). |

[Commands](docs/guide.md#-commands) · [Settings](docs/guide.md#-settings) · [Architecture](docs/guide.md#-how-it-works) · [Changelog](CHANGELOG.md)

## Bring your workflow to the project

Recent contributors fixed a 403 after port forwarding changed in [#66](https://github.com/Fengze233/dsh-vscode/pull/66), opened files in the right project when revisiting a conversation in [#67](https://github.com/Fengze233/dsh-vscode/pull/67), and added a keyboard focus indicator in [#68](https://github.com/Fengze233/dsh-vscode/pull/68).

- **Found a bug?** [Share a reproducible example](https://github.com/Fengze233/dsh-vscode/issues/new/choose) with your OS, VS Code and DSH versions, and redacted logs.
- **First PR?** Branch from `Next`. A regression test, a clearer error message, or a translation fix makes a good first contribution. Read the [contributor guide](CONTRIBUTING.md).
- **Using it every day?** Star the project on [GitHub](https://github.com/Fengze233/dsh-vscode) or share your experience on the [Marketplace](https://marketplace.visualstudio.com/items?itemName=Fengze233.dsh-vscode-panel).

[Open issues](https://github.com/Fengze233/dsh-vscode/issues) · [Development and testing](docs/development.md) · [Report a security concern privately](SECURITY.md)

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
