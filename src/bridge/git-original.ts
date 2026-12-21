// src/bridge/git-original.ts — 读取文件在 git HEAD 中的版本，作为 VS Code diff 的基线
// 只读、无副作用：git 不可用/不在工作区返回 null（调用方回退成直接打开文件）。
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
/** 大文件也放进内存（git show 的输出上限）；超过即视为不可读，回退打开文件 */
const MAX_BUFFER = 64 * 1024 * 1024;

/** Windows 8.3 短路径/大小写差异下比较同一目录用的归一化 */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const slashed = p.split(sep).join('/');
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  return norm(a) === norm(b);
}

/** 一个 git 工作区（可以是外层仓库，也可以是嵌套仓库/子模块）的最近提交摘要 */
export interface GitRepoHead {
  /** 短提交哈希 */
  head: string;
  /** 提交说明（第一行） */
  subject: string;
}

/**
 * 如果 absolutePath **本身就是** git 工作区根（典型：改动卡片里的嵌套仓库/gitlink 目录），
 * 返回当前 HEAD 的短哈希与提交说明；普通子目录、非 git 目录、空仓库或 git 不可用返回 null。
 *
 * 注意这与 {@link readGitOriginal} 的区别：这里只用于给「点击目录型改动」提供可读提示，
 * 不读取文件内容，也不会把外层仓库里的普通子目录误报成嵌套仓库（必须 show-toplevel == 该目录）。
 */
export async function describeNestedGitRepo(absolutePath: string): Promise<GitRepoHead | null> {
  let root: string;
  try {
    const { stdout } = await execFileAsync('git', ['-C', absolutePath, 'rev-parse', '--show-toplevel'], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 64 * 1024,
    });
    root = stdout.trim();
  } catch {
    return null;
  }
  if (root === '') return null;
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  if (!samePath(real(root), real(absolutePath))) return null;
  try {
    const { stdout } = await execFileAsync('git', ['-C', root, 'log', '-1', '--format=%h%x09%s'], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 64 * 1024,
    });
    const line = stdout.trim();
    if (line === '') return null;
    const tab = line.indexOf('\t');
    return tab >= 0
      ? { head: line.slice(0, tab), subject: line.slice(tab + 1) }
      : { head: line, subject: '' };
  } catch {
    return null; // 空仓库（还没有提交）等
  }
}

/**
 * 读一个绝对路径在 git HEAD 里的文本。
 *
 * @param absolutePath 绝对路径（win32 或 posix）
 * @returns HEAD 文本；`null` = 不是 git 工作区（或 git 不可用），`''` = 未跟踪（按新增处理）
 */
export async function readGitOriginal(absolutePath: string): Promise<string | null> {
  let root: string;
  try {
    const { stdout } = await execFileAsync('git', ['-C', dirname(absolutePath), 'rev-parse', '--show-toplevel'], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: MAX_BUFFER,
    });
    root = stdout.trim();
  } catch {
    return null; // 不是 git 工作区 / 没装 git：调用方回退为直接打开文件
  }
  if (root === '') return null;
  // git 在 Windows 上可能回 8.3 短路径（RUNNER~1），直接 relative 会把同一目录判成两处；
  // 两边都做一次 realpath（失败保留原值），保证比较的是真实路径。
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const rel = relative(real(root), real(absolutePath));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  // git 内部路径统一用 / 分隔
  const gitPath = rel.split(sep).join('/');
  try {
    const { stdout } = await execFileAsync('git', ['-C', root, 'show', `HEAD:${gitPath}`], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: MAX_BUFFER,
    });
    return stdout;
  } catch {
    // 文件未跟踪（HEAD 里没有）→ 基线为空，VS Code diff 显示为「新增」
    return '';
  }
}
