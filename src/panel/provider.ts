// src/panel/provider.ts — 侧边栏面板：iframe 与占位页切换
import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { ServiceManager } from '../service/manager';
import { isSupportedWorkspaceUri } from '../workspaceRoot';
import { handleBridgeMessage } from '../bridge/host';
import { describeNestedGitRepo, readGitOriginal } from '../bridge/git-original';
import type { SnapshotFile, SnapshotTurnInput } from '../bridge/changes-snapshots';
import { classifyRemote, toLocalhostUrl, type RemoteKind } from '../remote';
import { t } from '../i18n';
import {
  loadingPage,
  errorPage,
  disconnectedPage,
  stoppedPage,
  readyPage,
  remoteDisabledPage,
  authRequiredPage,
  type PanelMessage,
  type PageCtx,
} from './html';

/** 会话/代理状态（扩展注入）：驱动 ready 分支的三态渲染 */
export type AuthUiState = 'ok' | 'needed' | 'pending';

/** 面板增强接线（v0.4.0 鉴权适配；均可选，缺省保持旧行为） */
export interface PanelProviderUiOpts {
  /** 会话状态 getter：ok=可直接进 iframe；needed=显示「需要登录」引导页；pending/undefined=加载中 */
  authState?: () => AuthUiState | undefined;
  /** 旧版服务无需登录也可能返回 'ok'，跨根访问还需有效的认证会话。 */
  hasAuthenticatedSession?: () => boolean;
  /** iframe 基地址覆盖（本地代办代理就绪后返回其 baseUrl；null=回退 dsh 真实地址） */
  frameBaseOverride?: () => string | null;
  /** 「需要登录」页提交启动网址的回调（扩展校验并兑换） */
  onAuthUrlSubmit?: (url: string) => void;
  /** 当前运行中的 DSH 宿主是否暴露 `<dsh-device-pairing>` 能力（未探测到时隐藏配对入口） */
  pairingSupported?: () => boolean;
  /** 发起设备配对请求（DSH >=0.2.3-alpha.2 / 0.3.0） */
  onPairingRequest?: () => void;
  /** 取消设备配对请求 */
  onPairingCancel?: () => void;
  /** 自动启动开关 getter（issue #61：autoStart=false 时占位页显示「连接外部实例」按钮） */
  autoStart?: () => boolean;
  /** 面板缩放 getter（dsh.panel.zoomLevel，issue #8；缺省 1 = 不缩放） */
  zoomLevel?: () => number;
  /** 是否渲染「面板内无法使用麦克风」提示（false = 用户已永久关闭） */
  micHintEnabled?: () => boolean;
  /** 用户点了提示上的关闭：扩展侧负责持久化，之后 refreshPanels() 重渲染即不再出现 */
  onMicHintDismiss?: () => void;
  /**
   * 新开编辑区标签页时是否让 DSH 绑定当前 VS Code 工作区（v0.5.1）。
   *
   * 扩展侧提供 getter（负责设置/工作区是否存在）；provider 在收到桥接的「绑定完成」回执后
   * 自动停止下发，因此页面重渲染/重载不会重复触发；重载恢复的标签页（不传该 getter）也不会触发。
   * 缺省 undefined = 不绑定（侧边栏/恢复的标签页）。
   */
  bootstrapWorkspace?: () => boolean;
  /**
   * 工作区绑定完成回调（v0.5.1）：ok=false 时 reason 带失败原因，扩展写进输出日志。
   * 绑定成功/失败都会回调一次（页面销毁时不会回调）。
   */
  onWorkspaceBootstrapAck?: (ok: boolean, reason?: string) => void;
  /** 当前应恢复的会话 id（Reload Window 后恢复上次对话；未提供/undefined = 不恢复） */
  lastSessionId?: () => string | undefined;
  /** 桥接上报当前显示的会话发生变化（扩展持久化，供下次 Reload 恢复） */
  onActiveSession?: (sessionId: string) => void;
  /**
   * 用 VS Code 原生 diff 打开一个文件的改动（v0.6.0：会话里「本轮改动」卡片）。
   * before 是基线文本（git HEAD，新增文件为空串）；缺省时回退为直接打开文件。
   */
  openDiff?: (args: { path: string; before: string; after?: string; title: string }) => Thenable<void>;
  /** 打开对话中的图片：dataUrl 由桥接在 iframe 内把 blob/data 图片转出，扩展写入缓存并在 VS Code 图片预览里打开 */
  openImage?: (args: { dataUrl: string; name?: string; alt?: string }) => Thenable<boolean>;
  /** 打开/读取对话图片失败时给用户提示（可选） */
  onImageOpenFailed?: (message: string) => void;
  /**
   * 「本轮改动」清单缓存（扩展宿主持久化）：DSH 重启后 Host 不再提供 summary，
   * 用这里缓存的清单回放，会话历史里的改动卡片才能保留（v0.6.0）。
   */
  changesSummaryCache?: {
    get(key: string): unknown | undefined;
    put(key: string, payload: unknown): Thenable<void>;
  };
  /**
   * 每轮改动全文快照（持久化，内容寻址）：回合结束时保存改前/改后全文，
   * 点击历史卡片时直接读快照开 diff——不依赖当前磁盘、git 或 DSH 进程（类比 VS Code Chat checkpoint）。
   */
  changesSnapshots?: {
    saveTurn(turn: SnapshotTurnInput): Thenable<void>;
    findByCoordinates(sessionId: string, seq: number, index: number): Thenable<SnapshotFile | null>;
    /** 该轮已存快照的文件下标（只读元数据） */
    indicesOf(sessionId: string, seq: number): Thenable<number[]>;
  };
}

export class DshPanelProvider implements vscode.WebviewViewProvider {
  /** 等待「插入文件引用」回执的 resolver（null 表示当前没有待处理的插入请求） */
  private insertWaiter: ((ok: boolean) => void) | null = null;
  /** 当前绑定的 webview 宿主（侧边栏视图或编辑区面板；未打开时为 null） */
  private webview: vscode.Webview | null = null;
  private messageSubscription?: vscode.Disposable;
  /** 曾处于 ready：用于区分"服务断开"与"手动停止"两种占位页 */
  private wasConnected = false;
  /** 面板是否已首次打开过（用于一次性回调） */
  private openedOnce = false;
  /** 桥接握手 token：一次性防伪凭据，用密码学随机数（不可预测） */
  private bridgeToken = randomUUID();
  private bridgeEpoch = 0;
  private openGeneration?: string;
  /** 解析后的本地可达 URL（远程=隧道 URL、本地=原 URL；仅 ready 且远程启用时被设置） */
  private pendingExternalUrl: string | null = null;
  /** 渲染代数：递增使进行中的异步 URL 解析过期，防止乱序覆盖 */
  private renderGen = 0;
  /** manager 状态订阅的退订函数（多标签页场景下 dispose 必须解绑，否则监听器随标签页数量增长） */
  private unsubscribeFromManager: (() => void) | null = null;
  /** 是否已收到「工作区绑定完成」回执：收到后不再下发请求，避免重渲染/重载反复切换 */
  private workspaceBootstrapDone = false;
  /** 是否已下发过工作区绑定请求（「添加到对话」等操作据此等切换完成再写入） */
  private workspaceBootstrapRequested = false;
  /** 等待绑定完成回执的 resolver（超时由等待方自行解除） */
  private bootstrapWaiters: Array<() => void> = [];
  /** 侧边栏宿主（用于判断当前面板是否可见；编辑区面板由扩展入口设置可见性） */
  private sidebarView: vscode.WebviewView | null = null;
  /** 当前宿主是否可见：只有可见面板才会成为「添加到对话」的目标 */
  private surfaceVisible = false;
  /** 最近一次用户交互/可见时间：多个面板同时可见时据此选择最近使用的一个 */
  private lastActiveAt = 0;

  /**
   * @param manager 服务管理器（面板与服务状态联动）
   * @param onFirstOpen 面板首次打开时调用一次的回调（用于引导提示，由入口注入）
   * @param onBridgeAck 桥接握手回执回调（Task 7 评估桥接状态时注入；可选）
   * @param workspaceRoot 工作区根目录注入函数（openFile 相对路径解析的兜底基准；可选，默认无根）
   * @param bridgeEnabled 桥接是否启用的 getter（Task 7 由 dsh.bridge.enabled 配置驱动；默认启用，
   *   disabled 时不注入握手脚本，避免向未安装桥接的 DSH 页面发送无意义的握手）
   * @param remoteEnabled 是否启用远程（SSH Remote 等）的 getter（v0.3.0，默认关闭）
   * @param resolveExternalUrl URL→本地可达 URL 解析器（远程走 asExternalUri 隧道；默认原样返回）
   * @param imageFallback 是否启用非视觉模型图片降级（v0.3.0，默认开）
   */
  constructor(
    private manager: ServiceManager,
    private onFirstOpen?: () => void,
    private onBridgeAck?: (ok: boolean, version?: string) => void,
    private workspaceRoot: () => string | undefined = () => undefined,
    private bridgeEnabled: () => boolean = () => true,
    private remoteEnabled: () => boolean = () => false,
    private resolveExternalUrl: (url: string) => Promise<string> = async (u) => u,
    private imageFallback: () => boolean = () => true,
    private ui: PanelProviderUiOpts = {},
  ) {
    // 订阅状态变化，重绘面板（iframe 与占位页由状态驱动，无白屏路径）
    this.unsubscribeFromManager = manager.onChange(() => void this.handleStateChange());
  }

  /**
   * 释放一个面板实例（编辑区标签页关闭时调用）。
   *
   * 为什么必须显式 dispose：v0.5.1 起每个编辑区标签页都有独立 provider，
   * 不解除 manager 订阅的话，关掉的标签页会一直留在监听器表里（每开一页多一份）。
   */
  dispose(): void {
    this.messageSubscription?.dispose();
    this.messageSubscription = undefined;
    this.openGeneration = undefined;
    this.unsubscribeFromManager?.();
    this.unsubscribeFromManager = null;
    this.webview = null;
    this.insertWaiter = null;
    this.settleWorkspaceBootstrap(); // 解除等待中的「添加到对话」，避免命令挂住
  }

  /** 新页面绑定：重置一次性绑定状态（旧页面的等待者直接放行） */
  private resetWorkspaceBootstrap(): void {
    const waiters = this.bootstrapWaiters;
    this.bootstrapWaiters = [];
    for (const wake of waiters) wake();
    this.workspaceBootstrapDone = false;
    this.workspaceBootstrapRequested = false;
  }

  /** 标记工作区绑定已结束（成功/失败/面板销毁）并唤醒所有等待者 */
  private settleWorkspaceBootstrap(): void {
    this.workspaceBootstrapDone = true;
    const waiters = this.bootstrapWaiters;
    this.bootstrapWaiters = [];
    for (const wake of waiters) wake();
  }

  /**
   * 等本次页面加载的工作区绑定完成（没有请求时立即返回）。
   *
   * 为什么需要：新开的标签页可能正在从旧 workspace 切到 VS Code 工作区；如果这时立刻
   * 插入 @引用，文本会写进即将被切走的会话（用户看到"添加成功"但引用不在新会话里）。
   * 超时也继续（不能让右键命令无限挂住），后续的插入重试仍有机会落在切换后的输入框。
   */
  private async waitForWorkspaceBootstrap(timeoutMs: number): Promise<void> {
    if (!this.workspaceBootstrapRequested || this.workspaceBootstrapDone) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.bootstrapWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** 强制按最新状态重渲染（会话兑换完成/代理就绪后由扩展调用，弥补 onChange 之外的触发源） */
  refresh(): void {
    void this.handleStateChange();
  }

  /** 向当前已挂载的 webview 推送设备配对状态更新 */
  postPairingUpdate(payload: { state: 'pending' | 'idle' | 'error'; code?: string; message?: string }): void {
    void this.webview?.postMessage({ type: 'pairingUpdate', ...payload });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    const webview = view.webview;
    this.sidebarView = view;
    this.surfaceVisible = view.visible !== false;
    if (typeof view.onDidChangeVisibility === 'function') {
      view.onDidChangeVisibility(() => {
        if (this.sidebarView !== view || this.webview !== webview) return;
        this.surfaceVisible = view.visible === true;
        if (this.surfaceVisible) this.markActive();
      });
    }
    if (typeof view.onDidDispose === 'function') {
      view.onDidDispose(() => {
        if (this.sidebarView !== view || this.webview !== webview) return;
        this.sidebarView = null;
        this.surfaceVisible = false;
        this.detach(webview);
      });
    }
    if (this.surfaceVisible) this.markActive();
    this.resolveWebview(webview);
  }

  /**
   * 更新编辑区面板的可见/激活状态（由扩展入口在面板激活态变化时调用）。
   */
  setSurfaceVisible(visible: boolean): void {
    if (this.surfaceVisible === visible) {
      if (visible) this.markActive();
      return;
    }
    this.surfaceVisible = visible;
    if (visible) this.markActive();
  }

  /** 当前宿主是否可见：隐藏的面板不能作为「添加到对话」的目标 */
  isSurfaceVisible(): boolean {
    return this.surfaceVisible;
  }

  /** 标记用户刚操作过当前面板（用于多面板时挑选最近使用的一页） */
  markActive(): void {
    this.lastActiveAt = Date.now();
  }

  /** 最近一次用户交互时间戳 */
  getLastActiveAt(): number {
    return this.lastActiveAt;
  }

  /**
   * 绑定一个 webview 宿主：侧边栏视图（WebviewView）与编辑区面板（WebviewPanel）共用同一套
   * 渲染 / 桥接 / 状态订阅逻辑，差异只在宿主生命周期（创建与解绑由扩展入口负责）。
   */
  resolveWebview(webview: vscode.Webview): void {
    if (webview === this.webview) return;
    this.messageSubscription?.dispose();
    // 侧边栏视图被重建（新 webview）时重置绑定状态：新页面可以重新绑定一次；
    // 同时放行等待中的「添加到对话」，避免命令挂住。同一个 webview 重复绑定不重置。
    if (this.webview !== null && this.webview !== webview) this.resetWorkspaceBootstrap();
    this.webview = webview;
    // enableScripts 允许占位页的内联按钮脚本（nonce 放行）运行。
    // 注意：retainContextWhenHidden 不在这里设置——它不是 WebviewOptions 字段，
    // 由注册视图 / createWebviewPanel 的选项传入（隐藏面板时保留 iframe 会话）。
    webview.options = { enableScripts: true };
    this.messageSubscription = webview.onDidReceiveMessage((msg: PanelMessage) => {
      if (webview !== this.webview) return;
      // 任何来自页面的消息都说明用户正在操作这个面板；据此更新目标选择
      this.markActive();
      this.onMessage(msg);
    });
    if (!this.openedOnce) {
      this.openedOnce = true;
      this.onFirstOpen?.(); // 首次打开：触发一次性引导（如"移到右侧栏"提示）
    }
    this.render();
    // 服务可能早已就绪（例如切到编辑区标签页时），此时不会再有状态变化事件：
    // 必须按当前状态重算一次 iframe 基地址（DSH ≥0.1.2 只能经本地代办代理访问），
    // 否则新宿主会直连 dsh 并撞上 401「dsh web authentication required」。
    void this.handleStateChange();
    // 远程窗口且未启用远程支持：仅显示占位页，绝不在此窗口启动远端 dsh 服务。
    if (this.remoteWindowDisabled()) return;
    // 面板打开即确保服务运行：复用已有或自动启动。
    void this.manager.ensureRunning();
  }

  /** 只解绑当前宿主，保留 provider 的服务订阅供侧栏重建。 */
  detach(webview: vscode.Webview): void {
    if (this.webview === webview) {
      this.messageSubscription?.dispose();
      this.messageSubscription = undefined;
      this.openGeneration = undefined;
      this.webview = null;
      this.resetWorkspaceBootstrap();
    }
  }

  /**
   * 当前窗口是否处于「远程隧道但未启用」状态：仅 SSH Remote/容器等需要隧道的远程窗口
   * （remoteKind='tunneled'）且 dsh.remote.enabled=false 时成立。
   * WSL（issue #13-3）不是隧道远程：vscode-server/dsh 同在一台 WSL 内、靠 localhost 转发直连，
   * 不需要（也不支持）asExternalUri——WSL 窗口与本地窗口同样默认可用，不拦。
   * 该状态下不拉起远端服务、不建隧道，仅展示引导占位页。
   */
  private remoteWindowDisabled(): boolean {
    return this.remoteKind() === 'tunneled' && !this.remoteEnabled();
  }

  /** 当前窗口的远程分类（local / wsl / tunneled） */
  private remoteKind(): RemoteKind {
    return classifyRemote(vscode.env.remoteName);
  }

  /** 当前展示用的本地可达 URL（供「复制网址」命令使用；未解析时返回 null 由调用方回退原 URL） */
  getDisplayUrl(): string | null {
    return this.pendingExternalUrl;
  }

  /**
   * 让页面把引用文本（已按 DSH @ 语法格式化，如 `@src/a.ts`、`@test/`）插入 DSH 输入框
   * （资源管理器右键「添加到对话」）。
   *
   * 返回值 false 表示桥接没响应：面板刚打开还没握手、桥接被禁用、或页面里找不到输入框。
   * 为什么要重试：面板可能刚打开，iframe 里的桥接尚未握手，早发的消息会被直接丢弃；
   * 每次尝试都等页面回执，全部超时才判定失败（由调用方提示用户）。
   */
  async insertMentions(mentions: string[]): Promise<boolean> {
    // 新标签页可能正在切到 VS Code 工作区：等切换完成再写，避免引用落进即将被切走的会话。
    // 只在循环里等一次（绑定可能在命令执行期间才开始）；没有待办绑定时同步跳过，
    // 普通面板保持原来的「调用即下发」时序。
    let waitedForBootstrap = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!waitedForBootstrap && this.workspaceBootstrapRequested && !this.workspaceBootstrapDone) {
        waitedForBootstrap = true;
        await this.waitForWorkspaceBootstrap(2500);
      }
      const w = this.webview;
      if (w === null) return false;
      if (await this.postInsertAndWait(w, mentions)) return true;
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    return false;
  }

  /** 发一次插入请求并等待回执（超时按失败处理，避免命令挂住） */
  private postInsertAndWait(webview: vscode.Webview, mentions: string[]): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean): void => {
        if (timer !== undefined) clearTimeout(timer);
        if (this.insertWaiter === finish) this.insertWaiter = null;
        resolve(ok);
      };
      timer = setTimeout(() => finish(false), 700);
      this.insertWaiter = finish;
      try {
        // paths 是 v0.5.0 桥接的旧字段（扩展升级后、DSH 服务尚未重启时页面里可能还是旧桥接）：
        // 旧桥接会自己拼 `@`，所以这里传去掉 `@` 的原文本；新桥接优先用 mentions。
        // 两个字段同时发，升级窗口内新旧桥接都能正确插入（v0.5.1 兼容处理）。
        const legacyPaths = mentions.map((m) => (m.startsWith('@') ? m.slice(1) : m));
        // postMessage 的返回在真实 API 里是 Thenable，单测桩可能返回普通值：统一包一层再等待
        const sent = webview.postMessage({ type: 'bridgeInsertMentions', mentions, paths: legacyPaths });
        void Promise.resolve(sent).then(undefined, () => finish(false));
      } catch {
        finish(false);
      }
    });
  }

  /** 处理面板内按钮消息（全部转交给 manager 或对应命令） */
  private onMessage(msg: PanelMessage): void {
    if (msg.type === 'bridgeOpenFile' && (!this.bridgeEnabled() || !this.openGeneration
      || msg.generation !== this.openGeneration)) return;
    switch (msg.type) {
      case 'retry':
      case 'reconnect':
        void this.manager.ensureRunning();
        break;
      case 'restart':
        void this.manager.restart();
        break;
      case 'connectExternal':
        // 连接外部实例：交给扩展入口完成地址输入、校验与会话重置
        void vscode.commands.executeCommand('dsh.connectExternal');
        break;
      case 'stop':
        this.wasConnected = false;
        void this.manager.stop();
        break;
      case 'openExternal':
        void vscode.commands.executeCommand('dsh.openExternal');
        break;
      case 'copyUrl':
        void vscode.commands.executeCommand('dsh.copyUrl');
        break;
      case 'showLogs':
        void vscode.commands.executeCommand('dsh.showLogs');
        break;
      case 'openSettings':
        // 远程未启用占位页的「打开设置」按钮：聚焦 dsh.remote.enabled 设置
        void vscode.commands.executeCommand('workbench.action.openSettings', 'dsh.remote.enabled');
        break;
      case 'authSubmitLaunchUrl':
        // 「需要登录」引导页提交的启动网址：转交扩展校验与兑换（成败反馈在扩展侧提示）
        this.ui.onAuthUrlSubmit?.(msg.url);
        break;
      case 'authRequestPairing':
        this.ui.onPairingRequest?.();
        break;
      case 'authCancelPairing':
        this.ui.onPairingCancel?.();
        break;
      case 'bridgeCopyText':
        // 桥接剪贴板消息：VS Code 会拦截跨源 iframe 的原生 clipboard API，
        // 这里由扩展宿主写系统剪贴板，并回执给 iframe 收尾其 writeText Promise。
        void this.copyTextToClipboard(msg);
        break;
      case 'dismissMicHint':
        // 用户永久关闭麦克风提示：由扩展写 globalState，随后重渲染不再带这块 DOM
        this.ui.onMicHintDismiss?.();
        break;
      case 'panelFocus':
        // 页面获得焦点/被点击：仅用于刷新最近活跃时间（外层 listener 已 markActive）
        this.markActive();
        break;
      case 'bridgeInsertMentionsAck':
        // 页面回执：唤醒等待中的 insertMentions（找不到输入框时为 false）
        this.insertWaiter?.(msg.ok);
        this.insertWaiter = null;
        break;
      case 'bridgeReadText':
        // 剪贴板读取：扩展宿主读系统剪贴板（无 webview 权限限制），
        // 回执给 iframe 供其 Cmd+V 粘贴兜底使用。
        void this.readTextFromClipboard(msg);
        break;
      case 'bridgeOpenExternal':
      case 'bridgeOpenFile':
      case 'bridgeOpenDiff':
      case 'bridgeSaveImage':
      case 'bridgeDeleteImages':
      case 'bridgeCacheSummaryPut':
      case 'bridgeCacheSummaryGet':
      case 'bridgeSnapshotTurn':
      case 'bridgeSnapshotStateQuery':
        // 桥接消息统一走 host 的 handleBridgeMessage（外链/文件/图片落盘与删除，白名单与路径安全在 host 层）
        void handleBridgeMessage(msg, this.bridgeDeps(msg));
        break;
      case 'bridgeImageOpenFailed':
        // 桥接在 iframe 内读取图片（blob/data URL）失败：给出可见提示
        this.ui.onImageOpenFailed?.(msg.message);
        break;
      case 'bridgeOpenImage':
        // 对话图片：桥接已把图片读成 data URL，这里交给扩展宿主写入缓存并用 VS Code 图片预览打开
        if (this.ui.openImage !== undefined) {
          void Promise.resolve(this.ui.openImage({
            dataUrl: msg.dataUrl,
            ...(typeof msg.name === 'string' ? { name: msg.name } : {}),
            ...(typeof msg.alt === 'string' ? { alt: msg.alt } : {}),
          })).then((ok) => {
            if (!ok) this.ui.onImageOpenFailed?.('invalid image data');
          }).catch((err: unknown) => {
            this.ui.onImageOpenFailed?.(err instanceof Error ? err.message : String(err));
          });
        }
        break;
      case 'bridgeActiveSession':
        // 桥接上报当前显示的会话变化：交给扩展持久化（Reload Window 后恢复用）
        if (typeof msg.sessionId === 'string' && msg.sessionId !== '') this.ui.onActiveSession?.(msg.sessionId);
        break;
      case 'bridgeReset':
        if (msg.generation !== this.bridgeToken + ':' + (this.bridgeEpoch + 1)) return;
        this.bridgeEpoch++;
        this.openGeneration = undefined;
        break;
      case 'bridgeAck':
        if (msg.generation !== this.bridgeToken + ':' + this.bridgeEpoch) return;
        this.openGeneration = msg.ok ? msg.generation : undefined;
        // 握手回执：通知注入的回调（Task 7 据此评估桥接状态；version 供日志确认桥接代码版本）
        this.onBridgeAck?.(msg.ok, msg.version);
        break;
      case 'bridgeWorkspaceBootstrapAck':
        // v0.5.1：工作区绑定完成（成功或降级）→ 之后的重渲染不再下发 bootstrapWorkspace，
        // 并唤醒等待中的「添加到对话」；失败原因交给扩展写日志
        this.ui.onWorkspaceBootstrapAck?.(msg.ok, msg.reason);
        this.settleWorkspaceBootstrap();
        break;
    }
  }

  /** 仅通过当前认证代理向本地 DSH 服务核实工作区根。 */
  private async registeredRoots(): Promise<string[]> {
    const local = (hostname: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
    const target = this.rawUrl();
    const proxy = this.ui.frameBaseOverride?.();
    const authenticated = () => this.manager.getSnapshot().state === 'ready'
      && this.ui.authState?.() === 'ok' && this.ui.hasAuthenticatedSession?.() === true
      && this.rawUrl() === target && this.ui.frameBaseOverride?.() === proxy;
    if (!proxy || !authenticated() || !local(new URL(target).hostname)) return [];
    const url = new URL('/api/vscode.workspaces', proxy);
    if (url.origin === new URL(target).origin) return [];
    if (!local(url.hostname) || url.protocol !== 'http:') return [];
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error('无法核实 DSH 工作区 (HTTP ' + response.status + ')');
    const body = await response.json() as { roots?: unknown };
    if (!authenticated()) return [];
    return Array.isArray(body.roots) ? body.roots.filter(root => typeof root === 'string') : [];
  }

  private supportedFolders(): vscode.WorkspaceFolder[] {
    return (vscode.workspace.workspaceFolders ?? [])
      .filter(({ uri }) => isSupportedWorkspaceUri(uri, vscode.env.remoteName));
  }

  /** 桥接落盘/删除依赖：图片缓存写文件/删文件（node:fs/promises）与回执投递（webview.postMessage） */
  private bridgeDeps(msg?: PanelMessage): Parameters<typeof handleBridgeMessage>[1] {
    const generation = this.openGeneration;
    const exactOpen = msg?.type === 'bridgeOpenFile' && msg.version === 2;
    let roots: Promise<string[]> | undefined;
    const folders = this.supportedFolders();
    return {
      openExternal: (u) => vscode.env.openExternal(vscode.Uri.parse(u)),
      workspaceRoots: folders.map(folder => folder.uri.fsPath),
      registeredRoots: () => roots ??= this.registeredRoots(),
      openTextDocument: async (p, request) => {
        if (generation !== this.openGeneration) throw new Error('面板已重载');
        // p 可能是绝对路径字符串，也可能是 findFilesByName 返回的 Uri（虚拟工作区必须保留 scheme）
        const target = typeof p === 'string' ? vscode.Uri.file(p) : (p as vscode.Uri);
        const binary = /\.(?:png|jpe?g|webp|gif|ico|bmp|tiff?|avif|heic|pdf|zip|7z|rar|t[gbx]z|tar|gz|bz2|xz|zst|jar|vsix|docx?|xlsx?|pptx?|mp[34]|mov|webm|wav|ogg|woff2?|ttf|exe|dll|bin|wasm)$/i;
        if (request?.line === undefined || request.kind === 'image' || binary.test(target.fsPath)) {
          await vscode.commands.executeCommand('vscode.open', target, { preview: false });
          return;
        }
        const doc = await vscode.workspace.openTextDocument(target);
        if (generation !== this.openGeneration) throw new Error('面板已重载');
        const start = Math.min(request.line, doc.lineCount) - 1;
        const end = Math.min(request.endLine ?? request.line, doc.lineCount) - 1;
        const column = Math.min((request.column ?? 1) - 1, doc.lineAt(start).text.length);
        const last = request.endLine === undefined ? column : doc.lineAt(end).text.length;
        const editor = await vscode.window.showTextDocument(doc, { preview: false });
        if (generation !== this.openGeneration) throw new Error('面板已重载');
        editor.selection = new vscode.Selection(start, column, end, last);
        editor.revealRange(editor.selection);
      },
      // 用户提示统一走 vscode.window.showWarningMessage（host 层不 import vscode，保持纯逻辑可单测）
      showWarning: (m) => {
        if (exactOpen && generation !== this.openGeneration) return;
        void vscode.window.showWarningMessage(m);
      },
      workspaceRoot: this.workspaceRoot(), // 工作区根目录：openFile 相对路径解析的兜底基准
      // 页面只转发来文件名时的兜底（issue #43）：按名字在工作区里找，返回原始 Uri 而不是 fsPath
      findFilesByName: async (name) => {
        // 这个名字来自页面文案，不是用户输入的搜索式：路径分隔符、scheme 冒号与 glob 元字符一律不放行
        if (/[\\/]/.test(name)) return [];
        if ([':', '*', '?', '[', ']', '{', '}'].some((c) => name.includes(c))) return [];
        const hits = await vscode.workspace.findFiles(`**/${name}`, '**/{.git,node_modules}/**', 50);
        return hits.filter(hit => {
          const folder = vscode.workspace.getWorkspaceFolder(hit);
          return folder && folders.some(({ uri }) => uri.scheme === hit.scheme && uri.authority === hit.authority
            && uri.toString() === folder.uri.toString());
        });
      },
      // 图片缓存：以 base64 写入（node:fs/promises 支持 base64 编码字符串）；删除用 unlink
      writeFile: async (p, b64) => {
        await nodeFs.writeFile(p, Buffer.from(b64, 'base64'), { flag: 'wx', mode: 0o600 });
      },
      rmFile: async (p) => {
        await nodeFs.unlink(p);
      },
      // 「在 VS Code 里看改动」：读当前文件文本 + git HEAD 基线 + 打开原生 diff。
      // 读不到（二进制/不存在）时由 host 回退成直接打开文件，绝不让点击变哑。
      readGitOriginal: async (p) => vscode.workspace.isTrusted ? readGitOriginal(p) : null,
      describeGitRepo: async (p) => {
        if (!vscode.workspace.isTrusted) return null;
        const info = await describeNestedGitRepo(p);
        return info === null ? null : { head: info.head, subject: info.subject };
      },
      // 对话里的文件夹路径：工作区内 → 在 VS Code 资源管理器里定位；工作区外 → 用系统文件管理器打开
      openDirectory: async (p) => {
        if (generation !== this.openGeneration) throw new Error('面板已重载');
        const uri = vscode.Uri.file(p);
        const folder = vscode.workspace.getWorkspaceFolder?.(uri);
        if (folder !== undefined) {
          await vscode.commands.executeCommand('revealInExplorer', uri);
          return;
        }
        const opened = await vscode.env.openExternal(uri);
        if (opened === false && generation === this.openGeneration) {
          await vscode.commands.executeCommand('revealInExplorer', uri);
        }
      },
      readFileText: async (p) => {
        try {
          const buf = await nodeFs.readFile(p);
          if (buf.includes(0)) return null; // 二进制文件不做 diff
          return buf.toString('utf8');
        } catch {
          return null;
        }
      },
      ...(this.ui.openDiff === undefined ? {} : {
        openDiff: async (args: { path: string; before: string; after?: string; name: string }) => {
          await this.ui.openDiff!({
            path: args.path,
            before: args.before,
            ...(args.after === undefined ? {} : { after: args.after }),
            title: t('diff.title', { name: args.name }),
          });
        },
      }),
      // 「本轮改动」清单缓存：扩展宿主持久化，DSH 重启后回放（历史保留）
      ...(this.ui.changesSummaryCache === undefined ? {} : {
        loadCachedSummary: async (key: string) => this.ui.changesSummaryCache!.get(key),
        saveCachedSummary: async (key: string, payload: unknown) => {
          await this.ui.changesSummaryCache!.put(key, payload);
        },
      }),
      // 每轮改动全文快照：回合结束时保存；点击时先按坐标取「当时」的两侧全文
      ...(this.ui.changesSnapshots === undefined ? {} : {
        saveTurnSnapshot: async (turn) => {
          await this.ui.changesSnapshots!.saveTurn(turn);
        },
        findTurnSnapshot: async (ref) => {
          const snap = await this.ui.changesSnapshots!.findByCoordinates(ref.sessionId, ref.seq, ref.index);
          return snap === null || snap === undefined ? null : { before: snap.before, after: snap.after, path: snap.absolutePath };
        },
        snapshotIndices: async (ref) => await this.ui.changesSnapshots!.indicesOf(ref.sessionId, ref.seq),
      }),
      // 回执：由顶层握手脚本转发回 iframe（saveImageAck / deleteImagesAck）。
      // 宿主可能已被销毁（关闭编辑区标签页与桥接回执的竞态），投递失败不应冒到用户面前。
      reply: async (m) => {
        if (m.type === 'bridgeOpenFileAck' && generation !== this.openGeneration) return;
        try {
          await this.webview?.postMessage(m);
        } catch {
          /* 宿主已销毁：回执丢弃 */
        }
      },
    };
  }

  /** 剪贴板桥接：扩展宿主写系统剪贴板，完成后回执给 webview（由顶层脚本转发给 iframe） */
  private async copyTextToClipboard(msg: Extract<PanelMessage, { type: 'bridgeCopyText' }>): Promise<void> {
    let ok = false;
    try {
      await vscode.env.clipboard.writeText(msg.text);
      ok = true;
    } catch {
      // 写剪贴板失败：回执 ok=false，iframe 侧会 reject writeText，
      // DSH 会继续走自己的 execCommand('copy') 回退路径。
    }
    try {
      await this.webview?.postMessage({ type: 'bridgeCopyTextAck', requestId: msg.requestId, ok });
    } catch {
      // 面板可能已隐藏/销毁，回执发不出去也不影响扩展其它功能。
    }
  }

  /** 剪贴板桥接：扩展宿主读系统剪贴板，完成后回执给 webview（由顶层脚本转发给 iframe） */
  private async readTextFromClipboard(msg: Extract<PanelMessage, { type: 'bridgeReadText' }>): Promise<void> {
    let ok = false;
    let text: string | undefined;
    try {
      // 读取失败或内容为空时都回执 ok=false，iframe 侧放弃本次粘贴
      text = await vscode.env.clipboard.readText();
      ok = typeof text === 'string' && text !== '';
    } catch {
      // 读剪贴板失败（如系统无剪贴板权限）：回执 ok=false，iframe 侧静默放弃
    }
    try {
      await this.webview?.postMessage({
        type: 'bridgeReadTextAck',
        requestId: msg.requestId,
        ok,
        text,
      });
    } catch {
      // 面板可能已隐藏/销毁，回执发不出去也不影响扩展其它功能。
    }
  }

  /**
   * 状态变化处理：按远程分类异步解析「面板 iframe 实际加载的地址」：
   * 基地址优先取「本地代办代理」（frameBaseOverride，DSH ≥0.1.2 鉴权下 iframe 只能经代理访问），
   * 未接线时回退 manager 的 dsh 真实地址（旧版行为）。
   * - tunneled（SSH Remote/容器）且已启用：经 asExternalUri 建隧道，返回本地可达 URL；
   * - wsl：不需要隧道——把回环 host 替换为 localhost（Windows→WSL 的 localhost 转发，
   *   也绕开 webview SW 对 127.0.0.1 iframe 的 origin 重写，见 issue #13-1/3）；
   * - 其余情况（local / tunneled 未启用）保持原地址。
   * 解析结果异步落地前用渲染代数防乱序覆盖。
   */
  private async handleStateChange(): Promise<void> {
    const s = this.manager.getSnapshot();
    const kind = this.remoteKind();
    if (s.state === 'ready' && kind !== 'local') {
      // 就绪后每次重算（frameBaseOverride 可能从 null 变为代理地址，refresh 时能取到新值）
      const base = this.ui.frameBaseOverride?.() ?? s.url ?? this.rawUrl();
      if (kind === 'tunneled' && this.remoteEnabled()) {
        const gen = ++this.renderGen;
        const resolved = await this.resolveExternalUrl(base);
        if (gen !== this.renderGen) return; // 期间状态又变，丢弃过期结果
        this.pendingExternalUrl = resolved;
      } else if (kind === 'wsl') {
        // WSL 不需要（也不支持）asExternalUri 隧道：localhost 直连变体即本地可达地址
        this.pendingExternalUrl = toLocalhostUrl(base);
      } else {
        this.pendingExternalUrl = null; // tunneled 未启用：占位页兜底，不设解析地址
      }
    } else {
      ++this.renderGen; // 使进行中的解析过期
      // local：本地代办代理地址即最终可达地址（无隧道解析）；tunneled 未启用：占位页无 iframe
      this.pendingExternalUrl = kind === 'local' ? (this.ui.frameBaseOverride?.() ?? null) : null;
    }
    this.render();
  }

  /** 未解析兜底的目标地址（manager 配置的 host/port） */
  private rawUrl(): string {
    const { host, port } = this.manager.getTarget();
    return `http://${host}:${port}/`;
  }

  /** 按服务状态渲染对应页面 */
  private render(): void {
    const w = this.webview;
    if (!w) return;
    this.bridgeToken = randomUUID();
    this.bridgeEpoch = 0;
    this.openGeneration = undefined;
    const nonce = Math.random().toString(36).slice(2);
    const { host, port } = this.manager.getTarget();
    const ctx: PageCtx = { nonce, cspSource: w.cspSource, frameHosts: [`http://${host}:${port}`] };
    const s = this.manager.getSnapshot();
    let html: string;
    // 远程窗口且未启用：任何状态都只展示引导占位页，不触碰远端服务。
    if (this.remoteWindowDisabled()) {
      html = remoteDisabledPage(t, ctx);
    } else {
      switch (s.state) {
        case 'ready': {
          this.wasConnected = true;
          const authState = this.ui.authState?.();
          // 会话三态：pending（兑换中/未决）→ 加载动画；needed → 需要登录引导页；
          // ok（含旧版无鉴权）→ 正常 iframe。
          if (authState === 'pending') {
            html = loadingPage(t, ctx);
            break;
          }
          if (authState === 'needed') {
            html = authRequiredPage(t, ctx, { pairingSupported: this.ui.pairingSupported?.() === true });
            break;
          }
          // iframe 与 CSP 必须同源：先定最终加载地址（解析后的本地可达 URL），
          // 再由它推导 frameHosts——杜绝「iframe src 已换 localhost/隧道地址、CSP 仍放行
          // 旧地址」的不同步白屏（issue #13-2：frameHosts 原先有两处互相覆盖的构造）。
          const frameUrl = this.pendingExternalUrl ?? s.url ?? this.rawUrl();
          ctx.frameHosts = [new URL(frameUrl).origin];
          const lastSessionId = this.ui.lastSessionId?.();
          const selected = this.workspaceRoot();
          const workspaceRoot = this.supportedFolders().find(({ uri }) => uri.fsPath === selected)?.uri.fsPath;
          const bootstrapWorkspace = !!workspaceRoot && !lastSessionId
            && !this.workspaceBootstrapDone && this.ui.bootstrapWorkspace?.() === true;
          if (bootstrapWorkspace) this.workspaceBootstrapRequested = true;
          html = readyPage(
            frameUrl,
            ctx,
            {
              token: this.bridgeToken,
              enabled: this.bridgeEnabled(), // 由 dsh.bridge.enabled 配置驱动（Task 7 接入）
              imageFallback: this.imageFallback(), // v0.3.0：降级开关随握手消息带给桥接客户端
              workspaceRoot,
              bootstrapWorkspace,
              ...(lastSessionId ? { restoreSessionId: lastSessionId } : {}),
            },
            // 面板缩放（issue #8）：未接线时 1（不缩放）
            this.ui.zoomLevel?.() ?? 1,
            // 麦克风提示：默认渲染，用户关闭过一次后不再出现
            this.ui.micHintEnabled?.() ?? true,
          );
          break;
        }
        case 'failed':
          html = errorPage(
            t, ctx, s.error ? t(s.error, s.errorVars) : t('err.loadFailed'),
            { connectExternal: this.ui.autoStart?.() === false },
          );
          break;
        case 'idle':
          html = this.wasConnected
            ? disconnectedPage(t, ctx, { connectExternal: this.ui.autoStart?.() === false })
            : stoppedPage(t, ctx, { connectExternal: this.ui.autoStart?.() === false });
          break;
        case 'detecting':
          html = loadingPage(t, ctx, 'panel.detecting');
          break;
        case 'starting':
          html = loadingPage(t, ctx, 'panel.loading');
          break;
        case 'waiting':
          html = loadingPage(t, ctx, 'panel.waiting');
          break;
        case 'stopping':
          html = loadingPage(t, ctx, 'panel.stopping');
          break;
      }
    }
    try {
      w.html = html;
    } catch {
      // 宿主已被销毁（关闭标签页与状态回调的竞态）：丢弃这次渲染即可，下次绑定会重绘
    }
  }

  /**
   * 刷新面板占位页/工具条状态：按当前配置重渲染 ready 页。
   *
   * 由扩展入口在配置变更时调用：缩放档位（dsh.panel.zoomLevel）等"渲染期读取"的设置项
   * 依赖这个入口重渲染，否则改设置后必须重载窗口才生效（自审时发现的缺陷）。
   * 注意：**不能**提前返回——未打开面板时只跳过渲染动作，由 render 自身判空。
   */
  refreshContextBar(): void {
    if (!this.webview) return;
    this.render();
  }
}

/**
 * 选择右键「添加到对话」要写入的 DSH 面板。
 *
 * 只考虑当前可见的面板（侧边栏视图或激活的编辑区标签页），并在多个可见面板中
 * 选最近使用的一个，避免在侧边栏对话时错误地新开编辑区页面或写入后台标签页。
 */
export function selectChatTarget(providers: readonly DshPanelProvider[]): DshPanelProvider | null {
  let target: DshPanelProvider | null = null;
  for (const provider of providers) {
    if (!provider.isSurfaceVisible()) continue;
    // 时间相同的情况下取数组靠后的面板（编辑区面板在侧边栏之后追加，便于新建后立即命中）
    if (target === null || provider.getLastActiveAt() >= target.getLastActiveAt()) target = provider;
  }
  return target;
}
