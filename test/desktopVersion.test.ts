// test/desktopVersion.test.ts — Desktop asar 版本探测的单元测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readDesktopDshVersion } from '../src/service/desktopVersion';

/** 构造最小合法 asar：单个文件入口，用于验证头部/偏移/JSON 解析 */
function writeFakeAsar(asarPath: string, entryPath: string, content: string): void {
  const parts = entryPath.split('/');
  const leaf = { size: Buffer.byteLength(content), offset: '0' };
  let node: Record<string, unknown> = leaf;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    node = { files: { [parts[i]]: node } };
  }
  const json = Buffer.from(JSON.stringify(node), 'utf8');
  // 真实 asar 的 headerSize 覆盖 8 字节 pickle 头 + JSON + 4 字节对齐填充
  const padding = Buffer.alloc((4 - ((16 + json.length) % 4)) % 4);
  const headerSize = 8 + json.length + padding.length;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(headerSize - 4, 8);
  prefix.writeUInt32LE(json.length, 12);
  writeFileSync(asarPath, Buffer.concat([prefix, json, padding, Buffer.from(content, 'utf8')]));
}

test('readDesktopDshVersion 从 cli 目录 package.json 读取版本', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-'));
  try {
    const dir = join(root, 'resources', 'runtime', 'cli', 'node_modules', '@deepseek-ai', 'dsh');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' }));
    assert.equal(readDesktopDshVersion(root), '0.3.0-rc.2');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readDesktopDshVersion 从 app.asar 的 CLI 清单读取版本（issue #56）', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-'));
  try {
    const dir = join(root, 'resources');
    mkdirSync(dir, { recursive: true });
    writeFakeAsar(
      join(dir, 'app.asar'),
      'dsh/node_modules/@deepseek-ai/dsh/package.json',
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' }),
    );
    assert.equal(readDesktopDshVersion(root), '0.3.0-rc.2');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readDesktopDshVersion 支持 asar 内 Desktop 运行时清单', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-'));
  try {
    const dir = join(root, 'resources');
    mkdirSync(dir, { recursive: true });
    writeFakeAsar(
      join(dir, 'app.asar'),
      'dsh/package.json',
      JSON.stringify({ name: '@deepseek-ai/dsh-desktop-runtime', version: '0.3.0' }),
    );
    assert.equal(readDesktopDshVersion(root), '0.3.0');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readDesktopDshVersion 忽略损坏/不匹配的 asar 并返回 null', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-'));
  try {
    const dir = join(root, 'resources');
    mkdirSync(dir, { recursive: true });
    writeFakeAsar(join(dir, 'app.asar'), 'dsh/package.json', JSON.stringify({ name: 'other', version: '9.9.9' }));
    assert.equal(readDesktopDshVersion(root), null);
    writeFileSync(join(dir, 'app.asar'), 'not an asar');
    assert.equal(readDesktopDshVersion(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
