// src/bridge/diff-sides.ts — 把 DSH turn 快照比较（/api/changes.diff 的 hunks）还原成两侧文本
// DSH 的 diff 只给 hunk（改前/改后两侧是否存在的布尔 + 行级差异），不给完整文件；
// 这里用「磁盘当前内容」当改后侧，反向套用 hunk 得到改前侧；套不上（文件在回合后又被改过、
// 行内容不一致等）就返回 null，由调用方退回 git HEAD 基线，绝不展示错位的 diff。
export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface TextChangesDiff {
  kind: 'text';
  before: boolean;
  after: boolean;
  coarse: boolean;
  hunks: DiffHunk[];
}

/** 一次比较最多接受的行数（超过则放弃，退回 git 基线） */
const MAX_DIFF_LINES = 20000;

/** 统一换行：DSH 快照按 LF 记录，磁盘文件可能是 CRLF */
export function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function isHunk(value: unknown, remaining: number): value is DiffHunk {
  if (value === null || typeof value !== 'object') return false;
  const hunk = value as Partial<DiffHunk>;
  if (!Number.isInteger(hunk.oldStart) || !Number.isInteger(hunk.oldLines)
    || !Number.isInteger(hunk.newStart) || !Number.isInteger(hunk.newLines)) return false;
  return Array.isArray(hunk.lines) && hunk.lines.length <= remaining
    && hunk.lines.every((line) => typeof line === 'string' && /^[ +-]/.test(line));
}

/**
 * 把 hunk 反向套用到「改后内容」上，得到改前内容。
 *
 * @param hunks DSH 的 hunk 列表（按文件顺序）
 * @param afterText 改后侧全文（磁盘当前内容，已做换行统一）
 * @returns 改前全文；hunk 与内容对不上时返回 null（不猜、不展示错位 diff）
 */
export function reverseApplyHunks(hunks: DiffHunk[], afterText: string): string | null {
  const afterLines = normalizeText(afterText).split('\n');
  const out: string[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    const start = hunk.newStart - 1;
    if (!Number.isInteger(start) || start < cursor || start > afterLines.length) return null;
    while (cursor < start) out.push(afterLines[cursor++]);
    let consumed = 0;
    for (const line of hunk.lines) {
      const kind = line[0];
      const text = line.slice(1);
      if (kind === '+') {
        if (cursor >= afterLines.length || afterLines[cursor] !== text) return null;
        cursor += 1;
        consumed += 1;
      } else if (kind === ' ') {
        if (cursor >= afterLines.length || afterLines[cursor] !== text) return null;
        out.push(text);
        cursor += 1;
        consumed += 1;
      } else if (kind === '-') {
        out.push(text);
      } else {
        return null;
      }
    }
    if (consumed !== hunk.newLines) return null;
  }
  while (cursor < afterLines.length) out.push(afterLines[cursor++]);
  return out.join('\n');
}

/**
 * 整个文件被删除（after === false）时，从 hunk 的改前侧恢复全文。
 * 只在 hunk 覆盖整个文件（oldStart 从 1 连续往下）时成功，否则返回 null。
 */
export function hunkBeforeText(hunks: DiffHunk[]): string | null {
  const out: string[] = [];
  let expectedStart = 1;
  for (const hunk of hunks) {
    if (hunk.oldStart !== expectedStart || !Number.isInteger(hunk.oldLines) || hunk.oldLines < 0
      || out.length + hunk.oldLines > MAX_DIFF_LINES) return null;
    const end = out.length + hunk.oldLines;
    for (const line of hunk.lines) {
      const kind = line[0];
      if (kind === '+') continue;
      if ((kind !== ' ' && kind !== '-') || out.length >= end) return null;
      out.push(line.slice(1));
    }
    if (out.length !== end) return null;
    expectedStart += hunk.oldLines;
  }
  return out.length === 0 ? null : out.join('\n');
}

/**
 * 计算 DSH turn 快照的两侧文本。
 *
 * @param diff DSH 的文本比较（`before` / `after` 表示该侧是否存在）
 * @param currentText 磁盘当前内容（文件不存在时为 null）
 * @returns `{ before, after }`，或 null（无法可靠还原，调用方退回 git 基线）
 */
export function computeDiffSides(
  diff: Pick<TextChangesDiff, 'before' | 'after' | 'hunks'>,
  currentText: string | null,
): { before: string; after: string } | null {
  if (diff === null || typeof diff !== 'object') return null;
  if (typeof diff.before !== 'boolean' || typeof diff.after !== 'boolean') return null;
  if (!Array.isArray(diff.hunks) || diff.hunks.length === 0 || diff.hunks.length > MAX_DIFF_LINES) return null;
  let remaining = MAX_DIFF_LINES;
  for (const hunk of diff.hunks) {
    if (!isHunk(hunk, remaining)) return null;
    remaining -= hunk.lines.length;
  }

  // 本轮新增：改前是一张白纸
  if (diff.before === false && diff.after === true) {
    return currentText === null ? null : { before: '', after: normalizeText(currentText) };
  }
  // 本轮删除：从 hunk 恢复改前全文，改后为空
  if (diff.before === true && diff.after === false) {
    const before = hunkBeforeText(diff.hunks);
    return before === null ? null : { before, after: '' };
  }
  // 两侧都在：改后 = 磁盘当前内容，改前 = 反向套用 hunk
  if (diff.before === true && diff.after === true) {
    if (currentText === null) return null;
    const after = normalizeText(currentText);
    const before = reverseApplyHunks(diff.hunks, after);
    return before === null ? null : { before, after };
  }
  return null;
}
