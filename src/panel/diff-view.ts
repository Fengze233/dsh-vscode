// src/panel/diff-view.ts — 用 VS Code 原生 diff 编辑器展示「改动」卡片里的文件比较
// 基线文本由 ContentProvider 提供虚拟只读文档；改后侧直接用磁盘上的文件（可在编辑器里继续改），
// 有全文快照时改后侧也是虚拟文档（历史快照，不受磁盘后续修改影响）。
import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';

/** 同时保留的基线文档数上限：超出后丢弃最早的（diff 已打开的不受影响） */
const MAX_KEPT = 20;

/** 注册 `dsh-diff` 虚拟文档并打开 diff；一次实例对应一次扩展激活 */
export class DiffViewer implements vscode.Disposable {
  private readonly contents = new Map<string, string>();
  /** 虚拟文档路径 → 磁盘上的真实文件路径（「打开当前文件」命令据此把快照 diff 跳回真实文件） */
  private readonly sources = new Map<string, string>();
  private readonly keys: string[] = [];
  private readonly registration: vscode.Disposable;

  constructor() {
    this.registration = vscode.workspace.registerTextDocumentContentProvider('dsh-diff', {
      provideTextDocumentContent: (uri): string => this.contents.get(uri.path) ?? '',
    });
  }

  /**
   * 打开一个文件的 VS Code diff。
   *
   * @param args.path 改后文件（磁盘上的真实路径）
   * @param args.before 基线文本（git HEAD / DSH turn 快照的改前侧；新增文件为空串）
   * @param args.after 可选：改后侧文本（DSH turn 快照用；缺省时直接用磁盘文件，可在编辑器里继续改）
   * @param title diff 编辑器标题
   */
  async openDiff(args: { path: string; before: string; after?: string; title: string }): Promise<void> {
    const key = randomUUID();
    const beforePath = `/${key}/before`;
    this.contents.set(beforePath, args.before);
    this.sources.set(beforePath, args.path);
    this.keys.push(beforePath);
    const beforeUri = vscode.Uri.from({ scheme: 'dsh-diff', path: beforePath });
    let rightUri: vscode.Uri;
    if (args.after === undefined) {
      rightUri = vscode.Uri.file(args.path);
    } else {
      const afterPath = `/${key}/after`;
      this.contents.set(afterPath, args.after);
      this.sources.set(afterPath, args.path);
      this.keys.push(afterPath);
      rightUri = vscode.Uri.from({ scheme: 'dsh-diff', path: afterPath });
    }
    while (this.keys.length > MAX_KEPT) {
      const oldest = this.keys.shift();
      if (oldest !== undefined) {
        this.contents.delete(oldest);
        this.sources.delete(oldest);
      }
    }
    await vscode.commands.executeCommand(
      'vscode.diff',
      beforeUri,
      rightUri,
      args.title,
      { preview: true },
    );
  }

  /**
   * 从 DSH 的 diff 编辑器跳到磁盘上的真实当前文件（标题栏按钮 / 命令面板共用）。
   *
   * diff 两侧通常是 `dsh-diff:` 虚拟文档（改前基线 + 改后全文快照），VS Code 内置的
   * 「打开文件」不知道真实路径；这里通过打开 diff 时记下的映射找回 `args.path`。
   *
   * @param resource 菜单触发时 VS Code 传入的编辑器资源（命令面板调用时可省略，此时看当前标签页）
   * @returns 找到真实路径并已打开返回 true；当前不是 DSH 的 diff 时返回 false
   */
  async openSource(resource?: vscode.Uri): Promise<boolean> {
    const target = this.resolveSourcePath(resource);
    if (target === undefined) return false;
    await vscode.window.showTextDocument(vscode.Uri.file(target), { preview: false });
    return true;
  }

  /** 根据虚拟文档 URI / 当前活动 diff 标签页找真实文件路径 */
  private resolveSourcePath(resource?: vscode.Uri): string | undefined {
    const mapped = (uri: vscode.Uri | undefined): string | undefined =>
      uri !== undefined && uri.scheme === 'dsh-diff' ? this.sources.get(uri.path) : undefined;

    // 标题栏菜单可能传入其中一侧的 URI：虚拟侧直接查表
    const fromResource = mapped(resource);
    if (fromResource !== undefined) return fromResource;

    // 命令面板调用时没有参数：从当前 diff 标签页的 original / modified 找
    // （TabInputTextDiff 的结构是 { original, modified }；用结构判断以便单测桩不实现类）
    const groups = (vscode.window as {
      tabGroups?: { activeTabGroup?: { activeTab?: { input?: unknown } } };
    }).tabGroups;
    const input = groups?.activeTabGroup?.activeTab?.input as
      | { original?: vscode.Uri; modified?: vscode.Uri }
      | undefined;
    if (input !== undefined && input.original !== undefined && input.modified !== undefined) {
      const fromTab = mapped(input.modified) ?? mapped(input.original);
      if (fromTab !== undefined) return fromTab;
      // 没有全文快照时的 git 基线回退：右侧就是磁盘真实文件（file:）；只有同标签页存在
      // DSH 虚拟文档时才认，避免误把普通 git diff 当成 DSH 的 diff
      const isDshDiff = input.original.scheme === 'dsh-diff' || input.modified.scheme === 'dsh-diff';
      if (isDshDiff) {
        if (typeof input.modified.fsPath === 'string' && input.modified.scheme !== 'dsh-diff') return input.modified.fsPath;
        if (typeof input.original.fsPath === 'string' && input.original.scheme !== 'dsh-diff') return input.original.fsPath;
      }
    }
    return undefined;
  }

  dispose(): void {
    this.contents.clear();
    this.sources.clear();
    this.registration.dispose();
  }
}
