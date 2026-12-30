// bridge-client/lib/core.d.ts — core.js 的类型声明（供 TS 侧 import 获得类型）
// 与 core.js 的运行时导出保持一致；纯逻辑无 DOM，可在 node 环境 import。

/** 外链协议白名单：仅 http/https/mailto 且非空返回 true */
export function isAllowedExternalUrl(url: string): boolean;

/**
 * <a> 点击分类（issue：点邮箱地址后整个面板空白）：
 * 'open' 转发系统打开 / 'block' 只阻止 iframe 导航 / 'ignore' 不干预。
 */
export function anchorClickAction(url: string): 'open' | 'block' | 'ignore';

/** 构造"打开外链"消息 */
export function buildOpenExternalMessage(url: string): { kind: 'openExternal'; url: string };

export interface LocalFileRequest {
  path: string;
  kind: 'file' | 'image';
  sessionId?: string;
  cwd?: string;
  line?: number;
  endLine?: number;
  column?: number;
}
export function validLocalPath(path: unknown): path is string;
export function validLocalRequest(request: unknown): request is LocalFileRequest;

/** 构造"打开文件"消息（cwd 为会话工作目录，可选；无 cwd 时可携带 missReason 诊断） */
export function buildOpenFileMessage(
  path: string,
  cwd: string | undefined,
  missReason?: string,
): { kind: 'openFile'; path: string; cwd?: string; missReason?: string };

/** 构造"用 VS Code diff 打开改动"消息（与 openFile 同形；可选 diff = DSH 的 turn 快照比较） */
export function buildOpenDiffMessage(
  path: string,
  cwd: string | undefined,
  missReason?: string,
  diff?: BridgeTextDiff,
  snapshot?: BridgeSnapshotRef,
): {
  kind: 'openDiff';
  path: string;
  cwd?: string;
  missReason?: string;
  diff?: BridgeTextDiff;
  snapshot?: BridgeSnapshotRef;
};

/** 一轮改动里某个文件的精确坐标（扩展侧据此取持久化的全文快照） */
export interface BridgeSnapshotRef {
  sessionId: string;
  seq: number;
  index: number;
  turn?: number;
}

/** DSH `/api/changes.diff` 的文本比较（before/after 为「该侧是否存在」） */
export interface BridgeDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}
export interface BridgeTextDiff {
  kind: 'text';
  path?: string;
  display?: string;
  before: boolean;
  after: boolean;
  coarse: boolean;
  hunks: BridgeDiffHunk[];
}

/** 路径统一成 `/` 分隔；相对路径按 cwd 拼绝对（返回空串表示无意义输入） */
export function resolveWorkspacePath(path: string, cwd: string | undefined): string;

/** 两个工作区路径是否同一个（Windows 盘符路径大小写不敏感） */
export function sameWorkspacePath(a: string, b: string): boolean;

/** 校验 DSH 的文本比较形状 */
export function isTextChangesDiff(value: unknown): value is BridgeTextDiff;

/** 诊断未取到会话 cwd 的原因（no-ctx / no-sessions-api / no-session-id / session-not-in-list / session-has-no-cwd / probe-failed） */
export function cwdMissReason(ctx: unknown, sessionId: unknown): string;

/**
 * 从 DSH 客户端根上下文取当前会话的工作目录（issue #32）；
 * 任何一层缺失或值非法都返回 undefined（调用方退回不带 cwd 的旧行为）。
 */
export function resolveSessionCwd(ctx: unknown, sessionId: unknown): string | undefined;

/** 当前「正在显示」的会话 id（uiWorkspace.selection 快照）；取不到退回 fallback */
export function resolveCurrentSessionId(ctx: unknown, fallback?: string): string | undefined;

/**
 * 从 bridgeHello 取 VS Code 工作区绑定请求（v0.5.1）：
 * 只有 bootstrapWorkspace === true 且 workspaceRoot 为非空字符串时返回路径，否则 null。
 */
export function workspaceBootstrapRoot(data: unknown): string | null;

/**
 * workspaces/sessions 两个客户端列表是否都已 ready（v0.5.1）；
 * undefined 表示服务或列表不存在（老版本 DSH），视为就绪。
 */
export function workspaceListsReady(workspacePhase: unknown, sessionPhase: unknown): boolean;

/** 构造「工作区绑定完成」回执（v0.5.1；ok=false 表示降级/失败，不应重试） */
export function buildWorkspaceBootstrapAck(ok: unknown, reason?: unknown): { kind: 'workspaceBootstrapAck'; ok: boolean; reason?: string };

/**
 * DSH 页面里「文件入口」按钮的稳定选择器（issue #22）：
 * 覆盖 markdown 文件名（CSS Module 哈希类名）/ produced 芯片 / present 卡片 /
 * 工具行文件链接（fileLink、fileTargetLink），并排除 aria-haspopup 的宿主菜单按钮。
 */
export const FILE_ENTRY_SELECTOR: string;

/** 从被点击的文件入口按钮解析要转发的路径（title 优先；aria-label 仅作兜底）；无法判断返回 null */
export function resolveFileEntryPath(btn: unknown): string | null;

/** 修改文件的工具名（write / edit / apply_patch）：工具行文件链接应打开 VS Code diff */
export const FILE_MUTATION_TOOLS: readonly string[];

/** 工具名是否属于「修改文件」类（点击打开 diff 而不是打开文件） */
export function isFileMutationTool(name: unknown): boolean;

/**
 * 从「本轮改动」卡片（ChangedFiles）的按钮解析文件路径：
 * 读 aria-describedby 指向的隐藏 span 文本；取不到返回 null（多文件卡头保持 DSH 行为）。
 */
export function resolveChangedFilePath(
  btn: unknown,
  getById: (id: string) => { textContent?: string } | null | undefined,
): string | null;

/** 构造"工作区同步回执"消息（bridgeAck，path 可选；version 为桥接包版本） */
export function buildSyncWorkspaceAck(ok: boolean, path?: string, version?: string): { kind: 'bridgeAck'; ok: boolean; path?: string; version?: string };

/** 构造"复制文本"消息（iframe 页面 → 父页面 → 扩展 → 系统剪贴板） */
export function buildCopyTextMessage(text: string, requestId: string): { kind: 'copyText'; text: string; requestId: string };

/** 构造"复制文本回执"消息（父页面 → iframe 页面） */
export function buildCopyTextAck(requestId: string, ok: boolean): { kind: 'copyTextAck'; requestId: string; ok: boolean };

/** 校验来自父页面的消息 token（握手防伪） */
export function isBridgeMessage(data: unknown, token: string): boolean;

/** 握手 token 字段名（父页面发来的消息里携带） */
export const HANDSHAKE_TOKEN_KEY: string;

/** 键盘事件关键字段（getShortcutCommand 的输入，兼容真实 KeyboardEvent 与测试桩） */
interface ShortcutEventLike {
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
}

/** 编辑命令枚举（getShortcutCommand 的返回） */
type EditCommand = 'copy' | 'paste' | 'cut' | 'selectAll' | 'undo' | 'redo';

/**
 * 从键盘事件判定"标准编辑快捷键"命令（VS Code 吞掉 iframe 内 Cmd+C/V/A 的修复）。
 * 命中返回对应编辑命令；未命中返回 null（调用方应放行原事件）。
 */
export function getShortcutCommand(e: ShortcutEventLike | null | undefined): EditCommand | null;

/** 判定元素是否为可编辑元素（textarea / 可输入 input / contenteditable） */
export function isEditableElement(el: unknown): boolean;

/** 计算在 [start, end) 选区插入 text 后的新值（越界/负值归一） */
export function computeInsertedValue(
  value: string | null | undefined,
  start: number,
  end: number,
  text: string,
): string;

/** 构造"读取剪贴板"消息（iframe 页面 → 父页面 → 扩展 → 系统剪贴板读取，粘贴兜底用） */
export function buildReadTextMessage(requestId: string): { kind: 'readText'; requestId: string };

/** 构造"读取剪贴板回执"消息（父页面 → iframe 页面）；成功带 text，失败省略 text */
export function buildReadTextAck(
  requestId: string,
  ok: boolean,
  text?: string,
): { kind: 'readTextAck'; requestId: string; ok: boolean; text?: string };
// —— v0.3.0 图片缓存降级消息（与 core.js 运行时导出保持一致） ——

/** 图片缓存文件扩展名白名单 */
export const IMAGE_CACHE_EXTENSIONS: readonly string[];

/**
 * 生成图片缓存文件名（不含目录）：dsh-imgcache-<ts>-<i><ext>。
 * 扩展名不在白名单返回 null。
 */
export function imageCacheFilename(timestamp: string | number, index: number, ext: string): string | null;

/** 构造「保存图片」上行消息 */
export function buildSaveImageRequest(
  requestId: string,
  name: string,
  dataB64: string,
  sessionCwd: string | undefined,
): { kind: 'saveImage'; requestId: string; name: string; dataB64: string; sessionCwd?: string };

/** 解析「保存图片」回执；requestId 不匹配或形状不合法返回 null */
export function parseSaveImageAck(
  data: unknown,
  expectedRequestId: string,
): { ok: boolean; path?: string } | null;

/** 构造「删除图片缓存」上行消息 */
export function buildDeleteImagesRequest(
  requestId: string,
  paths: string[],
): { kind: 'deleteImages'; requestId: string; paths: string[] };

/** 解析「删除图片缓存」回执；requestId 不匹配或形状不合法返回 null */
export function parseDeleteImagesAck(data: unknown, expectedRequestId: string): { ok: boolean } | null;

// —— v0.3.0 图片自由上传降级（与 core.js 运行时导出保持一致） ——

/** 判定一次 RPC 响应是否为「模型不支持图像输入」而被拒 */
export function detectModelReject(data: unknown): boolean;

/** 内容块数组是否含图片块 */
export function isPromptWithImages(content: unknown): boolean;

/** 提取内容块中的全部图片块（保持消息顺序=上传/发送顺序） */
export function imageBlocksOf(content: unknown): unknown[];

/** 把本条消息的图片块按顺序映射到已捕获缓存条目，返回有序子集（只引用本条消息的图片） */
export function matchCapturedImages(
  content: unknown,
  entries: { key?: string; name?: string; b64?: string; mime?: string }[],
): { key?: string; name?: string; b64?: string; mime?: string }[];

/** 提取内容块中的全部文本（按顺序拼接） */
export function extractPromptText(content: unknown): string;

/** 中文数字 1..10（超出用阿拉伯数字兜底） */
export function zhOrdinal(n: number): string;

/** 构造图片地址行：图片一/图片二…：<绝对路径>（n 为 1 起序号；缺省时为 '图片：<路径>' 简写） */
export function buildImagePointerLine(path: string, n?: number): string;

/** 构造纯文本内容块数组（原文本 + 图片指针行） */
export function buildTextOnlyContent(content: unknown, pointerLines?: string[]): { type: 'text'; text: string }[];


/** 文件指纹（去重键）；关键字段缺失返回 null */
export function imageCacheKey(fileLike: unknown): string | null;

/** 解包 RPC 请求体 → 业务 payload（兼容 {rpcId,payload} 与直传两种形态） */
export function unwrapRpcPayload(body: unknown): unknown;

/**
 * 端点方法名归一化：斜杠端点（DSH ≥0.1.2 的 session/prompt）与点分端点（≤0.1.1 的
 * session.prompt）统一为点分，便于两代共用同一套判断。非字符串返回空串。
 */
export function normalizeRpcMethod(method: unknown): string;

/**
 * 解包 RPC 请求体 → 业务请求对象（含 content/sessionId/mode 等）。
 * ≤0.1.1：payload 直挂业务字段；≥0.1.2：payload.args.<参数名>（prompt 为 request、
 * list 为 _request）。找不到业务对象时原样返回 payload/body。
 */
export function unwrapRpcRequest(body: unknown): unknown;

/** 以纯文本内容重构 RPC 请求（保留 type/method 与业务字段，仅换新 rpcId 与 content） */
export function buildTextResendRequest(
  originalBody: unknown,
  content: { type: 'text'; text: string }[],
): {
  type?: string;
  rpcId: string;
  method?: string;
  payload: Record<string, unknown>;
};

/** 从 fetch 的 input 提取 URL 字符串（string/URL(href)/Request(url)）；取不到返回 '' */
export function resolveFetchUrl(input: unknown): string;

/** 把 RPC 响应打包为携带指定 rpcId 的新 Response（降级重发响应交回 DSH 时统一请求-响应身份）；非 JSON/无 rpcId 时原样返回 */
export function rewriteRpcId(response: unknown, rpcId: string): Promise<Response>;
