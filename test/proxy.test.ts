// test/proxy.test.ts — 本地代办代理的单元测试（假上游模拟 DSH 服务）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { createDshProxy, isPanelRequest, type ProxyTarget } from '../src/service/proxy';

/** 启动假上游（模拟 DSH：记录请求头、按路径回响应；upgrade 连接登记以便清理） */
type SeenHeaders = { host?: string; cookie?: string; origin?: string; secFetchSite?: string; referer?: string };
async function serveUpstream(
  handler: http.RequestListener,
  onUpgrade?: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void,
): Promise<{ server: http.Server; port: number; seen: SeenHeaders[]; upgradeSockets: Duplex[] }> {
  const seen: SeenHeaders[] = [];
  const upgradeSockets: Duplex[] = [];
  const server = http.createServer((req, res) => {
    seen.push({
      host: req.headers.host,
      cookie: req.headers.cookie,
      origin: req.headers.origin,
      secFetchSite: req.headers['sec-fetch-site'] as string | undefined,
      referer: req.headers.referer,
    });
    handler(req, res);
  });
  // upgrade 连接不归 closeAllConnections 管（Node 语义：升级后由用户负责），登记以便 closeUp 清理
  server.on('upgrade', (req, socket, head) => {
    upgradeSockets.push(socket);
    onUpgrade?.(req, socket, head);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: (server.address() as AddressInfo).port, seen, upgradeSockets };
}

/** 启动代办并返回访问地址 */
async function startProxy(getTarget: () => ProxyTarget | null): Promise<{ proxy: ReturnType<typeof createDshProxy>; base: string }> {
  const proxy = createDshProxy({ getTarget });
  await proxy.start();
  return { proxy, base: proxy.baseUrl };
}

/** 关闭假上游：手动销毁 upgrade 连接 + 断全部连接 + close，避免测试进程挂起 */
function closeUp(up: { server: http.Server; upgradeSockets: Duplex[] }): void {
  for (const s of up.upgradeSockets) s.destroy();
  up.server.closeAllConnections?.();
  up.server.close();
}

test('转发：Host 重写为上游、注入会话 cookie，路径/查询/方法原样', async () => {
  const up = await serveUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`host=${req.headers.host ?? ''} cookie=${req.headers.cookie ?? ''} url=${req.url}`);
  });
  const target = { url: `http://127.0.0.1:${up.port}`, cookie: 'dsh-auth-x=v1' };
  const { proxy, base } = await startProxy(() => target);
  try {
    const res = await fetch(`${base}some/path?a=1`);
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.ok(body.includes(`host=127.0.0.1:${up.port}`), `Host 应重写为上游 authority：${body}`);
    assert.ok(body.includes('cookie=dsh-auth-x=v1'), '应注入会话 cookie');
    assert.ok(body.includes('url=/some/path?a=1'), '路径查询应原样透传');
    // 上游视角只收到一次请求，且 Host 是上游地址（不是代办端口）
    assert.equal(up.seen.length, 1);
    assert.equal(up.seen[0].host, `127.0.0.1:${up.port}`);
    assert.equal(up.seen[0].cookie, 'dsh-auth-x=v1');
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('无会话 cookie 的目标：不注入 Cookie 头', async () => {
  const up = await serveUpstream((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}` }));
  try {
    await fetch(base);
    assert.equal(up.seen[0].cookie, undefined, '无 cookie 时不注入 Cookie 头');
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('剥离上游 set-cookie（iframe 不落 Strict cookie），其余响应头透传', async () => {
  const up = await serveUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'dsh-auth-x=v1; Path=/; HttpOnly', 'x-custom': 'yes' });
    res.end('{"ok":true}');
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}`, cookie: 'dsh-auth-x=v1' }));
  try {
    const res = await fetch(base);
    assert.equal(res.headers.get('x-custom'), 'yes');
    assert.equal(res.headers.get('set-cookie'), null, 'set-cookie 应被剥离');
    assert.equal(await res.text(), '{"ok":true}');
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('目标未就绪（getTarget=null）→ 503', async () => {
  const { proxy, base } = await startProxy(() => null);
  try {
    const res = await fetch(base);
    assert.equal(res.status, 503);
  } finally {
    await proxy.stop();
  }
});

test('剥离浏览器来源头（Origin/Sec-Fetch-Site/Referer）：DSH browser-trust fence 403 修复', async () => {
  // 用户实测回归：DSH 的 /api fence 要求 Origin.host === Host 且 Sec-Fetch-Site != cross-site；
  // 经代理后 Host 是真实 DSH 端口、Origin 是代理端口 → 403（设置页「加载提供方目录失败」、
  // 工作区/会话列表空白）。代理必须剥离这些头，让 fence 按「无来源信息请求」放行。
  const up = await serveUpstream((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}`, cookie: 'dsh-auth-x=v1' }));
  try {
    // 用原始 http.request 才能设置这些头（fetch 会过滤 forbidden headers）
    await new Promise<void>((resolve, reject) => {
      const u = new URL(base);
      const req = http.request(
        {
          hostname: u.hostname, port: u.port, path: '/api/whatever', method: 'GET',
          headers: {
            origin: base.slice(0, -1),
            'sec-fetch-site': 'cross-site',
            'sec-fetch-mode': 'cors',
            'sec-fetch-dest': 'empty',
            referer: `${base}index.html`,
          },
        },
        (res) => { res.resume(); res.on('end', () => resolve()); },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(up.seen.length, 1);
    assert.equal(up.seen[0].host, `127.0.0.1:${up.port}`, 'Host 仍应重写为上游 authority');
    assert.equal(up.seen[0].origin, undefined, 'Origin 必须被剥离（否则 fence 403）');
    assert.equal(up.seen[0].secFetchSite, undefined, 'Sec-Fetch-Site 必须被剥离（cross-site 会被 fence 拒绝）');
    assert.equal(up.seen[0].referer, undefined, 'Referer 一并剥离');
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('上游 401 → 透传的同时触发 onAuthFailure（会话失效自愈信号）', async () => {
  const up = await serveUpstream((_req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('dsh web authentication required; reopen the URL printed by dsh web.\n');
  });
  let failures = 0;
  const proxy = createDshProxy({
    getTarget: () => ({ url: `http://127.0.0.1:${up.port}`, cookie: 'dsh-auth-x=v1' }),
    onAuthFailure: () => { failures += 1; },
  });
  await proxy.start();
  try {
    const res = await fetch(proxy.baseUrl);
    assert.equal(res.status, 401, '401 应照常透传给客户端');
    assert.equal(await res.text(), 'dsh web authentication required; reopen the URL printed by dsh web.\n');
    assert.equal(failures, 1, '应恰好触发一次 onAuthFailure');
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('静默换证后仅重试一次 GET，不重放 POST，日志路由去除参数和标识符', async () => {
  let cookie = 'session=old';
  const calls: string[] = [];
  const routes: string[] = [];
  const up = await serveUpstream((req, res) => {
    calls.push(`${req.method} ${req.headers.cookie}`);
    res.writeHead(req.headers.cookie === 'session=1' && req.method === 'GET' ? 200 : 401);
    res.end('result');
  });
  const proxy = createDshProxy({
    getTarget: () => ({ url: `http://127.0.0.1:${up.port}`, cookie }),
    onAuthFailure: async (_, route) => { routes.push(route); cookie = `session=${routes.length}`; },
  });
  await proxy.start();
  try {
    const url = new URL('/api/chat/private?token=secret', proxy.baseUrl);
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url, { method: 'POST', body: 'send' })).status, 401);
    assert.equal((await fetch(url)).status, 401);
    assert.deepEqual(calls, ['GET session=old', 'GET session=1', 'POST session=1', 'GET session=2', 'GET session=3']);
    assert.deepEqual(routes, ['/api/chat', '/api/chat', '/api/chat']);
  } finally { await proxy.stop(); closeUp(up); }
});

test('POST 大请求体（1MB）完整透传', async () => {
  const big = Buffer.alloc(1024 * 1024, 0x5a); // 1MB
  const up = await serveUpstream((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      res.writeHead(200);
      res.end(`len=${body.length} eq=${body.equals(big) ? 'yes' : 'no'}`);
    });
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}` }));
  try {
    const res = await fetch(base, { method: 'POST', body: big });
    assert.equal(await res.text(), `len=${big.length} eq=yes`);
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('chunked 流式响应完整透传（SSE 场景）', async () => {
  const up = await serveUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: 1\n\n');
    setTimeout(() => {
      res.write('data: 2\n\n');
      res.end('data: 3\n\n');
    }, 30);
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}` }));
  try {
    const res = await fetch(base);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    assert.equal(await res.text(), 'data: 1\n\ndata: 2\n\ndata: 3\n\n');
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('WebSocket 升级透传（101 + 双向数据）', async () => {
  const up = await serveUpstream((_req, _res) => {}, (_req, socket) => {
    // 目标端：回 101，然后原样回显收到的字节
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(d));
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}` }));
  const proxyPort = new URL(base).port;
  try {
    const result = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(Number(proxyPort), '127.0.0.1', () => {
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${proxyPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      let buf = '';
      const timer = setTimeout(() => reject(new Error('WS 测试超时')), 3000);
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.includes('ping-echo')) {
          clearTimeout(timer);
          sock.destroy();
          resolve(buf);
        } else if (buf.includes('\r\n\r\n')) {
          // 101 已收到：发一帧文本测试回显
          sock.write('ping-echo');
        }
      });
      sock.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    assert.ok(result.includes('101 Switching Protocols'), '代理应透传 101');
    assert.ok(result.includes('ping-echo'), '升级后的双向数据应透传');
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

// —— 安全回归（审计 P0）：浏览器侧 CSRF / DNS rebinding 防线 ——
// 代理注入了 30 天会话 cookie，浏览器里任何网页只要能把请求发到该端口，就等价拿到面板权限。

test('Host 非本代理回环 authority → 403，且请求不触达上游（防 DNS rebinding）', async () => {
  const up = await serveUpstream((_req, res) => {
    res.writeHead(200);
    res.end('upstream');
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}`, cookie: 'dsh-auth-x=v1' }));
  const proxyPort = new URL(base).port;
  try {
    // DNS rebinding 的攻击页发来的 Host 是攻击者域名，不可能等于代理 authority
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port: Number(proxyPort), path: '/', headers: { host: `evil.example:${proxyPort}` } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
    assert.equal(up.seen.length, 0, '非法 Host 的请求不得转发到 DSH');
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('Origin 为外部站点 → 403（防跨站 CSRF）；同源 Origin 放行', async () => {
  const up = await serveUpstream((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}` }));
  const proxyPort = new URL(base).port;
  const request = (origin: string): Promise<number> => new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port: Number(proxyPort), path: '/api/x', method: 'POST', headers: { origin } },
      (res) => { res.resume(); resolve(res.statusCode ?? 0); },
    );
    req.on('error', reject);
    req.end('{}');
  });
  try {
    assert.equal(await request('https://evil.example'), 403, '外部 Origin 必须拒绝');
    assert.equal(await request(base.slice(0, -1)), 200, '同源 Origin 放行');
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('localhost 形式的面板 authority 放行', async () => {
  const up = await serveUpstream((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}` }));
  const proxyPort = new URL(base).port;
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port: Number(proxyPort), path: '/', headers: { host: `localhost:${proxyPort}` } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 200);
    assert.equal(up.seen.length, 1);
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('WebSocket 升级 Host 非法 → 403，且不触达上游', async () => {
  let upgraded = 0;
  const up = await serveUpstream(() => {}, (_req, socket) => {
    upgraded += 1;
    socket.destroy();
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}` }));
  const proxyPort = new URL(base).port;
  try {
    const text = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(Number(proxyPort), '127.0.0.1', () => {
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: evil.example:${proxyPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      let buf = '';
      const timer = setTimeout(() => reject(new Error('WS 拒绝测试超时')), 3000);
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.includes('\r\n\r\n')) {
          clearTimeout(timer);
          sock.destroy();
          resolve(buf);
        }
      });
      sock.on('close', () => {
        clearTimeout(timer);
        resolve(buf);
      });
      sock.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    assert.ok(text.startsWith('HTTP/1.1 403'), `应返回 403，实际：${text.slice(0, 40)}`);
    assert.equal(upgraded, 0, '非法 Host 的升级不得转发到上游');
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});

test('远程转发仅接受 VS Code 映射的回环地址和匹配的 Origin', () => {
  const mapped = 'http://localhost:45678/';
  const check = (host: string, origin?: string, url = mapped) =>
    isPanelRequest({ headers: { host, origin } }, 34141, url);
  assert.equal(isPanelRequest({ headers: { host: 'localhost:45678' } }, 34141), false);
  assert.equal(check('localhost:45678'), true);
  assert.equal(check('localhost:45678', 'http://localhost:45678'), true);
  assert.equal(check('127.0.0.1:34141', 'http://127.0.0.1:34141'), true);
  assert.equal(check('localhost:45679'), false);
  assert.equal(check('localhost:45678', 'http://127.0.0.1:34141'), false);
  assert.equal(check('localhost:45678', 'https://evil.example'), false);
  assert.equal(check('evil.example:45678', undefined, 'http://evil.example:45678/'), false);
  assert.equal(check('localhost:45678', undefined, 'https://localhost:45678/'), false);
  assert.equal(check('localhost:45678', undefined, 'invalid'), false);
});

test('跨端口 TCP 转发：HTTP 和 WebSocket 只接受当前映射', async () => {
  const up = await serveUpstream((_, res) => res.end('ok'), (_, socket) => {
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  const { proxy } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}/` }));
  const tunnel = net.createServer((client) => {
    const target = net.connect(proxy.port, '127.0.0.1');
    client.on('error', () => target.destroy()).on('close', () => target.destroy());
    target.on('error', () => client.destroy()).on('close', () => client.destroy());
    client.pipe(target).pipe(client);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      tunnel.once('error', reject).listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${(tunnel.address() as AddressInfo).port}`;
    const request = (upgrade: boolean) => new Promise<number | undefined>((resolve, reject) => {
      const headers = upgrade ? { Origin: origin, Connection: 'Upgrade', Upgrade: 'websocket' } : { Origin: origin };
      const req = http.get(origin, { agent: false, headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode);
      });
      req.on('error', reject).setTimeout(5000, () => req.destroy(new Error('转发超时')));
    });
    assert.equal(await request(false), 403);
    proxy.setPanelUrl(origin + '/');
    assert.equal(await request(false), 200);
    assert.equal(await request(true), 101);
    proxy.setPanelUrl(proxy.baseUrl);
    assert.equal(await request(true), 403);
    assert.equal(up.seen.length, 1);
    assert.equal(up.upgradeSockets.length, 1);
  } finally {
    tunnel.close();
    await proxy.stop();
    closeUp(up);
  }
});

test('面板关闭后代理释放上游事件流', { timeout: 5000 }, async () => {
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  const up = await serveUpstream((_, res) => {
    res.once('close', finish);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ready\n\n');
  });
  const { proxy, base } = await startProxy(() => ({ url: `http://127.0.0.1:${up.port}/` }));
  try {
    http.get(base, res => res.once('data', () => res.destroy()));
    await closed;
  } finally {
    await proxy.stop();
    closeUp(up);
  }
});
