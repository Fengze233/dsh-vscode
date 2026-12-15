// test/detect.test.ts — 端口探测的单元测试（用本地假 HTTP 服务器）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { probeService, probeServiceDetail, findFreePort } from '../src/service/detect';

/** 启动本地 HTTP 服务器并返回 { server, port } */
async function serve(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const port = (server.address() as AddressInfo).port;
  return { server, port };
}

const DSH_HTML = '<!doctype html><html><head><script>window.__DSH_BOOT__ = {}</script></head><body></body></html>';
const OTHER_HTML = '<!doctype html><html><head><title>Nginx</title></head><body>hi</body></html>';
/** DSH ≥0.1.2 的鉴权 401 响应体（无 cookie 访问任何路径时返回，已对真实 dsh 0.1.2-rc.1 实测） */
const AUTH_401_BODY = 'dsh web authentication required; reopen the URL printed by dsh web.\n';
/** DSH ≥0.2.3 的 device pairing 401 页面（无 cookie 访问 / 时返回，0.3.0-rc.1 实测：不再含 "dsh web"） */
const PAIRING_401_HTML = '<!doctype html><html><head><title>Connect to this Host</title></head>'
  + '<body><dsh-device-pairing></dsh-device-pairing></body></html>';
/** DSH 0.3：带 Remote connection 的 Web profile 返回 HTML 登录页，不含字面量 `dsh web` */
const AUTH_HTML_401_BODY =
  '<!doctype html><html><head><title>Connect to this Host</title></head><body>' +
  '<form id="token-form" action="./" method="get"></form><dsh-device-pairing></dsh-device-pairing>' +
  '<script>(function enterAuthenticationPage(locales, exchangeQr = enterBrowser) {})()</script></body></html>';

test('首页含 __DSH_BOOT__ 标记 → dsh', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(DSH_HTML);
  });
  try {
    assert.equal(await probeService('127.0.0.1', port, 1000), 'dsh');
  } finally {
    server.close();
  }
});

test('401 且 body 为 DSH 鉴权提示 → dsh（DSH ≥0.1.2 带鉴权：服务在跑、需要登录，绝非端口被占）', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(AUTH_401_BODY);
  });
  try {
    assert.equal(await probeService('127.0.0.1', port, 1000), 'dsh');
  } finally {
    server.close();
  }
});

test('401 且 body 为 device pairing 页（<dsh-device-pairing>）→ dsh（DSH ≥0.2.3）', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAIRING_401_HTML);
  });
  try {
    assert.equal(await probeService('127.0.0.1', port, 1000), 'dsh');
  } finally {
    server.close();
  }
});

test('401 且 body 为当前 DSH 的 HTML 登录页 → dsh（0.3 起不再含 dsh web 字面量）', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
    res.end(AUTH_HTML_401_BODY);
  });
  try {
    assert.equal(await probeService('127.0.0.1', port, 1000), 'dsh');
  } finally {
    server.close();
  }
});

test('403 且 body 为 device pairing 页 → dsh（新版反代/安全策略同样不应误判）', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAIRING_401_HTML);
  });
  try {
    assert.equal(await probeService('127.0.0.1', port, 1000), 'dsh');
  } finally {
    server.close();
  }
});

test('401 但 body 不是 DSH 鉴权提示（如普通需要认证的站点）→ foreign', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('Unauthorized');
  });
  try {
    assert.equal(await probeService('127.0.0.1', port, 1000), 'foreign');
  } finally {
    server.close();
  }
});

test('403 且 body 含 DSH 字样 → dsh（/api 围栏拒绝也是“DSH 在运行”的信号）', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('forbidden: dsh web fence');
  });
  try {
    assert.equal(await probeService('127.0.0.1', port, 1000), 'dsh');
  } finally {
    server.close();
  }
});

test('有响应但不是 DSH → foreign', async () => {
  const { server, port } = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(OTHER_HTML);
  });
  try {
    assert.equal(await probeService('127.0.0.1', port, 1000), 'foreign');
  } finally {
    server.close();
  }
});

test('端口无监听 → down', async () => {
  // 先占一个端口再释放，确保该端口此刻无人监听
  const srv = net.createServer();
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((res) => srv.close(() => res()));
  assert.equal(await probeService('127.0.0.1', port, 1000), 'down');
});

test('响应超时 → down', async () => {
  // 只接受连接、永不响应，验证 AbortController 超时生效
  const srv = net.createServer(() => {
    /* 挂起连接，不发任何数据 */
  });
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  const port = (srv.address() as AddressInfo).port;
  try {
    assert.equal(await probeService('127.0.0.1', port, 200), 'down');
  } finally {
    srv.close();
  }
});

test('findFreePort：从 startPort+1 起找到第一个空闲端口', async () => {
  const calls: number[] = [];
  const probe = async (_host: string, port: number): Promise<'dsh' | 'foreign' | 'down'> => {
    calls.push(port);
    // 模拟 3081/3082 被占用，3083 空闲
    return port === 3083 ? 'down' : 'foreign';
  };
  const found = await findFreePort('127.0.0.1', 3080, 50, probe);
  assert.equal(found, 3083);
  assert.deepEqual(calls, [3081, 3082, 3083]); // 依序探测，找到即停
});

test('findFreePort：全部候选被占用返回 null', async () => {
  const probe = async (): Promise<'dsh' | 'foreign' | 'down'> => 'foreign';
  assert.equal(await findFreePort('127.0.0.1', 3080, 3, probe), null);
});

test('findFreePort：候选超出 65535 提前停止并返回 null', async () => {
  let calls = 0;
  const probe = async (): Promise<'dsh' | 'foreign' | 'down'> => {
    calls += 1;
    return 'foreign';
  };
  assert.equal(await findFreePort('127.0.0.1', 65535, 10, probe), null);
  assert.equal(calls, 0); // 65536 超出合法范围，一次都不探测
});

test('probeServiceDetail: 401 with dsh-device-pairing (DSH >=0.2.3 / 0.3.0) marks pairingSupported=true', async () => {
  const fakeFetch = (async () =>
    new Response('<!doctype html><html><body><dsh-device-pairing></dsh-device-pairing></body></html>', {
      status: 401,
      headers: { 'content-type': 'text/html' },
    })) as unknown as typeof fetch;
  assert.deepEqual(await probeServiceDetail('127.0.0.1', 3080, 1000, fakeFetch), {
    result: 'dsh',
    pairingSupported: true,
  });
  assert.equal(await probeService('127.0.0.1', 3080, 1000, fakeFetch), 'dsh');
});

test('probeServiceDetail: 401 with legacy dsh web text (0.2.2) marks pairingSupported=false', async () => {
  const fakeFetch = (async () =>
    new Response('dsh web authentication required; reopen the URL printed by dsh web.', {
      status: 401,
      headers: { 'content-type': 'text/plain' },
    })) as unknown as typeof fetch;
  assert.deepEqual(await probeServiceDetail('127.0.0.1', 3080, 1000, fakeFetch), {
    result: 'dsh',
    pairingSupported: false,
  });
});
