// src/i18n.ts — 动态文案字典
// 规则：VS Code 显示语言（vscode.env.language）以 zh- 开头 → 简体中文；
//       其余任何语言 → 英文。静态文案（package.nls.*.json）由 VS Code 自行处理，
//       本模块只负责运行时动态文案（状态栏、占位页、错误提示、日志等）。
const messages = {
  en: {
    'bridge.directory': 'Cannot open a directory as a file or diff: {path}',
    'bridge.repoDirectory': 'Git repository at {path} (HEAD {detail}). Open the repository to inspect individual files.',
    // 面板占位页
    'panel.loading': 'Starting DSH service…',
    'panel.detecting': 'Checking DSH service…',
    'panel.waiting': 'Waiting for DSH service to become ready…',
    'panel.stopping': 'Stopping DSH service…',
    'panel.errorTitle': 'Failed to start DSH service',
    'panel.disconnectedTitle': 'DSH service disconnected',
    'panel.reconnect': 'Reconnect',
    'panel.retry': 'Retry',
    'panel.openExternal': 'Open in Browser',
    'panel.micHint':
      'Voice input needs a microphone, which VS Code does not allow inside panel webviews. Open DSH in a browser to use it.',
    'panel.remoteDisabled': 'SSH Remote support is disabled. Enable "dsh.remote.enabled" in settings, then reload the window.',
    'panel.openSettings': 'Open Settings',
    'panel.showLogs': 'Show Logs',
    'panel.connectExternal': 'Connect External Instance',
    // VS Code diff 编辑器标题（「本轮改动」卡片：基线 git HEAD）
    'diff.title': '{name} (DSH changes)',
    'image.openFailed': 'Could not open image: {message}',
    // 需要登录引导页（DSH ≥0.1.2 浏览器鉴权，非扩展启动的服务）
    'panel.authTitle': 'DSH requires browser sign-in',
    'panel.authExplain':
      'This DSH service was not started by the extension, so its launch URL cannot be read automatically. Paste the URL dsh web printed at startup to sign in once (the session lasts 30 days).',
    'panel.authStep1':
      "In the DSH service log, find the line starting with 'dsh web: http://…/?token=…' (terminal output, or run 'journalctl -u dsh -n 100' for a systemd service).",
    'panel.authStep2': 'Paste the whole URL below and click Sign In.',
    'panel.authPlaceholder': 'dsh web: http://127.0.0.1:3080/?token=…',
    'panel.authHint': 'The URL is used once to exchange a session and is never saved.',
    'panel.authSubmit': 'Sign In',
    'panel.pairTitle': 'Or pair this device',
    'panel.pairDesc': 'Request a pairing code, then approve it in DSH (Settings → Remote connection) on a signed-in browser.',
    'panel.pairBtn': 'Request to pair',
    'panel.pairCancel': 'Cancel',
    'panel.pairRequesting': 'Requesting pairing code…',
    'panel.pairCodeHint': 'Compare this code and approve in Settings → Remote connection:',
    'panel.pairDenied': 'Pairing request was denied.',
    'panel.pairExpired': 'Pairing code expired. Request a new code.',
    'panel.pairBusy': 'Too many pending pairing requests. Try again shortly.',
    'panel.pairUnavailable': 'Device pairing is unavailable on this host.',
    'panel.authSubmitting': 'Signing in…',
    'msg.authBadUrl': 'This does not look like a dsh web launch URL (expected: dsh web: http://127.0.0.1:<port>/?token=…). Copy it from the DSH service log.',
    'msg.authNeedToken': 'This DSH service requires browser sign-in, but the pasted address has no one-time token. Paste the full launch URL from the log (the line starting with "dsh web: http://…/?token=…").',
    'msg.authRejected': 'Sign-in failed: {reason}',
    'msg.authOk': 'DSH signed in. The session lasts up to 30 days.',
    'msg.authMismatch': 'The URL points to {urlHost}, but the running DSH service is at {targetHost}. Copy the URL from the log of this DSH service.',
    'msg.connectExternalTitle': 'Connect to an External DSH Instance',
    'msg.connectExternalPrompt': 'Paste the launch URL (or host:port) of the DSH web service you manage yourself. The extension only probes this address and never starts or stops that process.',
    'msg.connectExternalPlaceholder': 'http://127.0.0.1:3080/?token=…',
    'msg.connectExternalBadUrl': 'Enter an http(s) URL or host:port, for example http://127.0.0.1:3080/.',
    'msg.connectExternalOk': 'Connected to the external DSH service at {authority}.',
    'msg.connectExternalFailed': 'Could not connect to the external DSH service: {reason}',
    'msg.loginCookiesCleaned': 'Cleaned up {removed} of {total} local DSH login cookie record(s).',
    'msg.loginCookiesNone': 'No stale DSH login cookie records were found.',
    'msg.loginCookiesSkipped': 'Could not clean DSH login cookie records: {reason}',
    // 错误原因（error 字段存的 i18n 键）
    'err.portOccupied': 'Port {port} is occupied by another program. Change dsh.port in settings, then retry.',
    'err.dshNotFound': 'No usable dsh was found. Install it with npm (`npm i -g @deepseek-ai/dsh`), or install DSH Desktop and click "Add Desktop command to terminal" there; you can also set dsh.executablePath / dsh.desktopCommandPath explicitly.',
    'err.nodeNotFound': 'Node.js (node.exe) was not found in PATH. Install Node.js or add it to PATH, then restart VS Code.',
    'err.spawnEinval': 'Failed to start dsh: invalid spawn parameters (working directory: {cwd}). Try opening a local folder, or set dsh.executablePath in settings.',
    'err.startTimeout': 'Service did not become ready within {seconds}s. See the DSH log for details.',
    'err.startCrashed': 'The DSH service exited unexpectedly. See the DSH log for details.',
    'err.notRunning': 'DSH service is not running and auto-start is disabled.',
    'err.loadFailed': 'Unable to load the DSH page.',
    // 状态栏
    'status.running': 'DSH: Running',
    'status.starting': 'DSH: Starting',
    'status.stopping': 'DSH: Stopping',
    'status.failed': 'DSH: Failed',
    'status.stopped': 'DSH: Stopped',
    // 辅助侧边栏引导
    'guide.secondaryText':
      'The DSH panel is available from both the Activity Bar and the Secondary Side Bar icons. Click either to open it.',
    'guide.gotIt': 'Got it',
    // 通知
    'info.urlCopied': 'URL copied: {url}',
    'info.notReady': 'DSH service is not ready yet.',
    'msg.portFallback':
      'Port {port} is occupied by another program. Temporarily using port {fallback} for this session (your dsh.port setting is unchanged).',
    'msg.logsCopied': 'DSH logs copied to the clipboard. Paste them into your bug report.',
    'msg.imageCacheCleaned': 'Cleaned up {count} image-fallback temp file(s) from the workspace.',
    // 资源管理器右键「DSH → 添加到对话」
    'msg.addToChatOk': 'Added {count} file(s) to the DSH chat input.',
    'msg.addToChatFailed':
      'Could not add the file to DSH chat. Make sure the DSH panel is open (and the bridge is enabled), then try again.',
    // 编辑器右键「DSH → 将所选内容添加到 DSH 中」
    'msg.addSelectionEmpty': 'Select code in the editor first.',
    'msg.addSelectionOk': 'Inserted {reference} into the DSH chat input.',
    // 桥接状态与警告
    'bridge.warnDegraded':
      'DSH bridge is not active. These features are unavailable: 1) click links to open in browser 2) click file paths to open in VS Code. You can retry installing the bridge or silence this warning.',
    'bridge.retryNow': 'Retry Install',
    'bridge.neverAgain': "Don't Show Again",
    'bridge.uninstalled': 'DSH bridge uninstalled. Restart the DSH service for the change to take effect.',
    'bridge.uninstallFailed': 'Failed to uninstall DSH bridge: {message}',
    // Output channel logs
    'log.envHeader': '=== DSH Extension Environment ===',
    'log.extVersion': 'Extension version: {value}',
    'log.vscodeVersion': 'VS Code version: {value}',
    'log.platform': 'Platform: {value}',
    'log.hostNode': 'Host Node: {value}',
    'log.dshExecutable': 'dsh executable: {value}',
    'log.dshVersion': 'dsh version: {value}',
    'log.dshStartSource': 'dsh launch source: {value}',
    'log.dshActualEntry': 'dsh entry command: {value}',
    'log.configLine': 'Config: {value}',
    'log.workspace': 'Workspace: {value}',
    'log.unknown': 'unknown',
    'log.notLocated': 'not located',
    'log.notStarted': 'not started',
    'log.none': '(none)',
    'log.emptyAuto': '(empty, auto-detect)',
    'log.empty': '(empty)',
    'log.authUpstream401': '[auth] Upstream returned 401: session expired, re-evaluating…',
    'log.proxyReady': '[proxy] Local proxy ready at http://127.0.0.1:{port}',
    'log.proxyFailed': '[proxy] Failed to start local proxy: {error}',
    'log.authNoAuthLegacy': '[auth] DSH has no browser auth (<=0.1.1); no session required',
    'log.authExchanged': '[auth] Session exchanged ({authority}, expires {expires})',
    'log.authNoAuth': '[auth] DSH browser auth disabled; no session required',
    'log.authExchangeFailed': '[auth] Failed to exchange launch URL: {reason}',
    'log.authWaitingLaunchUrl': '[auth] Service ready, waiting 2.5s for launch URL…',
    'log.authExternalNeeded': '[auth] DSH service is running externally without a session: showing sign-in prompt',
    'log.authProbeError': '[auth] Session probe error (retrying in {seconds}s): {error}',
    'log.authBareNoAuth': '[auth] Bare URL probed as no-auth DSH (<=0.1.1); no session required',
    'log.authManualOk': '[auth] Manual sign-in succeeded ({authority}, expires {expires})',
    'log.authCapturedLaunchUrl': '[auth] Captured DSH launch URL with token; signing in automatically',
    'log.connectExternalOk': '[auth] Connected to external DSH service at {authority}',
    'log.connectExternalFailed': '[auth] Failed to connect external DSH service at {authority}: {reason}',
    'log.loginCookiesCleaned': '[login-records] Desktops Cookies cleanup: {removed}/{total} removed, backup: {backup}',
    'log.loginCookiesSkipped': '[login-records] Skipped Desktop Cookies cleanup ({db}): {reason}',
    'log.workspaceBindDone': '[workspace] Tab workspace binding completed{detail}',
    'log.workspaceBindIncomplete': '[workspace] Tab workspace binding incomplete{detail}',
    'log.workspaceBindRequest': '[workspace] {surface} requested workspace binding: autoOpen={autoOpen} root={root}',
    'log.noWorkspaceFolder': '(no workspace folder open)',
    'log.surfaceLeftSidebar': 'Left Sidebar',
    'log.surfaceRightSidebar': 'Right Sidebar',
    'log.surfaceEditorTab': 'Editor Tab',
  },
  zh: {
    'bridge.directory': '无法将目录作为文件或差异打开：{path}',
    'bridge.repoDirectory': '「{path}」是 Git 仓库，最近提交为 {detail}。请在该仓库内查看具体文件。',
    'panel.loading': '正在启动 DSH 服务…',
    'panel.detecting': '正在检查 DSH 服务…',
    'panel.waiting': '正在等待 DSH 服务就绪…',
    'panel.stopping': '正在停止 DSH 服务…',
    'panel.errorTitle': 'DSH 服务启动失败',
    'panel.disconnectedTitle': 'DSH 服务已断开',
    'panel.reconnect': '重新连接',
    'panel.retry': '重试',
    'panel.openExternal': '在浏览器中打开',
    'panel.micHint': '面板内无法使用麦克风（VS Code 的 webview 限制）；语音输入请用「在浏览器中打开」。',
    'panel.remoteDisabled': 'SSH Remote 支持未开启。请在设置中开启 "dsh.remote.enabled" 后重载窗口。',
    'panel.openSettings': '打开设置',
    'panel.showLogs': '查看日志',
    'panel.connectExternal': '连接外部实例',
    // VS Code diff 编辑器标题（「本轮改动」卡片：基线 git HEAD）
    'diff.title': '{name}（DSH 改动）',
    'image.openFailed': '无法打开图片：{message}',
    // 需要登录引导页（DSH ≥0.1.2 浏览器鉴权，非扩展启动的服务）
    'panel.authTitle': 'DSH 需要浏览器登录',
    'panel.authExplain':
      '这个 DSH 服务不是由本扩展启动的，扩展读不到它的启动日志，无法自动获取登录网址。请把 dsh web 启动时打印的网址粘贴到下方完成一次登录（会话有效期 30 天）。',
    'panel.authStep1':
      '在 DSH 服务日志中找到以 dsh web: http://…/?token=… 开头的那一行（终端输出；systemd 服务可运行 journalctl -u dsh -n 100）。',
    'panel.authStep2': '把整条网址粘贴到下方，点击「登录」。',
    'panel.authPlaceholder': 'dsh web: http://127.0.0.1:3080/?token=…',
    'panel.authHint': '该网址只用于兑换一次会话，不会被保存。',
    'panel.authSubmit': '登录',
    'panel.pairTitle': '或配对此设备',
    'panel.pairDesc': '申请配对码，然后在已登录的 DSH 浏览器（设置 → 远程连接）中批准。',
    'panel.pairBtn': '申请配对',
    'panel.pairCancel': '取消',
    'panel.pairRequesting': '正在申请配对码…',
    'panel.pairCodeHint': '请在「设置 → 远程连接」中核对并批准此配对码：',
    'panel.pairDenied': '配对请求已被拒绝。',
    'panel.pairExpired': '配对码已过期，请重新申请。',
    'panel.pairBusy': '待处理的配对请求过多，请稍后重试。',
    'panel.pairUnavailable': '当前主机不支持设备配对。',
    'panel.authSubmitting': '正在登录…',
    'msg.authBadUrl': '这不像 dsh web 的启动网址（应为 dsh web: http://127.0.0.1:<端口>/?token=…）。请从 DSH 服务日志中复制。',
    'msg.authNeedToken': '这个 DSH 服务需要浏览器登录，但粘贴的地址没有一次性 token。请从服务日志粘贴完整的启动网址（以 dsh web: http://…/?token=… 开头的那一行）。',
    'msg.authRejected': '登录失败：{reason}',
    'msg.authOk': 'DSH 登录成功，会话最长 30 天有效。',
    'msg.authMismatch': '网址指向 {urlHost}，但正在运行的 DSH 服务在 {targetHost}。请从该服务的日志中复制网址。',
    'msg.connectExternalTitle': '连接外部 DSH 实例',
    'msg.connectExternalPrompt': '粘贴由你自行管理的 DSH web 实例启动网址（或 host:port）。扩展只探测该地址，不会启动或停止那个进程。',
    'msg.connectExternalPlaceholder': 'http://127.0.0.1:3080/?token=…',
    'msg.connectExternalBadUrl': '请输入 http(s) 网址或 host:port，例如 http://127.0.0.1:3080/。',
    'msg.connectExternalOk': '已连接到外部 DSH 服务：{authority}。',
    'msg.connectExternalFailed': '连接外部 DSH 服务失败：{reason}',
    'msg.loginCookiesCleaned': '已清理 {total} 条本地 DSH 登录 Cookie 记录中的 {removed} 条。',
    'msg.loginCookiesNone': '未发现需要清理的 DSH 登录 Cookie 记录。',
    'msg.loginCookiesSkipped': '无法清理 DSH 登录 Cookie 记录：{reason}',
    'err.portOccupied': '端口 {port} 被其他程序占用。请在设置中修改 dsh.port 后重试。',
    'err.dshNotFound': '未找到可用的 dsh。请用 npm 安装（`npm i -g @deepseek-ai/dsh`），或安装 DSH Desktop 并在其中点击「将 Desktop 命令添加到终端」；也可以在设置里显式指定 dsh.executablePath / dsh.desktopCommandPath。',
    'err.nodeNotFound': 'PATH 中未找到 Node.js（node.exe）。请安装 Node.js 或将其加入 PATH 后重启 VS Code。',
    'err.spawnEinval': 'dsh 启动失败：启动参数无效（工作目录：{cwd}）。请改用本地路径打开项目，或在设置中指定 dsh.executablePath。',
    'err.startTimeout': '服务在 {seconds} 秒内未就绪，详见 DSH 日志。',
    'err.startCrashed': 'DSH 服务异常退出，详见 DSH 日志。',
    'err.notRunning': 'DSH 服务未运行，且已关闭自动启动。',
    'err.loadFailed': '无法加载 DSH 页面。',
    'status.running': 'DSH: 运行中',
    'status.starting': 'DSH: 启动中',
    'status.stopping': 'DSH: 正在停止',
    'status.failed': 'DSH: 失败',
    'status.stopped': 'DSH: 已停止',
    'guide.secondaryText':
      'DSH 面板可通过左侧活动栏或右侧辅助侧边栏的 DSH 图标打开，点击任意一个即可使用。',
    'guide.gotIt': '知道了',
    'info.urlCopied': '已复制网址：{url}',
    'info.notReady': 'DSH 服务尚未就绪。',
    'msg.portFallback':
      '端口 {port} 被其他程序占用，本次会话临时改用端口 {fallback}（dsh.port 设置未更改，重启 VS Code 后恢复）。',
    'msg.logsCopied': 'DSH 日志已复制到剪贴板，请粘贴到问题报告中。',
    'msg.imageCacheCleaned': '已清理 {count} 张图片降级临时缓存。',
    // 资源管理器右键「DSH → 添加到对话」
    'msg.addToChatOk': '已把 {count} 个文件插入 DSH 输入框。',
    'msg.addToChatFailed': '未能添加到 DSH 对话：请先打开 DSH 面板（并确认桥接已启用）后重试。',
    // 编辑器右键「DSH → 将所选内容添加到 DSH 中」
    'msg.addSelectionEmpty': '请先在编辑器里选中要添加的代码。',
    'msg.addSelectionOk': '已把 {reference} 插入 DSH 输入框。',
    'bridge.warnDegraded':
      'DSH 桥接未生效，以下功能不可用：①点击链接跳转浏览器 ②点击文件路径在 VS Code 打开。可重试安装桥接，或不再显示本警告。',
    'bridge.retryNow': '重试安装',
    'bridge.neverAgain': '不再提示',
    'bridge.uninstalled': 'DSH 桥接已卸载，重启 DSH 服务后生效。',
    'bridge.uninstallFailed': '卸载 DSH 桥接失败：{message}',
    // 输出面板日志
    'log.envHeader': '=== DSH 扩展环境信息 ===',
    'log.extVersion': '扩展版本: {value}',
    'log.vscodeVersion': 'VS Code 版本: {value}',
    'log.platform': '平台: {value}',
    'log.hostNode': '宿主 Node: {value}',
    'log.dshExecutable': 'dsh 可执行文件: {value}',
    'log.dshVersion': 'dsh 版本: {value}',
    'log.dshStartSource': 'dsh 启动来源: {value}',
    'log.dshActualEntry': 'dsh 实际入口: {value}',
    'log.configLine': '配置: {value}',
    'log.workspace': '工作区: {value}',
    'log.unknown': '未知',
    'log.notLocated': '未定位',
    'log.notStarted': '未启动',
    'log.none': '(无)',
    'log.emptyAuto': '(空，自动探测)',
    'log.empty': '(空)',
    'log.authUpstream401': '[auth] 上游返回 401：会话失效，重新判定…',
    'log.proxyReady': '[proxy] 本地代办就绪 http://127.0.0.1:{port}',
    'log.proxyFailed': '[proxy] 本地代办启动失败: {error}',
    'log.authNoAuthLegacy': '[auth] dsh 无浏览器鉴权（≤0.1.1），无需会话',
    'log.authExchanged': '[auth] 会话兑换成功（{authority}，有效期至 {expires}）',
    'log.authNoAuth': '[auth] dsh 无浏览器鉴权，无需会话',
    'log.authExchangeFailed': '[auth] 启动网址兑换失败：{reason}',
    'log.authWaitingLaunchUrl': '[auth] 服务已就绪但启动网址尚未到达，等待 2.5s 后重判…',
    'log.authExternalNeeded': '[auth] DSH 服务在运行但扩展没有会话（由外部启动）：面板将显示登录引导',
    'log.authProbeError': '[auth] 会话判定异常（{seconds} 秒后自动重试）: {error}',
    'log.authBareNoAuth': '[auth] 裸地址探测为无鉴权 DSH（≤0.1.1），无需会话',
    'log.authManualOk': '[auth] 手动登录成功（{authority}，有效期至 {expires}）',
    'log.authCapturedLaunchUrl': '[auth] 已捕获 DSH 启动网址（含登录 token），将自动完成登录',
    'log.connectExternalOk': '[auth] 已连接外部 DSH 服务：{authority}',
    'log.connectExternalFailed': '[auth] 连接外部 DSH 服务失败（{authority}）：{reason}',
    'log.loginCookiesCleaned': '[login-records] Desktop Cookies 清理完成：删除 {removed}/{total} 条，备份：{backup}',
    'log.loginCookiesSkipped': '[login-records] 跳过 Desktop Cookies 清理（{db}）：{reason}',
    'log.workspaceBindDone': '[workspace] 新标签页工作区绑定完成{detail}',
    'log.workspaceBindIncomplete': '[workspace] 新标签页工作区绑定未完成{detail}',
    'log.workspaceBindRequest': '[workspace] {surface}请求绑定工作区: autoOpen={autoOpen} root={root}',
    'log.noWorkspaceFolder': '(未打开工作区文件夹)',
    'log.surfaceLeftSidebar': '左侧边栏',
    'log.surfaceRightSidebar': '右侧边栏',
    'log.surfaceEditorTab': '编辑区标签页',
  },
} as const;

/** 文案键联合类型（en 为键的来源） */
export type MsgKey = keyof typeof messages.en;

let current: 'zh' | 'en' = 'en';

/** 按语言规则初始化（扩展激活时调用一次） */
export function initI18n(language: string, override: 'auto' | 'en' | 'zh-cn' = 'auto'): void {
  if (override === 'en') {
    current = 'en';
    return;
  }
  if (override === 'zh-cn') {
    current = 'zh';
    return;
  }
  current = language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

/** 当前语言 */
export function getLang(): 'zh' | 'en' {
  return current;
}

/** 取文案；vars 中的 {key} 会被替换 */
export function t(key: MsgKey, vars?: Record<string, string | number>): string {
  let s: string = messages[current][key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
  }
  return s;
}
