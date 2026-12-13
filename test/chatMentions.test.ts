// test/chatMentions.test.ts — 「添加到对话」的 @ 引用格式回归
//
// 真机反馈（v0.5.1 图四）：右键文件夹 `test` 插入的是 `@test`，DSH 按文件引用解析，
// 打不开、也应用不上。DSH 的语法（dsh-file-reference/grammar + ui-reference/user-text-rules）：
// 文件夹必须以 '/' 结尾、含空白用成对引号。这里把这些口径固化，防止再退回 `@路径` 拼串。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatMention, formatMentions, formatSelectionReference, relativeToRoot, toPosixPath,
} from '../src/chatMentions';

test('toPosixPath：Windows 反斜杠统一成正斜杠', () => {
  assert.equal(toPosixPath('C:\\proj\\src\\a.ts'), 'C:/proj/src/a.ts');
  assert.equal(toPosixPath('/home/u/proj/a.ts'), '/home/u/proj/a.ts');
});

test('relativeToRoot：工作区内取相对路径，工作区外保留绝对路径', () => {
  assert.equal(relativeToRoot('/proj/src/a.ts', '/proj'), 'src/a.ts');
  assert.equal(relativeToRoot('/proj2/src/a.ts', '/proj'), '/proj2/src/a.ts');
  // Windows：分隔符与根尾斜杠都要归一
  assert.equal(relativeToRoot('D:\\work\\proj\\src\\a.ts', 'D:\\work\\proj\\'), 'src/a.ts');
  // 工作区根自身没有有意义的相对写法：保留绝对路径（与 DSH 的 relativizeToCwd 口径一致）
  assert.equal(relativeToRoot('/proj', '/proj'), '/proj');
  // 根未知：原样返回（只做分隔符归一）
  assert.equal(relativeToRoot('D:\\proj\\a.ts', undefined), 'D:/proj/a.ts');
});

test('formatMention：文件保持 @路径，文件夹补尾斜杠（修图四文件夹被当成文件）', () => {
  assert.equal(formatMention({ path: '/proj/src/a.ts', isDirectory: false }, '/proj'), '@src/a.ts');
  assert.equal(formatMention({ path: '/proj/test', isDirectory: true }, '/proj'), '@test/');
  // 已经带尾斜杠时不重复补
  assert.equal(formatMention({ path: '/proj/test/', isDirectory: true }, '/proj'), '@test/');
});

test('formatMention：含空白用成对引号（文件夹也闭合，否则 user-text-rules 解析不到）', () => {
  assert.equal(
    formatMention({ path: '/proj/my dir/a.ts', isDirectory: false }, '/proj'),
    '@"my dir/a.ts"',
  );
  assert.equal(
    formatMention({ path: '/proj/my dir', isDirectory: true }, '/proj'),
    '@"my dir/"',
  );
});

test('formatMention：含双引号/控制字符时放弃（DSH 无法表示，不生成假成功）', () => {
  assert.equal(formatMention({ path: '/proj/a"b.ts', isDirectory: false }, '/proj'), null);
  assert.equal(formatMention({ path: '/proj/a\nb.ts', isDirectory: false }, '/proj'), null);
});

test('formatMentions：批量生成并跳过无法表示的路径', () => {
  assert.deepEqual(formatMentions([
    { path: '/proj/src/a.ts', isDirectory: false },
    { path: '/proj/test', isDirectory: true },
    { path: '/proj/bad"name', isDirectory: false },
  ], '/proj'), ['@src/a.ts', '@test/']);
});

test('formatSelectionReference：单行写一个行号，冒号后留空格（@ 引用以空白为界）', () => {
  assert.equal(
    formatSelectionReference({ path: '/proj/src/a.ts', isDirectory: false }, 12, 12, '/proj'),
    '@src/a.ts: 12',
  );
  // 冒号紧贴路径会把 `:12` 吞进引用路径（user-text-rules 的 @ 不分隔），所以必须有空格
  assert.ok(/^@src\/a\.ts: 12$/u.test(
    formatSelectionReference({ path: '/proj/src/a.ts', isDirectory: false }, 12, 12, '/proj') ?? '',
  ));
});

test('formatSelectionReference：多行写成 起~止，含空白路径保留引号形态', () => {
  assert.equal(
    formatSelectionReference({ path: '/proj/src/a.ts', isDirectory: false }, 10, 20, '/proj'),
    '@src/a.ts: 10~20',
  );
  assert.equal(
    formatSelectionReference({ path: '/proj/my dir/a.ts', isDirectory: false }, 3, 5, '/proj'),
    '@"my dir/a.ts": 3~5',
  );
});

test('formatSelectionReference：行号非法或路径不可表示时返回 null', () => {
  const target = { path: '/proj/src/a.ts', isDirectory: false } as const;
  assert.equal(formatSelectionReference(target, 0, 3, '/proj'), null);
  assert.equal(formatSelectionReference(target, 5, 3, '/proj'), null);
  assert.equal(formatSelectionReference(target, 1.5, 3, '/proj'), null);
  assert.equal(formatSelectionReference({ path: '/proj/a"b.ts', isDirectory: false }, 1, 2, '/proj'), null);
});
