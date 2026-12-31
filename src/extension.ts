// src/extension.ts — 插件入口：装配各模块、注册命令、监听配置变更
import * as vscode from 'vscode';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { readFileSync } from 'node:fs';
import { createSecretStore, remoteSessionScope } from './service/secretStore';
import { initI18n, t } from './i18n';
import { readConfig, buildChildEnv, type DshConfig } from './config';
import { probeServiceDetail } from './service/detect';
import { createProcessRunner, findInPath, findInPathPosix, resolveDshPackageJsonPath } from './service/process';
import { desktopRootFromShim } from './service/launcher';
import { readDesktopDshVersion } from './service/desktopVersion';
import { ServiceManager, type ManagerOptions } from './service/manager';
import { localizeLaunchUrl, parseExternalTarget, readBridgeLaunchUrl } from './service/launchUrl';
import { cleanupDesktopLoginCookies } from './service/loginRecords';
import { DshPanelProvider, selectChatTarget } from './panel/provider';
import { DiffViewer } from './panel/diff-view';
import { openBridgeImage } from './panel/open-bridge-image';
import { ChangesSummaryCache } from './bridge/changes-cache';
import { snapshotStoreFor } from './bridge/changes-snapshots';
import { StatusBarController } from './statusbar';
import { resolveLastSessionKey, resolveWorkspaceRoot } from './workspaceRoot';
import { formatMentions, formatSelectionReference, type MentionTarget } from './chatMentions';
import { createUrlResolver, handshakeTimeoutMs, bridgeEvalDelayMs, classifyRemote, toLocalhostUrl } from './remote';
import { createDshProxy, type DshProxy } from './service/proxy';
import {
  exchangeSession,
  getValidSession,
  createSessionRecovery,
  parseLaunchTarget,
  createPairingTicket,
  requestPairing,
  pollPairingStatus,
  cancelPairing,
  normalizeAuthInput,
  type PairingTicket,
} from './service/session';
import type { AuthUiState, PanelProviderUiOpts } from './panel/provider';
import {
  installBridge,
  uninstallBridge,
  createNodeFs,
  npmNodeModulesRootFrom,
  type BridgeInstallResult,
} from './bridge/installer';
import { cleanupAllImageCaches, cleanupStaleImageCaches } from './bridge/host';
import * as nodeFs from 'node:fs/promises';
import { evaluateBridgeStatus, bridgeWarningText } from './bridge/status';

/** 麦克风提示的持久化键：用户点过一次关闭后，之后所有窗口都不再显示该提示 */
const MIC_HINT_DISMISSED_KEY = 'dsh.micHintDismissed';

let manager: ServiceManager | null = null;
let output: vscode.OutputChannel | null = null;
/** 本次会话捕获/提交的 DSH 启动网址（含一次性 token；供自动兑换与「浏览器打开/复制网址」使用） */
let latestLaunchUrl: string | null = null;
/** 用户浏览器可达地址解析器（activate 内装配；copyUrl/openExternal 命令使用） */
let resolveUserDisplayUrlImpl: (() => Promise<string | null>) | null = null;
/** 本地代办代理实例与就绪标志（activate 内装配；deactivate 时停止） */
let authProxy: DshProxy | null = null;
let authProxyStarted = false;

/** 扩展上下文（模块级保存：复制日志时需要扩展版本号重打环境信息头） */
let extensionContext: vscode.ExtensionContext | null = null;

/** 日志缓冲（供「复制日志」命令 dsh.copyLogs 使用；上限行数防内存膨胀） */
const logBuffer: string[] = [];
/** 日志缓冲最大行数（超出后丢弃最早的行） */
const LOG_BUFFER_MAX = 5000;

/** 统一日志出口：加 HH:MM:SS 时间戳 → 写入输出通道 + 日志缓冲（复制日志命令的数据源） */
function appendLog(line: string): void {
  const d = new Date();
  const ts = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  const full = `[${ts}] ${line}`;
  logBuffer.push(full);
  if (logBuffer.length > LOG_BUFFER_MAX) logBuffer.shift();
  output?.appendLine(full);
}
/** 两个面板实例（模块级可空变量：onConfigChanged 需要刷新它们的缩放等渲染期设置） */
let panelPrimary: DshPanelProvider | null = null;
let panelSecondary: DshPanelProvider | null = null;

/** globalState 键：用户点击「不再提示」后置 true，持久静默桥接降级警告 */
const BRIDGE_SILENCE_KEY = 'dsh.bridgeWarningSilenced';

/** DshConfig → ManagerOptions（探测 3s、轮询 0.5s，与规格一致） */
function toManagerOptions(config: DshConfig): ManagerOptions {
  return {
    profile: config.profile,
    // 启动来源首选与桌面端命令路径（v0.4.3：Windows 上区分 npm / DSH Desktop 两种装法）
    launchPreference: config.launchPreference,
    desktopCommandPath: config.desktopCommandPath,
    host: config.host,
    port: config.port,
    extraArgs: config.extraArgs,
    autoStart: config.autoStart,
    // 子进程工作目录兜底：按 dsh.workspaceRootIndex 解析工作区根目录，让 dsh web 以工作区为 cwd
    cwd: resolveWorkspaceRoot(vscode.workspace.workspaceFolders ?? [], config.workspaceRootIndex, vscode.env.remoteName),
    executablePath: config.executablePath,
    openInBrowser: config.openInBrowser,
    timeoutMs: 3000,
    pollMs: 500,
    // 启动总超时由 dsh.startTimeoutMs 驱动（默认 45s；Windows 冷启动实测 17–23s，issue #23）
    startTimeoutMs: config.startTimeoutMs,
    // 子进程额外环境变量：dsh.env 与 dsh.useEnvProxy 合并（issue #18；无配置时 runner 不传 env）
    env: buildChildEnv(config.env, config.useEnvProxy),
  };
}

/**
 * 计算 npm 全局 node_modules 目录（Windows 且 dsh 可定位时）。
 *
 * 背景：Windows 下 VS Code 扩展宿主 spawn 的 dsh 进程对 profile 插件的 ESM 解析与普通命令行
 * 进程不同，profiles 双位置仍可能解析不到桥接包；而 npm 全局 node_modules
 * （AppData\Roaming\npm\node_modules）是确定可达的位置。本函数据此返回该目录作为第三安装目标。
 *
 * 规则（仅 win32，issue #20 修正）：
 * - config.executablePath 以 .js 结尾（包内入口，如 DSH Desktop 的 `…\@deepseek-ai\dsh\lib\bin.js`）
 *   → 从该路径**向上寻找第一个 node_modules 目录**；找不到就放弃该目标；
 * - config.executablePath 指向垫片（.cmd）→ 用 `dirname(垫片)/node_modules`
 *   （垫片目录本身不是 node_modules 根，直接返回它会把桥接包写进别人的私有目录）；
 * - 否则 findInPath('dsh.cmd', PATH) → 同上推导；
 * - 推导不出真正的 node_modules 根 → undefined（只装 profiles 双位置）。
 * - 非 win32 → undefined。
 */
function resolveNpmGlobalNodeModules(config: DshConfig): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const exec = config.executablePath;
  if (exec && exec.endsWith('.js')) {
    return npmNodeModulesRootFrom(exec);
  }
  if (exec) {
    return join(dirname(exec), 'node_modules');
  }
  const found = findInPath('dsh.cmd', process.env.PATH ?? '');
  if (found) {
    return join(dirname(found), 'node_modules');
  }
  return undefined;
}

/**
 * 定位 dsh 可执行文件并读取其版本（跨平台）。
 * Windows：dsh.cmd → 推导 bin.js → 读包内 package.json；
 * Linux/macOS：PATH 找 dsh shim（或用户显式 executablePath）→ 解析符号链接/向上查找
 * 包内 package.json（resolveDshPackageJsonPath 处理 npm 全局布局）。
 * 用于环境信息头：问题报告据此核对 dsh 安装位置与版本，无需再追问用户环境。
 */
function describeDshExecutable(config: DshConfig): { path: string | null; version: string | null } {
  let shim: string | null = null;
  if (process.platform === 'win32') {
    // Windows：显式 executablePath 优先；否则 PATH 找 dsh.cmd
    shim = config.executablePath && !config.executablePath.endsWith('.js')
      ? config.executablePath
      : findInPath('dsh.cmd', process.env.PATH ?? '');
  } else {
    // 非 Windows：显式路径优先；否则在 PATH（':' 分隔）里找 dsh shim
    shim = config.executablePath && config.executablePath.length > 0
      ? config.executablePath
      : findInPathPosix('dsh', process.env.PATH);
  }
  if (shim !== null) {
    const pkgPath = resolveDshPackageJsonPath(shim, process.platform);
    if (pkgPath !== null) {
      try {
        const version = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
        if (typeof version === 'string' && version !== '') return { path: shim, version };
      } catch {
        /* 读取失败按版本未知处理 */
      }
    }
    // DSH Desktop 的命令是自研包装脚本（没有 npm 布局），但它的运行时包清单在 cli 目录下：
    // 不读这一处，环境信息头永远显示「dsh 版本: 未知」，问题报告少一关键信息。
    const desktopRoot = desktopRootFromShim(shim);
    if (desktopRoot !== null) {
      // Desktop 0.3 的 CLI 可能打包在 app.asar 内，磁盘上的 cli 清单无法定位时继续读 asar
      const version = readDesktopDshVersion(desktopRoot);
      if (version !== null) return { path: shim, version };
    }
  }
  // 未定位到包（或读取失败）：保留可执行文件路径/命令名，版本标记未知
  return { path: shim ?? (process.platform === 'win32' ? null : 'dsh'), version: null };
}

/**
 * 判断配置变更后是否必须作废旧握手（PR #35 的时序隐患修复）。
 *
 * 背景：这段逻辑在 `reconfigure` 之前执行，拿到的快照反映的是**旧目标**，
 * 所以不能直接用它为「新目标是否已有服务」背书。
 *
 * 规则（与既有行为取并集）：
 * - host/port 变了 → 连的是另一个服务，旧握手不能替新目标背书 → 必须重握手；
 * - 不是「就绪的外部服务」→ 插件自启的服务会按新 profile 重启 → 必须重握手；
 * - 其余情况（端点未变、旧目标本就是外部就绪服务）→ 复用握手结果，只重装该 profile 的桥接。
 */
export function shouldResetHandshake(
  changed: { profile: boolean; endpoint: boolean },
  snapshot: { state: string; owned: boolean } | null,
): boolean {
  if (changed.endpoint) return true;
  return !(snapshot?.state === 'ready' && !snapshot.owned);
}

/**
 * 输出环境信息头：版本/平台/可执行文件/关键配置 + **实际启动来源**。
 *
 * 为什么做成可重复调用的函数：激活时服务尚未启动，拿不到「实际入口」；
 * 而 `DSH: 复制日志` 导出的头部才是问题报告的第一手依据，必须在启动之后再补一份
 * （issue #30/#31 的排查正是靠「到底用了哪个 dsh」这一行）。
 */
function logEnvironmentInfo(config: DshConfig): void {
  appendLog(t('log.envHeader'));
  appendLog(t('log.extVersion', { value: extensionContext?.extension.packageJSON.version ?? t('log.unknown') }));
  appendLog(t('log.vscodeVersion', { value: vscode.version }));
  appendLog(t('log.platform', { value: `${process.platform} (${process.arch})` }));
  const electronVersion = (process.versions as { electron?: string }).electron;
  appendLog(t('log.hostNode', { value: `${process.version}${electronVersion ? ` / Electron ${electronVersion}` : ''}` }));
  const dshInfo = describeDshExecutable(config);
  appendLog(t('log.dshExecutable', { value: dshInfo.path ?? t('log.notLocated') }));
  appendLog(t('log.dshVersion', { value: dshInfo.version ?? t('log.unknown') }));
  // 实际启动来源与入口：由 process runner 的 lastStart 提供（未启动时明确标注）
  const lastStart = manager?.lastStart ?? null;
  appendLog(t('log.dshStartSource', { value: lastStart?.source ?? t('log.notStarted') }));
  appendLog(t('log.dshActualEntry', { value: `${lastStart?.command ?? t('log.notLocated')}${lastStart ? ` ${JSON.stringify(lastStart.args.slice(0, 2))}` : ''}` }));
  const cfgLine =
    `profile=${config.profile} launchPreference=${config.launchPreference} ` +
    `desktopCommandPath=${config.desktopCommandPath || t('log.emptyAuto')} ` +
    `host=${config.host} port=${config.port} autoStart=${config.autoStart} stopOnExit=${config.stopOnExit} ` +
    `bridgeEnabled=${config.bridgeEnabled} language=${config.language} extraArgs=${JSON.stringify(config.extraArgs)} ` +
    `executablePath=${config.executablePath || t('log.empty')}`;
  appendLog(t('log.configLine', { value: cfgLine }));
  appendLog(t('log.workspace', { value: vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath).join(', ') || t('log.none') }));
  appendLog('=============================');
}

/** 插件激活：VS Code 启动完成后调用 */
export function activate(context: vscode.ExtensionContext): void {
  const { config, errors } = readConfig();
  // 语言规则：支持 dsh.language 显式覆盖，默认 auto（zh-* → 中文，其余一律英文）
  initI18n(vscode.env.language, config.language);
  output = vscode.window.createOutputChannel('DSH');
  for (const err of errors) appendLog(`[config] ${err}`);

  extensionContext = context;
  logEnvironmentInfo(config);

  // —— 桥接状态（单一状态，两个面板共享，避免多个面板重复触发定时器）——
  // install：桥接安装结果；桥接禁用时为 null（不安装、不评估、不弹警告）。
  // handshakeOk：握手回执（onBridgeAck 写入）；undefined=尚未握手，true/false=握手成败。
  let install: BridgeInstallResult | null = null;
  let handshakeOk: boolean | undefined;
  let handshakeTimer: NodeJS.Timeout | undefined;
  let evalTimer: NodeJS.Timeout | undefined;
  let panelOpened = false; // 是否已有面板打开过（触发握手超时的前提之一）
  let warningShown = false; // 本次会话是否已弹过降级警告（防止重复弹）

  /** 桥接安装参数（dshHome / bridgeSourceDir 全插件共用，避免三处重复拼接；Windows 装配第三安装目标） */
  const installOpts = {
    profile: config.profile,
    dshHome: process.env.DSH_HOME ?? join(homedir(), '.dsh'),
    bridgeSourceDir: join(__dirname, 'bridge-client'),
    fs: createNodeFs(),
    npmGlobalNodeModules: resolveNpmGlobalNodeModules(config),
  };

  /**
   * 安全安装桥接：installBridge 的 IO 异常会直接抛出（Task 2 已知局限），
   * 此处 try/catch 捕获后按 degraded 处理（原因写入日志），绝不影响面板其它功能。
   */
  function safeInstallBridge(): BridgeInstallResult {
    try {
      return installBridge(installOpts);
    } catch (err) {
      appendLog(`[bridge] install failed: ${String(err)}`);
      return { status: 'degraded', reason: String(err) };
    }
  }

  // 激活时安装桥接：bridge.enabled=false 时不安装、不注入握手脚本、不评估、不弹警告
  if (config.bridgeEnabled) {
    install = safeInstallBridge();
  }

  /** 清除握手超时定时器（收到回执或重试时调用） */
  function clearHandshakeTimer(): void {
    if (handshakeTimer) {
      clearTimeout(handshakeTimer);
      handshakeTimer = undefined;
    }
  }

  /** 本次会话的握手超时（毫秒）：按远程分类动态取值（tunneled 15s / local·wsl 5s） */
  const handshakeTimeout = handshakeTimeoutMs(vscode.env.remoteName);

  /**
   * 启动握手超时（幂等）：面板已打开且服务已就绪、且尚未回执时，3 秒内无 bridgeAck 视为失败。
   * 服务未就绪时没有 iframe、握手不可能发生，因此不在此刻启动定时器，
   * 避免「服务启动慢」被误判为桥接降级；待 manager 进入 ready 后由 onChange 再触发。
   */
  function startHandshakeTimeout(): void {
    if (install === null) return; // 桥接被禁用：无握手脚本，不启动定时器
    if (handshakeOk !== undefined || handshakeTimer !== undefined) return;
    if (!panelOpened) return;
    if (manager?.getSnapshot().state !== 'ready') return;
    handshakeTimer = setTimeout(() => {
      handshakeTimer = undefined;
      // 超时窗内无任何 bridgeAck → 判定握手失败（degraded）；窗口按远程分类放宽（见 handshakeTimeoutMs）
      if (handshakeOk === undefined) {
        appendLog('[bridge] handshake timeout');
        handshakeOk = false;
        evaluateAndWarn(); // 握手刚失败，立即评估（不必再等固定延迟）
      }
    }, handshakeTimeout);
  }

  /** 面板握手回执回调（两个面板共享）：记录结果并取消超时（握手已发生，无论成败） */
  function onBridgeAck(ok: boolean, version?: string): void {
    // 日志带桥接版本：页面里跑的是哪个版本的桥接代码一目了然（排查“装了新版还在跑旧行为”用）
    appendLog(`[bridge] handshake ${ok ? 'ok' : 'failed'}${version ? ` (bridge v${version})` : ''}`);
    handshakeOk = ok;
    clearHandshakeTimer();
  }

  /** 任一面板首次打开：标记已打开并尝试启动握手超时（幂等，不重复建定时器） */
  function onPanelFirstOpen(): void {
    panelOpened = true;
    startHandshakeTimeout();
  }

  /**
   * 评估桥接状态并在 degraded 时弹警告。
   * 静默条件（任一为真则不弹）：设置项 dsh.bridge.silenceWarning、globalState 静默标志、
   * 或本次会话已弹过；安装/握手成功（ok / pending-restart）也不弹。
   */
  function evaluateAndWarn(): void {
    if (install === null) return; // 桥接被禁用，不评估
    const status = evaluateBridgeStatus(install, handshakeOk);
    if (status !== 'degraded') return;
    if (readConfig().config.silenceWarning) return; // 设置项静默
    if (context.globalState.get<boolean>(BRIDGE_SILENCE_KEY)) return; // 「不再提示」静默
    if (warningShown) return; // 本次会话已弹过
    warningShown = true;
    const text = bridgeWarningText(status);
    if (text === null) return; // 防御性兜底（degraded 必有文案）
    void vscode.window
      .showWarningMessage(t(text), t('bridge.retryNow'), t('bridge.neverAgain'))
      .then((choice) => {
        if (choice === t('bridge.retryNow')) {
          void retryBridge(); // 重试安装：重新 installBridge + 重启服务
        } else if (choice === t('bridge.neverAgain')) {
          void context.globalState.update(BRIDGE_SILENCE_KEY, true); // 不再提示
        }
      });
  }

  /** 调度一次桥接状态评估（可重复调用；重复调用会重置定时器，只保留最后一次） */
  function scheduleEvaluation(): void {
    if (evalTimer) clearTimeout(evalTimer);
    evalTimer = setTimeout(() => {
      evalTimer = undefined;
      evaluateAndWarn();
    }, bridgeEvalDelayMs(vscode.env.remoteName));
  }

  /** 重试安装桥接（命令 dsh.bridge.retry 与警告「重试安装」按钮共用） */
  async function retryBridge(): Promise<void> {
    try {
      if (!readConfig().config.bridgeEnabled) return; // 桥接被禁用：不重试
      // 重新安装（异常降级并记日志，不中断重试流程）
      install = safeInstallBridge();
      // 重置握手状态：重启后 iframe 重载会重新握手，onBridgeAck 会写入新结果
      handshakeOk = undefined;
      clearHandshakeTimer();
      // 清警告静默（globalState 标志），允许后续再次弹出降级警告
      await context.globalState.update(BRIDGE_SILENCE_KEY, false);
      warningShown = false;
      // 重启服务，触发面板 iframe 重载与重新握手
      await manager?.restart();
      // 重启后重新评估一次（留出握手回执时间）
      scheduleEvaluation();
    } catch (err) {
      // 重试失败只记日志：命令入口是 void 调用，异常不能成为未处理拒绝
      appendLog(`[bridge] retry failed: ${String(err)}`);
    }
  }

  /** 卸载桥接（命令 dsh.bridge.uninstall）：删除 profile 条目与目录，提示需重启 DSH 服务生效 */
  async function uninstallBridgeCmd(): Promise<void> {
    try {
      uninstallBridge(installOpts);
      void vscode.window.showInformationMessage(t('bridge.uninstalled'));
    } catch (err) {
      appendLog(`[bridge] uninstall failed: ${String(err)}`);
      void vscode.window.showWarningMessage(t('bridge.uninstallFailed', { message: String(err) }));
    }
  }

  // —— DSH ≥0.1.2 鉴权适配（方案 A）：会话状态 + 本地代办代理 + 面板三态驱动 ——
  // 会话状态机：'pending'（判定/兑换中）→ 'ok'（可进 iframe）/ 'needed'（外部服务需粘贴启动网址）。
  // 自启场景全自动：子进程 stdout 捕获启动网址 → 自动兑换 → 用户无感；
  // 外部启动场景：面板显示「需要登录」引导页，粘贴一次启动网址（30 天一次，见 authRequiredPage）。
  let authSessionState: AuthUiState = 'pending';
  let authPairingSupported = false;
  let authBusy = false; // runAuthOnce 防并发
  let retryTimer: NodeJS.Timeout | undefined;
  context.subscriptions.push({ dispose: () => clearTimeout(retryTimer) });
  /** 启动网址宽限已用标记：服务 HTTP 就绪早于 stdout 打印启动网址（dsh 在插件 boot 后才 announce），
   * 首次无网址时先 pending 等待 URL 到达，宽限后再无网址才判定为「外部启动」（避免 needed 闪现） */
  let launchGraceUsed = false;
  const panels: DshPanelProvider[] = [];

  const scope = vscode.env.remoteName ? remoteSessionScope(context.globalStorageUri?.fsPath) : undefined;
  const sessionStore = createSecretStore(context.secrets, context.globalState, scope);

  /** 当前服务 authority（host:port；会话 cookie 与代理 Host 重写都以它为准） */
  function serviceAuthority(): string {
    const { host, port } = manager!.getTarget();
    return `${host}:${port}`;
  }

  /** 让两个面板按最新状态重渲染（会话/代理变化时调用） */
  function refreshPanels(): void {
    for (const p of panels) p.refresh();
  }

  /**
   * 确保本地代办代理已启动（幂等）。代理目标在每次请求时动态求值：
   * - 服务未就绪 → null（代理回 503，页面状态由 manager 驱动）；
   * - 服务就绪且有会话 → 带 cookie 转发（DSH ≥0.1.2）；
   * - 服务就绪但无会话（旧版 ≤0.1.1 无鉴权 / 会话意外丢失）→ 直通转发（不注入 cookie）。
   *   注意：旧版回归防线——无鉴权服务若走 503 会让整个面板不可用（此前直接内嵌可用），
   *   因此「无会话」绝不能 503，只能直通；0.1.2 场景若 cookie 丢失，代理会收到 401
   *   并触发 onAuthFailure 重新判定（见下），而不是让面板卡死。
   */
  function ensureProxyStarted(): void {
    if (authProxy !== null || manager === null) return;
    const recover = createSessionRecovery({ fetchImpl: fetch, store: sessionStore },
      () => authProxy === proxy && !authBusy && !retryTimer && authSessionState === 'ok' && manager?.getSnapshot().state === 'ready'
        ? serviceAuthority() : null,
      () => runAuthOnce(true), appendLog);
    const proxy = createDshProxy({
      getTarget: () => {
        if (manager!.getSnapshot().state !== 'ready') return null;
        const { host, port } = manager!.getTarget();
        const session = getValidSession(`${host}:${port}`, { fetchImpl: fetch, store: sessionStore });
        return { url: `http://${host}:${port}`, cookie: session?.cookie };
      },
      onAuthFailure: (target, route) => recover(new URL(target.url).host, target.cookie, route),
      log: (line) => appendLog(line),
    });
    authProxy = proxy;
    void proxy.start().then(() => {
      if (authProxy !== proxy) return; // 启动期间已被停用/替换：不置位、不刷新
      authProxyStarted = true;
      appendLog(t('log.proxyReady', { port: proxy.port }));
      refreshPanels();
    }).catch((err) => {
      // 代理启动失败（端口被占等罕见）：记日志并复位，下次会话判定/兑换时重试
      if (authProxy === proxy) authProxy = null;
      appendLog(t('log.proxyFailed', { error: String(err) }));
    });
  }

  /**
   * 会话状态判定与（需要时）兑换，幂等（authBusy 防并发）：
   * 1. 存储里有未过期会话 → ok；
   * 2. 有启动网址且带 token（DSH ≥0.1.2）→ 兑换：成功 ok / 失败 needed（网址已随重启失效）；
   * 3. 有启动网址但无 token（≤0.1.1 无鉴权）→ ok（不需要会话）；
   * 4. 都没有（外部启动的 DSH）→ needed（面板显示登录引导页）。
   */
  /** 探测当前服务是否暴露 `<dsh-device-pairing>`，决定「需要登录」页是否渲染配对按钮 */
  async function refreshPairingCapability(): Promise<void> {
    if (manager === null) {
      authPairingSupported = false;
      return;
    }
    const { host, port } = manager.getTarget();
    const detail = await probeServiceDetail(host, port, 3000, fetch);
    if (detail.result === 'dsh') {
      authPairingSupported = detail.pairingSupported;
    }
  }

  async function runAuthOnce(silent = false, retry = 0): Promise<void> {
    if (authBusy || manager?.getSnapshot().state !== 'ready') return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    authBusy = true;
    const authority = serviceAuthority();
    try {
      await sessionStore.load(authority);
      if (manager?.getSnapshot().state !== 'ready' || serviceAuthority() !== authority) return;
      if (getValidSession(authority, { fetchImpl: fetch, store: sessionStore }) !== undefined) {
        authSessionState = 'ok';
        ensureProxyStarted();
        if (!silent) refreshPanels();
        return;
      }
      let launch = latestLaunchUrl;
      if (launch === null) {
        const snapshot = manager?.getSnapshot();
        // 仅外部启动的服务读取 bridge 自动发现文件；自启进程的 stdout 才是权威来源。
        // 不提前写入 latestLaunchUrl，避免旧凭据兑换失败后挡住后续重试读取新文件。
        if (snapshot?.state === 'ready' && snapshot.owned === false) {
          const { host, port } = manager!.getTarget();
          const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
          const discovered = readBridgeLaunchUrl(dshHome, port);
          const localized = discovered === null ? null : localizeLaunchUrl(discovered, host, port);
          if (localized !== null) {
            launch = localized;
            appendLog(`[auth] 从 bridge 启动网址文件自动发现外部 DSH 登录地址（port=${port}）`);
          }
        }
      }
      if (launch !== null && parseLaunchTarget(launch) === null) {
        // 旧版 dsh（≤0.1.1）：启动网址无 token，无鉴权，直接可用
        appendLog(t('log.authNoAuthLegacy'));
        authSessionState = 'ok';
      } else if (launch !== null) {
        const r = await exchangeSession(launch, { fetchImpl: fetch, store: sessionStore });
        if (manager?.getSnapshot().state !== 'ready' || serviceAuthority() !== authority) return;
        if (r.status === 'ok') {
          appendLog(t('log.authExchanged', { authority: r.authority, expires: new Date(r.expiresAt).toLocaleString() }));
          authSessionState = 'ok';
        } else if (r.status === 'no-auth') {
          appendLog(t('log.authNoAuth'));
          authSessionState = 'ok';
        } else {
          appendLog(t('log.authExchangeFailed', { reason: r.reason }));
          await refreshPairingCapability();
          authSessionState = 'needed'; // 网址已失效：面板引导用户粘贴最新启动网址
        }
      } else {
        if (!silent && !launchGraceUsed) {
          // stdout 的启动网址可能晚于 HTTP 就绪到达（dsh 全量插件 boot 后才 announce）：
          // 先保持 pending，宽限 2.5s 后重判——期间 URL 到达则自动兑换，仍未到才是外部启动
          launchGraceUsed = true;
          appendLog(t('log.authWaitingLaunchUrl'));
          retryTimer = setTimeout(() => void runAuthOnce(), 2500);
          refreshPanels();
          return;
        }
        // 服务在运行且宽限已过仍无启动网址：外部启动的 DSH ≥0.1.2 → 面板显示登录引导
        appendLog(t('log.authExternalNeeded'));
        await refreshPairingCapability();
        authSessionState = 'needed';
      }
      ensureProxyStarted();
      if (!silent || authSessionState === 'needed') refreshPanels();
    } catch (err) {
      // 兑换的网络级异常（瞬时断连等）：不能把面板卡在 pending；仅当服务仍就绪时延时重试
      const delay = Math.min(3000 * 2 ** retry, 30000);
      appendLog(t('log.authProbeError', { error: String(err), seconds: delay / 1000 }));
      if (manager?.getSnapshot().state === 'ready' && serviceAuthority() === authority) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          if (manager?.getSnapshot().state === 'ready' && serviceAuthority() === authority &&
              authSessionState === (silent ? 'ok' : 'pending') &&
              !getValidSession(authority, { fetchImpl: fetch, store: sessionStore })) {
            void runAuthOnce(silent, retry + 1);
          }
        }, delay);
      } else {
        refreshPanels(); // 服务已不在 ready：状态页由 manager 驱动，ready 时 onChange 会重触发
      }
    } finally {
      authBusy = false;
      if (manager?.getSnapshot().state === 'ready' && serviceAuthority() !== authority) void runAuthOnce();
    }
  }

  /** 完成「手动登录成功」的统一收尾（no-auth 与裸地址探测共用） */
  function markAuthReady(launch: string, logLine: string): void {
    appendLog(logLine);
    latestLaunchUrl = launch;
    authSessionState = 'ok';
    ensureProxyStarted();
    refreshPanels();
  }

  /**
   * 「需要登录」引导页提交的网址：校验 → 兑换 → 反馈。
   * 接受两种输入：① DSH ≥0.1.2 的完整启动网址（带 ?token=…，兑换会话）；
   * ② ≤0.1.1 外部启动的裸地址（无 token：探测 200 即无鉴权服务，直接可用）。
   */
  async function handleAuthUrlSubmit(rawUrl: string): Promise<void> {
    try {
      const target = serviceAuthority();
      const launch = normalizeAuthInput(rawUrl, target);
      if (launch === null) {
        void vscode.window.showErrorMessage(t('msg.authBadUrl'));
        return;
      }
      let url: URL;
      try {
        url = new URL(launch);
      } catch {
        void vscode.window.showErrorMessage(t('msg.authBadUrl'));
        return;
      }
      if (url.hostname === '' || url.host === '') {
        void vscode.window.showErrorMessage(t('msg.authBadUrl'));
        return;
      }
      // host:port 必须与正在运行的服务一致（防止粘贴了另一台 DSH 的启动网址）；
      // 带 token 的公网/反代地址已由 normalizeAuthInput 改写到本地目标。
      if (url.host !== target) {
        void vscode.window.showWarningMessage(t('msg.authMismatch', { urlHost: url.host, targetHost: target }));
        return;
      }
      if (!url.searchParams.has('token')) {
        // 裸地址（≤0.1.1 外部启动的 dsh 打印无 token）：探测 200 = 无鉴权服务，直接可用；
        // 若返回 401 则说明服务带鉴权，必须提供完整启动网址
        try {
          const res = await fetch(launch, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
          if (res.status === 200) {
            markAuthReady(launch, t('log.authBareNoAuth'));
            return;
          }
        } catch {
          // 落到下方错误提示
        }
        void vscode.window.showErrorMessage(t('msg.authNeedToken'));
        return;
      }
      const r = await exchangeSession(launch, { fetchImpl: fetch, store: sessionStore });
      if (r.status === 'ok') {
        markAuthReady(launch, t('log.authManualOk', { authority: r.authority, expires: new Date(r.expiresAt).toLocaleString() }));
        void vscode.window.showInformationMessage(t('msg.authOk'));
      } else if (r.status === 'no-auth') {
        markAuthReady(launch, t('log.authNoAuth'));
      } else {
        void vscode.window.showErrorMessage(t('msg.authRejected', { reason: r.reason }));
        refreshPanels(); // 保持 needed 引导页，用户可重试
      }
    } catch (err) {
      void vscode.window.showErrorMessage(t('msg.authRejected', { reason: String(err) }));
    }
  }

  // —— 设备配对流程（DSH >=0.2.3-alpha.2 / 0.3.0，经 <dsh-device-pairing> 探测门控）——
  let activePairing: { ticket: PairingTicket; authority: string; timer: ReturnType<typeof setTimeout> | null; cancelled: boolean } | null = null;

  function broadcastPairing(payload: { state: 'pending' | 'idle' | 'error'; code?: string; message?: string }): void {
    for (const p of panels) p.postPairingUpdate(payload);
  }

  function stopPairingState(): void {
    if (activePairing?.timer) clearTimeout(activePairing.timer);
    if (activePairing) activePairing.cancelled = true;
    activePairing = null;
  }

  async function handlePairingCancel(): Promise<void> {
    const cur = activePairing;
    stopPairingState();
    broadcastPairing({ state: 'idle', message: t('panel.pairDesc') });
    if (cur) {
      await cancelPairing(cur.authority, cur.ticket, { fetchImpl: fetch });
    }
  }

  async function handlePairingRequest(): Promise<void> {
    stopPairingState();
    const authority = serviceAuthority();
    const ticket = createPairingTicket();
    const stateObj = { ticket, authority, timer: null as ReturnType<typeof setTimeout> | null, cancelled: false };
    activePairing = stateObj;

    const req = await requestPairing(authority, ticket, { fetchImpl: fetch });
    if (stateObj.cancelled || activePairing !== stateObj) return;
    if (req.status !== 'ok') {
      activePairing = null;
      const message =
        req.status === 'busy'
          ? t('panel.pairBusy')
          : req.status === 'unavailable'
            ? t('panel.pairUnavailable')
            : req.reason;
      broadcastPairing({ state: 'error', message });
      return;
    }

    appendLog(`[auth] 设备配对已发起（${authority}，配对码：${req.code}）`);
    broadcastPairing({ state: 'pending', code: req.code });

    const schedulePoll = (delayMs: number) => {
      if (stateObj.cancelled || activePairing !== stateObj) return;
      stateObj.timer = setTimeout(async () => {
        if (stateObj.cancelled || activePairing !== stateObj) return;
        const poll = await pollPairingStatus(authority, ticket, { fetchImpl: fetch, store: sessionStore });
        if (stateObj.cancelled || activePairing !== stateObj) return;
        if (poll.status === 'completed') {
          activePairing = null;
          markAuthReady(`http://${authority}/`, `[auth] 设备配对成功（${poll.authority}，有效期至 ${new Date(poll.expiresAt).toLocaleString()}）`);
          void vscode.window.showInformationMessage(t('msg.authOk'));
          return;
        }
        if (poll.status === 'pending') {
          schedulePoll(poll.retryAfterMs ?? req.pollIntervalMs);
          return;
        }
        activePairing = null;
        const msg =
          poll.status === 'denied'
            ? t('panel.pairDenied')
            : poll.status === 'expired'
              ? t('panel.pairExpired')
              : poll.status === 'unavailable'
                ? t('panel.pairUnavailable')
                : poll.status === 'error'
                  ? poll.reason
                  : t('panel.pairDesc');
        broadcastPairing({ state: poll.status === 'cancelled' ? 'idle' : 'error', message: msg });
      }, delayMs);
    };
    schedulePoll(req.pollIntervalMs);
  }

  /**
   * 连接用户自行管理的外部 DSH 实例（issue #61）。
   * 只探测目标地址、复用其服务与登录会话，不启动也不停止外部进程。
   */
  async function connectExternalCmd(): Promise<void> {
    const m = manager;
    if (m === null) return;
    const current = m.getTarget();
    const input = await vscode.window.showInputBox({
      title: t('msg.connectExternalTitle'),
      prompt: t('msg.connectExternalPrompt'),
      placeHolder: t('msg.connectExternalPlaceholder'),
      value: `http://${current.host}:${current.port}/`,
      validateInput: (value) => parseExternalTarget(value) === null ? t('msg.connectExternalBadUrl') : undefined,
    });
    if (input === undefined) return; // 用户取消
    const target = parseExternalTarget(input);
    if (target === null) {
      void vscode.window.showErrorMessage(t('msg.connectExternalBadUrl'));
      return;
    }
    // 切换目标前清掉旧目标的启动网址与配对状态，避免把旧 token 用到新实例上
    latestLaunchUrl = target.launchUrl;
    authSessionState = 'pending';
    authPairingSupported = false;
    stopPairingState();
    const snapshot = await m.connectExternal(target.host, target.port);
    if (snapshot.state !== 'ready') {
      const reason = snapshot.error ? t(snapshot.error, snapshot.errorVars) : t('err.loadFailed');
      appendLog(t('log.connectExternalFailed', { authority: `${target.host}:${target.port}`, reason }));
      void vscode.window.showErrorMessage(t('msg.connectExternalFailed', { reason }));
      refreshPanels();
      return;
    }
    appendLog(t('log.connectExternalOk', { authority: `${target.host}:${target.port}` }));
    void vscode.window.showInformationMessage(t('msg.connectExternalOk', { authority: `${target.host}:${target.port}` }));
    refreshPanels();
    void runAuthOnce();
  }

  // 会话「本轮改动」卡片：VS Code 原生 diff（基线 git HEAD；非 git 工作区回退打开文件）
  const diffViewer = new DiffViewer();
  context.subscriptions.push(diffViewer);
  // 「本轮改动」清单缓存：DSH 重启后 Host 不再提供 summary，用 globalState 回放（历史保留）
  const changesSummaryCache = new ChangesSummaryCache(context.globalState);
  // 每轮改动全文快照：内容寻址存在扩展 globalStorage（类比 VS Code Chat 的 checkpoint 存储）。
  // 测试/极简宿主可能没有 globalStorageUri：没有就跳过接线（生产环境恒存在）。
  const snapshotRoot = typeof context.globalStorageUri?.fsPath === 'string' && context.globalStorageUri.fsPath !== ''
    ? context.globalStorageUri.fsPath
    : undefined;
  const changesSnapshots = snapshotRoot === undefined ? undefined : snapshotStoreFor(snapshotRoot);
  // 对话图片在 VS Code 里的落盘缓存目录（点开图片时写入，按内容哈希去重）
  const bridgeImagesDir = snapshotRoot === undefined
    ? join(homedir(), '.dsh-vscode', 'images')
    : join(snapshotRoot, 'images');

  /** 面板 UI 接线（会话三态 + 代理地址覆盖 + 登录提交回调） */
  const panelUi = (bootstrapWorkspace?: () => boolean, restoreSessionOnLoad = true): PanelProviderUiOpts => ({
    authState: () => authSessionState,
    hasAuthenticatedSession: () => manager?.getSnapshot().state === 'ready'
      && !!getValidSession(serviceAuthority(), { fetchImpl: fetch, store: sessionStore })?.cookie,
    // 自动启动关闭时，失败/空闲页面提供「连接外部实例」入口（issue #61）
    autoStart: () => readConfig().config.autoStart,
    // 会话「本轮改动」卡片：用 VS Code 原生 diff 打开（基线 git HEAD；非 git 工作区回退打开文件）
    openDiff: (args) => diffViewer.openDiff(args),
    // 对话中的图片：桥接在 iframe 内把 blob/data 图片转成 data URL，这里写入缓存并在 VS Code 图片预览里打开
    openImage: (args) => openBridgeImage(args.dataUrl, bridgeImagesDir),
    onImageOpenFailed: (message) => {
      appendLog(`[image] open failed: ${message}`);
      void vscode.window.showWarningMessage(t('image.openFailed', { message }));
    },
    // Reload Window 后恢复上次对话：只有恢复场景才把保存的 sessionId 随 hello 发给桥接
    // （新开编辑区标签页不传这个回调，保持原来的「绑定工作区并打开空白会话」行为）
    ...(restoreSessionOnLoad ? { lastSessionId: () => readLastSession() } : {}),
    // 桥接上报当前显示的会话变化 → 按工作区根持久化，供下次 Reload 恢复
    onActiveSession: (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') return;
      const key = lastSessionKey();
      if (key === undefined || readLastSession(key) === sessionId) return;
      void context.globalState.update(key, sessionId);
    },
    // 「本轮改动」清单缓存（重启 DSH 后回放，卡片历史保留）
    changesSummaryCache: {
      get: (key) => changesSummaryCache.get(key),
      put: (key, payload) => changesSummaryCache.put(key, payload),
    },
    // 每轮改动全文快照：卡片点击时优先用这里持久化的「当时」两侧全文
    ...(changesSnapshots === undefined ? {} : {
      changesSnapshots: {
        saveTurn: (turn) => changesSnapshots.saveTurn(turn),
        findByCoordinates: (sessionId, seq, index) => changesSnapshots.findByCoordinates(sessionId, seq, index),
        indicesOf: (sessionId, seq) => changesSnapshots.indices(sessionId, seq),
      },
    }),
    frameBaseOverride: () =>
      authProxyStarted && authSessionState === 'ok' && manager?.getSnapshot().state === 'ready' ? (authProxy?.baseUrl ?? null) : null,
    onAuthUrlSubmit: (url) => void handleAuthUrlSubmit(url),
    pairingSupported: () => authPairingSupported,
    onPairingRequest: () => void handlePairingRequest(),
    onPairingCancel: () => void handlePairingCancel(),
    // 面板缩放：由 dsh.panel.zoomLevel 驱动（issue #8）
    zoomLevel: () => readConfig().config.panelZoomLevel,
    // 麦克风提示：关闭一次即永久记住（globalState 跨窗口），下次不再渲染
    micHintEnabled: () => context.globalState.get<boolean>(MIC_HINT_DISMISSED_KEY) !== true,
    onMicHintDismiss: () => {
      void context.globalState.update(MIC_HINT_DISMISSED_KEY, true);
      refreshPanels(); // 重渲染：提示块从 DOM 里去掉
    },
    // 只有新开的编辑区标签页传这个 getter（provider 收到绑定完成回执后停止下发）；侧边栏/恢复的标签页不传
    ...(bootstrapWorkspace === undefined ? {} : { bootstrapWorkspace }),
    // v0.5.1：绑定结果写进输出通道（DSH: 复制日志 可见），失败原因由桥接带回
    onWorkspaceBootstrapAck: (ok, reason) => {
      appendLog(t(ok ? 'log.workspaceBindDone' : 'log.workspaceBindIncomplete', { detail: reason ? ` (${reason})` : '' }));
    },
  });

  /** 用户浏览器可打开的 DSH 地址：优先带 token 的启动网址（0.1.2 起浏览器需要它完成登录） */
  async function resolveUserDisplayUrl(): Promise<string | null> {
    const launch = latestLaunchUrl;
    if (launch === null) return null;
    const kind = classifyRemote(vscode.env.remoteName);
    if (kind === 'wsl') return toLocalhostUrl(launch);
    if (kind === 'tunneled') {
      if (!readConfig().config.remoteEnabled) return launch;
      try {
        return await resolveExternalUrl(launch);
      } catch {
        return launch;
      }
    }
    return launch;
  }
  resolveUserDisplayUrlImpl = resolveUserDisplayUrl;

  manager = new ServiceManager(toManagerOptions(config), {
    probeService: async (host, port, timeoutMs) => {
      const detail = await probeServiceDetail(host, port, timeoutMs, fetch);
      if (detail.result === 'dsh') {
        authPairingSupported = detail.pairingSupported;
      }
      return detail.result;
    },
    processRunner: createProcessRunner(),
    log: (line) => appendLog(line),
    // 端口被占用自动临时替换成功：弹窗告知用户新端口（仅本次会话，配置未变）
    onPortFallback: (requested, fallback) => {
      void vscode.window.showInformationMessage(t('msg.portFallback', { port: requested, fallback }));
    },
    // 捕获子进程 stdout 打印的启动网址（dsh web: http://…/?token=…）→ 自动会话兑换
    onLaunchUrl: (url) => {
      latestLaunchUrl = url;
      appendLog(t('log.authCapturedLaunchUrl'));
      if (manager?.getSnapshot().state === 'ready') void runAuthOnce();
      // 未就绪：ready 的 onChange 里统一执行 runAuthOnce
    },
  });
  manager.setExitBehavior(!config.stopOnExit);

  // 工作区根目录解析：多根工作区按 dsh.workspaceRootIndex 取根（越界回退第一个）。
  // 同时供相对路径解析和工作区自动绑定使用，不传递虚拟文件系统路径。
  const workspaceRootGetter = (): string | undefined =>
    resolveWorkspaceRoot(vscode.workspace.workspaceFolders ?? [], readConfig().config.workspaceRootIndex, vscode.env.remoteName);
  /**
   * 工作区绑定 getter 工厂（v0.5.1）：带日志，便于排查「请求到底发没发」。
   *
   * 每次渲染 ready 页都可能被调用（直到桥接回执），所以同一行日志可能出现 2~3 次；
   * 绑定结果由桥接回执另行记录。
   */
  const workspaceBootstrapGetter = (surfaceKey: 'log.surfaceLeftSidebar' | 'log.surfaceRightSidebar' | 'log.surfaceEditorTab'): (() => boolean) => (): boolean => {
    const autoOpen = readConfig().config.workspaceAutoOpen;
    const root = workspaceRootGetter();
    appendLog(t('log.workspaceBindRequest', { surface: t(surfaceKey), autoOpen: String(autoOpen), root: root ?? t('log.noWorkspaceFolder') }));
    return autoOpen && root !== undefined;
  };
  // 「Reload Window 后恢复上次对话」：按当前工作区根记住桥接上报的最近活跃会话 id。
  // globalState 跨重载保留；按根区分避免在不同项目之间串会话。
  const lastSessionKey = (): string | undefined =>
    resolveLastSessionKey(vscode.workspace.workspaceFolders ?? [], readConfig().config.workspaceRootIndex, vscode.env.remoteName);
  const readLastSession = (key = lastSessionKey()): string | undefined => {
    if (key === undefined) return undefined;
    const id = context.globalState.get<string>(key);
    return typeof id === 'string' && id !== '' ? id : undefined;
  };

  // 桥接启用 getter：随时读取最新配置，供 readyPage 决定是否注入握手脚本
  const bridgeEnabledGetter = (): boolean => readConfig().config.bridgeEnabled;
  // 远程启用 getter：v0.3.0 由 dsh.remote.enabled 驱动（默认关闭，远程窗口不自动启动远端 dsh）
  const remoteEnabledGetter = (): boolean => readConfig().config.remoteEnabled;
  // 图片降级 getter：dsh.image.fallback 驱动桥接客户端「非视觉模型自动降级」行为
  const imageFallbackGetter = (): boolean => readConfig().config.imageFallback;
  // URL 解析器：远程窗口经 vscode.env.asExternalUri 建立端口隧道，返回本地可达 URL；本地原样返回
  const resolveUrl = createUrlResolver({
    asExternalUri: async (uri) => await vscode.env.asExternalUri(vscode.Uri.parse(uri.toString())),
  });

  // 多个面板同时刷新时共享本轮解析，避免旧结果覆盖新映射。
  let pendingPanel: { proxy: DshProxy; url: Promise<string> } | undefined;
  const resolveExternalUrl = async (url: string): Promise<string> => {
    const proxy = authProxy;
    if (!proxy || url !== proxy.baseUrl) return resolveUrl(url);
    if (pendingPanel?.proxy === proxy) return pendingPanel.url;
    const pending = resolveUrl(url);
    pendingPanel = { proxy, url: pending };
    try {
      const resolved = await pending;
      if (proxy === authProxy) proxy.setPanelUrl(resolved);
      return resolved;
    } finally {
      if (pendingPanel?.url === pending) pendingPanel = undefined;
    }
  };

  // 左右两侧各一个 provider 实例，共享同一 manager（服务状态一致）
  panelPrimary = new DshPanelProvider(
    manager,
    () => {
      void showSecondaryGuideOnce(context); // 首次打开面板弹一次入口引导
      onPanelFirstOpen(); // 面板打开：标记并尝试启动握手超时
    },
    onBridgeAck, // onBridgeAck：桥接握手回执 → handshakeOk（Task 7 状态评估）
    workspaceRootGetter, // workspaceRoot：文件相对路径解析的兜底基准
    bridgeEnabledGetter, // bridgeEnabled：dsh.bridge.enabled 驱动握手脚本注入
    remoteEnabledGetter, // remoteEnabled：dsh.remote.enabled 驱动远程隧道（开启后才接线）
    resolveExternalUrl, // resolveExternalUrl：远程窗口的 URL 隧道解析
    imageFallbackGetter, // imageFallback：dsh.image.fallback 驱动图片降级
    panelUi(workspaceBootstrapGetter('log.surfaceLeftSidebar')), // 活动栏入口也绑定一次工作区
  );
  panelSecondary = new DshPanelProvider(
    manager,
    onPanelFirstOpen, // 辅助侧边栏首次打开同样触发握手超时
    onBridgeAck,
    workspaceRootGetter,
    bridgeEnabledGetter,
    remoteEnabledGetter,
    resolveExternalUrl,
    imageFallbackGetter,
    panelUi(workspaceBootstrapGetter('log.surfaceRightSidebar')), // 辅助侧边栏入口同样绑定
  );
  panels.push(panelPrimary, panelSecondary);

  // 编辑区标签页：与两侧边栏共用同一套 provider 逻辑，只是把 webview 宿主换成 WebviewPanel。
  // v0.5.1 起每次点击都新开一个标签页（像 Claude Code 一样可多开）：每个标签页一个 provider，
  // 互不共享 webview 宿主与渲染代数；关闭标签页时解绑并释放该 provider 的 manager 订阅。
  const editorPanels = new Map<vscode.WebviewPanel, DshPanelProvider>();
  /** 最近获得焦点的编辑区标签页：右键「添加到对话」优先插到用户正在看的这一页 */
  let activeEditorPanel: vscode.WebviewPanel | null = null;

  /** 编辑区标签图标：与编辑器标题栏同源（明暗两套单色资源） */
  const editorTabIcon = (): { light: vscode.Uri; dark: vscode.Uri } | undefined => {
    try {
      return {
        light: vscode.Uri.file(context.asAbsolutePath('assets/whale-icon-light.svg')),
        dark: vscode.Uri.file(context.asAbsolutePath('assets/whale-icon-dark.svg')),
      };
    } catch {
      return undefined; // 极简宿主/单测环境没有 asAbsolutePath：图标缺省不影响功能
    }
  };

  /**
   * 把一个编辑区面板接到独立 provider 上（新建与「重载窗口后由序列化器恢复」两条路径共用）。
   *
   * @param fresh 是否本次新开的标签页：true 时给它一次「绑定 VS Code 工作区」的机会
   *   （v0.5.1）；序列化器恢复的标签页传 false，避免重载后把用户原来的会话切走。
   */
  const attachEditorPanel = (panel: vscode.WebviewPanel, fresh: boolean): DshPanelProvider => {
    const existing = editorPanels.get(panel);
    if (existing !== undefined) return existing;
    // 只对新标签页下发绑定请求；provider 在收到桥接的「绑定完成」回执后自动停止下发。
    // 恢复的标签页不传这个 getter（不触发）；侧边栏入口已在各自 provider 上独立接线。
    const bootstrapWorkspace = fresh ? workspaceBootstrapGetter('log.surfaceEditorTab') : undefined;
    const provider = new DshPanelProvider(
      manager!,
      undefined, // 编辑区入口不重复弹「移到右侧栏」的一次性引导
      onBridgeAck,
      workspaceRootGetter,
      bridgeEnabledGetter,
      remoteEnabledGetter,
      resolveExternalUrl,
      imageFallbackGetter,
      panelUi(bootstrapWorkspace, !fresh),
    );
    editorPanels.set(panel, provider);
    panels.push(provider); // 配置变更 / 鉴权完成时由 refreshPanels() 一并刷新
    // 标签图标：不设置时 VS Code 只显示通用占位图标（真机反馈"对话栏图标不显示"）
    const icon = editorTabIcon();
    if (icon !== undefined) panel.iconPath = icon;
    panel.onDidDispose(() => {
      editorPanels.delete(panel);
      const index = panels.indexOf(provider);
      if (index >= 0) panels.splice(index, 1);
      provider.dispose(); // 解除 manager 订阅，避免关掉的标签页继续被回调
      if (activeEditorPanel === panel) {
        // 优先接替到当前仍处于激活态的标签页，其次取最后打开的一页
        activeEditorPanel = [...editorPanels.keys()].find((p) => p.active)
          ?? [...editorPanels.keys()].at(-1)
          ?? null;
      }
    });
    panel.onDidChangeViewState((e) => {
      // 编辑区标签页激活/失活时同步可见性，供右键「添加到对话」选择目标；
      // 侧边栏由 WebviewView 自身的 visible 状态驱动。
      provider.setSurfaceVisible(e.webviewPanel.active);
      if (e.webviewPanel.active) activeEditorPanel = panel;
    });
    provider.resolveWebview(panel.webview);
    provider.setSurfaceVisible(panel.active);
    // 只把真正处于激活态的面板记为「当前页」：重载窗口时序列化器会一次性恢复多页，
    // 无条件覆盖会让「添加到对话」落到最后恢复的那页而不是用户正在看的这页。
    if (panel.active) activeEditorPanel = panel;
    return provider;
  };

  /** 新标签页落在哪一列：首个 DSH 标签页开在代码旁边，之后与已有 DSH 标签页同列（同组多标签） */
  const editorPanelColumn = (): vscode.ViewColumn => {
    const last = activeEditorPanel ?? [...editorPanels.keys()].at(-1) ?? null;
    if (last !== null && last.viewColumn !== undefined) return last.viewColumn;
    // 与 Claude Code 一致：当前列有编辑器时开在新的一列，空窗口直接开在当前列，避免多出空分组
    return vscode.window.tabGroups.activeTabGroup.tabs.length > 0
      ? vscode.ViewColumn.Beside
      : vscode.ViewColumn.Active;
  };

  /** 打开一个新的编辑区标签页（每次调用都会新开，对应「多开」） */
  const openInEditor = (): DshPanelProvider => {
    const panel = vscode.window.createWebviewPanel('dsh.editor', 'DSH', editorPanelColumn(), {
      enableScripts: true,
      // 切走标签页时不销毁 iframe：DSH 页面会话、滚动位置与桥接握手都保留
      retainContextWhenHidden: true,
    });
    return attachEditorPanel(panel, true);
  };

  /** 当前应接收「添加到对话」的 provider：最近激活的标签页；一个都没开时返回 null（调用方会新开） */
  const activeEditorProvider = (): DshPanelProvider | null => {
    if (activeEditorPanel !== null) {
      const provider = editorPanels.get(activeEditorPanel);
      if (provider !== undefined) return provider;
    }
    return editorPanels.values().next().value ?? null;
  };

  /**
   * 当前应接收「添加到对话」的面板：优先可见且最近使用的面板（含左右侧边栏与编辑区），
   * 找不到时再退回旧的编辑区逻辑（保留后台标签页兼容行为）。
   */
  const activeChatProvider = (): DshPanelProvider | null =>
    selectChatTarget(panels) ?? activeEditorProvider();

  /**
   * 资源管理器右键「DSH → 添加到对话」：把选中文件以 `@路径` 插进 DSH 输入框。
   *
   * 路径口径（v0.5.1）：
   * - 相对工作区根（与 DSH 会话 cwd 一致，短且可读），工作区外退回绝对路径；
   * - 文件夹补尾斜杠（DSH 靠它区分文件/文件夹；v0.5.0 漏了，选中文件夹时引用被当成文件、
   *   打开与应用都不正确）；
   * - 路径含空白用 @"…" 成对引号，否则会在空白处被截断。
   */
  const addToChat = async (uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> => {
    const list = Array.isArray(uris) && uris.length > 0 ? uris : uri !== undefined ? [uri] : [];
    if (list.length === 0) return;
    const root = workspaceRootGetter();
    const targets: MentionTarget[] = [];
    for (const u of list.slice(0, 20)) {
      let isDirectory = false;
      try {
        // 只有 Directory 位被置上才算文件夹（符号链接目录通常同时带 Directory）
        const stat = await vscode.workspace.fs.stat(u);
        isDirectory = (stat.type & vscode.FileType.Directory) !== 0;
      } catch {
        // 类型探测失败（极少数虚拟文件系统）：按文件处理，至少还能插入路径
      }
      targets.push({ path: u.fsPath, isDirectory });
    }
    const mentions = formatMentions(targets, root);
    if (mentions.length === 0) {
      void vscode.window.showWarningMessage(t('msg.addToChatFailed'));
      return;
    }
    // 优先插到用户正在看的标签页；一个都没开时先开一个新的
    const provider = activeChatProvider() ?? openInEditor();
    if (await provider.insertMentions(mentions)) {
      void vscode.window.showInformationMessage(t('msg.addToChatOk', { count: mentions.length }));
    } else {
      void vscode.window.showWarningMessage(t('msg.addToChatFailed'));
    }
  };

  /**
   * 编辑器右键「将所选内容添加到 DSH 中」：把选区所在文件以 `@路径: 起~止` 插进 DSH 输入框。
   *
   * 行号只作正文提示，不改变引用解析：DSH 的 @ 引用只认路径，行号语法不存在，所以
   * 这里让 @ 部分保持可点击的普通引用（见 formatSelectionReference 的注释）。
   * 选区结束在行首时那一行其实没被选中（VS Code 常见的跨行选区），需要减掉。
   */
  const addSelectionToChat = async (): Promise<void> => {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined || editor.selection.isEmpty) {
      void vscode.window.showWarningMessage(t('msg.addSelectionEmpty'));
      return;
    }
    // 未命名文档/虚拟文档没有磁盘路径，插入的引用点不开
    if (editor.document.uri.scheme !== 'file') {
      void vscode.window.showWarningMessage(t('msg.addToChatFailed'));
      return;
    }
    const { start, end } = editor.selection;
    const endLine = end.character === 0 && end.line > start.line ? end.line - 1 : end.line;
    const reference = formatSelectionReference(
      { path: editor.document.uri.fsPath, isDirectory: false },
      start.line + 1,
      endLine + 1,
      workspaceRootGetter(),
    );
    if (reference === null) {
      void vscode.window.showWarningMessage(t('msg.addToChatFailed'));
      return;
    }
    const provider = activeChatProvider() ?? openInEditor();
    if (await provider.insertMentions([reference])) {
      void vscode.window.showInformationMessage(t('msg.addSelectionOk', { reference }));
    } else {
      void vscode.window.showWarningMessage(t('msg.addToChatFailed'));
    }
  };

  const statusBar = new StatusBarController(manager);

  // 服务就绪后启动握手超时（若面板已打开）；并执行会话判定/兑换（自启自动、外部服务→登录引导页）
  manager.onChange((s) => {
    if (s.state === 'ready') {
      launchGraceUsed = false; // 新一轮服务：重置「启动网址宽限」，重新等待本轮 stdout URL
      startHandshakeTimeout(); // 服务就绪：若面板已打开，启动握手超时
      void runAuthOnce(); // 会话状态判定与自动兑换（幂等）
    }
  });

  context.subscriptions.push(
    // 第三参数：隐藏面板时保留 webview（iframe 不销毁、DSH 页面会话不丢）
    vscode.window.registerWebviewViewProvider('dsh.panel', panelPrimary, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerWebviewViewProvider('dsh.panel.secondary', panelSecondary, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('dsh.openPanel', () => openPanel()),
    vscode.commands.registerCommand('dsh.openSecondary', () => openSecondary(context)),
    // 重载窗口后恢复编辑区标签页：VS Code 只会恢复注册了序列化器的 webview 面板，
    // 不注册的话每次 Reload 都要手动再点一次图标（真机反馈）。
    vscode.window.registerWebviewPanelSerializer('dsh.editor', {
      deserializeWebviewPanel: async (panel: vscode.WebviewPanel) => {
        attachEditorPanel(panel, false);
      },
    }),
    // 编辑器标题栏图标：默认在编辑区标签页打开（与 Claude Code 同形态，可多开），不再跳右侧侧边栏；
    // 需要侧边栏时仍可用「DSH: 在辅助侧边栏打开」（dsh.openSecondary）。
    vscode.commands.registerCommand('dsh.openFromTitle', () => {
      openInEditor();
    }),
    // 资源管理器右键「DSH → 添加到对话」：把选中文件插入 DSH 输入框。
    // 文件与文件夹是两个命令：VS Code 的菜单标题来自命令本身，只有拆开才能在右键文件夹时
    // 显示「将文件夹添加到 DSH 对话」（v0.5.0 只有一个命令，文件夹上仍写"文件"）。
    vscode.commands.registerCommand('dsh.addToChat', (uri?: vscode.Uri, uris?: vscode.Uri[]) => addToChat(uri, uris)),
    vscode.commands.registerCommand('dsh.addFolderToChat', (uri?: vscode.Uri, uris?: vscode.Uri[]) => addToChat(uri, uris)),
    // 编辑器右键「将所选内容添加到 DSH 中」：菜单标题是「文件 + 行号范围」引用（v0.5.2）
    vscode.commands.registerCommand('dsh.addSelectionToChat', () => addSelectionToChat()),
    // DSH 的 diff 编辑器标题栏 / 命令面板：两侧是虚拟快照文档，这里跳回磁盘上的真实当前文件
    vscode.commands.registerCommand('dsh.openDiffSource', (resource?: vscode.Uri) => diffViewer.openSource(resource)),
    vscode.commands.registerCommand('dsh.openExternal', () => openExternal()),
    vscode.commands.registerCommand('dsh.restart', () => void manager?.restart()),
    vscode.commands.registerCommand('dsh.stop', () => void manager?.stop()),
    vscode.commands.registerCommand('dsh.copyUrl', () => copyUrl()),
    vscode.commands.registerCommand('dsh.showLogs', () => output?.show()),
    vscode.commands.registerCommand('dsh.copyLogs', () => copyLogs()),
    vscode.commands.registerCommand('dsh.bridge.retry', () => void retryBridge()),
    vscode.commands.registerCommand('dsh.bridge.uninstall', () => void uninstallBridgeCmd()),
    vscode.commands.registerCommand('dsh.cleanupImageCache', () => void cleanupImageCacheCmd()),
    vscode.commands.registerCommand('dsh.connectExternal', () => void connectExternalCmd()),
    vscode.commands.registerCommand('dsh.cleanupLoginRecords', () => void runLoginCookieCleanup(true, true)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      // 目标变化判定见 shouldResetHandshake 的注释（纯函数，单独单测）
      const changed = {
        profile: e.affectsConfiguration('dsh.profile'),
        endpoint: e.affectsConfiguration('dsh.host') || e.affectsConfiguration('dsh.port'),
      };
      if (changed.profile || changed.endpoint) {
        const next = readConfig().config;
        if (installOpts.profile !== next.profile) {
          installOpts.profile = next.profile;
          install = next.bridgeEnabled ? safeInstallBridge() : null;
        }
        if (shouldResetHandshake(changed, manager?.getSnapshot() ?? null)) {
          clearHandshakeTimer();
          handshakeOk = undefined;
        }
      }
      if (e.affectsConfiguration('dsh.language')) {
        initI18n(vscode.env.language, readConfig().config.language);
        statusBar.refresh();
        refreshPanels();
      }
      if (e.affectsConfiguration('dsh')) onConfigChanged();
    }),
    statusBar,
    { dispose: () => stopPairingState() },
    { dispose: () => manager?.dispose() },
  );

  // 激活后延迟评估一次桥接状态：degraded 且未静默时弹警告
  scheduleEvaluation();

  // 启动时扫地清理：上次会话（VS Code 已重启/面板已销毁）可能遗留的"孤儿"图片降级临时文件——
  // 它们不在内存注册表里（重启即丢失），只能按工作区目录扫描删除（仅限 dsh-imgcache-* 白名单命名）。
  {
    const roots = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
    void cleanupStaleImageCaches((d) => nodeFs.readdir(d), async (p: string) => { await nodeFs.unlink(p); }, roots).catch(() => {});
  }
  // 启动时顺带清理 DSH Desktop 堆积的本地认证 Cookie（超过阈值才动手，失败静默；issue #64）
  void runLoginCookieCleanup(false, false).catch(() => {});
}

/** 打开面板：聚焦视图（VS Code 自动打开视图所在的侧边栏，左/右皆可） */
async function openPanel(): Promise<void> {
  await vscode.commands.executeCommand('dsh.panel.focus');
}

/** 在外部浏览器打开 DSH 页面：DSH ≥0.1.2 时打开带一次性 token 的启动网址（浏览器首次访问完成登录） */
async function openExternal(): Promise<void> {
  const s = manager?.getSnapshot();
  if (!s || s.state !== 'ready' || !s.url) {
    void vscode.window.showWarningMessage(t('info.notReady'));
    return;
  }
  const userUrl = (await resolveUserDisplayUrlImpl?.()) ?? s.url;
  await vscode.env.openExternal(vscode.Uri.parse(userUrl));
}

/** 复制 DSH 页面地址到剪贴板（优先带 token 的启动网址：外部浏览器打开即可完成登录） */
async function copyUrl(): Promise<void> {
  const s = manager?.getSnapshot();
  if (!s || s.state !== 'ready' || !s.url) {
    void vscode.window.showWarningMessage(t('info.notReady'));
    return;
  }
  // 用户浏览器可访问地址：带 token 启动网址（经远程分类解析）优先；旧版回退原地址
  const display = (await resolveUserDisplayUrlImpl?.()) ?? s.url;
  await vscode.env.clipboard.writeText(display);
  void vscode.window.showInformationMessage(t('info.urlCopied', { url: display }));
}

/** 复制完整 DSH 日志（含环境信息头）到剪贴板：问题报告的提交内容 */
async function copyLogs(): Promise<void> {
  // 导出前补打一份环境信息头：激活时服务还没启动，只有此刻才有「实际启动来源/入口」
  try {
    logEnvironmentInfo(readConfig().config);
  } catch {
    /* 读取设置失败不影响导出既有日志 */
  }
  await vscode.env.clipboard.writeText(logBuffer.join('\n'));
  void vscode.window.showInformationMessage(t('msg.logsCopied'));
}

/** 一次性引导：告知 DSH 面板可通过左侧活动栏与右侧辅助侧边栏的图标打开 */
async function showSecondaryGuideOnce(context: vscode.ExtensionContext): Promise<void> {
  const KEY = 'dsh.secondaryGuideShown';
  if (context.globalState.get(KEY)) return;
  await vscode.window.showInformationMessage(t('guide.secondaryText'), t('guide.gotIt'));
  void context.globalState.update(KEY, true);
}

/** 在辅助侧边栏打开：新版 VS Code（≥1.91）直接聚焦右侧视图；旧版回退聚焦+引导 */
async function openSecondary(context: vscode.ExtensionContext): Promise<void> {
  const cmds = await vscode.commands.getCommands(true);
  // 视图声明在 package.json 里，VS Code 会自动生成 <viewId>.focus 命令；
  // 存在即说明当前版本支持辅助侧边栏容器（≥1.91）
  if (cmds.includes('dsh.panel.secondary.focus')) {
    await vscode.commands.executeCommand('dsh.panel.secondary.focus');
    return;
  }
  // 旧版回退：聚焦辅助侧边栏（命令 ID 因版本而异，取存在者）+ 一次性移动引导
  const focusId = cmds.includes('workbench.action.focusSecondarySideBar')
    ? 'workbench.action.focusSecondarySideBar'
    : 'workbench.action.focusAuxiliaryBar';
  await vscode.commands.executeCommand(focusId);
  await vscode.commands.executeCommand('dsh.panel.focus');
  await showSecondaryGuideOnce(context);
}

/** 手动清理命令：删除图片降级临时缓存（先按注册表删全部，再扫工作区根清理孤儿） */
async function cleanupImageCacheCmd(): Promise<void> {
  const fsDeps = { writeFile: async () => {}, rmFile: async (p: string) => { await nodeFs.unlink(p); } };
  try {
    await cleanupAllImageCaches(fsDeps);
  } catch {
    // 注册表清理失败不中断后续扫描
  }
  const roots = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
  let removed = 0;
  try {
    removed = await cleanupStaleImageCaches((d) => nodeFs.readdir(d), async (p: string) => { await nodeFs.unlink(p); }, roots);
  } catch {
    removed = 0;
  }
  void vscode.window.showInformationMessage(t('msg.imageCacheCleaned', { count: removed }));
}

/**
 * 清理 DSH Desktop 本地认证 Cookie 堆积（issue #64）。
 * 自动模式只在超过阈值时清理；手动命令 force=true 忽略阈值。
 */
async function runLoginCookieCleanup(force: boolean, notify: boolean): Promise<void> {
  let results: Awaited<ReturnType<typeof cleanupDesktopLoginCookies>>;
  try {
    results = await cleanupDesktopLoginCookies({ force });
  } catch (err) {
    appendLog(t('log.loginCookiesSkipped', { db: '-', reason: String(err) }));
    if (notify) void vscode.window.showWarningMessage(t('msg.loginCookiesSkipped', { reason: String(err) }));
    return;
  }
  let total = 0;
  let removed = 0;
  const skipped: string[] = [];
  for (const r of results) {
    total += r.total;
    removed += r.removed;
    if (r.skipped !== undefined) {
      skipped.push(r.skipped);
      // 自动模式下旧版 VS Code 宿主没有 node:sqlite 是预期情况，不反复写日志；
      // 手动命令则把跳过原因明确告知，便于用户排查。
      if (force) appendLog(t('log.loginCookiesSkipped', { db: r.dbPath, reason: r.skipped }));
    } else if (r.removed > 0) {
      appendLog(t('log.loginCookiesCleaned', {
        removed: r.removed, total: r.total, backup: r.backupPath ?? '-',
      }));
    }
  }
  if (!notify) return;
  if (removed > 0) {
    void vscode.window.showInformationMessage(t('msg.loginCookiesCleaned', { removed, total }));
  } else if (skipped.length > 0) {
    void vscode.window.showWarningMessage(t('msg.loginCookiesSkipped', { reason: skipped[0] }));
  } else {
    void vscode.window.showInformationMessage(t('msg.loginCookiesNone'));
  }
}

/** 配置变更：profile/host/port 变化时自动重启自启服务，退出策略实时生效 */
function onConfigChanged(): void {
  const m = manager;
  if (!m) return;
  const { config } = readConfig();
  void m.reconfigure(toManagerOptions(config));
  m.setExitBehavior(!config.stopOnExit);
  // 面板缩放（dsh.panel.zoomLevel）等"渲染期读取"的设置项：就地重渲染即可生效，无需重载窗口
  panelPrimary?.refreshContextBar();
  panelSecondary?.refreshContextBar();
}

/** 插件停用：按 stopOnExit 决定是否停止自启服务（只杀插件自启的） */
export async function deactivate(): Promise<void> {
  // v0.3.0：图片缓存兜底清理（关闭 VS Code/停用扩展时，页面 pagehide 不必然触发）
  try {
    await cleanupAllImageCaches({ writeFile: async () => {}, rmFile: async (p) => { await nodeFs.unlink(p); } });
  } catch {
    // 清理失败不影响停用流程
  }
  // 停用本地代办代理（无条件：覆盖 start() 仍在进行中的停用窗口；会话 cookie 保留在
  // SecretStorage，下次激活继续有效）
  if (authProxy !== null) {
    const proxy = authProxy;
    authProxy = null;
    authProxyStarted = false;
    try {
      await proxy.stop();
    } catch {
      // 停用清理失败不影响扩展退出
    }
  }
  const config = readConfig().config;
  if (config.stopOnExit) await manager?.stop();
  manager?.dispose();
}
