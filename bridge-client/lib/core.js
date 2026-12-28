// bridge-client/lib/core.js — 桥接纯逻辑（无 DOM、无 window，可在 node 环境单测）
// 说明：本文件是唯一实现与单测目标；生产环境在构建时（scripts/build.mjs）把它
// 内联进 client.js 工厂，保证"生产运行的逻辑 = 单测验证的逻辑"同一份源码。

// 外链协议白名单：http/https 交给系统浏览器，mailto 交给系统邮件客户端；
// 其余协议（javascript:/file:/tel:/自定义 scheme）一律不放行，杜绝危险协议。
const OPENABLE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

// 外链协议白名单：只允许 http/https/mailto，杜绝 javascript:/file: 等危险协议
export function isAllowedExternalUrl(url) {
  // 非字符串或空串一律拒绝
  if (typeof url !== 'string' || url.trim() === '') return false;
  try {
    // 用 URL 解析取协议；无效 URL 会抛错，落入 catch 返回 false
    const protocol = new URL(url).protocol;
    return OPENABLE_PROTOCOLS.has(protocol);
  } catch {
    return false;
  }
}

/**
 * 判定一次 <a> 点击该怎么处理（issue：点击会话里的邮箱地址后整个面板空白）。
 *
 * 背景：DSH 前端只给 http(s) 链接挂 target="_blank" 与 onClick 处理器；mailto: 等
 * 其它协议就是普通 <a href>，点击会走「iframe 自身导航」。VS Code webview 无法处理
 * 外部协议，导航失败后 iframe 停在错误页 = 面板整片空白，只能重启恢复。
 *
 * - 'open'  ：协议在白名单内 → 阻止默认导航，转发给扩展 vscode.env.openExternal
 * - 'block' ：带显式协议但不在白名单（mailto 之外的 tel:/file:/自定义 scheme 等）→
 *             只阻止默认导航，绝不让 iframe 自己导航（宁可无反应，也不能变空白）
 * - 'ignore'：空/非法 URL，不干预（页面内相对链接、锚点解析后是 http(s)，会走 'open'）
 *
 * @param url 已解析的 anchor.href
 */
export function anchorClickAction(url) {
  if (typeof url !== 'string' || url.trim() === '') return 'ignore';
  let protocol;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return 'ignore';
  }
  return OPENABLE_PROTOCOLS.has(protocol) ? 'open' : 'block';
}

// 构造"打开外链"消息（父页面 → 扩展 → 系统浏览器）
export function buildOpenExternalMessage(url) {
  return { kind: 'openExternal', url };
}

// 构造"打开文件"消息（cwd 为会话工作目录，可选；无 cwd 时改为携带诊断字段）
export function buildOpenFileMessage(path, cwd, missReason) {
  if (cwd !== undefined) return { kind: 'openFile', path, cwd };
  return missReason === undefined ? { kind: 'openFile', path } : { kind: 'openFile', path, missReason };
}

// 构造"用 VS Code diff 打开改动"消息（cwd 为会话工作目录，可选）。
// 与 openFile 同形；可选 diff 为 DSH 的 turn 快照比较（{before, after, hunks, coarse}），
// 扩展侧有它时按快照生成两侧文本，没有时退回「git HEAD vs 磁盘」。
export function buildOpenDiffMessage(path, cwd, missReason, diff, snapshot) {
  const msg = cwd !== undefined
    ? { kind: 'openDiff', path, cwd }
    : missReason === undefined ? { kind: 'openDiff', path } : { kind: 'openDiff', path, missReason };
  if (diff !== undefined && diff !== null) msg.diff = diff;
  // 精确的轮次坐标（sessionId/seq/index/turn）：扩展侧据它查找持久化的全文快照，
  // 即使 DSH 已重启、磁盘已还原也能打开「当时」的 diff。
  if (snapshot !== undefined && snapshot !== null && typeof snapshot === "object") {
    const ref = {};
    if (typeof snapshot.sessionId === "string" && snapshot.sessionId !== "") ref.sessionId = snapshot.sessionId;
    if (Number.isInteger(snapshot.seq)) ref.seq = snapshot.seq;
    if (Number.isInteger(snapshot.index)) ref.index = snapshot.index;
    if (Number.isInteger(snapshot.turn)) ref.turn = snapshot.turn;
    if (typeof ref.sessionId === "string" && ref.seq !== undefined && ref.index !== undefined) msg.snapshot = ref;
  }
  return msg;
}

// —— turn 快照比较：路径归一与形状校验（纯函数，供桥接与单测共用） ——

/** 把工作区里的路径统一成 `/` 分隔；相对路径按 cwd 拼成绝对路径（不动大小写） */
export function resolveWorkspacePath(path, cwd) {
  if (typeof path !== 'string' || path === '') return '';
  const normalized = path.replace(/\\/g, '/');
  if (/^([A-Za-z]:|\/|\/\/)/.test(normalized)) return normalized;
  const base = typeof cwd === 'string' && cwd !== '' ? cwd.replace(/\\/g, '/').replace(/\/+$/, '') : '';
  if (base === '') return normalized;
  return base + '/' + normalized.replace(/^\.\//, '');
}

/** 两个工作区路径是否同一个：统一分隔符；Windows 盘符路径大小写不敏感 */
export function sameWorkspacePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false;
  const na = a.replace(/\\/g, '/').replace(/\/+$/, '');
  const nb = b.replace(/\\/g, '/').replace(/\/+$/, '');
  if (na === nb) return true;
  return /^[A-Za-z]:/.test(na) && /^[A-Za-z]:/.test(nb) && na.toLowerCase() === nb.toLowerCase();
}

/** DSH `/api/changes.diff` 的文本比较形状校验（before/after 是「该侧是否存在」） */
export function isTextChangesDiff(value) {
  if (value === null || typeof value !== 'object') return false;
  if (value.kind !== 'text') return false;
  if (typeof value.before !== 'boolean' || typeof value.after !== 'boolean') return false;
  if (!Array.isArray(value.hunks)) return false;
  return value.hunks.every((hunk) => hunk !== null && typeof hunk === 'object'
    && Number.isInteger(hunk.oldStart) && Number.isInteger(hunk.oldLines)
    && Number.isInteger(hunk.newStart) && Number.isInteger(hunk.newLines)
    && Array.isArray(hunk.lines)
    && hunk.lines.every((line) => typeof line === 'string' && /^[ +-]/.test(line)));
}

/**
 * 诊断「为什么没拿到会话 cwd」：把几种情形区分开，让扩展侧的提示能直接指出原因，
 * 用户一次反馈即可定位（否则只能看到笼统的「无法解析路径」）。
 * 只用于诊断文案，不参与任何路径解析；任何异常都归为 'probe-failed'。
 */
export function cwdMissReason(ctx, sessionId) {
  try {
    if (!ctx) return 'no-ctx';
    const sessions = sessionsService(ctx);
    const list = sessions && sessions.list;
    if (!list || typeof list.getSnapshot !== 'function') return 'no-sessions-api';
    if (typeof sessionId !== 'string' || sessionId === '') return 'no-session-id';
    const byId = list.getSnapshot().byId;
    const row = byId ? byId[sessionId] : undefined;
    if (!row) return 'session-not-in-list';
    if (typeof row.cwd !== 'string' || row.cwd === '') return 'session-has-no-cwd';
    return 'unexpected';
  } catch (err) {
    return 'probe-failed';
  }
}

/** 取会话控制器服务：优先 ctx.sessions（cordis 属性访问），老/新版本都兼容 ctx.get('sessions') */
function sessionsService(ctx) {
  if (!ctx) return undefined;
  try {
    if (ctx.sessions) return ctx.sessions;
  } catch {
    /* cordis 未注入的服务属性访问可能抛错：继续尝试 ctx.get */
  }
  try {
    return typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
  } catch {
    return undefined;
  }
}

/** 从工作区列表里找该会话所属工作区目录（sessions 行没有 cwd 时的兜底） */
function workspacePathForSession(ctx, sessionId) {
  try {
    let workspaces;
    try {
      workspaces = typeof ctx.get === 'function' ? ctx.get('workspaces') : undefined;
    } catch {
      workspaces = undefined;
    }
    if (!workspaces) {
      try {
        workspaces = ctx.workspaces;
      } catch {
        workspaces = undefined;
      }
    }
    const snap = workspaces && workspaces.list && typeof workspaces.list.getSnapshot === 'function'
      ? workspaces.list.getSnapshot()
      : undefined;
    const items = snap && Array.isArray(snap.items) ? snap.items : [];
    for (const item of items) {
      if (!item || typeof item.path !== 'string' || item.path === '') continue;
      if (Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId)) return item.path;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 当前「正在显示」的会话 id（DSH 的 uiWorkspace.selection 快照）。
 *
 * DSH 客户端在打开/切换会话时由 UiWorkspaceService.replaceMain() 写入
 * `selection.set({ sessionId, subagentAddress? })`（持久化名 `dsh.sessions.current`）；
 * 而桥接的 lastSeenSessionId 只在收到 prompt / summary 请求时更新——直接点侧栏切到
 * 一个历史会话时它可能是空的或上一个会话的。点击文件时必须用当前显示的会话取 cwd，
 * 否则扩展会退回 VS Code 工作区根目录（issue：跨文件夹会话路径前缀错误）。
 *
 * 防御式取值：任何一层缺失/抛错都退回 fallback（旧行为）。
 */
export function resolveCurrentSessionId(ctx, fallback) {
  const fb = typeof fallback === 'string' && fallback !== '' ? fallback : undefined;
  if (!ctx) return fb;
  let service;
  try {
    service = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined;
  } catch {
    service = undefined;
  }
  if (!service) {
    try {
      service = ctx.uiWorkspace;
    } catch {
      service = undefined;
    }
  }
  let snap;
  try {
    const selection = service && typeof service === 'object' ? service.selection : undefined;
    snap = selection && typeof selection.getSnapshot === 'function' ? selection.getSnapshot() : undefined;
  } catch {
    snap = undefined;
  }
  const id = snap && typeof snap.sessionId === 'string' && snap.sessionId !== '' ? snap.sessionId : undefined;
  return id !== undefined ? id : fb;
}

/**
 * 从 DSH 客户端根上下文里安全取「当前会话的工作目录」（issue #32）。
 *
 * 取法依据 DSH 官方前端自身实现（dsh-client-ui-chat：`ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd`）。
 * 防御式实现：DSH 页面内部结构可能随版本变化，任何一层缺失都返回 undefined，
 * 由调用方退回「不带 cwd」的旧行为——绝不能让取不到 cwd 变成点击无反应。
 */
export function resolveSessionCwd(ctx, sessionId) {
  if (!ctx || typeof sessionId !== 'string' || sessionId === '') return undefined;
  let byId;
  try {
    const sessions = sessionsService(ctx);
    byId = sessions && sessions.list && typeof sessions.list.getSnapshot === 'function'
      ? sessions.list.getSnapshot().byId
      : undefined;
  } catch {
    byId = undefined;
  }
  const row = byId && byId[sessionId] ? byId[sessionId] : undefined;
  const cwd = row ? row.cwd : undefined;
  if (typeof cwd === 'string' && cwd !== '') return cwd;
  // sessions 列表的 cwd 缺失/读取失败时，退回该会话所属工作区的目录
  return workspacePathForSession(ctx, sessionId);
}

/**
 * 从 bridgeHello 里取 VS Code 工作区绑定请求（v0.5.1）。
 *
 * 只有扩展显式下发 `bootstrapWorkspace === true` 且 `workspaceRoot` 为非空字符串时才返回路径；
 * 其余情况（旧扩展、没有打开工作区文件夹、恢复的标签页）都返回 null。
 * hello 会每 250ms 重发，客户端的「只认第一次」由调用方维护，这里只负责稳定的解析规则。
 *
 * @param data 父页面下发的 bridgeHello 消息
 * @returns VS Code 工作区根的绝对路径，或 null
 */
export function workspaceBootstrapRoot(data) {
  if (!data || data.bootstrapWorkspace !== true) return null;
  if (typeof data.workspaceRoot !== 'string' || data.workspaceRoot === '') return null;
  return data.workspaceRoot;
}

/**
 * 两个客户端列表是否都已到达 ready（v0.5.1）。
 *
 * 绑定工作区前等它就绪：DSH 的 connectBlank 只有在 sessions 列表里能找到该 workspace 的
 * 空白会话时才会复用它；列表没就绪时每次开标签页都会新建一个会话。
 * undefined 表示服务/列表不存在（老版本 DSH）：视为就绪，避免无限等待。
 *
 * @param workspacePhase workspaces.list 的 phase（'pending' | 'ready' | undefined）
 * @param sessionPhase sessions.list 的 phase（'pending' | 'ready' | undefined）
 * @returns 是否可安全执行工作区绑定
 */
export function workspaceListsReady(workspacePhase, sessionPhase) {
  const ready = (phase) => phase === undefined || phase === 'ready';
  return ready(workspacePhase) && ready(sessionPhase);
}

/**
 * 构造「工作区绑定完成」回执（v0.5.1，iframe → 父页面 → 扩展）。
 *
 * 扩展收到任何结果的回执都会停止在新标签页重渲染时重发绑定请求；
 * ok=false 表示老版本 DSH 缺服务/路径非法/注册失败，扩展不该反复重试。
 *
 * @param ok 绑定是否成功
 * @param reason 失败原因（可选，会写入扩展日志）
 * @returns 上行消息
 */
export function buildWorkspaceBootstrapAck(ok, reason) {
  const ack = { kind: 'workspaceBootstrapAck', ok: ok === true };
  // 失败原因随回执带回扩展日志：用户拿 DSH: 复制日志 就能看到，不用开 webview DevTools
  if (typeof reason === 'string' && reason !== '') ack.reason = reason;
  return ack;
}

/**
 * DSH 页面里「文件入口」按钮的稳定选择器（issue #22）。
 *
 * 背景与实证（DSH 0.1.5-rc.2 产物）：
 * - 文件名内联渲染成 `button`，其 class 是 CSS Module 哈希名（实测 `fileMention_kcgor_304`），
 *   因此原先的 `classList.contains('fileMention')` 恒为 false，转发完全失效；
 * - 「本轮文件改动」芯片：`[data-produced-files-row] button[title]`（title 为相对路径）；
 * - present 交付卡片：`[data-presented-file] button[title]`（title 为工作区绝对路径）；
 * - 同卡片上的「更多」菜单按钮带 `aria-haspopup="menu"`，必须排除，避免劫持宿主的原生打开菜单。
 */
export const FILE_ENTRY_SELECTOR = [
  'button[class*="fileMention"]',
  '[data-produced-files-row] button[title]',
  '[data-presented-file] button[title]',
  // 工具行（chat 处理过程 / trajectory）里的文件链接：ToolRow 渲染成
  // `<button class="fileLink_…">`（单文件摘要）或 `<button class="fileTargetLink_…">`
  // （补丁行里的多文件），文案即相对 cwd 的显示路径；不加这条时点击落到 DSH 自己的预览。
  '[data-tool] button[class*="fileLink"]',
  '[data-tool] button[class*="fileTargetLink"]',
].join(', ');

/** 需要排除的文件入口候选：宿主原生菜单触发器（如 present 卡片的「更多」按钮） */
const FILE_ENTRY_EXCLUDE_SELECTOR = '[aria-haspopup]';

/**
 * 会修改文件的工具行（DSH 的 file-mutation toolview 注册的就是这三个）。
 * 点这些工具行里的文件链接应打开 VS Code diff（基线 git HEAD），而不是只打开文件；
 * read / search 等只读工具保持「打开文件」。
 */
export const FILE_MUTATION_TOOLS = ['write', 'edit', 'apply_patch'];

/**
 * 工具名是否属于「修改文件」类（纯字符串判断，便于单测）。
 * @param name ToolRow 的 `data-tool` 属性（wire 工具名）
 */
export function isFileMutationTool(name) {
  return typeof name === 'string' && FILE_MUTATION_TOOLS.indexOf(name) >= 0;
}

/**
 * 从按钮的标签文案里抽取被引号包裹的路径。
 * 实测 DSH 的 aria-label 形如「打开 docs/progress.md」「在侧边栏预览 `a/b.md`」——
 * 路径一定带反引号或引号包裹，按「引号内的内容」提取即可，无需依赖本地化前缀。
 */
function pathInLabel(label) {
  if (typeof label !== 'string') return null;
  const m = label.match(/[`"'\u2018\u2019\u201c\u201d]([^`"'\u2018\u2019\u201c\u201d]+)[`"'\u2018\u2019\u201c\u201d]/);
  return m === null ? '' : m[1];
}

/**
 * 从被点击的「文件入口」按钮解析出要转发的路径（纯函数，便于单测）。
 *
 * 取值优先级（issue #22 实测的属性语义）：
 *   1. `title` 才是路径（produced 芯片是相对路径，present 卡片是工作区绝对路径）；
 *   2. `aria-label` 是本地化动作文案（「打开 …」「预览 …」「queued a.ts」），
 *      仅当 title 为空时才作兜底，且必须先抽出引号包裹的路径片段；
 *      抽不出带引号的路径时——若整串文案看起来仍像路径（无空格、无换行）才采用，
 *      否则判为不可用（宁可漏转，也不把「打开 docs/a.md」整串当路径下发）。
 *
 * @param btn 形如按钮的元素（只要求 getAttribute / matches / closest）
 * @returns 路径字符串；无法判断时返回 null
 */
export function resolveFileEntryPath(btn) {
  if (btn === null || btn === undefined || typeof btn.getAttribute !== 'function') return null;
  // 宿主原生菜单触发器（aria-haspopup）不是"打开文件"，交给宿主处理
  if (typeof btn.matches === 'function' && btn.matches(FILE_ENTRY_EXCLUDE_SELECTOR)) return null;

  const title = (btn.getAttribute('title') ?? '').trim();
  if (title !== '') return title;

  const label = (btn.getAttribute('aria-label') ?? '').trim();
  if (label === '') {
    // 最后兜底：纯文本内容（DSH 早期版本的文件名按钮没有 title/aria-label）
    const text = typeof btn.textContent === 'string' ? btn.textContent.trim() : '';
    return text === '' ? null : text;
  }

  const quoted = pathInLabel(label);
  if (quoted !== null) return quoted === '' ? null : quoted;

  // 无引号：仅当整串仍像单个路径时才采用（排除「queued a.ts, b.ts」这类多文件摘要）
  if (label.includes('\n') || /\s/.test(label) || label.includes(' ')) return null;
  return label;
}

/**
 * 与 DSH file-link.ts 的 parseFileLink 相同的行号后缀：
 * `path:12` / `path:12:5`（列号忽略）/ `path:12-20`（行范围取起始行）/ `path#L12[-L20]`。
 * 返回去掉行号后的 path 与起始行（1-based）；无合法后缀时 line 为 undefined。
 */
function splitFileLineSuffix(value) {
  if (typeof value !== 'string' || value === '') return { path: value, line: undefined };
  const pick = (match, start, rangeEnd) => {
    const line = Number(start);
    const end = rangeEnd === undefined ? line : Number(rangeEnd);
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(end) || line < 1 || end < line) return null;
    return { path: value.slice(0, -match[0].length), line };
  };
  const colon = /:(\d+)(?::\d+|-(\d+))?$/.exec(value);
  if (colon !== null) {
    const parsed = pick(colon, colon[1], colon[2]);
    if (parsed !== null) return parsed;
  }
  const hash = /#L(\d+)(?:-L(\d+))?$/.exec(value);
  if (hash !== null) {
    const parsed = pick(hash, hash[1], hash[2]);
    if (parsed !== null) return parsed;
  }
  return { path: value, line: undefined };
}

/** 链接文字（如 `modulejob.cpp:407` 去掉后缀后的 `modulejob.cpp`）是否指向同一个文件 */
function sameFileLabel(label, path) {
  if (typeof label !== 'string' || typeof path !== 'string' || label === '' || path === '') return false;
  const norm = (s) => s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const a = norm(label);
  const b = norm(path);
  return a === b || b.endsWith('/' + a);
}

/**
 * 点击文件入口按钮时要打开的「路径 + 可选行号」。
 *
 * DSH 的 MarkdownFileLink 把 file.path 放在 title（不带行号），而 `file:line` 的行号
 * 只体现在链接文字里（如 `modulejob.cpp:407`，DSH 自己点击时会用 parseFileLink 跳行）。
 * 所以先按 resolveFileEntryPath 取路径（可能已带 `:line` 后缀），若没有行号再从
 * 按钮文字末尾解析，并确认文字前缀与路径指向同一文件（basename 相同或完整匹配）。
 *
 * @param btn 文件入口按钮（只需 resolveFileEntryPath 需要的接口 + textContent）
 * @returns `{ path, line? }`；无法判断路径时返回 null
 */
export function resolveFileEntryTarget(btn) {
  const raw = resolveFileEntryPath(btn);
  if (raw === null) return null;
  const fromRaw = splitFileLineSuffix(raw);
  let path = fromRaw.path;
  let line = fromRaw.line;
  if (line === undefined && btn !== null && btn !== undefined && typeof btn.textContent === 'string') {
    const fromText = splitFileLineSuffix(btn.textContent.trim());
    if (fromText.line !== undefined && sameFileLabel(fromText.path, path)) {
      line = fromText.line;
    }
  }
  if (path === '') return null;
  return line === undefined ? { path } : { path, line };
}

/**
 * 从「本轮改动」卡片（DSH 的 `ChangedFiles`，标题形如 “Edited N files”）的按钮解析文件路径。
 *
 * 背景（DSH 0.2.2-rc.5 产物实证）：该卡片的文件行与单文件卡头都是 `<button>`，点击由 DSH
 * 自己打开右侧 review 面板（diff 视图）；文件绝对路径并不在按钮属性里，而是放在按钮
 * `aria-describedby` 指向的隐藏 `<span>` 文本里：
 *   `<div data-changed-files> … <button aria-describedby="p0">…</button><span id="p0" hidden>/abs/path</span>`
 * VS Code 里我们希望点它直接打开文件，所以要按 id 把路径取回来。
 *
 * 取不到就返回 null（多文件卡头没有 `aria-describedby`：它打开的是整轮 review、
 * 不是单个文件，保持 DSH 自己的行为；折叠开关同理）。
 *
 * @param btn 形如按钮的元素（只要求 getAttribute）
 * @param getById id → 元素的查找函数（浏览器传 document.getElementById，单测传桩）
 * @returns 文件路径；无法判断时返回 null
 */
export function resolveChangedFilePath(btn, getById) {
  if (btn === null || btn === undefined || typeof btn.getAttribute !== 'function') return null;
  const described = btn.getAttribute('aria-describedby');
  if (typeof described !== 'string' || described.trim() === '') return null;
  for (const id of described.trim().split(/\s+/)) {
    if (id === '') continue;
    let el = null;
    try {
      el = typeof getById === 'function' ? getById(id) : null;
    } catch {
      el = null;
    }
    const text = el !== null && el !== undefined && typeof el.textContent === 'string' ? el.textContent.trim() : '';
    if (text !== '') return text;
  }
  return null;
}

// 构造"工作区同步回执"消息（bridgeAck，path 可选；version 为桥接包版本，供扩展侧日志识别代码版本）
export function buildSyncWorkspaceAck(ok, path, version) {
  const base = path === undefined ? { kind: 'bridgeAck', ok } : { kind: 'bridgeAck', ok, path };
  return version === undefined ? base : { ...base, version };
}

// 构造"复制文本"消息（iframe 页面 → 父页面 → 扩展 → 系统剪贴板）
export function buildCopyTextMessage(text, requestId) {
  return { kind: 'copyText', text, requestId };
}

// 构造"复制文本回执"消息（父页面 → iframe 页面，用于 resolve/reject writeText 的 Promise）
export function buildCopyTextAck(requestId, ok) {
  return { kind: 'copyTextAck', requestId, ok };
}

// 校验来自父页面的消息 token（握手防伪）：必须是对象且携带匹配的非空 token
export function isBridgeMessage(data, token) {
  return (
    data !== null &&
    typeof data === 'object' &&
    typeof data.token === 'string' &&
    data.token === token &&
    data.token !== ''
  );
}

// 握手 token 字段名（父页面发来的消息里携带）
export const HANDSHAKE_TOKEN_KEY = 'token';

/**
 * 从键盘事件判定"标准编辑快捷键"命令。
 *
 * 背景：VS Code 在 macOS 上会调用 setIgnoreMenuShortcuts(true) 并只在顶层 webview
 * 转发快捷键，导致嵌套 iframe（本桥接所在的 DSH 页面）里的 Cmd+C / Cmd+V / Cmd+A 等
 * 被吞掉（microsoft/vscode#129178 / #180234，官方至今未修复）。但 iframe 内的 JS 仍能
 * 收到 keydown 事件，因此这里把"按键 → 编辑命令"的判定抽成纯函数，
 * 由 client.js 捕获后自行模拟对应行为。
 *
 * @param {{ key?: string, metaKey?: boolean, ctrlKey?: boolean, shiftKey?: boolean }} e
 *   键盘事件的关键字段（兼容真实 KeyboardEvent 与测试桩，多余字段忽略）
 * @returns {null | 'copy' | 'paste' | 'cut' | 'selectAll' | 'undo' | 'redo'}
 *   命中的编辑命令；未命中返回 null（调用方应放行原事件）
 */
export function getShortcutCommand(e) {
  if (!e || typeof e !== 'object') return null;
  // 主修饰键：mac 用 meta（⌘），Windows/Linux 用 ctrl，两者都识别以兼容两种平台
  const hasMod = e.ctrlKey === true || e.metaKey === true;
  // Windows 上 Shift+Insert 是经典的粘贴组合，一并支持
  if (!hasMod) {
    return e.shiftKey === true && e.key === 'Insert' ? 'paste' : null;
  }
  // 键名统一小写以兼容 'c' 与 'C'（Shift+字母时 key 为大写）
  const k = typeof e.key === 'string' ? e.key.toLowerCase() : '';
  switch (k) {
    case 'c':
      return 'copy';
    case 'v':
      return 'paste';
    case 'x':
      return 'cut';
    case 'a':
      return 'selectAll';
    case 'z':
      // Cmd+Shift+Z 是重做（mac 惯例；Windows 上 Ctrl+Y 也能重做，暂不额外处理）
      return e.shiftKey === true ? 'redo' : 'undo';
    default:
      return null;
  }
}

/**
 * 判定一个元素是否为"可编辑元素"（可接收粘贴/剪切/打字的目标）。
 *
 * @param {object|null} el DOM 元素
 * @returns {boolean} true 表示 textarea / 可输入 input / contenteditable
 */
export function isEditableElement(el) {
  if (!el || typeof el !== 'object' || !('tagName' in el)) return false;
  const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
  if (tag === 'textarea') return true;
  if (tag === 'input') {
    // 真实 DOM 的 input.type 属性默认为 'text'，但为兼容测试桩与旧浏览器，
    // 空字符串 type 一律按 text 处理
    const type = typeof el.type === 'string' && el.type !== '' ? el.type.toLowerCase() : 'text';
    // 仅把能接收键盘文本输入的 type 视为可编辑（checkbox/button/range 等排除）
    return ['text', 'search', 'url', 'tel', 'password', 'number', 'email'].includes(type);
  }
  return el.isContentEditable === true;
}

/**
 * 计算在字符串的 [start, end) 区间插入 text 后的新值（纯函数，供可编辑元素兜底写入）。
 *
 * @param {string|undefined|null} value 原值（textarea.value 等）
 * @param {number} start 选区起点（selectionStart）
 * @param {number} end 选区终点（selectionEnd）
 * @param {string} text 待插入文本
 * @returns {string} 插入后的完整新值
 */
export function computeInsertedValue(value, start, end, text) {
  const v = typeof value === 'string' ? value : String(value ?? '');
  // 越界/负值/顺序异常都归一到合法区间，避免 slice 结果错乱
  const s = Math.max(0, Math.min(Number.isFinite(start) ? start : v.length, v.length));
  const e = Math.max(s, Math.min(Number.isFinite(end) ? end : v.length, v.length));
  return v.slice(0, s) + text + v.slice(e);
}

// 构造"读取剪贴板"消息（iframe 页面 → 父页面 → 扩展 → 系统剪贴板读取，供粘贴兜底）
export function buildReadTextMessage(requestId) {
  return { kind: 'readText', requestId };
}

// 构造"读取剪贴板回执"消息（父页面 → iframe 页面，resolve/reject readText 的 Promise）
// ok=true 且 text 非空才视为成功；空文本/失败一律回执 ok=false（无可粘贴内容）
export function buildReadTextAck(requestId, ok, text) {
  return ok === true && typeof text === 'string' && text !== ''
    ? { kind: 'readTextAck', requestId, ok: true, text }
    : { kind: 'readTextAck', requestId, ok: false };
}
// —— v0.3.0 图片缓存降级：saveImage / deleteImages 消息与缓存文件名 ——
// 图片缓存文件的扩展名白名单（仅这些结尾才允许由扩展宿主落盘/删除，防任意文件写入/删除）
export const IMAGE_CACHE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

/**
 * 生成图片缓存文件名（不含目录，目录由扩展侧拼接）：dsh-imgcache-<ts>-<i><ext>。
 * 扩展名不在白名单（或缺少点号）时返回 null（调用方不得落盘）。
 */
export function imageCacheFilename(timestamp, index, ext) {
  if (typeof ext !== 'string' || !IMAGE_CACHE_EXTENSIONS.includes(ext.toLowerCase())) return null;
  const t = typeof timestamp === 'string' && timestamp !== '' ? timestamp : String(Date.now());
  const i = Number.isFinite(index) ? index : 0;
  return 'dsh-imgcache-' + t + '-' + i + ext.toLowerCase();
}

// 构造「保存图片」上行消息（iframe 页面 → 父页面 → 扩展宿主落盘）
export function buildSaveImageRequest(requestId, name, dataB64, sessionCwd) {
  return { kind: 'saveImage', requestId, name, dataB64, sessionCwd };
}

/**
 * 解析「保存图片」回执：仅接受与期望 requestId 一致的 saveImageAck。
 * 返回 { ok, path? }；形状不合法或 requestId 不匹配返回 null。
 */
export function parseSaveImageAck(data, expectedRequestId) {
  if (
    data && typeof data === 'object' && data.kind === 'saveImageAck' &&
    data.requestId === expectedRequestId && typeof data.ok === 'boolean'
  ) {
    return typeof data.path === 'string' ? { ok: data.ok, path: data.path } : { ok: data.ok };
  }
  return null;
}

// 构造「删除图片缓存」上行消息（iframe 页面 → 父页面 → 扩展宿主删除）
export function buildDeleteImagesRequest(requestId, paths) {
  return { kind: 'deleteImages', requestId, paths: Array.isArray(paths) ? paths : [] };
}

/**
 * 解析「删除图片缓存」回执：仅接受与期望 requestId 一致的 deleteImagesAck。
 */
export function parseDeleteImagesAck(data, expectedRequestId) {
  if (
    data && typeof data === 'object' && data.kind === 'deleteImagesAck' &&
    data.requestId === expectedRequestId && typeof data.ok === 'boolean'
  ) {
    return { ok: data.ok };
  }
  return null;
}

// —— v0.3.0 图片自由上传降级：模型拒绝判定 / 内容重构 / 指纹 / 指针行 ——
/** 「模型不支持图像输入」的拒绝码集合：≤0.1.1 与 ≥0.1.2 两代线格式都认 */
const MODEL_REJECT_CODES = new Set(['attachment-error', 'session/attachment-invalid', 'subagent/attachment-invalid']);

/**
 * 判定一次 prompt RPC 响应是否为「模型不支持图像输入」而被拒。
 * 兼容三种形状：wire 包 ({ result:{ ok:false, error } })、flat ({ ok:false, error })、
 * 裸错误 ({ code, details })，便于单测与线上解析复用。
 * 拒绝码两代都认：≤0.1.1 的 attachment-error 与 ≥0.1.2 的 session/attachment-invalid
 * （服务端 dsh-api-session-controller 抛 RemoteError('session/attachment-invalid', …,
 * { reason:'MODEL_DOES_NOT_SUPPORT_IMAGES' })）；reason 必须精确匹配，避免把图片超限
 * 等其它附件错误误判成模型不支持。
 */
export function detectModelReject(data) {
  if (!data || typeof data !== 'object') return false;
  const result = data.result && typeof data.result === 'object' ? data.result : data;
  const error = result.error && typeof result.error === 'object'
    ? result.error
    : data.error && typeof data.error === 'object'
      ? data.error
      : data;
  if (!MODEL_REJECT_CODES.has(error.code)) return false;
  return !!(error.details && typeof error.details === 'object' && error.details.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES');
}

/** 内容块数组是否含图片块（v0.3.0 判定是否需要走降级） */
export function isPromptWithImages(content) {
  return Array.isArray(content) && content.some((b) => b && typeof b === 'object' && b.type === 'image');
}

/** 提取内容块中的全部图片块（保持消息内的出现顺序，即用户上传/发送顺序） */
export function imageBlocksOf(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((b) => b && typeof b === 'object' && b.type === 'image');
}

/**
 * 把「本条消息的图片块」按顺序映射到已捕获缓存，返回有序子集。
 * 只引用本条消息实际包含的图片，不再重复引用全部历史缓存（修复"一直重复引用
 * 根目录临时图片"）。
 * 匹配优先级：① **base64 数据精确相同**（DSH ≥0.1.2 的图片块自带 data，最可靠——
 * 避免同会话重复上传同名文件时命中陈旧条目、把旧图字节落盘发给模型）；② 文件名
 * 相同（≤0.1.1 的图片块可能只带 name）；③ 按序取首个未占用（尽力而为兜底）。
 * entries 为 { key?, name?, b64?, mime? } 数组。
 */
export function matchCapturedImages(content, entries) {
  const blocks = imageBlocksOf(content);
  const remaining = Array.isArray(entries) ? [...entries] : [];
  const used = [];
  for (const block of blocks) {
    let hit = null;
    const name = typeof block.name === 'string' && block.name !== '' ? block.name : '';
    const data = typeof block.data === 'string' ? block.data.trim() : '';
    if (data) hit = remaining.find((e) => e && typeof e.b64 === 'string' && e.b64.trim() === data) || null;
    if (!hit && name) hit = remaining.find((e) => e && e.name === name) || null;
    if (!hit) hit = remaining[0] || null; // 兜底：按序取第一个未占用
    if (hit) {
      used.push(hit);
      remaining.splice(remaining.indexOf(hit), 1);
    }
  }
  return used;
}

/** 提取内容块中的全部文本（按顺序拼接，空行分隔） */
export function extractPromptText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** 中文数字 1..10（超出用阿拉伯数字兜底），用于图片按上传/发送顺序标注：图片一、图片二… */
export function zhOrdinal(n) {
  const ZH = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  const i = Math.floor(Number(n));
  return i >= 1 && i <= 10 ? ZH[i - 1] : String(i);
}

/**
 * 构造图片地址行：图片已落盘到 path，把 path 作为「地址」随消息发给模型，
 * 由模型自行判断/选择图像识别工具查看。n 为 1 起序号（图片一、图片二…），
 * 使多图按上传/发送顺序被明确标注；不传序号时保持'图片：<路径>'简写。
 */
export function buildImagePointerLine(path, n) {
  return n === undefined || n === null ? '图片：' + path : '图片' + zhOrdinal(n) + '：' + path;
}

/**
 * 构造纯文本内容块数组：原文本 + 图片指针行。
 * 无图片指针时保持原文本不变（形状不变），有指针时拼接到文本之后。
 */
export function buildTextOnlyContent(content, pointerLines) {
  const text = extractPromptText(content);
  const pointers = (Array.isArray(pointerLines) ? pointerLines : []).filter((l) => typeof l === 'string' && l !== '');
  const joined = pointers.length === 0 ? text : text === '' ? pointers.join('\n') : text + '\n\n' + pointers.join('\n');
  return [{ type: 'text', text: joined }];
}


/**
 * 文件指纹（去重键）：name:size:lastModified；关键字段缺失返回 null。
 * 用于附件捕获时对同一文件去重，避免重复落盘。
 */
export function imageCacheKey(fileLike) {
  if (!fileLike || typeof fileLike !== 'object') return null;
  const name = typeof fileLike.name === 'string' ? fileLike.name : '';
  const size = typeof fileLike.size === 'number' ? fileLike.size : 0;
  const lm = typeof fileLike.lastModified === 'number' ? fileLike.lastModified : 0;
  return name === '' ? null : name + ':' + size + ':' + lm;
}

/**
 * 解包 RPC 请求体 → 业务 payload。
 * DSH 的 fetch 请求体是 { rpcId, payload }（RpcRequest），content 等业务字段在 payload 下；
 * 兼容「直传 payload」的测试形态。v0.3.0 图片降级的拦截/重发都要经它对齐线格式。
 */
export function unwrapRpcPayload(body) {
  if (body && typeof body === 'object' && body.payload && typeof body.payload === 'object') return body.payload;
  return body;
}

/**
 * 端点方法名归一化：DSH ≥0.1.2 把点分端点换成斜杠端点（session.prompt → session/prompt），
 * 统一转成点分形式做比较，两代线格式共用同一套判断。
 */
export function normalizeRpcMethod(method) {
  return typeof method === 'string' ? method.replace(/\//g, '.') : '';
}

/**
 * 解包 RPC 请求体 → 业务请求对象（含 content/sessionId/mode 等真正业务字段）。
 * - ≤0.1.1：payload 直挂业务字段（{ rpcId, method:'session.prompt', payload:{ sessionId, content } }）；
 * - ≥0.1.2：payload.args.<参数名>（{ type:'client-request', rpcId, method:'session/prompt',
 *   payload:{ args:{ request:{ requestId, sessionId, mode, content } } } }，参数名按控制器 TS 形参
 *   命名——prompt 是 request、list 是 _request），故取 args 下第一个对象值。
 * 两代都要支持：图片降级的「识别含图 prompt / 取 sessionId / 重写 content」都依赖它。
 */
export function unwrapRpcRequest(body) {
  const payload = unwrapRpcPayload(body);
  if (payload && typeof payload === 'object' && payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args)) {
    const args = payload.args;
    if (args.request && typeof args.request === 'object') return args.request;       // prompt / create / …
    if (args._request && typeof args._request === 'object') return args._request;    // list / search 等
    const first = Object.values(args).find((v) => v && typeof v === 'object' && !Array.isArray(v));
    return first === undefined ? args : first;
  }
  return payload;
}

/**
 * 以纯文本内容重构 RPC 请求：保留 DSH 线格式的 type/method（client-request/session.prompt 或
 * 0.1.2 的 client-request/session/prompt，否则服务器会以 bad-request 拒绝重发），换新 rpcId
 * （与已拒请求不撞车），业务对象保留原 sessionId/mode/requestId/clientTimeZone 等字段并把
 * content 替换为纯文本内容——0.1.2 的 content 位于 payload.args.<参数名> 内，须原位写回。
 * 返回新对象，绝不就地修改原请求体（DSH 可能仍持有引用）。
 */
export function buildTextResendRequest(originalBody, content) {
  const src = originalBody && typeof originalBody === 'object' ? originalBody : {};
  const payload = unwrapRpcPayload(src);
  let nextPayload;
  if (payload && typeof payload === 'object' && payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args)) {
    // 0.1.2：找到 args 下真正承载 content 的那个参数对象（prompt 为 request）并原位替换
    const args = { ...payload.args };
    const key = Object.keys(args).find((k) => {
      const v = args[k];
      return v && typeof v === 'object' && !Array.isArray(v) && 'content' in v;
    });
    if (key !== undefined) {
      args[key] = { ...args[key], content };
      nextPayload = { ...payload, args };
    }
  }
  if (nextPayload === undefined) nextPayload = { ...(payload && typeof payload === 'object' ? payload : {}), content };
  return {
    ...(typeof src.type === 'string' ? { type: src.type } : {}),
    rpcId: 'vsc-fb-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    ...(typeof src.method === 'string' ? { method: src.method } : {}),
    payload: nextPayload,
  };
}

/**
 * 从 fetch 的 input 提取 URL 字符串（兼容 string / URL 实例(href) / Request 实例(url) 三种形态）。
 * 取不到返回 ''，调用方据此放弃重发，避免向非法地址发起无意义请求。
 * 背景：DSH 的 postJson 传入的是 new URL(...) 实例（只有 .href，没有 .url），
 * 若按 Request 的 .url 抽取会得到空串导致重发静默失败。
 */
export function resolveFetchUrl(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object') {
    if (typeof input.href === 'string' && input.href !== '') return input.href; // URL 实例
    if (typeof input.url === 'string' && input.url !== '') return input.url;   // Request 实例
  }
  return '';
}

/**
 * 把 RPC 响应重新打包为「携带指定 rpcId」的新 Response。
 * 图片降级重发会使用新 rpcId（避免与服务端已处理请求撞车），而重发响应需要以
 * 「原请求的 rpcId」交回给 DSH 调用方，保持请求-响应关联一致。响应体不是可解析
 * 的 JSON（或没有 rpcId 字段）时原样返回，不做改写（不向 DSH 造假形状）。
 */
export async function rewriteRpcId(response, rpcId) {
  if (!response || typeof response.clone !== 'function' || typeof response.json !== 'function') return response;
  let json;
  try {
    json = await response.clone().json();
  } catch {
    return response;
  }
  if (!json || typeof json !== 'object' || typeof json.rpcId !== 'string') return response;
  return new Response(JSON.stringify({ ...json, rpcId }), {
    status: response.status,
    statusText: response.statusText,
    headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
  });
}

