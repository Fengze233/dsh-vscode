// test/panel/diff-view.test.ts — 「改动」卡片的 VS Code diff 视图
// 用 vscode 桩捕获内容提供者与命令调用，验证基线文本/标题/预览参数与 LRU 上限。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { DiffViewer } from '../../src/panel/diff-view';

interface RecordedProvider {
  scheme: string;
  provider: { provideTextDocumentContent: (uri: { path: string }) => string };
}

/** 替换桩里的命令与内容提供者，记录调用；返回恢复函数 */
function instrument(): {
  providers: RecordedProvider[];
  calls: unknown[][];
  opened: unknown[][];
  disposeCount: () => number;
  restore: () => void;
} {
  const providers: RecordedProvider[] = [];
  const calls: unknown[][] = [];
  const opened: unknown[][] = [];
  let disposes = 0;
  const ws = vscode.workspace as unknown as {
    registerTextDocumentContentProvider: (scheme: string, provider: RecordedProvider['provider']) => { dispose: () => void };
  };
  const cmds = vscode.commands as unknown as { executeCommand: (...args: unknown[]) => Promise<unknown> };
  const win = vscode.window as unknown as { showTextDocument: (...args: unknown[]) => Promise<unknown> };
  const originalRegister = ws.registerTextDocumentContentProvider;
  const originalExecute = cmds.executeCommand;
  const originalShow = win.showTextDocument;
  ws.registerTextDocumentContentProvider = (scheme, provider) => {
    providers.push({ scheme, provider });
    return { dispose: () => { disposes += 1; } };
  };
  cmds.executeCommand = async (...args: unknown[]) => {
    calls.push(args);
  };
  win.showTextDocument = async (...args: unknown[]) => {
    opened.push(args);
  };
  return {
    providers,
    calls,
    opened,
    disposeCount: () => disposes,
    restore: () => {
      ws.registerTextDocumentContentProvider = originalRegister;
      cmds.executeCommand = originalExecute;
      win.showTextDocument = originalShow;
    },
  };
}

test('openDiff：注册 dsh-diff 虚拟文档，基线文本可读，标题/预览参数正确', async () => {
  const captured = instrument();
  try {
    const viewer = new DiffViewer();
    assert.equal(captured.providers.length, 1);
    assert.equal(captured.providers[0].scheme, 'dsh-diff');

    await viewer.openDiff({ path: '/work/a.ts', before: 'old\n', title: 'a.ts（DSH 改动）' });

    assert.equal(captured.calls.length, 1);
    const [command, beforeUri, afterUri, title, options] = captured.calls[0] as [
      string,
      { scheme: string; path: string },
      { fsPath: string },
      string,
      { preview: boolean },
    ];
    assert.equal(command, 'vscode.diff');
    assert.equal(beforeUri.scheme, 'dsh-diff');
    assert.equal(captured.providers[0].provider.provideTextDocumentContent(beforeUri), 'old\n');
    assert.equal(afterUri.fsPath, '/work/a.ts', '改后侧应是磁盘上的真实文件');
    assert.equal(title, 'a.ts（DSH 改动）');
    assert.deepEqual(options, { preview: true });

    viewer.dispose();
    assert.equal(captured.disposeCount(), 1, 'dispose 应释放内容提供者注册');
  } finally {
    captured.restore();
  }
});

test('openDiff：基线文档超过 20 份后丢弃最早的（diff 打开后不受影响）', async () => {
  const captured = instrument();
  try {
    const viewer = new DiffViewer();
    for (let i = 0; i < 21; i += 1) {
      await viewer.openDiff({ path: `/work/f${i}.ts`, before: `before-${i}`, title: `f${i}` });
    }
    const provider = captured.providers[0].provider;
    const first = (captured.calls[0][1] as { path: string });
    const last = (captured.calls[20][1] as { path: string });
    assert.equal(provider.provideTextDocumentContent(first), '', '第 1 份基线应已被丢弃');
    assert.equal(provider.provideTextDocumentContent(last), 'before-20', '最新一份基线仍在');
    viewer.dispose();
  } finally {
    captured.restore();
  }
});

test('openSource：通过标题栏资源 URI 从虚拟快照 diff 跳回磁盘真实文件', async () => {
  const captured = instrument();
  try {
    const viewer = new DiffViewer();
    await viewer.openDiff({ path: '/work/a.ts', before: 'old\n', after: 'new\n', title: 'a.ts (DSH changes)' });
    const [, , afterUri] = captured.calls[0] as [string, unknown, unknown];
    assert.equal((afterUri as { scheme?: string }).scheme, 'dsh-diff', '全文快照时改后侧也是虚拟文档');
    const ok = await viewer.openSource(afterUri as vscode.Uri);
    assert.equal(ok, true);
    assert.equal(captured.opened.length, 1, '应打开真实文件');
    const [doc, options] = captured.opened[0] as [{ fsPath?: string }, { preview?: boolean } | undefined];
    assert.equal(doc.fsPath, '/work/a.ts');
    assert.deepEqual(options, { preview: false });
    viewer.dispose();
  } finally {
    captured.restore();
  }
});

test('openSource：命令面板无参数时从当前 diff 标签页取真实路径（含右侧为真实文件的 git 回退）', async () => {
  const captured = instrument();
  const win = vscode.window as unknown as { tabGroups?: unknown };
  const originalGroups = win.tabGroups;
  try {
    const viewer = new DiffViewer();
    // 1) 两侧都是 dsh-diff 虚拟文档（全文快照）
    await viewer.openDiff({ path: '/work/snap.ts', before: 'a\n', after: 'b\n', title: 'snap.ts' });
    const [, beforeSnap, afterSnap] = captured.calls[0] as [string, unknown, unknown];
    win.tabGroups = { activeTabGroup: { activeTab: { input: { original: beforeSnap, modified: afterSnap } } } };
    assert.equal(await viewer.openSource(), true);
    assert.equal((captured.opened[0][0] as { fsPath?: string }).fsPath, '/work/snap.ts');

    // 2) 无全文快照 → 改后侧直接用磁盘文件（vscode.Uri.file）
    await viewer.openDiff({ path: '/work/disk.ts', before: 'old\n', title: 'disk.ts' });
    const [, beforeDisk, diskUri] = captured.calls[1] as [string, unknown, unknown];
    win.tabGroups = { activeTabGroup: { activeTab: { input: { original: beforeDisk, modified: diskUri } } } };
    assert.equal(await viewer.openSource(), true);
    assert.equal((captured.opened[1][0] as { fsPath?: string }).fsPath, '/work/disk.ts');

    // 3) 普通 diff（没有 dsh-diff 虚拟文档）不会误判
    win.tabGroups = { activeTabGroup: { activeTab: { input: { original: { fsPath: '/work/x.orig' }, modified: { fsPath: '/work/x.new' } } } } };
    assert.equal(await viewer.openSource(), false);
    assert.equal(captured.opened.length, 2);
    viewer.dispose();
  } finally {
    win.tabGroups = originalGroups;
    captured.restore();
  }
});
