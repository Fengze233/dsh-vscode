// test/workspaceRoot.test.ts — 工作区根目录解析单测
// 覆盖：resolveWorkspaceRoot 的多根索引取根、索引越界回退第一个根目录、空工作区返回 undefined。
// 该函数是 spawn cwd 兜底（dsh web 进程工作目录）的基础能力，纯函数无副作用，直接注入假数据验证。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveLastSessionKey, resolveWorkspaceRoot } from '../src/workspaceRoot';

test('resolveWorkspaceRoot 按索引取根', () => {
  const folders = [{ uri: { scheme: 'file', fsPath: '/a' } }, { uri: { scheme: 'file', fsPath: '/b' } }];
  assert.equal(resolveWorkspaceRoot(folders, 0), '/a');
  assert.equal(resolveWorkspaceRoot(folders, 1), '/b');
  assert.equal(resolveWorkspaceRoot(folders, 5), '/a'); // 越界回退第一个
  assert.equal(resolveWorkspaceRoot([], 0), undefined);
});

test('拒绝虚拟目录，仅在远端环境允许远端工作区', () => {
  const folders = [
    { uri: { scheme: 'memfs', fsPath: '/virtual' } },
    { uri: { scheme: 'file', fsPath: '/real' } },
    { uri: { scheme: 'untitled', fsPath: '/other' } },
    { uri: { scheme: 'vscode-remote', authority: 'ssh-remote+host', fsPath: '/remote' } },
    { uri: { scheme: 'file', authority: 'server', fsPath: '/share' } },
  ];
  assert.equal(resolveWorkspaceRoot(folders, 0), undefined);
  assert.equal(resolveWorkspaceRoot(folders, 1), '/real');
  assert.equal(resolveWorkspaceRoot(folders, 2), undefined);
  assert.equal(resolveWorkspaceRoot(folders, 3), undefined);
  assert.equal(resolveWorkspaceRoot(folders, 3, 'ssh-remote'), '/remote');
  assert.equal(resolveWorkspaceRoot(folders, 4), undefined);
});

test('远端类型必须完整匹配，拒绝混合类型、相似前缀和缺失字段，原始索引不变', () => {
  const folders = ['ssh-remote+host', 'wsl+Ubuntu', 'ssh-remote-dev+host', 'ssh-remote', '+host', 'ssh-remote+', '']
    .map((authority, i) => ({ uri: { scheme: 'vscode-remote', authority, fsPath: '/repo' + i } }));
  for (let i = 1; i < folders.length; i++) {
    assert.equal(resolveWorkspaceRoot(folders, i, 'ssh-remote'), undefined, folders[i].uri.authority);
  }
  assert.equal(resolveWorkspaceRoot(folders, 1, 'wsl'), '/repo1');
  assert.equal(resolveWorkspaceRoot(folders, folders.length, 'ssh-remote'), '/repo0');
});

test('会话键仅为空窗口保留空后缀，虚拟根和不匹配的远端跳过读写', () => {
  const folders = [
    { uri: { scheme: 'file', fsPath: '/local' } },
    { uri: { scheme: 'memfs', authority: 'a', fsPath: '/local' } },
    { uri: { scheme: 'memfs', authority: 'b', fsPath: '/local' } },
    { uri: { scheme: 'vscode-remote', authority: 'ssh-remote+host', fsPath: '/remote' } },
  ];
  assert.equal(resolveLastSessionKey([], 0), 'dsh.lastSessionId:');
  assert.equal(resolveLastSessionKey(folders, 0), 'dsh.lastSessionId:/local');
  assert.equal(resolveLastSessionKey(folders, 9), 'dsh.lastSessionId:/local');
  assert.equal(resolveLastSessionKey(folders, 1), undefined);
  assert.equal(resolveLastSessionKey(folders, 2), undefined);
  assert.equal(resolveLastSessionKey(folders, 3, 'wsl'), undefined);
  assert.equal(resolveLastSessionKey(folders, 3, 'ssh-remote'), 'dsh.lastSessionId:/remote');
});
