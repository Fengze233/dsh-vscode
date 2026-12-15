// src/service/desktopVersion.ts — 读取 DSH Desktop 安装包内的 DSH 版本
// Desktop 0.3 起 CLI 运行时被封装进 resources/app.asar，磁盘上没有可读的 package.json；
// 环境信息头若只查 cli 目录会永远显示「未知」。这里先查磁盘清单，再读 asar 内清单。
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** asar 头部 JSON 大小上限：正常 0.3 Desktop 约 6MB，防止异常文件导致大内存分配 */
const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;
/** 包清单大小上限：package.json 正常只有几 KB */
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

interface AsarFileNode {
  files?: Record<string, AsarFileNode>;
  offset?: string | number;
  size?: number;
  unpacked?: boolean;
  link?: string;
}

/** 读取并校验 package.json 中的 version；expectedName 用于避免误读同名版本的根清单 */
function versionFromPackageJson(text: string, expectedName?: string): string | null {
  try {
    const parsed = JSON.parse(text) as { name?: unknown; version?: unknown };
    if (typeof parsed.version !== 'string' || parsed.version === '') return null;
    if (expectedName !== undefined && parsed.name !== expectedName) return null;
    return parsed.version;
  } catch {
    return null;
  }
}

/** 从 asar 文件读取指定路径的普通文件内容；头部/偏移非法或文件被标记 unpacked 时返回 null */
function readAsarEntry(asarPath: string, segments: string[]): Buffer | null {
  let fd: number | null = null;
  try {
    const fileSize = statSync(asarPath).size;
    fd = openSync(asarPath, 'r');
    if (fileSize < 16) return null;
    const prefix = Buffer.alloc(16);
    if (readSync(fd, prefix, 0, 16, 0) !== 16) return null;
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    // 校验 asar 头部结构，避免把任意二进制文件当 JSON 分配大块内存
    if (headerSize < 16 || jsonSize <= 0 || jsonSize > MAX_ASAR_HEADER_BYTES) return null;
    const jsonBuf = Buffer.alloc(jsonSize);
    if (readSync(fd, jsonBuf, 0, jsonSize, 16) !== jsonSize) return null;
    let node = JSON.parse(jsonBuf.toString('utf8')) as AsarFileNode;
    for (const segment of segments) {
      const next = node.files?.[segment];
      if (next === undefined) return null;
      node = next;
    }
    if (node.unpacked === true || node.link !== undefined) return null;
    if (typeof node.size !== 'number' || node.size < 0 || node.size > MAX_PACKAGE_JSON_BYTES) return null;
    const offset = Number(node.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) return null;
    // asar 数据区从「8 字节 pickle 头 + headerSize」开始，文件偏移相对该位置
    const base = 8 + headerSize;
    if (base + offset + node.size > fileSize) return null;
    const buf = Buffer.alloc(node.size);
    if (readSync(fd, buf, 0, node.size, base + offset) !== node.size) return null;
    return buf;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* 关闭失败不影响结果 */ }
    }
  }
}

/**
 * 从 DSH Desktop 安装根读取 DSH 版本。
 * 顺序：resources/runtime/cli 下的包清单 → resources/app.asar 内的 CLI 清单 → Desktop 运行时清单。
 */
export function readDesktopDshVersion(desktopRoot: string): string | null {
  for (const rel of [
    join('resources', 'runtime', 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join('resources', 'runtime', 'cli', 'package.json'),
  ]) {
    try {
      const version = versionFromPackageJson(readFileSync(join(desktopRoot, rel), 'utf8'));
      if (version !== null) return version;
    } catch {
      /* 该候选不存在或不可读：继续 */
    }
  }
  const asarPath = join(desktopRoot, 'resources', 'app.asar');
  const asarCandidates: Array<{ segments: string[]; name?: string }> = [
    { segments: ['dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'], name: '@deepseek-ai/dsh' },
    // 某些打包版本只保留运行时聚合清单；name 校验避免把无关 package.json 当 DSH 版本
    { segments: ['dsh', 'package.json'], name: '@deepseek-ai/dsh-desktop-runtime' },
  ];
  for (const candidate of asarCandidates) {
    const buf = readAsarEntry(asarPath, candidate.segments);
    if (buf === null) continue;
    const version = versionFromPackageJson(buf.toString('utf8'), candidate.name);
    if (version !== null) return version;
  }
  return null;
}
