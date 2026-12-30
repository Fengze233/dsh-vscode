// src/panel/html.ts — 面板占位页模板（纯函数、无逻辑、不依赖 vscode）
import { t as translate, type MsgKey } from '../i18n';
import type { LocalFileRequest } from '../../bridge-client/lib/core.js';

/** 翻译函数签名（把 i18n.t 传入模板） */
export type T = (key: MsgKey, vars?: Record<string, string | number>) => string;

/** DSH turn 快照比较的一个 hunk（/api/changes.diff 的 lines 自带 ` ` / `+` / `-` 前缀） */
export interface BridgeDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

/** DSH 的 turn 快照比较（before/after 是「该侧是否存在」；粗粒度比较也带 hunks） */
export interface BridgeTextDiff {
  kind: 'text';
  before: boolean;
  after: boolean;
  coarse: boolean;
  hunks: BridgeDiffHunk[];
}

/** 预采集一轮改动时提交的一个文件（diff = Host 的 turn 快照比较） */
export interface BridgeSnapshotFile {
  index: number;
  path: string;
  display?: string;
  diff: BridgeTextDiff;
}

/** 一轮改动的精确坐标（扩展侧据此取持久化的全文快照） */
export interface BridgeSnapshotRef {
  sessionId: string;
  seq: number;
  index: number;
  turn?: number;
}

/** 面板内按钮发回扩展的消息类型（含桥接跳转与握手回执三类） */
export type PanelMessage =
  | { type: 'retry' }
  /** 手动连接外部 DSH 实例（issue #61：autoStart=false 时在占位页直接提供入口） */
  | { type: 'connectExternal' }
  | { type: 'authRequestPairing' }
  | { type: 'authCancelPairing' }
  | { type: 'reconnect' }
  | { type: 'openExternal' }
  | { type: 'restart' }
  | { type: 'stop' }
  | { type: 'copyUrl' }
  | { type: 'showLogs' }
  | { type: 'bridgeOpenExternal'; url: string }
  | { type: 'bridgeOpenFile'; version?: undefined; generation?: string; path: string; cwd?: string; missReason?: string }
  | ({ type: 'bridgeOpenFile'; version: 2; generation: string; requestId: string } & LocalFileRequest)
  | { type: 'bridgeOpenFileAck'; generation: string; requestId: string; ok: boolean; error?: string }
  /** 对话图片：桥接在 iframe 内读成 data URL 后上送，扩展写入缓存并用 VS Code 图片预览打开 */
  | { type: 'bridgeOpenImage'; dataUrl: string; name?: string; alt?: string }
  | { type: 'bridgeImageOpenFailed'; message: string }
  /** 「本轮改动」/ 修改类工具行：用 VS Code diff 打开（优先持久化全文快照 → DSH turn 快照 → git HEAD） */
  | {
      type: 'bridgeOpenDiff';
      path: string;
      cwd?: string;
      missReason?: string;
      diff?: BridgeTextDiff;
      snapshot?: BridgeSnapshotRef;
    }
  /** 一轮改动预采集：bridge 把本轮每个文本文件的 hunk 交给扩展，扩展读磁盘还原改前全文并持久化 */
  | {
      type: 'bridgeSnapshotTurn';
      sessionId: string;
      seq: number;
      turn?: number;
      cwd?: string;
      files: BridgeSnapshotFile[];
    }
  /** 桥接查询：这一轮哪些文件下标已有持久化全文快照（点击快路径判断用） */
  | { type: 'bridgeSnapshotStateQuery'; requestId: string; sessionId: string; seq: number }
  /** 桥接上报：当前显示的会话 id 变化（扩展持久化，Reload Window 后恢复用） */
  | { type: 'bridgeActiveSession'; sessionId: string }
  /** 一轮快照保存完成回执（扩展 → 页面）：indices 为该轮已存快照的文件下标 */
  | { type: 'bridgeSnapshotTurnAck'; sessionId: string; seq: number; indices: number[] }
  /** 快照下标查询回执（扩展 → 页面） */
  | { type: 'bridgeSnapshotStateAck'; requestId: string; sessionId: string; seq: number; indices: number[] }
  | { type: 'bridgeCopyText'; text: string; requestId: string }
  | { type: 'bridgeReadText'; requestId: string }
  | { type: 'bridgeReadTextAck'; requestId: string; ok: boolean; text?: string }
  | { type: 'bridgeAck'; ok: boolean; version?: string; generation?: string }
  | { type: 'bridgeReset'; generation: string }
  | { type: 'openSettings' }
  | { type: 'bridgeSaveImage'; requestId: string; name: string; dataB64: string; sessionCwd?: string }
  | { type: 'bridgeSaveImageAck'; requestId: string; ok: boolean; path?: string }
  | { type: 'bridgeDeleteImages'; requestId: string; paths: string[] }
  | { type: 'bridgeDeleteImagesAck'; requestId: string; ok: boolean }
  /** 右键「添加到对话」的页面回执：ok=false 表示桥接没找到输入框或写入失败 */
  | { type: 'bridgeInsertMentionsAck'; ok: boolean }
  /** v0.5.1：新标签页工作区绑定完成（ok=false 为降级/失败；扩展收到后不再重发绑定请求） */
  | { type: 'bridgeWorkspaceBootstrapAck'; ok: boolean; reason?: string }
  /** 需要登录引导页：用户粘贴外部启动的 DSH 启动网址后提交（扩展校验并兑换会话） */
  | { type: 'authSubmitLaunchUrl'; url: string }
  /** 麦克风提示被用户关掉：扩展侧持久化，之后不再渲染（真机反馈：不要每次弹） */
  | { type: 'dismissMicHint' }
  /** 外层 webview 或 DSH 页面获得焦点/被点击：用于更新最近使用的面板 */
  | { type: 'panelFocus' }
  /** 「本轮改动」清单缓存：页面把成功的 summary 响应交给扩展保存（重启后回放） */
  | { type: 'bridgeCacheSummaryPut'; key: string; payload: unknown }
  /** 「本轮改动」清单缓存：页面请求回放（扩展查到则回 ack，payload 缺省 = 无缓存） */
  | { type: 'bridgeCacheSummaryGet'; key: string; requestId: string }
  /** 「本轮改动」清单缓存回执（扩展 → 页面） */
  | { type: 'bridgeCacheSummaryAck'; requestId: string; payload?: unknown };

/** 渲染上下文 */
export interface PageCtx {
  /** 内联脚本的 CSP nonce */
  nonce: string;
  /** webview.cspSource（本地资源来源） */
  cspSource: string;
  /** 允许加载 iframe 的目标地址（DSH 服务地址） */
  frameHosts: string[];
}

/** CSP：最小权限——只放行目标 iframe 与带 nonce 的内联脚本 */
function csp(ctx: PageCtx): string {
  return [
    "default-src 'none'",
    `frame-src ${ctx.frameHosts.join(' ')}`,
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${ctx.nonce}'`,
    `img-src ${ctx.cspSource} data:`,
  ].join('; ');
}

/** 通用样式（使用 VS Code 主题变量，自动适配浅色/深色主题） */
const STYLE = `
body { margin: 0; padding: 0; height: 100vh; display: flex; align-items: center; justify-content: center; background: var(--vscode-sideBar-background); color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: 13px; }
body.frame-body { display: block; }
.center { text-align: center; max-width: 90%; }
p { margin: 8px 0 16px; opacity: 0.9; }
button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 14px; margin: 4px; cursor: pointer; border-radius: 2px; }
button:hover { background: var(--vscode-button-hoverBackground); }
.spinner { width: 28px; height: 28px; border: 3px solid var(--vscode-progressBar-background); border-top-color: transparent; border-radius: 50%; margin: 0 auto 12px; animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
iframe.frame { position: fixed; inset: 0; width: 100%; height: 100%; border: none; }
/* 面板缩放（issue #8，支持 0.5–1.5 两个方向）：用 transform: scale 缩放 iframe——
   浏览器会把指针坐标自动逆变换回 iframe 的逻辑坐标系，因此点击位置依然准确。
   关键点（均为真机几何实测得出）：
   1) 容器必须“绝对定位”铺满可用区域；不要给 iframe 加 flex:1（flex 会固定 width，
      与下面的百分比尺寸冲突，实测出现滚动条/内容不满）。
   2) iframe 的逻辑尺寸按 1/zoom 放大、再用 scale(zoom) 还原，于是**物理尺寸恒等于容器**
      —— 缩小与放大两个方向都能完美铺满（旧实现只在 ≤1 时成立，>1 会右/下落空）。
   变量名刻意用 --dshv- 前缀，避免与页面里 iframe 元素的 id 子串互相干扰。 */
.frame-zoom { position: absolute; inset: 0; }
/* 麦克风不可用提示（VS Code 的 webview iframe 权限策略不放行 microphone）：右下角浮层，可关闭 */
.mic-hint { position: fixed; left: 12px; bottom: 12px; z-index: 20; max-width: 340px; display: flex; align-items: center; gap: 8px;
  padding: 8px 10px; border-radius: 6px; font-size: 12px; line-height: 1.4;
  background: var(--vscode-editorWidget-background, #252526); color: var(--vscode-editorWidget-foreground, #ccc);
  border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.35)); box-shadow: 0 2px 8px rgba(0,0,0,.35); }
.mic-hint[hidden] { display: none; }
.mic-hint button { margin: 0; padding: 4px 8px; font-size: 12px; white-space: nowrap; }
.frame-zoom > iframe.frame {
  position: absolute; left: 0; top: 0; display: block; border: none;
  width: calc(100% / var(--dshv-zoom, 1));
  height: calc(100% / var(--dshv-zoom, 1));
  transform: scale(var(--dshv-zoom, 1));
  transform-origin: 0 0;
}
/* 键盘焦点环：DSH iframe 持有键盘焦点时，沿面板边缘画一圈主题色描边，提示此时快捷键落在 DSH。
   纯视觉浮层（pointer-events:none 不挡点击；z-index 低于麦克风提示的 20）。 */
.frame-ring { position: fixed; inset: 0; z-index: 10; pointer-events: none; opacity: 0; transition: opacity .12s ease-out;
  /* 跟随 VS Code 面板圆角（modern UI 的 --vscode-cornerRadius-large，默认 8px），否则焦点环四角是方的 */
  border-radius: var(--vscode-cornerRadius-large, 8px);
  box-shadow: inset 0 0 0 2px var(--vscode-focusBorder, #007fd4); }
.frame-ring.visible { opacity: 1; }
`;

/**
 * 麦克风可用性提示的内联脚本。
 *
 * 背景（真机实测）：VS Code 给 webview 创建的 iframe 只声明了 cross-origin-isolated / autoplay /
 * clipboard-* 这几项 allow，没有 microphone；webview 文档随之拿不到麦克风权限，
 * 我们内层 iframe 再写 allow="microphone" 也无法向上追溯到授权。表现就是 DSH 语音设置页
 * 恒提示「麦克风权限未开启」，且系统/VS Code 都不会弹授权询问。
 * 这里用 Permissions Policy API 自检：确实不可用时给一条提示，引导用户用「在浏览器中打开」。
 * 若将来 VS Code 放开该权限，这个检测会自动不再显示提示。
 */
const MIC_HINT_SCRIPT = `
(function () {
  var el = document.getElementById('dsh-mic-hint');
  if (!el) return;
  var policy = document.permissionsPolicy || document.featurePolicy;
  var allowed = true;
  try {
    if (policy && typeof policy.allowsFeature === 'function') allowed = policy.allowsFeature('microphone');
  } catch (e) { allowed = true; }
  if (allowed) return;
  el.hidden = false;
  // 关闭按钮：立即隐藏，并通知扩展记住「以后都别再显示」（跨窗口持久化）
  var close = el.querySelector('button[data-dismiss]');
  if (close) close.addEventListener('click', function () {
    el.hidden = true;
    vscode.postMessage({ type: 'dismissMicHint' });
  });
})();
`;

/** 按钮点击 → postMessage 的内联脚本（nonce 放行） */
const BUTTON_SCRIPT = `
const vscode = acquireVsCodeApi();
// 面板获得焦点时通知扩展：多面板（侧边栏/编辑区）并存时用于把「添加到对话」发到最近使用的一页
window.addEventListener('focus', () => vscode.postMessage({ type: 'panelFocus' }));
document.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  vscode.postMessage({ type: btn.dataset.action });
});
`;

/**
 * 桥接握手脚本（内联，nonce 放行，紧随 BUTTON_SCRIPT 之后、共用其声明的 vscode）。
 * 职责：
 *  - 上行：向 iframe 下发 { kind:'bridgeHello', token } 握手消息，接收其 bridgeAck 回执，
 *    并把 iframe 上行消息（openExternal / openFile / copyText）转发给扩展侧处理；
 *  - 下行：把扩展侧的剪贴板回执 { type:'bridgeCopyTextAck' } 转发回 iframe，
 *    供 DSH 页面内的 writeText Promise 收尾（VS Code 会拦截跨源 iframe 的原生剪贴板 API）。
 * 安全约束：上行仅接收「目标 iframe 内容窗口」且「来源 origin 属于本页面加载的 DSH 服务」
 * 的消息，防止其它站点伪造（详情见 isAllowedBridgeOrigin 注释——webview 的 service worker
 * 可能重写 iframe 真实 origin，故不能只用 src 推导的 origin 一刀切拒绝）。
 * @param token 握手防伪凭据（与桥接侧 isBridgeMessage 校验的一致）
 * @param allowedOrigin 允许的消息来源 origin（由 DSH 页面地址推导，如 http://127.0.0.1:3080）
 */
function bridgeHandshakeScript(
  token: string,
  allowedOrigin: string,
  imageFallback: boolean,
  workspaceRoot: string,
  bootstrapWorkspace: boolean,
  restoreSessionId = '',
): string {
  return `
// dsh-bridge-handshake：DSH 页面桥接握手与消息路由（上行转发 + 剪贴板回执下行转发）
const iframeEl = document.getElementById('dsh-frame');
if (iframeEl) {
  // 握手 token 与允许的 DSH 页面 origin
  const TOKEN = ${JSON.stringify(token)};
  const ALLOWED_ORIGIN = ${JSON.stringify(allowedOrigin)};
  const IMAGE_FALLBACK = ${JSON.stringify(imageFallback)}; // v0.3.0：非视觉模型图片降级开关
  // v0.5.1：VS Code 工作区绑定。路径进 JS 字符串前转义尖括号，避免路径提前闭合脚本标签；
  // BOOTSTRAP_WORKSPACE 只对「新开的编辑区标签页」为 true（恢复的标签页由扩展侧给 false）。
  const WORKSPACE_ROOT = ${JSON.stringify(workspaceRoot).replace(/</g, '\\u003c')};
  const BOOTSTRAP_WORKSPACE = ${bootstrapWorkspace ? 'true' : 'false'};
  // Reload Window 后恢复上次对话：扩展持久化的最近活跃会话 id（空串 = 不恢复 / 走原来的行为）。
  const RESTORE_SESSION_ID = ${JSON.stringify(restoreSessionId).replace(/</g, '\\u003c')};
  let workspaceBootstrapDone = false; // 绑定属于面板，不随 iframe 握手代次重置
  let bridgeAcked = false;
  let epoch = 0;
  let generation = TOKEN + ':' + epoch;
  let exactOpen = false;
  // 焦点环：DSH iframe 自己上报「是否持有键盘焦点」（iframeFocus），这里只切换浮层可见性（纯视觉）。
  // 外层文档无法读取跨源 iframe 内部焦点；iframe 的 window focus/blur 与 document.hasFocus() 才准确。
  const frameRingEl = document.querySelector('.frame-ring');
  function setFrameFocus(focused) {
    if (frameRingEl) frameRingEl.classList.toggle('visible', focused === true);
  }
  // iframe 重载后旧焦点状态作废，等待桥接重新上报（用 onload：不碰 hello 重试循环的 load 依赖约束）
  function resetHandshake() {
    setFrameFocus(false);
    generation = TOKEN + ':' + (++epoch);
    bridgeAcked = exactOpen = false;
    vscode.postMessage({ type: 'bridgeReset', generation });
    startHandshake();
  }
  iframeEl.onload = resetHandshake;
  // 发送目标判定：DSH 页面装在 vscode-webview 的 service worker 里，若它重写了 iframe 的
  // 真实 origin（remote 实测 e.origin 回流为 vscode-webview://<uuid>），用 iframe.src 推导的
  // origin 作 targetOrigin 会让 postMessage 直接抛错（61 次 hello 一条都发不出去，见 issue #13）。
  // 下行锁定 iframe 窗口；上行仍必须核实来源。token 只标识当前渲染代次。
  // 顺带兼容「host 从 127.0.0.1 换成 localhost」等 loopback 等价变体。
  function isAllowedBridgeOrigin(o) {
    if (typeof o !== 'string' || !o || o === 'null') return false;
    if (o === ALLOWED_ORIGIN) return true;
    // webview SW 重写后的载体 origin（remote 场景实测；source 已限定为本 iframe，可接受）
    if (o === window.location.origin && window.location.protocol === 'vscode-webview:') return true;
    // 127.0.0.1 / localhost 同端口互换（隧道/WSL 场景 host 替换后 src 与回流 origin 可能不同）
    try {
      const a = new URL(ALLOWED_ORIGIN);
      const b = new URL(o);
      const loopback = (h) => h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
      return b.origin === o && a.protocol === b.protocol && a.port === b.port
        && loopback(a.hostname) && loopback(b.hostname);
    } catch {
      return false;
    }
  }
  window.addEventListener('message', (e) => {
    const d = e.data;
    // —— 下行：扩展宿主回执（vscode.webview.postMessage 投递），转发给 iframe ——
    if (d && d.type === 'bridgeOpenFileAck') {
      if ((e.source === window || e.source === null) && exactOpen && d.generation === generation) {
        iframeEl.contentWindow.postMessage({ kind: 'openFileAck', generation,
          requestId: d.requestId, ok: d.ok, error: d.error }, '*');
      }
      return;
    }
    if (d && d.type === 'bridgeCopyTextAck' && typeof d.requestId === 'string' && typeof d.ok === 'boolean') {
      iframeEl.contentWindow.postMessage({ kind: 'copyTextAck', requestId: d.requestId, ok: d.ok }, '*');
      return;
    }
    // 剪贴板读取回执：转发给 iframe，供其 resolve 粘贴兜底的 readText Promise
    if (d && d.type === 'bridgeReadTextAck' && typeof d.requestId === 'string' && typeof d.ok === 'boolean') {
      iframeEl.contentWindow.postMessage({
        kind: 'readTextAck',
        requestId: d.requestId,
        ok: d.ok,
        text: typeof d.text === 'string' ? d.text : undefined,
      }, '*');
      return;
    }
    // 保存图片回执：转发给 iframe，resolve 其 saveImage Promise（ok + 落盘绝对路径）
    if (d && d.type === 'bridgeSaveImageAck' && typeof d.requestId === 'string' && typeof d.ok === 'boolean') {
      iframeEl.contentWindow.postMessage({
        kind: 'saveImageAck',
        requestId: d.requestId,
        ok: d.ok,
        ...(typeof d.path === 'string' ? { path: d.path } : {}),
      }, '*');
      return;
    }
    // 删除图片回执：转发给 iframe，resolve 其 deleteImages Promise
    if (d && d.type === 'bridgeDeleteImagesAck' && typeof d.requestId === 'string' && typeof d.ok === 'boolean') {
      iframeEl.contentWindow.postMessage({ kind: 'deleteImagesAck', requestId: d.requestId, ok: d.ok }, '*');
      return;
    }
    // 「本轮改动」清单缓存回执：转发给 iframe，resolve 等待中的 summary 回放请求
    if (d && d.type === 'bridgeCacheSummaryAck' && typeof d.requestId === 'string') {
      iframeEl.contentWindow.postMessage({
        kind: 'cacheSummaryAck',
        requestId: d.requestId,
        ...(d.payload === undefined ? {} : { payload: d.payload }),
      }, '*');
      return;
    }
    // 全文快照已保存 / 下标查询回执：转发给 iframe，桥接据此判断点击能否走快路径
    if (d && d.type === 'bridgeSnapshotTurnAck' && typeof d.sessionId === 'string'
      && typeof d.seq === 'number' && Array.isArray(d.indices)) {
      iframeEl.contentWindow.postMessage({
        kind: 'snapshotTurnAck', sessionId: d.sessionId, seq: d.seq, indices: d.indices,
      }, '*');
      return;
    }
    if (d && d.type === 'bridgeSnapshotStateAck' && typeof d.requestId === 'string'
      && typeof d.sessionId === 'string' && typeof d.seq === 'number' && Array.isArray(d.indices)) {
      iframeEl.contentWindow.postMessage({
        kind: 'snapshotStateAck', requestId: d.requestId, sessionId: d.sessionId, seq: d.seq, indices: d.indices,
      }, '*');
      return;
    }
    // 插入文件引用：转发给 iframe，由桥接把已格式化的 @引用 写进 DSH 输入框。
    // 同时转发旧字段 paths：页面里可能还跑着升级前的旧桥接（DSH 服务未重启），它只认 paths。
    if (d && d.type === 'bridgeInsertMentions' && Array.isArray(d.mentions)) {
      iframeEl.contentWindow.postMessage({
        kind: 'insertMentions',
        mentions: d.mentions,
        ...(Array.isArray(d.paths) ? { paths: d.paths } : {}),
      }, '*');
      return;
    }
    // —— 上行：iframe 发来的消息，source + origin 双重校验 ——
    if (e.source !== iframeEl.contentWindow || !isAllowedBridgeOrigin(e.origin)) return;
    if (d && d.kind === 'bridgeReady') {
      resetHandshake();
      return;
    }
    // 键盘焦点环：DSH iframe 上报自己是否持有焦点（纯视觉，不转发给扩展宿主）
    if (d && d.kind === 'iframeFocus' && typeof d.focused === 'boolean') {
      setFrameFocus(d.focused);
      return;
    }
    // 当前显示的会话变化：转发给扩展，扩展持久化后用于 Reload Window 时恢复对话
    if (d && d.kind === 'activeSession' && typeof d.sessionId === 'string' && d.sessionId !== '') {
      vscode.postMessage({ type: 'bridgeActiveSession', sessionId: d.sessionId });
      return;
    }
    // 旧版客户端回执不带代次，只能使用旧版消息。
    if (d && d.kind === 'bridgeAck') {
      if (d.generation !== undefined && d.generation !== generation) return;
      if (exactOpen && d.generation === undefined) return;
      bridgeAcked = d.ok === true;
      exactOpen = bridgeAcked && d.generation === generation;
      vscode.postMessage({
        type: 'bridgeAck', generation,
        ok: d.ok === true,
        ...(typeof d.version === 'string' ? { version: d.version } : {}),
      });
      return;
    }
    // 插入文件引用回执：交给扩展决定提示「已添加」还是「面板未就绪」
    if (d && d.kind === 'insertMentionsAck') {
      vscode.postMessage({ type: 'bridgeInsertMentionsAck', ok: d.ok === true });
      return;
    }
    // DSH 页面内获得焦点/点击：转发给扩展，更新最近使用的面板（多面板目标选择）
    if (d && d.kind === 'panelFocus') {
      vscode.postMessage({ type: 'panelFocus' });
      return;
    }
    // v0.5.1：工作区绑定完成回执（成功/降级都算完成）：扩展侧据此停止在重渲染时重发绑定请求，
    // 失败原因一并带回，供 DSH: 复制日志 直接排查
    if (d && d.kind === 'workspaceBootstrapAck') {
      if (!BOOTSTRAP_WORKSPACE || workspaceBootstrapDone || typeof d.ok !== 'boolean') return;
      workspaceBootstrapDone = true;
      vscode.postMessage({
        type: 'bridgeWorkspaceBootstrapAck',
        ok: d.ok === true,
        ...(typeof d.reason === 'string' ? { reason: d.reason } : {}),
      });
      return;
    }
    if (d && ['openFile', 'openDiff', 'openExternal', 'openImage', 'imageOpenFailed'].includes(d.kind)) {
      if (!bridgeAcked || ((exactOpen || d.generation !== undefined) && d.generation !== generation)) return;
    }
    // 对话图片：桥接把 blob/data URL 读成 data URL 上送 → 扩展在 VS Code 图片预览里打开
    if (d && d.kind === 'openImage' && typeof d.dataUrl === 'string') {
      vscode.postMessage({
        type: 'bridgeOpenImage',
        dataUrl: d.dataUrl,
        ...(typeof d.name === 'string' ? { name: d.name } : {}),
        ...(typeof d.alt === 'string' ? { alt: d.alt } : {}),
      });
      return;
    }
    if (d && d.kind === 'imageOpenFailed' && typeof d.message === 'string') {
      vscode.postMessage({ type: 'bridgeImageOpenFailed', message: d.message });
      return;
    }
    // 打开外链：转发给扩展 → vscode.env.openExternal
    if (d && d.kind === 'openExternal' && typeof d.url === 'string') { vscode.postMessage({ type: 'bridgeOpenExternal', url: d.url }); return; }
    // 打开文件：转发给扩展 → showTextDocument（携带可选 cwd）
    if (d && d.kind === 'openFile' && d.version !== undefined) {
      if (!exactOpen || d.version !== 2 || d.generation !== generation || typeof d.requestId !== 'string') return;
      const { path, kind, sessionId, cwd, line, endLine, column } = d.request || {};
      vscode.postMessage({ type: 'bridgeOpenFile', version: 2, generation, requestId: d.requestId,
        path, kind, sessionId, cwd, line, endLine, column });
      return;
    }
    if (d && d.kind === 'openFile' && typeof d.path === 'string') {
      vscode.postMessage({
        type: 'bridgeOpenFile', generation, path: d.path,
        cwd: typeof d.cwd === 'string' ? d.cwd : undefined,
        missReason: typeof d.missReason === 'string' ? d.missReason : undefined,
      });
      return;
    }
    // 打开改动：转发给扩展 → VS Code diff（优先持久化全文快照 → DSH turn 快照 → git HEAD）
    if (d && d.kind === 'openDiff' && typeof d.path === 'string') {
      vscode.postMessage({
        type: 'bridgeOpenDiff', path: d.path,
        cwd: typeof d.cwd === 'string' ? d.cwd : undefined,
        missReason: typeof d.missReason === 'string' ? d.missReason : undefined,
        ...(d.diff !== null && typeof d.diff === 'object' ? { diff: d.diff } : {}),
        ...(d.snapshot !== null && typeof d.snapshot === 'object' ? { snapshot: d.snapshot } : {}),
      });
      return;
    }
    // 一轮改动全文快照预采集：转发给扩展（扩展校验形状、读磁盘还原改前全文并持久化）
    if (d && d.kind === 'snapshotTurn' && typeof d.sessionId === 'string' && typeof d.seq === 'number' && Array.isArray(d.files)) {
      vscode.postMessage({
        type: 'bridgeSnapshotTurn',
        sessionId: d.sessionId,
        seq: d.seq,
        ...(typeof d.turn === 'number' ? { turn: d.turn } : {}),
        ...(typeof d.cwd === 'string' ? { cwd: d.cwd } : {}),
        files: d.files,
      });
      return;
    }
    // 快照下标查询：点击快路径判断用（扩展只读元数据回执，不读文件内容）
    if (d && d.kind === 'snapshotStateQuery' && typeof d.requestId === 'string'
      && typeof d.sessionId === 'string' && typeof d.seq === 'number') {
      vscode.postMessage({
        type: 'bridgeSnapshotStateQuery',
        requestId: d.requestId,
        sessionId: d.sessionId,
        seq: d.seq,
      });
      return;
    }
    // 「本轮改动」清单缓存：成功响应交给扩展保存；Host 重启后 404 时向扩展要回放
    if (d && d.kind === 'cacheSummaryPut' && typeof d.key === 'string'
      && d.payload !== null && typeof d.payload === 'object') {
      vscode.postMessage({ type: 'bridgeCacheSummaryPut', key: d.key, payload: d.payload });
      return;
    }
    if (d && d.kind === 'cacheSummaryGet' && typeof d.key === 'string' && typeof d.requestId === 'string') {
      vscode.postMessage({ type: 'bridgeCacheSummaryGet', key: d.key, requestId: d.requestId });
      return;
    }
    // 复制文本：转发给扩展 → vscode.env.clipboard.writeText（跨源 iframe 原生剪贴板 API 被 VS Code 拦截）
    if (d && d.kind === 'copyText' && typeof d.text === 'string' && typeof d.requestId === 'string') {
      vscode.postMessage({ type: 'bridgeCopyText', text: d.text, requestId: d.requestId });
      return;
    }
    // 保存图片：转发给扩展 → 扩展宿主落盘到会话 cwd（v0.3.0 图片降级）
    if (d && d.kind === 'saveImage' && typeof d.requestId === 'string' && typeof d.name === 'string' && typeof d.dataB64 === 'string') {
      vscode.postMessage({
        type: 'bridgeSaveImage',
        requestId: d.requestId,
        name: d.name,
        dataB64: d.dataB64,
        ...(typeof d.sessionCwd === 'string' ? { sessionCwd: d.sessionCwd } : {}),
      });
      return;
    }
    // 删除图片缓存：转发给扩展 → 扩展宿主删除文件（会话结束清理）
    if (d && d.kind === 'deleteImages' && typeof d.requestId === 'string' && Array.isArray(d.paths)) {
      vscode.postMessage({ type: 'bridgeDeleteImages', requestId: d.requestId, paths: d.paths });
      return;
    }
    // 读取剪贴板：转发给扩展 → vscode.env.clipboard.readText（Cmd+V 粘贴兜底）
    if (d && d.kind === 'readText' && typeof d.requestId === 'string') {
      vscode.postMessage({ type: 'bridgeReadText', requestId: d.requestId });
    }
  });
  // 下发握手消息（携带 token）。不挂在 iframe 的 load 事件上：webview 里 iframe（本机直连）
  // 毫秒级完成加载，脚本在 body 尾部才注册监听，事件早已错过——hello 循环永远不启动
  // （issue #13-4 实测）。改为脚本执行即启动：DSH 的 client 插件 factory 可能在页面
  // 加载后才 materialize（实测 1.5~3s），收到 bridgeAck 前每 250ms 重发一次，
  // 最长 15 秒（覆盖 remote/慢 boot 场景），收到回执立即停止。
  let helloAttempts = 0;
  const sendHello = () => {
    if (!bridgeAcked && iframeEl.contentWindow) {
      iframeEl.contentWindow.postMessage({
        kind: 'bridgeHello', token: TOKEN, imageFallback: IMAGE_FALLBACK,
        generation, exactOpenFile: 1,
        workspaceRoot: WORKSPACE_ROOT, bootstrapWorkspace: BOOTSTRAP_WORKSPACE && !workspaceBootstrapDone,
        restoreSessionId: RESTORE_SESSION_ID,
      }, '*');
    }
  };
  let timer;
  function startHandshake() {
    clearInterval(timer);
    helloAttempts = 0;
    sendHello();
    const helloRetry = setInterval(() => {
      helloAttempts += 1;
      if (bridgeAcked || helloAttempts > 60) { clearInterval(helloRetry); return; }
      sendHello();
    }, 250);
    timer = helloRetry;
  }
  startHandshake();
}`;
}

/** HTML 转义（防御性，消息来自 i18n 但转义不费事） */
function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * 页面外壳：公共骨架 + BUTTON_SCRIPT，可选追加额外内联脚本（如桥接握手脚本）。
 * @param extraScripts 追加在 BUTTON_SCRIPT 之后、</body> 之前的内联脚本（含 <script> 标签）
 */
function shell(ctx: PageCtx, title: string, bodyClass: string, body: string, extraScripts = ''): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp(ctx)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body class="${bodyClass}">${body}
<script nonce="${ctx.nonce}">${BUTTON_SCRIPT}</script>${extraScripts}
</body>
</html>`;
}

/** 加载中占位页（文案随服务状态变化，默认「正在启动」） */
export function loadingPage(t: T, ctx: PageCtx, messageKey: MsgKey = 'panel.loading'): string {
  const message = t(messageKey);
  return shell(ctx, message, '', `<div class="center"><div class="spinner"></div><p>${message}</p></div>`);
}

/** 占位页可选按钮：autoStart=false 时提供「连接外部实例」入口 */
export interface PageActionOpts {
  connectExternal?: boolean;
}

/** 需要时渲染「连接外部实例」按钮（复用 BUTTON_SCRIPT 的 data-action 转发） */
function connectExternalButton(t: T, opts?: PageActionOpts): string {
  return opts?.connectExternal === true
    ? `<button data-action="connectExternal">${t('panel.connectExternal')}</button>`
    : '';
}

/** 启动失败占位页：原因 + 重试 + 查看日志（可选连接外部实例） */
export function errorPage(t: T, ctx: PageCtx, message: string, opts?: PageActionOpts): string {
  return shell(
    ctx,
    t('panel.errorTitle'),
    '',
    `<div class="center"><p>${t('panel.errorTitle')}</p><p>${escapeHtml(message)}</p>
<button data-action="retry">${t('panel.retry')}</button>
<button data-action="showLogs">${t('panel.showLogs')}</button>${connectExternalButton(t, opts)}</div>`,
  );
}

/** 服务断开占位页：重连 + 查看日志（可选连接外部实例） */
export function disconnectedPage(t: T, ctx: PageCtx, opts?: PageActionOpts): string {
  return shell(
    ctx,
    t('panel.disconnectedTitle'),
    '',
    `<div class="center"><p>${t('panel.disconnectedTitle')}</p>
<button data-action="reconnect">${t('panel.reconnect')}</button>
<button data-action="showLogs">${t('panel.showLogs')}</button>${connectExternalButton(t, opts)}</div>`,
  );
}

/** 远程未启用占位页：远程窗口且 dsh.remote.enabled=false 时展示，引导用户开启并重载（v0.3.0） */
export function remoteDisabledPage(t: T, ctx: PageCtx): string {
  return shell(
    ctx,
    t('panel.remoteDisabled'),
    '',
    '<div class="center"><p>' + t('panel.remoteDisabled') + '</p>' +
    '<button data-action="openSettings">' + t('panel.openSettings') + '</button></div>',
  );
}

/**
 * 需要登录占位页：DSH ≥0.1.2 带浏览器鉴权，扩展没有其会话 cookie 时展示。
 * 覆盖「DSH 由扩展之外启动」的场景（扩展自启时会从子进程日志自动拿启动网址，
 * 用户不会看到本页）；粘贴启动日志里的 `dsh web: …` 网址（30 天一次）即可完成登录。
 * 输入框提交经 postMessage 交给扩展（扩展负责校验与兑换，不在页面内做任何逻辑）。
 */
export interface AuthPageOpts {
  /** 仅当探测到宿主暴露 `<dsh-device-pairing>` 能力时才渲染设备配对区块（避免 0.2.2 宿主出现 404 按钮） */
  pairingSupported?: boolean;
}

export function authRequiredPage(t: T, ctx: PageCtx, opts: AuthPageOpts = {}): string {
  const pairingEnabled = opts.pairingSupported === true;
  const pairingScript = pairingEnabled
    ? `
const pairBtn = document.getElementById('pair-request-btn');
const pairCancelBtn = document.getElementById('pair-cancel-btn');
const pairStatus = document.getElementById('pair-status');
const pairCodeEl = document.getElementById('pair-code');
if (pairBtn) {
  pairBtn.addEventListener('click', () => {
    pairBtn.disabled = true;
    if (pairStatus) pairStatus.textContent = ${JSON.stringify(t('panel.pairRequesting'))};
    if (pairCodeEl) pairCodeEl.style.display = 'none';
    vscode.postMessage({ type: 'authRequestPairing' });
  });
}
if (pairCancelBtn) {
  pairCancelBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'authCancelPairing' });
  });
}
window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'pairingUpdate') return;
  if (msg.state === 'pending') {
    if (pairBtn) pairBtn.style.display = 'none';
    if (pairCancelBtn) pairCancelBtn.style.display = 'inline-block';
    if (pairStatus) pairStatus.textContent = ${JSON.stringify(t('panel.pairCodeHint'))};
    if (pairCodeEl) {
      const c = String(msg.code || '');
      pairCodeEl.textContent = c.length === 8 ? c.slice(0, 4) + ' ' + c.slice(4) : c;
      pairCodeEl.style.display = 'block';
    }
  } else {
    if (pairBtn) { pairBtn.style.display = 'inline-block'; pairBtn.disabled = false; }
    if (pairCancelBtn) pairCancelBtn.style.display = 'none';
    if (pairCodeEl) pairCodeEl.style.display = 'none';
    if (pairStatus) pairStatus.textContent = msg.message || '';
  }
});
`
    : '';
  const inputScript = `
// 注意：不得再次声明 vscode 实例——公共段（BUTTON_SCRIPT）已声明过它，
// 顶层重复声明会抛 SyntaxError 使本脚本整体失效；这里直接复用外层 vscode。
const input = document.getElementById('auth-url-input');
const hint = document.getElementById('auth-hint');
const btn = document.getElementById('auth-submit');
function submit() {
  const url = (input && input.value || '').trim();
  if (url === '') return;
  btn.disabled = true;
  if (hint) hint.textContent = ${JSON.stringify(t('panel.authSubmitting'))};
  vscode.postMessage({ type: 'authSubmitLaunchUrl', url });
}
if (btn) btn.addEventListener('click', submit);
if (input) {
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  input.focus();
}${pairingScript}
`;
  const pairingSection = pairingEnabled
    ? `
<hr style="border:none;border-top:1px solid var(--vscode-widget-border, rgba(128,128,128,0.25));margin:16px 0">
<p style="font-weight:600;margin-bottom:4px">${t('panel.pairTitle')}</p>
<p id="pair-status" style="font-size:12px;opacity:0.85;margin-top:0">${t('panel.pairDesc')}</p>
<div id="pair-code" style="display:none;font-family:var(--vscode-editor-font-family, monospace);font-size:24px;font-weight:700;letter-spacing:0.15em;text-align:center;padding:10px;margin:8px 0;background:var(--vscode-editor-background);border:1px solid var(--vscode-widget-border, rgba(128,128,128,0.3));border-radius:4px"></div>
<div style="text-align:center">
<button id="pair-request-btn">${t('panel.pairBtn')}</button>
<button id="pair-cancel-btn" style="display:none">${t('panel.pairCancel')}</button>
</div>`
    : '';
  return shell(
    ctx,
    t('panel.authTitle'),
    '',
    `<div class="center" style="max-width:420px;text-align:left">
<p style="font-weight:600">${t('panel.authTitle')}</p>
<p>${t('panel.authExplain')}</p>
<ol style="margin:4px 0 12px;padding-left:20px;opacity:0.85">
<li>${t('panel.authStep1')}</li>
<li>${t('panel.authStep2')}</li>
</ol>
<input id="auth-url-input" type="text" spellcheck="false" style="width:100%;box-sizing:border-box;padding:6px 8px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border, transparent);border-radius:2px;font-family:var(--vscode-font-family)" placeholder="${escapeHtml(t('panel.authPlaceholder'))}">
<p id="auth-hint" style="font-size:12px;opacity:0.75">${t('panel.authHint')}</p>
<div style="text-align:center">
<button id="auth-submit">${t('panel.authSubmit')}</button>
<button data-action="showLogs">${t('panel.showLogs')}</button>
</div>${pairingSection}
</div>
<script nonce="${ctx.nonce}">${inputScript}</script>`,
  );
}

/** 手动停止后的占位页（可选连接外部实例） */
export function stoppedPage(t: T, ctx: PageCtx, opts?: PageActionOpts): string {
  return shell(
    ctx,
    t('status.stopped'),
    '',
    `<div class="center"><p>${t('status.stopped')}</p>
<button data-action="reconnect">${t('panel.reconnect')}</button>${connectExternalButton(t, opts)}</div>`,
  );
}

/**
 * 就绪页：全屏 iframe 加载真实 DSH 网页（无 sandbox，避免破坏页面自身功能）。
 * iframe 显式声明 allow="clipboard-write" 作为第一层修复；但 VS Code 对 webview 内跨源 iframe 的
 * 原生剪贴板 API 仍存在权限拦截（microsoft/vscode#182642），因此还需桥接脚本把 DSH 页面内的
 * writeText 转发给扩展宿主（vscode.env.clipboard）执行，才能真正写入系统剪贴板。
 * 桥接启用时注入握手脚本，让顶层 webview 与 DSH 页面 iframe 建立握手并转发跳转/剪贴板消息。
 * @param bridge 桥接配置（可选，向后兼容既有调用）：token 为握手凭据，enabled 为是否注入握手脚本
 * @param contextBar 上下文工具条状态（可选，不传则不渲染工具条，向后兼容）
 * @param zoomLevel 面板缩放（issue #8，可选，默认 1）；非 1 时用 CSS zoom 缩放 iframe，
 *   并按比例放大 iframe 尺寸，使缩放后仍正好铺满容器（不产生横向滚动条）
 */
export function readyPage(
  url: string,
  ctx: PageCtx,
  bridge?: {
    token: string;
    enabled: boolean;
    imageFallback?: boolean;
    /** VS Code 工作区根（v0.5.1；空串 = 没有打开工作区文件夹） */
    workspaceRoot?: string;
    /** 新开标签页时是否让 DSH 切到该工作区并打开空白会话（一次性，恢复的标签页为 false） */
    bootstrapWorkspace?: boolean;
    /** Reload Window 后要恢复的会话 id（空串/缺省 = 不恢复，走原来的行为） */
    restoreSessionId?: string;
  },
  zoomLevel = 1,
  micHint = true,
): string {
  // 桥接启用时注入握手脚本；未传入或 enabled=false 时保持向后兼容，不注入
  const extraScripts = bridge?.enabled
    ? `<script nonce="${ctx.nonce}">${bridgeHandshakeScript(
      bridge.token,
      new URL(url).origin,
      bridge.imageFallback === true,
      bridge.workspaceRoot ?? '',
      bridge.bootstrapWorkspace === true,
      bridge.restoreSessionId ?? '',
    )}</script>`
    : '';
  // 缩放：只对非 1 的档位写入内联变量（1 时保持历史 DOM，零行为变化）
  const zoomAttr =
    zoomLevel !== undefined && zoomLevel !== 1
      ? ` style="--dshv-zoom:${zoomLevel}"`
      : '';
  return shell(
    ctx,
    'DSH',
    'frame-body',
    // allow 里必须显式放行 microphone：跨源 iframe 默认被 Permissions Policy 拦掉 getUserMedia，
    // 表现就是 DSH 语音输入里那句「麦克风权限未开启」——放行后才会走到 VS Code/系统的权限询问。
    `<div class="frame-zoom"${zoomAttr}><iframe id="dsh-frame" class="frame" allow="clipboard-write; microphone" src="${url}"></iframe></div>` +
      // 焦点环浮层：DSH iframe 持有焦点时显示（桥接通过 iframeFocus 消息切换 .visible）
      `<div class="frame-ring" aria-hidden="true"></div>` +
      // 麦克风不可用提示（用户关掉一次后不再渲染；脚本按 Permissions Policy 决定是否显示）
      (micHint
        ? `<div id="dsh-mic-hint" class="mic-hint" hidden>` +
          `<span>${escapeHtml(translate('panel.micHint'))}</span>` +
          `<button data-action="openExternal">${escapeHtml(translate('panel.openExternal'))}</button>` +
          `<button data-dismiss="1" title="×">×</button></div>`
        : ''),
    (micHint ? `<script nonce="${ctx.nonce}">${MIC_HINT_SCRIPT}</script>` : '') + extraScripts,
  );
}
