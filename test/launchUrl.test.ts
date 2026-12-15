// test/launchUrl.test.ts — dsh web 启动网址解析的单元测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  parseLaunchUrlLine, tokenFromLaunchUrl, pickLaunchUrl, localizeLaunchUrl, readBridgeLaunchUrl,
  parseExternalTarget,
} from '../src/service/launchUrl';

test('parseExternalTarget：完整启动网址保留 token，裸 host:port 与默认端口也能解析', () => {
  const token = 'ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI';
  assert.deepEqual(parseExternalTarget(`http://127.0.0.1:4000/?token=${token}`), {
    host: '127.0.0.1', port: 4000, launchUrl: `http://127.0.0.1:4000/?token=${token}`,
  });
  assert.deepEqual(parseExternalTarget('127.0.0.1:4000'), { host: '127.0.0.1', port: 4000, launchUrl: null });
  assert.deepEqual(parseExternalTarget('https://dsh.example.com/'), {
    host: 'dsh.example.com', port: 443, launchUrl: null,
  });
  assert.deepEqual(parseExternalTarget('http://[::1]:3080/'), { host: '[::1]', port: 3080, launchUrl: null });
});

test('parseExternalTarget：空值、非法协议、缺 host、非法端口返回 null', () => {
  assert.equal(parseExternalTarget(''), null);
  assert.equal(parseExternalTarget('   '), null);
  assert.equal(parseExternalTarget('file:///etc/passwd'), null);
  assert.equal(parseExternalTarget('javascript:alert(1)'), null);
  assert.equal(parseExternalTarget('http:///'), null);
  assert.equal(parseExternalTarget('http://127.0.0.1:99999/'), null);
});

test('parseLaunchUrlLine：0.1.2 鉴权行（带 token）→ 返回完整 URL', () => {
  const line = 'dsh web: http://127.0.0.1:3080/?token=ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI';
  assert.equal(parseLaunchUrlLine(line), line.slice('dsh web: '.length));
});

test('parseLaunchUrlLine：LAN 后缀同行时只取主 URL（不被并入）', () => {
  const line = 'dsh web: http://127.0.0.1:3080/?token=abc123 (LAN: http://192.168.1.5:3080/?token=abc123)';
  assert.equal(parseLaunchUrlLine(line), 'http://127.0.0.1:3080/?token=abc123');
});

test('parseLaunchUrlLine：0.1.1 及更早的裸地址行 → 返回 URL（无 token）', () => {
  assert.equal(parseLaunchUrlLine('dsh web: http://127.0.0.1:3080/'), 'http://127.0.0.1:3080/');
});

test('parseLaunchUrlLine：非 dsh web 行 / 噪音 → null', () => {
  assert.equal(parseLaunchUrlLine('[stdout] some other output'), null);
  assert.equal(parseLaunchUrlLine('dsh web: not-a-url'), null);
  assert.equal(parseLaunchUrlLine(''), null);
  assert.equal(parseLaunchUrlLine('dsh webx: http://127.0.0.1:1/'), null); // 前缀必须精确 `dsh web: `
});

test('tokenFromLaunchUrl：0.1.2 URL 提取 token', () => {
  assert.equal(
    tokenFromLaunchUrl('http://127.0.0.1:3080/?token=ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI'),
    'ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI',
  );
});

test('tokenFromLaunchUrl：无 token / 非法 token → null', () => {
  assert.equal(tokenFromLaunchUrl('http://127.0.0.1:3080/'), null);
  assert.equal(tokenFromLaunchUrl('http://127.0.0.1:3080/?token='), null);
  assert.equal(tokenFromLaunchUrl('http://127.0.0.1:3080/?token=!!bad!!'), null);
});

test('pickLaunchUrl：环回优先于 LAN，且端口须匹配', () => {
  const lan = 'http://192.168.1.5:3080/?token=abc';
  const loop = 'http://127.0.0.1:3080/?token=abc';
  assert.equal(pickLaunchUrl([lan, loop], 3080), loop);
  // 端口不匹配的候选被排除
  assert.equal(pickLaunchUrl([lan, loop], 3081), null);
  // 只有 LAN 候选且端口匹配：退而取之
  assert.equal(pickLaunchUrl([lan], 3080), lan);
});

test('pickLaunchUrl：localhost 也视为环回', () => {
  assert.equal(pickLaunchUrl(['http://192.168.1.5:1/?t=1', 'http://localhost:3080/?t=1'], 3080), 'http://localhost:3080/?t=1');
});

test('localizeLaunchUrl：--public-url 的公网地址改写到本地回环目标并保留 token', () => {
  const token = 'ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI';
  assert.equal(
    localizeLaunchUrl(`https://example.com/?token=${token}`, '127.0.0.1', 3080),
    `http://127.0.0.1:3080/?token=${token}`,
  );
  // 带路径前缀的反代地址也应回到本地根路径交换 token
  assert.equal(
    localizeLaunchUrl(`https://app.example/ui/?token=${token}`, 'localhost', 4000),
    `http://localhost:4000/?token=${token}`,
  );
});

test('localizeLaunchUrl：环回地址同端口改写为当前目标；不同端口视为残留输出', () => {
  const token = 'ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI';
  assert.equal(
    localizeLaunchUrl(`http://127.0.0.1:3080/?token=${token}`, '127.0.0.1', 3080),
    `http://127.0.0.1:3080/?token=${token}`,
  );
  assert.equal(localizeLaunchUrl(`http://127.0.0.1:3999/?token=${token}`, '127.0.0.1', 3080), null);
});

test('localizeLaunchUrl：无 token 时仅放行同端口环回地址，非法 URL/非 http(s) 返回 null', () => {
  assert.equal(localizeLaunchUrl('http://127.0.0.1:3080/', '127.0.0.1', 3080), 'http://127.0.0.1:3080/');
  assert.equal(localizeLaunchUrl('http://127.0.0.1:3999/', '127.0.0.1', 3080), null);
  assert.equal(localizeLaunchUrl('https://evil.example/', '127.0.0.1', 3080), null);
  assert.equal(localizeLaunchUrl('not a url', '127.0.0.1', 3080), null);
  assert.equal(localizeLaunchUrl('file:///etc/passwd?token=abc', '127.0.0.1', 3080), null);
  assert.equal(localizeLaunchUrl('javascript:alert(1)?token=abc', '127.0.0.1', 3080), null);
});

test('localizeLaunchUrl：IPv6 host 正确加方括号', () => {
  const token = 'ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI';
  assert.equal(
    localizeLaunchUrl(`https://example.com/?token=${token}`, '::1', 3080),
    `http://[::1]:3080/?token=${token}`,
  );
});

test('readBridgeLaunchUrl：解析端口匹配的合法记录，拒绝不匹配/非法/超大/读取失败', () => {
  const token = 'ZQpcwOGassFgG-SOxgnI4JSqJp5UmgVUqeo2rZzNYAI';
  const dshHome = join('home', 'u', '.dsh');
  const expectedPath = join(dshHome, '.vscode-launch-url-3080.json');
  const ok = readBridgeLaunchUrl(dshHome, 3080, (p) => {
    assert.equal(p, expectedPath);
    return JSON.stringify({ url: `https://example.com/?token=${token}`, port: 3080 });
  });
  assert.equal(ok, `https://example.com/?token=${token}`);

  assert.equal(readBridgeLaunchUrl(dshHome, 3080, () => JSON.stringify({ url: 'http://127.0.0.1:3080/?token=x', port: 3081 })), null);
  assert.equal(readBridgeLaunchUrl(dshHome, 3080, () => JSON.stringify({ url: 'file:///etc/passwd', port: 3080 })), null);
  assert.equal(readBridgeLaunchUrl(dshHome, 3080, () => 'not json'), null);
  assert.equal(readBridgeLaunchUrl(dshHome, 3080, () => `${JSON.stringify({ url: 'http://x/', port: 3080 })}${'x'.repeat(70_000)}`), null);
  assert.equal(readBridgeLaunchUrl(dshHome, 3080, () => { throw new Error('ENOENT'); }), null);
});
