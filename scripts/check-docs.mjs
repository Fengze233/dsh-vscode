// 检查入口文档及其本地链接，不访问外部站点。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import assert from 'node:assert/strict';

const read = file => readFileSync(file, 'utf8');
const pairs = ['README', 'CONTRIBUTING', 'docs/guide'];
const files = ['SECURITY.md', 'CODE_OF_CONDUCT.md', 'docs/development.md'];
for (const base of pairs) {
  const en = base + '.md';
  const zh = base + '.zh.md';
  files.push(en, zh);
  const refs = file => [...new Set(read(file).match(/\bdsh\.[a-zA-Z][\w.]*/g) ?? [])].sort();
  assert.deepEqual(refs(en), refs(zh), base + ' 双语设置需同步');
}
for (const file of files) {
  for (const [, href] of read(file).matchAll(/\]\(([^)]+)\)/g)) {
    if (/^https?:/.test(href)) continue;
    const [path, anchor] = href.split('#');
    const dest = path ? resolve(dirname(file), path) : file;
    assert.ok(existsSync(dest), file + ' 链接缺失 ' + href);
    if (anchor) {
      const headings = [...read(dest).matchAll(/^#+ (.+)$/gm)].map(([, h]) =>
        h.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'));
      assert.ok(headings.includes(decodeURIComponent(anchor)), file + ' 锚点缺失 ' + href);
    }
  }
}
console.log('已检查 ' + files.length + ' 份文档及本地链接');
