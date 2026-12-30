// test/bridge/diff-sides.test.ts — DSH turn 快照 hunk → 两侧文本 的单测
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDiffSides,
  hunkBeforeText,
  normalizeText,
  reverseApplyHunks,
  type DiffHunk,
  type TextChangesDiff,
} from '../../src/bridge/diff-sides';

/** 构造一个 hunk（lines 自带前缀） */
function hunk(oldStart: number, oldLines: number, newStart: number, newLines: number, lines: string[]): DiffHunk {
  return { oldStart, oldLines, newStart, newLines, lines };
}

function diff(before: boolean, after: boolean, hunks: DiffHunk[]): TextChangesDiff {
  return { kind: 'text', before, after, coarse: false, hunks };
}

test('computeDiffSides：修改文件 → 反向套用 hunk 得到改前内容', () => {
  // a\nb\nc\n → a\nB\nc\n
  const h = hunk(1, 3, 1, 3, [' a', '-b', '+B', ' c']);
  assert.deepEqual(computeDiffSides(diff(true, true, [h]), 'a\nB\nc\n'), { before: 'a\nb\nc\n', after: 'a\nB\nc\n' });
});

test('computeDiffSides：本轮新增（before=false）→ 改前为空、改后为当前内容', () => {
  const h = hunk(0, 0, 1, 2, ['+x', '+y']);
  assert.deepEqual(computeDiffSides(diff(false, true, [h]), 'x\ny\n'), { before: '', after: 'x\ny\n' });
});

test('computeDiffSides：本轮删除（after=false）→ 从 hunk 恢复改前全文、改后为空', () => {
  const h = hunk(1, 2, 0, 0, [' a', '-b']);
  assert.deepEqual(computeDiffSides(diff(true, false, [h]), null), { before: 'a\nb', after: '' });
  // 不覆盖整个文件（oldStart 不从 1 开始 / 有缺口）→ 无法可靠恢复
  assert.equal(hunkBeforeText([hunk(2, 2, 0, 0, [' a', '-b'])]), null);
});

test('删除时逐段核对旧侧行数，新增行不计入，拒绝缺行、多行和累计超限', () => {
  const first = hunk(1, 2, 0, 0, [' one', '+new', '-two']);
  const second = hunk(3, 1, 0, 0, ['-three']);
  assert.equal(hunkBeforeText([first, second]), 'one\ntwo\nthree');
  assert.equal(computeDiffSides(diff(true, false, [hunk(1, 2, 0, 0, ['-one'])]), null), null);
  assert.equal(hunkBeforeText([first, { ...second, lines: [' one', '-extra'] }]), null);
  assert.equal(hunkBeforeText([first, hunk(3, 19999, 0, 0, Array(19999).fill('-x'))]), null);
});

test('computeDiffSides：hunk 与当前内容对不上 → null（不展示错位 diff）', () => {
  const h = hunk(1, 2, 1, 2, [' a', '-b', '+c']);
  assert.equal(reverseApplyHunks([h], 'a\nzzz\n'), null);
  assert.equal(computeDiffSides(diff(true, true, [h]), 'a\nzzz\n'), null);
  // 完全没有 hunk / 形状非法
  assert.equal(computeDiffSides(diff(true, true, []), 'x'), null);
  assert.equal(computeDiffSides(diff(true, true, [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['?x'] }]), 'x'), null);
  assert.equal(computeDiffSides(diff(true, true, [null as unknown as DiffHunk]), 'x'), null);
});

test('computeDiffSides：CRLF 磁盘内容先归一成 LF 再比较', () => {
  const h = hunk(1, 2, 1, 2, [' a', '-b', '+c']);
  assert.deepEqual(computeDiffSides(diff(true, true, [h]), 'a\r\nc\r\n'), { before: 'a\nb\n', after: 'a\nc\n' });
  assert.equal(normalizeText('x\r\ny'), 'x\ny');
  // 新增文件同样归一
  assert.deepEqual(computeDiffSides(diff(false, true, [hunk(0, 0, 1, 1, ['+z'])]), 'z\r\n'), { before: '', after: 'z\n' });
});

test('computeDiffSides：文件声明为修改但当前读不到（非 null 之外）→ null', () => {
  const h = hunk(1, 1, 1, 1, [' a', '+b']);
  assert.equal(computeDiffSides(diff(true, true, [h]), null), null);
});
