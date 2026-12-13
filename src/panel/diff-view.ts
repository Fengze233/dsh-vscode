// src/panel/diff-view.ts — 用 VS Code 原生 diff 编辑器展示「改动」卡片里的文件比较
// 基线文本由 ContentProvider 提供虚拟只读文档；改后侧直接用磁盘上的文件（可在编辑器里继续改）。
import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';

/** 同时保留的基线文档数上限：超出后丢弃最早的（diff 已打开的不受影响） */
const MAX_KEPT = 20;

/** 注册 `dsh-diff` 虚拟文档并打开 diff；一次实例对应一次扩展激活 */
export class DiffViewer implements vscode.Disposable {
  private readonly contents = new Map<string, string>();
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
    this.keys.push(beforePath);
    const beforeUri = vscode.Uri.from({ scheme: 'dsh-diff', path: beforePath });
    let rightUri: vscode.Uri;
    if (args.after === undefined) {
      rightUri = vscode.Uri.file(args.path);
    } else {
      const afterPath = `/${key}/after`;
      this.contents.set(afterPath, args.after);
      this.keys.push(afterPath);
      rightUri = vscode.Uri.from({ scheme: 'dsh-diff', path: afterPath });
    }
    while (this.keys.length > MAX_KEPT) {
      const oldest = this.keys.shift();
      if (oldest !== undefined) this.contents.delete(oldest);
    }
    await vscode.commands.executeCommand(
      'vscode.diff',
      beforeUri,
      rightUri,
      args.title,
      { preview: true },
    );
  }

  dispose(): void {
    this.contents.clear();
    this.registration.dispose();
  }
}
