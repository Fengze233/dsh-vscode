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
  disposeCount: () => number;
  restore: () => void;
} {
  const providers: RecordedProvider[] = [];
  const calls: unknown[][] = [];
  let disposes = 0;
  const ws = vscode.workspace as unknown as {
    registerTextDocumentContentProvider: (scheme: string, provider: RecordedProvider['provider']) => { dispose: () => void };
  };
  const cmds = vscode.commands as unknown as { executeCommand: (...args: unknown[]) => Promise<unknown> };
  const originalRegister = ws.registerTextDocumentContentProvider;
  const originalExecute = cmds.executeCommand;
  ws.registerTextDocumentContentProvider = (scheme, provider) => {
    providers.push({ scheme, provider });
    return { dispose: () => { disposes += 1; } };
  };
  cmds.executeCommand = async (...args: unknown[]) => {
    calls.push(args);
  };
  return {
    providers,
    calls,
    disposeCount: () => disposes,
    restore: () => {
      ws.registerTextDocumentContentProvider = originalRegister;
      cmds.executeCommand = originalExecute;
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
