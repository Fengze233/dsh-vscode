// test/panel/open-bridge-image.test.ts — 对话图片 data URL 解析（Open in VS Code 图片预览）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeImageDataUrl } from '../../src/panel/open-bridge-image';

test('decodeImageDataUrl：解析 base64 图片 data URL，并按 mime 给出扩展名', () => {
  const bytes = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
  const decoded = decodeImageDataUrl('data:image/png;base64,' + bytes.toString('base64'));
  assert.ok(decoded !== null);
  assert.equal(decoded!.ext, 'png');
  assert.deepEqual([...decoded!.bytes], [...bytes]);
  assert.equal(decodeImageDataUrl('data:image/jpeg;base64,' + bytes.toString('base64'))!.ext, 'jpg');
  assert.equal(decodeImageDataUrl('data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64'))!.ext, 'svg');
});

test('decodeImageDataUrl：拒绝非图片 / 非 base64 / 空内容', () => {
  assert.equal(decodeImageDataUrl('data:text/plain;base64,aGVsbG8='), null, '非图片 mime 应拒绝');
  assert.equal(decodeImageDataUrl('data:image/png,abc'), null, '非 base64 载荷应拒绝');
  assert.equal(decodeImageDataUrl('data:image/png;base64,'), null, '空内容应拒绝');
  assert.equal(decodeImageDataUrl('not-a-data-url'), null, '非 data URL 应拒绝');
});
