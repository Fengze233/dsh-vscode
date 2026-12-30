// src/bridge/host.ts — 桥接消息处理：外链打开 / 文件跳转
// 职责：把 webview 顶层转发来的桥接消息（bridgeOpenExternal / bridgeOpenFile）落地为
// VS Code 动作（打开外部浏览器 / 打开文本文档），并做协议白名单与路径解析的纵深防御。
// 依赖注入设计：生产侧接 vscode API（openExternal / showTextDocument），测试侧注入假实现，
// 保证纯逻辑可被 node:test 直接验证。
import { isAbsolute, resolve, join, basename, dirname, relative, sep } from 'node:path';
import { lstat, realpath, stat } from 'node:fs/promises';
import { validLocalPath, validLocalRequest, type LocalFileRequest } from '../../bridge-client/lib/core.js';
import { t } from '../i18n';
import type { PanelMessage } from '../panel/html';
import { computeDiffSides, type TextChangesDiff } from './diff-sides';

/** 图片缓存文件名白名单正则：前缀（与 core.js 的 imageCacheFilename 一致）+ 时间戳/序号 + 白名单扩展名 */
const IMAGE_CACHE_NAME_RE = /^dsh-imgcache-[A-Za-z0-9._:-]+-\d+\.(png|jpe?g|gif|webp)$/i;

/**
 * 已落盘图片注册表：仅允许删除「本扩展写过的」缓存文件。
 * 这是纵深防御——即使页面被攻破/伪造 deleteImages 消息的任意路径，也无法删除工作区外的文件。
 * 默认使用模块级共享注册表（主/次面板共享）；测试可注入独立注册表。
 */
export interface ImageRegistry {
  has(p: string): boolean;
  add(p: string): void;
  delete(p: string): void;
  /** 当前登记的全部路径（供全量清理迭代；返回副本，不暴露内部 Set） */
  all(): string[];
}
export function createImageRegistry(): ImageRegistry {
  const set = new Set<string>();
  return {
    has: (p) => set.has(p),
    add: (p) => set.add(p),
    delete: (p) => set.delete(p),
    all: () => [...set],
  };
}
const sharedImageRegistry = createImageRegistry();

/** 图片文件写入依赖（生产接 node:fs/promises 的 writeFile/unlink） */
export interface ImageFileDeps {
  writeFile(path: string, dataB64: string): Thenable<void>;
  rmFile(path: string): Thenable<void>;
}

/**
 * 安全落盘图片缓存：仅接受绝对 cwd + 白名单文件名（无路径穿越），写入 join(cwd, name)。
 * 成功返回 { ok: true, path } 并登记到注册表；失败返回原因（不抛异常，由调用方回 ack）。
 */
export async function saveImageToCwd(
  deps: ImageFileDeps,
  req: { cwd?: string; name: string; dataB64: string },
  registry: ImageRegistry = sharedImageRegistry,
): Promise<{ ok: boolean; path?: string; error?: string }> {
  if (typeof req.cwd !== 'string' || req.cwd === '' || !isAbsolute(req.cwd)) {
    return { ok: false, error: 'invalid cwd' };
  }
  // 文件名必须是普通名称（无路径分隔符/穿越）、符合白名单
  if (typeof req.name !== 'string' || basename(req.name) !== req.name || !IMAGE_CACHE_NAME_RE.test(req.name)) {
    return { ok: false, error: 'invalid filename' };
  }
  const target = join(req.cwd, req.name);
  // 防御：产物必须是 cwd 内的精确拼接（join 结果）
  if (target !== resolve(req.cwd, req.name)) {
    return { ok: false, error: 'path mismatch' };
  }
  if (typeof req.dataB64 !== 'string' || req.dataB64 === '') {
    return { ok: false, error: 'empty data' };
  }
  try {
    await deps.writeFile(target, req.dataB64);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  registry.add(target);
  return { ok: true, path: target };
}

/**
 * 删除图片缓存：只删除注册表中「本扩展曾写过的」路径，其余一律忽略。
 * 单个文件删除失败不中断其余；返回 { ok: true }（尽力而为，不因个别失败而整体报错）。
 */
export async function deleteImageFiles(
  deps: ImageFileDeps,
  req: { paths: string[] },
  registry: ImageRegistry = sharedImageRegistry,
): Promise<{ ok: boolean; error?: string }> {
  const list = Array.isArray(req.paths) ? req.paths : [];
  for (const p of list) {
    if (typeof p !== 'string' || !registry.has(p)) continue;
    try {
      await deps.rmFile(p);
    } catch {
      // 删除失败（文件已被移走/权限）尽力而为，不中断其余
    } finally {
      registry.delete(p);
    }
  }
  return { ok: true };
}

/**
 * 全量清理图片缓存（扩展停用/服务停止时的兜底）：删除注册表中所有已写路径并清空注册表。
 * 补充 pagehide 清理之外的生命周期缺口（关闭 VS Code/停用扩展时页面不一定会触发 pagehide）。
 */
export async function cleanupAllImageCaches(
  deps: ImageFileDeps,
  registry: ImageRegistry = sharedImageRegistry,
): Promise<void> {
  for (const p of registry.all()) {
    try {
      await deps.rmFile(p);
    } catch {
      // 忽略个别删除失败
    }
    registry.delete(p);
  }
}

/**
 * 扫描并清理「工作区根目录』中残留的图片降级临时文件（孤儿清理，不依赖注册表）。
 * 背景：dsh-imgcache-* 由扩展按白名单命名落盘到工作区根；若 VS Code/扩展重启，
 * 内存注册表（sharedImageRegistry）丢失，旧文件会成为「无人追踪的孤儿」——
 * cleanupAllImageCaches/deleteImageFiles 都按注册表删除，找不到它们。故在扩展激活
 * 与手动清理命令时按目录扫描，只删除符合 IMAGE_CACHE_NAME_RE（本扩展专属命名空间）的文件。
 * @param readDir 列出目录条目（生产接 node:fs/promises.readdir）
 * @param rmFile 删除文件（生产接 node:fs/promises.unlink）
 * @param roots 要扫描的工作区根目录；缺失/非绝对路径跳过
 * @returns 删除的文件数
 */
export async function cleanupStaleImageCaches(
  readDir: (dir: string) => Promise<string[]>,
  rmFile: (path: string) => Promise<void>,
  roots: string[],
): Promise<number> {
  let removed = 0;
  for (const root of roots) {
    if (typeof root !== 'string' || root === '' || !isAbsolute(root)) continue;
    let names: string[];
    try {
      names = await readDir(root);
    } catch {
      continue; // 目录不可读（不存在/权限）跳过
    }
    for (const n of names) {
      if (typeof n === 'string' && IMAGE_CACHE_NAME_RE.test(n)) {
        try {
          await rmFile(join(root, n));
          removed += 1;
        } catch {
          // 单个删除失败（文件已被移走/权限）尽力而为
        }
      }
    }
  }
  return removed;
}

/**
 * 打开目标：绝对路径字符串，或生产侧的 `vscode.Uri`。
 * host 层不依赖 vscode，只把它原样透传给 openTextDocument——虚拟工作区（vscode-vfs 等）
 * 必须保留 scheme/authority，退回 fsPath 会丢。
 */
export type FileTarget = string | { fsPath?: string; toString(): string };

/** 桥接消息处理依赖（生产接 vscode API，测试注入假实现） */
export interface BridgeMessageDeps {
  /** 打开外部链接（生产接 vscode.env.openExternal，返回是否成功） */
  openExternal(url: string): Thenable<boolean>;
  /** 打开文本文档/文件（生产接 vscode.open；接受路径字符串或 findFilesByName 返回的句柄） */
  openTextDocument(target: FileTarget, request?: LocalFileRequest): Thenable<void>;
  workspaceRoots?: string[];
  registeredRoots?: () => Promise<string[]>;
  /** 弹用户可见提示（生产接 vscode.window.showWarningMessage，测试注入假实现以断言） */
  showWarning(msg: string): void;
  /** 工作区根目录（相对路径解析的兜底基准，生产由扩展入口注入） */
  workspaceRoot?: string;
  /** 仅用于替换本地文件系统操作，授权策略始终由宿主执行。 */
  localFs?: {
    realpath(path: string): Promise<string>;
    stat(path: string): Promise<{ isDirectory(): boolean; isFile(): boolean }>;
  };
  /** 按文件名在工作区里查找（生产接 vscode.workspace.findFiles）——issue #43 的兜底用 */
  findFilesByName?: (name: string) => Thenable<FileTarget[]>;
  /** 写入图片缓存文件（生产接 node:fs/promises，产物 base64）——v0.3.0 图片降级用 */
  writeFile?: (path: string, dataB64: string) => Thenable<void>;
  /** 删除图片缓存文件（生产接 node:fs/promises）——v0.3.0 会话结束清理用 */
  rmFile?: (path: string) => Thenable<void>;
  /** 回执消息投递（生产接 webview.postMessage）——v0.3.0 saveImage/deleteImages 回执 */
  reply?: (msg: PanelMessage) => Thenable<void>;
  /** 读取文件当前文本（UTF-8）；不存在/二进制/不可读返回 null —— v0.6.0「在 VS Code 里看改动」用 */
  readFileText?: (path: string) => Thenable<string | null>;
  /** 读取文件在 git HEAD 中的版本：null=不是 git 工作区；''=未跟踪（按新增文件处理）—— 同上 */
  readGitOriginal?: (path: string) => Thenable<string | null>;
  /** 用 VS Code 原生 diff 打开改动（after 由 workspaceRoot/path 指向的文件提供）—— 同上 */
  openDiff?: (args: { path: string; before: string; after?: string; name: string }) => Thenable<void>;
  /** 目录本身是 git 工作区根（嵌套仓库/子模块 gitlink）时返回最近提交摘要；否则 null */
  describeGitRepo?: (path: string) => Thenable<{ head: string; subject: string } | null>;
  /** 在 VS Code 资源管理器中显示/打开一个目录（点击对话里的文件夹路径；缺省时退回目录提示） */
  openDirectory?: (path: string) => Thenable<void>;
  /** 「本轮改动」清单缓存读取（扩展宿主持久化）——v0.6.0 历史保留用；缺省则回放不了 */
  loadCachedSummary?: (key: string) => Thenable<unknown | undefined>;
  /** 「本轮改动」清单缓存写入（扩展宿主持久化）—— 同上 */
  saveCachedSummary?: (key: string, payload: unknown) => Thenable<void>;
  /** 保存一轮改动的全文快照（扩展宿主磁盘，内容寻址） */
  saveTurnSnapshot?: (turn: {
    sessionId: string;
    seq: number;
    turn?: number;
    cwd?: string;
    files: Array<{
      index: number;
      path: string;
      display?: string;
      absolutePath: string;
      before: string;
      after: string;
    }>;
  }) => Thenable<void>;
  /** 按轮次坐标取一份全文快照（缺失/损坏返回 null） */
  findTurnSnapshot?: (ref: { sessionId: string; seq: number; index: number }) => Thenable<{
    before: string;
    after: string;
    path: string;
  } | null>;
  /** 该轮已存快照的文件下标（只读元数据）——快路径：点击时不再向 Host 取 diff */
  snapshotIndices?: (ref: { sessionId: string; seq: number }) => Thenable<number[]>;
}

/**
 * 提取错误摘要：优先取 Error.message，其余类型做保守的字符串化，兜底空串。
 * 用于把打开失败原因并入用户提示，避免把内部错误对象原样展示。
 */
function errSummary(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err === null || err === undefined) return '';
  return String(err);
}

function contains(root: string, target: string): boolean {
  if (!validLocalPath(root) || !isAbsolute(root)) return false;
  const rest = relative(root, target);
  return !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep);
}

class DirectoryTarget extends Error {
  constructor(readonly path: string) { super(t('bridge.directory', { path })); }
}

// 只允许「目标本身不存在」触发旧版搜索，根失效或无法核实授权不能触发。
class MissingTarget extends Error {}

async function checkedPath(path: string, deps: BridgeMessageDeps, directory: boolean): Promise<string> {
  if (!validLocalPath(path) || !isAbsolute(path)) throw new Error('无效的本地路径');
  let root = deps.workspaceRoots?.find(candidate => contains(candidate, path));
  if (!root && deps.registeredRoots) {
    root = (await deps.registeredRoots()).find(candidate => contains(candidate, path));
  }
  if (!root) throw new Error('路径不在已打开或已登记的工作区内');
  const fs = deps.localFs ?? { realpath, stat };
  const base = await fs.realpath(root);
  if (!validLocalPath(base) || !(await fs.stat(base)).isDirectory()) throw new Error('工作区根不是有效目录');
  let target: string;
  try {
    target = await fs.realpath(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new MissingTarget(errSummary(err));
    throw err;
  }
  if (!validLocalPath(target) || !contains(base, target)) throw new Error('真实路径越出工作区');
  const info = await fs.stat(target);
  if (directory) {
    if (!info.isDirectory()) throw new Error('解析基准不是目录');
  } else {
    if (info.isDirectory()) throw new DirectoryTarget(target);
    if (!info.isFile()) throw new Error('不是普通文件');
  }
  return target;
}

function checkedFile(path: string, deps: BridgeMessageDeps): Promise<string> {
  return checkedPath(path, deps, false);
}

/** 删除 hunk 可独立还原。仅放宽文件不存在，不放宽根、目录联接或文件类型检查。 */
async function checkedDiffTarget(path: string, diff: TextChangesDiff | undefined, deps: BridgeMessageDeps) {
  try {
    return { file: await checkedFile(path, deps) };
  } catch (error) {
    if (!(error instanceof MissingTarget) || diff?.kind !== 'text' || diff.before !== true || diff.after !== false
      || !Array.isArray(diff.hunks) || diff.hunks.length === 0) throw error;
    // realpath 的 ENOENT 也可能来自悬空链接。逐级找到仍存在的最近祖先，
    // 只允许其为可信目录，不能跳过悬空链接或指向根外的父目录。
    let ancestor = path;
    for (;;) {
      try {
        await lstat(ancestor);
        break;
      } catch (err) {
        const parent = dirname(ancestor);
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === ancestor) throw err;
        ancestor = parent;
      }
    }
    if (ancestor === path) throw error;
    await checkedPath(ancestor, deps, true);
    const deleted = computeDiffSides(diff, null);
    if (!deleted) throw error;
    return { deleted };
  }
}

type OpenMessage = Extract<PanelMessage, { type: 'bridgeOpenFile' }>;

async function openLocalFile(msg: OpenMessage, deps: BridgeMessageDeps): Promise<void> {
  if (msg.version !== undefined && (msg.version !== 2 || !validLocalRequest(msg)
    || typeof msg.requestId !== 'string' || !msg.requestId)) throw new Error('无效的文件请求或位置参数');
  if (!validLocalPath(msg.path) || (msg.cwd !== undefined && (!validLocalPath(msg.cwd) || !isAbsolute(msg.cwd)))) {
    throw new Error('无效的本地路径');
  }
  const absolute = isAbsolute(msg.path);
  if ((!absolute && /^[a-z]:/i.test(msg.path)) || (process.platform === 'win32' && msg.path.startsWith('/'))) {
    throw new Error('路径与宿主平台不匹配');
  }
  const r = resolveBridgePath(msg.path, msg.cwd, deps.workspaceRoot);
  if (r.kind !== 'abs') {
    const reason = !msg.version && msg.missReason ? '，会话目录不可用（' + msg.missReason + '）' : '';
    throw new Error('无法解析路径（未打开文件夹' + reason + '）——请改用绝对路径，或在 VS Code 中打开该文件所在文件夹');
  }
  if (!absolute) await checkedPath(msg.cwd ?? deps.workspaceRoot!, deps, true);
  let file: string;
  try {
    file = await checkedFile(r.path, deps);
  } catch (err) {
    // 仅 checkedFile 完成根授权和真实路径校验后才会返回目录目标。
    if (err instanceof DirectoryTarget) {
      if (msg.version === 2 && msg.line !== undefined) throw new Error('目录不支持行列定位');
      if (deps.openDirectory) return deps.openDirectory(err.path);
    }
    if (!absolute && msg.version === undefined && deps.findFilesByName && err instanceof MissingTarget) {
      return openByFileName(msg.path, r.path, deps);
    }
    throw err;
  }
  try {
    await deps.openTextDocument(file, msg.version === 2 ? msg : undefined);
  } catch (error) {
    throw new Error(file + '（' + errSummary(error) + '）');
  }
}

/** 展示用文本：字符串原样；句柄优先 fsPath，兜底 String()。 */
function displayTarget(target: FileTarget): string {
  return typeof target === 'string' ? target : (target.fsPath ?? String(target));
}

/**
 * 页面只给得出文件名时的兜底：按基名在工作区里唯一匹配后打开（issue #43）。
 *
 * 背景：DSH 对 markdown 图片链接不写 `title`，桥接只能退回按钮文案（通常就是文件名），
 * 扩展按会话 cwd 拼出的路径往往不存在（真实文件在子目录里）。这里不去猜路径——猜错会
 * 静默打开同名文件——改为按名字找：唯一命中才打开，多命中/零命中都明确提示。
 *
 * @param rawPath 页面转发来的原始路径（只取它的基名）
 * @param joinedPath 按 cwd/工作区根拼接后的绝对路径（仅用于「找不到」的提示文案）
 * @param deps 桥接依赖（findFilesByName 的返回值原样交给 openTextDocument）
 */
async function openByFileName(rawPath: string, joinedPath: string, deps: BridgeMessageDeps): Promise<void> {
  const name = basename(rawPath);
  let hits: FileTarget[] = [];
  if (name !== '' && deps.workspaceRoot !== undefined && deps.findFilesByName !== undefined) {
    try {
      hits = await deps.findFilesByName(name);
    } catch (err) {
      deps.showWarning(`按文件名查找失败：${name}（${errSummary(err)}）`);
      return;
    }
  }
  if (hits.length === 1) {
    try {
      const hit = hits[0];
      const path = typeof hit === 'string' ? hit : hit.fsPath;
      if (!path) throw new Error('无法核实搜索结果路径');
      const file = await checkedFile(path, deps);
      // 保留 VS Code 原始 URI 的 scheme 和 authority，禁止将远端句柄转成本机 file URI。
      await deps.openTextDocument(typeof hit === 'string' ? file : hit);
    } catch (err) {
      deps.showWarning(`无法打开文件：${displayTarget(hits[0])}（${errSummary(err)}）`);
    }
    return;
  }
  if (hits.length > 1) {
    const sample = hits.slice(0, 5).map(displayTarget).join('、');
    deps.showWarning(`工作区里有 ${hits.length} 个名为「${name}」的文件，无法确定打开哪一个：${sample}`);
    return;
  }
  deps.showWarning(`找不到文件：${joinedPath}（页面转发来的路径是「${rawPath}」）`);
}

/**
 * 解析文件路径：绝对路径直接采用；相对路径依次按 会话 cwd → 工作区根 作为基准解析。
 * 安全规则：形似 URL 的协议串（如 https://、javascript:）一律拒绝，
 * 但 Windows 盘符（C:\ 或 C:/）不是协议，需要放行。
 */
export function resolveBridgePath(raw: string, sessionCwd: string | undefined, workspaceRoot: string | undefined):
  { kind: 'abs'; path: string } | { kind: 'invalid' } {
  if (!validLocalPath(raw) || (sessionCwd !== undefined && (!validLocalPath(sessionCwd) || !isAbsolute(sessionCwd)))) {
    return { kind: 'invalid' };
  }
  // 绝对路径直接采用（跨平台：Windows 盘符与 POSIX / 开头都算绝对）
  if (isAbsolute(raw)) return { kind: 'abs', path: raw };
  // 相对路径：优先用会话 cwd，缺失时退回工作区根；两者都无则无法解析
  const base = sessionCwd ?? workspaceRoot;
  if (!validLocalPath(base) || !isAbsolute(base)) return { kind: 'invalid' };
  return { kind: 'abs', path: resolve(base, raw) };
}

/**
 * 改动入口指向的是目录（典型：嵌套 git 仓库 / submodule gitlink）：DSH 只记录提交指针变化，
 * 不能当作文本文件 diff。明确告诉用户原因与最新提交，而不是尝试打开目录（VS Code 会静默无反应）。
 */
async function warnDirectoryTarget(path: string, deps: BridgeMessageDeps): Promise<void> {
  let repo: { head: string; subject: string } | null = null;
  if (deps.describeGitRepo !== undefined) {
    try {
      repo = await deps.describeGitRepo(path);
    } catch {
      repo = null;
    }
  }
  if (repo) {
    const detail = (repo.head + ' ' + repo.subject).trim().slice(0, 180);
    deps.showWarning(t('bridge.repoDirectory', { path, detail }));
  } else {
    deps.showWarning(t('bridge.directory', { path }));
  }
}

/**
 * 预采集一轮改动：用「当前磁盘内容 + hunk」还原改前/改后全文，交给扩展宿主持久化。
 * 采集时机是 summary 首次成功拿到（通常就是回合刚结束），此时磁盘内容 == 该轮结束状态。
 * 任何文件读不到/对不上/没有净改动都跳过（不存错数据，也不清掉旧快照）。
 */
async function handleSnapshotTurn(
  msg: Extract<PanelMessage, { type: 'bridgeSnapshotTurn' }>,
  deps: BridgeMessageDeps,
): Promise<void> {
  if (deps.saveTurnSnapshot === undefined) return;
  if (typeof msg.sessionId !== 'string' || msg.sessionId === '') return;
  if (!Number.isSafeInteger(msg.seq) || msg.seq < 0) return;
  if (!Array.isArray(msg.files) || msg.files.length === 0) return;
  const files: Array<{
    index: number;
    path: string;
    display?: string;
    absolutePath: string;
    before: string;
    after: string;
  }> = [];
  for (const file of msg.files) {
    if (file === null || typeof file !== 'object') continue;
    if (!Number.isSafeInteger(file.index) || file.index < 0) continue;
    if (typeof file.path !== 'string' || file.path === '') continue;
    if (file.diff === null || typeof file.diff !== 'object') continue;
    const r = resolveBridgePath(file.path, msg.cwd, deps.workspaceRoot);
    if (r.kind !== 'abs') continue;
    let sides: ReturnType<typeof computeDiffSides>;
    try {
      const target = await checkedDiffTarget(r.path, file.diff, deps);
      sides = target.deleted ? target.deleted : computeDiffSides(file.diff, await deps.readFileText?.(target.file) ?? null);
    } catch {
      continue;
    }
    if (sides === null) continue;
    if (sides.before === sides.after) continue; // 没有净改动：不收藏
    files.push({
      index: file.index,
      path: file.path,
      ...(typeof file.display === 'string' && file.display !== '' ? { display: file.display } : {}),
      absolutePath: r.path,
      before: sides.before,
      after: sides.after,
    });
  }
  if (files.length === 0) return;
  try {
    await deps.saveTurnSnapshot({
      sessionId: msg.sessionId,
      seq: msg.seq,
      ...(Number.isSafeInteger(msg.turn) ? { turn: msg.turn } : {}),
      ...(typeof msg.cwd === 'string' && msg.cwd !== '' ? { cwd: msg.cwd } : {}),
      files,
    });
    // 回执：告诉桥接这一轮哪些文件下标已经有持久化快照，点击时可直接走快路径
    if (deps.snapshotIndices !== undefined) {
      const indices = await deps.snapshotIndices({ sessionId: msg.sessionId, seq: msg.seq });
      if (Array.isArray(indices) && indices.length > 0) {
        await deps.reply?.({ type: 'bridgeSnapshotTurnAck', sessionId: msg.sessionId, seq: msg.seq, indices });
      }
    }
  } catch {
    /* 快照失败不影响面板本身 */
  }
}

/**
 * 处理桥接消息：外链打开走协议白名单，文件跳转走路径解析。
 */
export async function handleBridgeMessage(msg: PanelMessage, deps: BridgeMessageDeps): Promise<void> {
  if (msg.type === 'bridgeSnapshotTurn') {
    await handleSnapshotTurn(msg, deps);
    return;
  }
  if (msg.type === 'bridgeSnapshotStateQuery') {
    // 桥接问「这一轮哪些文件已有持久化快照」：只读元数据，回执下标即可（点击快路径用）
    let indices: number[] = [];
    if (deps.snapshotIndices !== undefined && typeof msg.sessionId === 'string' && msg.sessionId !== '' && Number.isSafeInteger(msg.seq)) {
      try {
        indices = await deps.snapshotIndices({ sessionId: msg.sessionId, seq: msg.seq });
      } catch {
        indices = [];
      }
    }
    await deps.reply?.({
      type: 'bridgeSnapshotStateAck',
      requestId: msg.requestId,
      sessionId: msg.sessionId,
      seq: msg.seq,
      indices: Array.isArray(indices) ? indices : [],
    });
    return;
  }
  if (msg.type === 'bridgeCacheSummaryPut') {
    // 「本轮改动」清单：成功响应的 summary 存进扩展宿主持久化，重启 DSH 后回放用。
    // 缓存失败（globalState 写失败/配额）不影响页面自身，直接忽略。
    if (deps.saveCachedSummary !== undefined && msg.key !== '') {
      try {
        await deps.saveCachedSummary(msg.key, msg.payload);
      } catch {
        /* 缓存失败不影响页面 */
      }
    }
    return;
  }
  if (msg.type === 'bridgeCacheSummaryGet') {
    // 页面在 summary 请求 404 时来取缓存；无论有没有都回执（bridge 侧有 3s 超时兜底）。
    let payload: unknown;
    if (deps.loadCachedSummary !== undefined && msg.key !== '') {
      try {
        payload = await deps.loadCachedSummary(msg.key);
      } catch {
        payload = undefined;
      }
    }
    await deps.reply?.({
      type: 'bridgeCacheSummaryAck', requestId: msg.requestId,
      ...(payload === undefined ? {} : { payload }),
    });
    return;
  }
  if (msg.type === 'bridgeOpenExternal') {
    // 协议白名单：http/https（系统浏览器）与 mailto（系统邮件客户端）；
    // 与桥接侧白名单双重校验，纵深防御（javascript:/file: 等仍被拒绝）
    if (/^(?:https?|mailto):/i.test(msg.url)) {
      try {
        await deps.openExternal(msg.url);
      } catch (err) {
        // 打开外链可能失败（如无默认浏览器/邮件客户端），捕获后给用户可见反馈而非未处理拒绝
        deps.showWarning(`无法打开链接：${msg.url}（${errSummary(err)}）`);
      }
    }
    return;
  }
  if (msg.type === 'bridgeOpenDiff') {
    // 「本轮改动」/ 修改类工具行：优先用持久化的全文快照打开 VS Code diff（与 VS Code Chat
    // 的 checkpoint 一致：用「当时」的两侧全文，不看当前磁盘，也不受 DSH 重启影响）；
    // 快照缺失时退回「当前磁盘 + DSH turn 快照 hunk」还原；再退回「git HEAD vs 磁盘」；
    // 最后再退回直接打开文件，绝不让点击变哑。
    const r = resolveBridgePath(msg.path, msg.cwd, deps.workspaceRoot);
    if (msg.snapshot !== undefined && deps.findTurnSnapshot !== undefined && deps.openDiff !== undefined) {
      const ref = msg.snapshot;
      let snap: { before: string; after: string; path: string } | null = null;
      try {
        if (typeof ref.sessionId === 'string' && Number.isSafeInteger(ref.seq) && Number.isSafeInteger(ref.index)) {
          snap = await deps.findTurnSnapshot({ sessionId: ref.sessionId, seq: ref.seq, index: ref.index });
        }
      } catch {
        snap = null;
      }
      if (snap !== null) {
        const path = typeof snap.path === 'string' && snap.path !== '' ? snap.path : (r.kind === 'abs' ? r.path : msg.path);
        if (snap.before === snap.after) {
          try {
            await deps.openTextDocument(await checkedFile(path, deps));
          } catch (err) {
            deps.showWarning(`无法打开文件：${path}（${errSummary(err)}）`);
            return;
          }
          deps.showWarning(`本轮改动与当前内容一致、没有可显示的差异，已改为打开文件：${path}`);
          return;
        }
        try {
          await deps.openDiff({ path, before: snap.before, after: snap.after, name: basename(path) });
        } catch (err) {
          deps.showWarning(`无法生成差异视图：${path}（${errSummary(err)}）`);
        }
        return;
      }
    }
    if (r.kind === 'abs') {
      try {
        const target = await checkedDiffTarget(r.path, msg.diff, deps);
        if (target.deleted) {
          if (!deps.openDiff) throw new Error('无法显示已删除文件的差异');
          await deps.openDiff({ path: r.path, ...target.deleted, name: basename(r.path) });
          return;
        }
        r.path = target.file;
      } catch (error) {
        if (error instanceof DirectoryTarget) await warnDirectoryTarget(error.path, deps);
        else deps.showWarning('无法打开改动：' + r.path + '（' + errSummary(error) + '）');
        return;
      }
    }
    if (r.kind === 'abs' && msg.diff !== undefined && deps.readFileText !== undefined && deps.openDiff !== undefined) {
      let current: string | null;
      try {
        current = await deps.readFileText(r.path);
      } catch {
        current = null;
      }
      const sides = computeDiffSides(msg.diff, current);
      if (sides !== null) {
        if (sides.before === sides.after) {
          try {
            await deps.openTextDocument(r.path);
          } catch (err) {
            deps.showWarning(`无法打开文件：${r.path}（${errSummary(err)}）`);
            return;
          }
          deps.showWarning(`本轮改动与当前内容一致、没有可显示的差异，已改为打开文件：${r.path}`);
          return;
        }
        try {
          await deps.openDiff({ path: r.path, before: sides.before, after: sides.after, name: basename(r.path) });
        } catch (err) {
          deps.showWarning(`无法生成差异视图：${r.path}（${errSummary(err)}）`);
        }
        return;
      }
    }
    if (r.kind === 'abs' && deps.readFileText !== undefined && deps.readGitOriginal !== undefined && deps.openDiff !== undefined) {
      let original: string | null;
      let current: string | null;
      try {
        original = await deps.readGitOriginal(r.path);
        current = await deps.readFileText(r.path);
      } catch {
        original = null;
        current = null;
      }
      if (original !== null && current !== null) {
        if (original === current) {
          // 相对 git HEAD 完全一致（例如本轮的改动已经提交）：空 diff 没有任何信息，
          // 改为打开文件并说明原因——否则用户会以为「点了 diff 但没效果」。
          try {
            await deps.openTextDocument(r.path);
          } catch (err) {
            deps.showWarning(`无法打开文件：${r.path}（${errSummary(err)}）`);
            return;
          }
          deps.showWarning(`该文件相对 git HEAD 没有改动（可能已提交），已改为打开文件：${r.path}`);
          return;
        }
        try {
          await deps.openDiff({ path: r.path, before: original, name: basename(r.path) });
        } catch (err) {
          deps.showWarning(`无法生成差异视图：${r.path}（${errSummary(err)}）`);
        }
        return;
      }
    }
    if (r.kind === 'abs') {
      try {
        await deps.openTextDocument(r.path);
      } catch (err) {
        deps.showWarning(`无法打开文件：${r.path}（${errSummary(err)}）`);
      }
      return;
    }
    // 相对路径没有基准：把「缺哪个基准」与出路一起说清楚（与 bridgeOpenFile 同口径）
    const reason = msg.missReason !== undefined ? `，会话目录不可用（${msg.missReason}）` : '';
    const base = deps.workspaceRoot === undefined ? '未打开文件夹' : `工作区根 ${deps.workspaceRoot}`;
    deps.showWarning(`无法解析路径：${msg.path}（${base}${reason}）——请改用绝对路径，或在 VS Code 中打开该文件所在文件夹`);
    return;
  }
  if (msg.type === 'bridgeOpenFile') {
    let error: string | undefined;
    try {
      await openLocalFile(msg, deps);
    } catch (err) {
      error = '无法打开文件：' + msg.path + '（' + errSummary(err) + '）';
      deps.showWarning(error);
    }
    if (msg.version === 2) {
      await deps.reply?.({ type: 'bridgeOpenFileAck', generation: msg.generation,
        requestId: msg.requestId, ok: error === undefined, error });
    }
    return;
  }
  if (msg.type === 'bridgeSaveImage') {
    // 图片缓存落盘：白名单校验 + 路径安全由 saveImageToCwd 保证；回执 success/路径给 iframe
    // cwd 兜底：客户端通常不传会话 cwd（DSH 无轻量接口可取），回退到工作区根目录（=dsh 会话 cwd 的常用值）
    const r = await saveImageToCwd(
      { writeFile: deps.writeFile ?? (async () => {}), rmFile: deps.rmFile ?? (async () => {}) },
      { cwd: msg.sessionCwd ?? deps.workspaceRoot, name: msg.name, dataB64: msg.dataB64 },
    );
    await deps.reply?.({
      type: 'bridgeSaveImageAck',
      requestId: msg.requestId,
      ok: r.ok,
      ...(r.path === undefined ? {} : { path: r.path }),
    });
    return;
  }
  if (msg.type === 'bridgeDeleteImages') {
    // 会话结束清理：只删除注册表中的本扩展缓存文件
    const r = await deleteImageFiles(
      { writeFile: deps.writeFile ?? (async () => {}), rmFile: deps.rmFile ?? (async () => {}) },
      { paths: msg.paths },
    );
    await deps.reply?.({ type: 'bridgeDeleteImagesAck', requestId: msg.requestId, ok: r.ok });
    return;
  }
}
