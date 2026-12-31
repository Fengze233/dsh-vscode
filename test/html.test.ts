// test/html.test.ts — 面板占位页模板的单元测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { initI18n, t } from '../src/i18n';
import { loadingPage, errorPage, disconnectedPage, stoppedPage, readyPage, remoteDisabledPage, authRequiredPage, type PageCtx } from '../src/panel/html';

function ctx(): PageCtx {
  return { nonce: 'abc123', cspSource: 'vscode-webview:', frameHosts: ['http://127.0.0.1:3080'] };
}

test('loadingPage 包含加载动画与本地化文案', () => {
  initI18n('zh-cn');
  const html = loadingPage(t, ctx());
  assert.ok(html.includes('spinner'));
  assert.ok(html.includes(t('panel.loading')));
});

test('loadingPage 按服务状态显示对应文案（停止中不再显示「启动中」）', () => {
  initI18n('en');
  const stopping = loadingPage(t, ctx(), 'panel.stopping');
  assert.ok(stopping.includes('spinner'));
  assert.ok(stopping.includes(t('panel.stopping')));
  assert.ok(!stopping.includes(t('panel.loading')), '停止中不得显示启动文案');
  assert.ok(loadingPage(t, ctx(), 'panel.waiting').includes(t('panel.waiting')));
  assert.ok(loadingPage(t, ctx(), 'panel.detecting').includes(t('panel.detecting')));
});

test('errorPage 包含重试按钮并转义消息中的 HTML', () => {
  initI18n('en');
  const html = errorPage(t, ctx(), '<script>alert(1)</script>');
  assert.ok(html.includes('data-action="retry"'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('disconnectedPage 与 stoppedPage 都包含重连按钮', () => {
  const d = disconnectedPage(t, ctx());
  const s = stoppedPage(t, ctx());
  assert.ok(d.includes('data-action="reconnect"'));
  assert.ok(s.includes('data-action="reconnect"'));
});

test('issue #61：connectExternal 按钮只在显式开启时渲染到失败/停止占位页', () => {
  initI18n('en');
  const off = errorPage(t, ctx(), 'boom');
  assert.ok(!off.includes('data-action="connectExternal"'));
  const on = errorPage(t, ctx(), 'boom', { connectExternal: true });
  assert.ok(on.includes('data-action="connectExternal"'));
  assert.ok(on.includes(t('panel.connectExternal')));
  assert.ok(disconnectedPage(t, ctx(), { connectExternal: true }).includes('data-action="connectExternal"'));
  assert.ok(stoppedPage(t, ctx(), { connectExternal: true }).includes('data-action="connectExternal"'));
});

test('readyPage 包含目标地址 iframe 且无 sandbox 属性', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx());
  assert.ok(html.includes('id="dsh-frame"'));
  assert.ok(html.includes('class="frame"'));
  assert.ok(html.includes('src="http://127.0.0.1:3080/"'));
  assert.ok(!html.includes('sandbox'));
});

test('readyPage 为跨源 iframe 声明 clipboard-write 权限', () => {
  // VS Code webview 与 DSH 页面跨源：不声明 allow="clipboard-write" 时，
  // DSH 代码块复制按钮的 navigator.clipboard.writeText 会被 Permissions Policy 拦截。
  const html = readyPage('http://127.0.0.1:3080/', ctx());
  assert.ok(html.includes('allow="clipboard-write; microphone"'), 'iframe 需同时放行剪贴板写入与麦克风');
});

test('readyPage 启用桥接时注入握手脚本', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  // 握手脚本标记与 token 均需出现在产物中（脚本会向 iframe 下发 bridgeHello）
  assert.ok(html.includes('dsh-bridge-handshake'));
  assert.ok(html.includes('tok123'));
});

function panelHandshake(bootstrapWorkspace = false) {
  const origin = 'http://127.0.0.1:3080';
  const html = readyPage(origin, ctx(), { token: 'tok', enabled: true, workspaceRoot: '/proj', bootstrapWorkspace });
  const start = html.indexOf('// dsh-bridge-handshake');
  const down: any[] = [];
  const up: any[] = [];
  let receive!: (e: unknown) => void;
  const frame = { contentWindow: { postMessage: (m: unknown) => down.push(m) }, onload: () => {} };
  const window = { location: { origin: 'vscode-webview://current', protocol: 'vscode-webview:' },
    addEventListener: (_: string, listener: typeof receive) => { receive = listener; } };
  runInNewContext(html.slice(start, html.indexOf('</script>', start)), {
    URL, window, vscode: { postMessage: (m: unknown) => up.push(m) },
    document: { getElementById: () => frame, querySelector: () => null },
    setInterval: () => 1, clearInterval: () => {},
  });
  const send = (data: unknown, source: unknown = frame.contentWindow, from = origin) =>
    receive({ data, source, origin: from });
  return { down, up, frame, send, window };
}

test('工作区绑定回执后重握手和 iframe 重载都不再请求绑定', () => {
  for (const ok of [true, false]) {
    const { down, up, frame, send } = panelHandshake(true);
    const ack = { kind: 'workspaceBootstrapAck', ok };
    assert.equal(down[0].bootstrapWorkspace, true);
    send(ack, frame.contentWindow, 'https://wrong.example');
    send({ kind: 'bridgeReady' });
    assert.equal(down[1].bootstrapWorkspace, true);
    send(ack);
    send(ack);
    send({ kind: 'bridgeReady' });
    frame.onload();
    assert.equal(down[2].bootstrapWorkspace, false);
    assert.equal(down[3].bootstrapWorkspace, false);
    assert.equal(up.filter(m => m.type === 'bridgeWorkspaceBootstrapAck').length, 1);
  }
});

test('对话图片只转发当前代次的请求，旧桥接握手后仍可打开图片', () => {
  const { down, up, frame, send } = panelHandshake();
  const generation = down[0].generation;
  const image = { kind: 'openImage', dataUrl: 'data:image/png;base64,AA==' };
  send(image);
  send({ kind: 'bridgeAck', ok: true, generation });
  send(image);
  send({ ...image, generation });
  frame.onload();
  send({ kind: 'bridgeAck', ok: true });
  send({ ...image, generation });
  send(image);
  assert.deepEqual(up.map(m => m.type), [
    'bridgeAck', 'bridgeOpenImage', 'bridgeReset', 'bridgeAck', 'bridgeOpenImage',
  ]);
});

test('面板仅转发当代握手后的精确请求，过滤错误来源和过期回执', () => {
  const { down, up, frame, send, window } = panelHandshake();
  const { generation, exactOpenFile } = down[0];
  assert.equal(exactOpenFile, 1);
  const open = { kind: 'openFile', version: 2, requestId: 'r', generation,
    request: { path: 'x', line: 2, endLine: 4, kind: 'file' } };
  send(open);
  const ack = { kind: 'bridgeAck', ok: true, generation };
  send(ack, {});
  send(ack, frame.contentWindow, 'https://bad.example');
  send(ack, frame.contentWindow, 'vscode-webview://different');
  send(ack, frame.contentWindow, 'https://localhost:3080');
  send(ack, frame.contentWindow, 'http://localhost:3081');
  assert.equal(up.length, 0);
  send(ack, frame.contentWindow, 'vscode-webview://current');
  send(open, frame.contentWindow, 'http://localhost:3080');
  assert.equal(up[1].type, 'bridgeOpenFile');
  assert.equal(up[1].endLine, 4);
  const reply = { type: 'bridgeOpenFileAck', generation, requestId: 'r', ok: true };
  send(reply);
  assert.equal(down.length, 1);
  send(reply, window);
  assert.equal(down[1].kind, 'openFileAck');
  frame.onload();
  assert.notEqual(down[2].generation, generation);
  assert.equal(up[2].type, 'bridgeReset');
  send(ack);
  send(open);
  send(reply, window);
  assert.equal(down.length, 3);
  assert.equal(up.length, 3);
  send({ kind: 'bridgeAck', ok: true });
  send(open);
  send({ kind: 'openFile', path: 'legacy.ts' });
  assert.equal(up.length, 5);
  assert.equal(up[4].path, 'legacy.ts');
  send({ kind: 'bridgeReady' }, frame.contentWindow, 'vscode-webview://different');
  assert.equal(down.length, 3);
  send({ kind: 'bridgeReady' });
  assert.equal(down[3].kind, 'bridgeHello');
  assert.notEqual(down[3].generation, down[2].generation);
  send({ ...ack, generation: down[3].generation });
  send({ ...open, generation: down[3].generation });
  assert.equal(up.at(-1).type, 'bridgeOpenFile');
});

test('readyPage 握手脚本包含上行 bridgeHello 发送', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  // 脚本执行即向 iframe 发送 bridgeHello 握手消息（携带 token）
  assert.ok(html.includes("kind: 'bridgeHello'"), '应发送 bridgeHello');
  assert.ok(html.includes('token: TOKEN'), '握手消息应携带 token');
  // 不应再包含下行 syncWorkspace 转发逻辑（工作区同步已移除）
  assert.ok(!html.includes('syncWorkspace'), '脚本不应包含 syncWorkspace 下行转发');
});

test('readyPage 握手脚本：hello 循环不依赖 iframe load 事件（issue #13-4：快加载会错过事件）', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  const scriptStart = html.indexOf('dsh-bridge-handshake');
  const script = html.slice(scriptStart);
  // 不再通过 iframeEl.addEventListener('load', …) 启动 hello（事件可能在脚本注册前已过）
  assert.ok(!/iframeEl\.addEventListener\('load'/.test(script), 'hello 不得挂在 load 事件上');
  // 脚本执行即发送：sendHello() 立即调用（无 load 包裹）
  assert.ok(/sendHello\(\);\s*\n\s*const helloRetry/.test(script), '脚本执行即启动 hello 重试循环');
  // 收到 bridgeAck 前每 250ms 重发，最长 15 秒（60 次），覆盖 remote/慢 boot
  assert.ok(script.includes('helloAttempts > 60'), '重试上限应覆盖 15 秒');
  assert.ok(script.includes('bridgeAcked || helloAttempts > 60'), '收到回执应停止重试');
});

test('readyPage 握手脚本：下行 postMessage 使用 targetOrigin *（issue #13-1：SW 重写 origin 会让具名 origin 抛错）', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  // hello 与四类回执转发（copyTextAck/readTextAck/saveImageAck/deleteImagesAck）共 5 处下行
  const countStar = html.split(", '*')").length - 1;
  assert.ok(countStar >= 5, `下行 postMessage 应全部为 *，实际 ${countStar} 处`);
  // v0.5.1：hello 增加了 workspaceRoot / bootstrapWorkspace 两个字段，仍必须是 targetOrigin '*'
  assert.ok(
    /postMessage\(\{[\s\S]*?kind: 'bridgeHello', token: TOKEN, imageFallback: IMAGE_FALLBACK,[\s\S]*?\}, '\*'\);/.test(html),
    'hello 应带 imageFallback/工作区字段且 targetOrigin 为 *',
  );
  // 回归防线：绝不能再以 iframeSrc 推导的 origin 作 targetOrigin（SW 重写下 postMessage 抛错）
  assert.ok(!html.includes('}, iframeSrc)'), '不得再以 iframeSrc 为 targetOrigin');
});

test('readyPage 握手脚本：上行来源校验兼容 SW 重写与 loopback 互换（source 仍必查）', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  assert.ok(html.includes("e.source !== iframeEl.contentWindow || !isAllowedBridgeOrigin(e.origin)"),
    '上行必须同时校验 source 与来源 origin');
  assert.ok(html.includes("o === window.location.origin"), '仅放行当前面板载体 origin');
  assert.ok(html.includes('isAllowedBridgeOrigin'), '应存在来源判定函数');
  // 不再以「与 iframe.src 推导 origin 严格相等」作为唯一放行条件
  assert.ok(!html.includes('e.origin !== ALLOWED_ORIGIN || e.source'), '旧的严格相等校验应被替换');
});

test('readyPage 握手脚本包含剪贴板桥接的上下行转发', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  // 上行：iframe 的 copyText → vscode.postMessage(bridgeCopyText)
  assert.ok(html.includes("kind === 'copyText'"), '应转发 iframe 的 copyText 上行消息');
  assert.ok(html.includes("type: 'bridgeCopyText'"), '应向扩展宿主发送 bridgeCopyText');
  // 下行：扩展宿主 bridgeCopyTextAck → iframe 的 copyTextAck
  assert.ok(html.includes("type === 'bridgeCopyTextAck'"), '应接收扩展宿主的剪贴板回执');
  assert.ok(html.includes("kind: 'copyTextAck'"), '应把回执转发为 iframe 的 copyTextAck');
});

test('readyPage 握手脚本包含剪贴板读取（粘贴兜底）的上下行转发', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  // 上行：iframe 的 readText → vscode.postMessage(bridgeReadText)
  assert.ok(html.includes("kind === 'readText'"), '应转发 iframe 的 readText 上行消息');
  assert.ok(html.includes("type: 'bridgeReadText'"), '应向扩展宿主发送 bridgeReadText');
  // 下行：扩展宿主 bridgeReadTextAck → iframe 的 readTextAck（携带 text）
  assert.ok(html.includes("type === 'bridgeReadTextAck'"), '应接收扩展宿主的读取回执');
  assert.ok(html.includes("kind: 'readTextAck'"), '应把回执转发为 iframe 的 readTextAck');
  assert.ok(html.includes('typeof d.text === \'string\''), '回执应透传剪贴板文本');
});

test('readyPage 会把外层与 DSH 页面的焦点上报为 panelFocus', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  assert.ok(html.includes("window.addEventListener('focus', () => vscode.postMessage({ type: 'panelFocus' }))"),
    '外层 webview 获得焦点应上报 panelFocus');
  assert.ok(html.includes("kind === 'panelFocus'"), '应接收 iframe 的 panelFocus');
  assert.ok(html.includes("type: 'panelFocus'"), '应转发 panelFocus 给扩展宿主');
});

test('readyPage 未启用桥接时不注入握手脚本', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx());
  // 未传第三参（或 enabled=false）时保持向后兼容，不注入握手脚本
  assert.ok(!html.includes('dsh-bridge-handshake'));
});

test('CSP 声明 frame-src 与 script-src nonce', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx());
  assert.ok(html.includes('frame-src http://127.0.0.1:3080'));
  assert.ok(html.includes("script-src 'nonce-abc123'"));
});
test('remoteDisabledPage 包含提示文案与打开设置按钮（v0.3.0）', () => {
  initI18n('zh-cn');
  const html = remoteDisabledPage(t, ctx());
  assert.ok(html.includes(t('panel.remoteDisabled')));
  assert.ok(html.includes('data-action="openSettings"'));
});
test('readyPage 握手脚本包含 saveImage/deleteImages 上下行转发（v0.3.0）', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  assert.ok(html.includes("kind === 'saveImage'"), '上行：转发 iframe 的 saveImage');
  assert.ok(html.includes("type: 'bridgeSaveImage'"), '上行：向扩展宿主发送 bridgeSaveImage');
  assert.ok(html.includes("kind === 'deleteImages'"), '上行：转发 iframe 的 deleteImages');
  assert.ok(html.includes("type === 'bridgeSaveImageAck'"), '下行：接收扩展宿主的保存回执');
  assert.ok(html.includes("type === 'bridgeDeleteImagesAck'"), '下行：接收扩展宿主的删除回执');
});
test('readyPage 握手脚本携带 imageFallback 开关（v0.3.0）', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true, imageFallback: true });
  assert.ok(html.includes('IMAGE_FALLBACK'), '脚本应定义 IMAGE_FALLBACK');
  assert.ok(html.includes('imageFallback: IMAGE_FALLBACK'), 'hello 消息应携带 imageFallback');
  // 未指定时默认 false（降级关闭）
  const html2 = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  assert.ok(html2.includes('IMAGE_FALLBACK = false'));
});

test('authRequiredPage 需要登录引导页：说明 + 输入框 + 提交经 postMessage 交扩展（v0.4.0 鉴权适配）', () => {
  initI18n('zh-cn');
  const html = authRequiredPage(t, ctx());
  assert.ok(html.includes(t('panel.authTitle')), '应显示标题');
  assert.ok(html.includes(t('panel.authExplain')), '应显示原因说明');
  assert.ok(html.includes('id="auth-url-input"'), '应有启动网址输入框');
  assert.ok(html.includes('id="auth-submit"'), '应有登录按钮');
  assert.ok(html.includes("type: 'authSubmitLaunchUrl'"), '提交应经 postMessage 发给扩展校验/兑换');
  assert.ok(html.includes(t('panel.authPlaceholder')), '输入框应有示例占位文案');
  // 断言口径：检查 iframe 元素本身，而不是子串（共享 CSS 里的注释/选择器也可能含相似字样）
  assert.ok(!html.includes('<iframe'), '登录页不应包含 DSH iframe 元素');
});

test('authRequiredPage 英文文案不缺失（en/zh 双语齐全）', () => {
  initI18n('en');
  const html = authRequiredPage(t, ctx());
  assert.ok(html.includes('DSH requires browser sign-in'));
  initI18n('zh-cn');
});

test('每个占位页 acquireVsCodeApi 恰好声明一次（顶层 const 重复声明会使页面脚本整体失效）', () => {
  const pages = [
    loadingPage(t, ctx()),
    errorPage(t, ctx(), 'x'),
    disconnectedPage(t, ctx()),
    stoppedPage(t, ctx()),
    remoteDisabledPage(t, ctx()),
    readyPage('http://127.0.0.1:3080/', ctx(), { token: 't', enabled: true }),
  ];
  initI18n('zh-cn');
  pages.push(authRequiredPage(t, ctx()));
  initI18n('en');
  pages.push(authRequiredPage(t, ctx()));
  for (const html of pages) {
    const count = html.split('acquireVsCodeApi()').length - 1;
    assert.equal(count, 1, `每个页面应恰好声明一次 acquireVsCodeApi（实际 ${count} 次）`);
    const decl = html.split("const vscode = acquireVsCodeApi();").length - 1;
    assert.equal(decl, 1, `顶层 const vscode 声明应恰好一次（实际 ${decl} 次）`);
  }
});

// ——— issue #8：面板缩放 ———
test('readyPage 默认不缩放：不写 zoom 变量（保持历史 DOM）', () => {
  // 注意断言口径：CSS 里定义了 --dshv-zoom 的默认值，所以不能直接找子串，
  // 要确认"元素上没有被写入内联缩放变量"
  const html = readyPage('http://127.0.0.1:3080/', ctx());
  assert.ok(!html.includes('style="--dshv-zoom'), '默认 1 时不应输出内联 zoom 变量');
  const html2 = readyPage('http://127.0.0.1:3080/', ctx(), undefined, 1);
  assert.ok(!html2.includes('style="--dshv-zoom'), '显式传 1 同样不输出');
});

test('readyPage 缩放：注入 zoom 变量，iframe 用 calc(100%/zoom) + scale(zoom) 铺满', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), undefined, 0.8);
  assert.ok(html.includes('style="--dshv-zoom:0.8"'), '应写入 0.8 的缩放变量（内联）');
  // 逻辑尺寸 100%/zoom 再 scale(zoom) → 物理尺寸恒等于容器：缩小/放大两方向都铺满
  // （真机几何实测：0.5/0.75/1/1.25/1.5 × 有/无工具条，留白 0、无滚动条、三点命中均为 iframe）
  assert.ok(/width: calc\(100% \/ var\(--dshv-zoom, 1\)\)/.test(html), '宽度按 1/zoom 计算');
  assert.ok(/height: calc\(100% \/ var\(--dshv-zoom, 1\)\)/.test(html), '高度按 1/zoom 计算');
  assert.ok(/transform: scale\(var\(--dshv-zoom, 1\)\)/.test(html), '用 scale 还原物理尺寸');
  assert.ok(/transform-origin: 0 0/.test(html), '缩放原点必须在左上角');
  // 缩放由容器变量驱动；iframe 自身仍保留 id/class（桥接脚本依赖它们）
  assert.ok(html.includes('class="frame-zoom"'));
  assert.ok(html.includes('id="dsh-frame"'));
  assert.ok(html.includes('allow="clipboard-write; microphone"'), 'iframe 需同时放行剪贴板写入与麦克风');
});

test('缩放支持放大方向（>1）与自定义值（如 1.15）', () => {
  const up = readyPage('http://127.0.0.1:3080/', ctx(), undefined, 1.5);
  assert.ok(up.includes('style="--dshv-zoom:1.5"'), '放大档位同样只写 zoom 变量');
  const custom = readyPage('http://127.0.0.1:3080/', ctx(), undefined, 1.15);
  assert.ok(custom.includes('style="--dshv-zoom:1.15"'), '自定义值应原样注入');
});

test('缩放布局：iframe 不参与 flex（flex:1 会固定 width，与百分比尺寸冲突）', () => {
  // 回归防线：曾用 `iframe { flex: 1 }`，真机实测出现横向滚动条与内容不满。
  // 现改为容器 .frame-zoom 绝对定位铺满 + iframe 不用 flex。
  const html = readyPage('http://127.0.0.1:3080/', ctx(), undefined, 0.9);
  assert.ok(!/iframe\.frame \{[^}]*flex/.test(html), '不得给 iframe 加 flex');
  assert.ok(/\.frame-zoom \{[^}]*position: absolute/.test(html), '缩放容器应绝对定位铺满');
});

test('readyPage 握手脚本包含「插入文件引用」（添加到对话）的上下行转发', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  // 下行：扩展宿主 bridgeInsertMentions → iframe 的 insertMentions
  assert.ok(html.includes("type === 'bridgeInsertMentions'"), '应接收扩展宿主的插入请求');
  assert.ok(html.includes("kind: 'insertMentions'"), '应转发为 iframe 的 insertMentions');
  assert.ok(html.includes('mentions: d.mentions'), '应把已格式化的 @ 引用原样转发（不再由桥接拼 @）');
  assert.ok(html.includes('paths: d.paths'), '同时转发旧字段 paths（升级窗口内旧桥接仍能工作）');
  // 上行：iframe 的 insertMentionsAck → 扩展宿主的 bridgeInsertMentionsAck
  assert.ok(html.includes("kind === 'insertMentionsAck'"), '应转发 iframe 的插入回执');
  assert.ok(html.includes("type: 'bridgeInsertMentionsAck'"), '应向扩展宿主发送回执');
});

test('readyPage 握手携带 VS Code 工作区绑定字段（v0.5.1）', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), {
    token: 'tok123', enabled: true, workspaceRoot: '/proj/my-repo', bootstrapWorkspace: true,
  });
  assert.ok(html.includes('const WORKSPACE_ROOT = "/proj/my-repo";'), '应携带工作区根');
  assert.ok(html.includes('const BOOTSTRAP_WORKSPACE = true;'), '新标签页应请求绑定');
  assert.ok(html.includes('workspaceRoot: WORKSPACE_ROOT'), 'hello 里应下发 workspaceRoot');
  assert.ok(html.includes('bootstrapWorkspace: BOOTSTRAP_WORKSPACE'), 'hello 里应下发绑定标志');
  // 绑定完成回执：iframe → 扩展（扩展据此停止重渲染时重发请求）
  assert.ok(html.includes("kind === 'workspaceBootstrapAck'"), '应接收绑定完成回执');
  assert.ok(html.includes("type: 'bridgeWorkspaceBootstrapAck'"), '应转发给扩展宿主');
  assert.ok(html.includes('reason: d.reason'), '失败原因应一并转发');
  // 恢复的标签页 / 未接线时不请求绑定
  const restored = readyPage('http://127.0.0.1:3080/', ctx(), { token: 't', enabled: true });
  assert.ok(restored.includes('const BOOTSTRAP_WORKSPACE = false;'));
  // 路径里的 '<' 必须转义，避免出现 </script> 截断内联脚本
  const escaped = readyPage('http://127.0.0.1:3080/', ctx(), {
    token: 't', enabled: true, workspaceRoot: '/a</script>b', bootstrapWorkspace: true,
  });
  assert.ok(escaped.includes('const WORKSPACE_ROOT = "/a\\u003c/script>b";'), '应转义 <');
  assert.ok(!escaped.includes('"/a</script>b"'), '不得把原始路径直接写进脚本');
});

test('内联握手脚本不得被内容里的 </script 提前截断（脚本开闭标签数量一致）', () => {
  // 真机回归（0.5.1-test2）：握手脚本的注释里出现了 </script> 字面量，HTML 解析器会提前结束
  // <script>，剩余代码被当作文本在页面上闪一下，桥接握手永远不启动（工作区绑定/文件/剪贴板全部失效）。
  for (const html of [
    readyPage('http://127.0.0.1:3080/', ctx(), {
      token: 'tok123', enabled: true, workspaceRoot: '/a</script>b', bootstrapWorkspace: true,
    }),
    readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true }),
  ]) {
    const opens = (html.match(/<script\b/gu) ?? []).length;
    const closes = (html.match(/<\/script>/gu) ?? []).length;
    assert.equal(closes, opens, '每个 <script> 必须有且只有一个对应的结束标签');
  }
});

test('readyPage 在麦克风不可用时给出「用浏览器打开」提示（VS Code webview 限制）', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  // VS Code 给 webview 的 iframe 不声明 microphone，内层 iframe 再 allow 也追不回来；
  // 这里用 Permissions Policy 自检，真不可用时给一条可关闭的提示，引导用户去浏览器。
  assert.ok(html.includes('id="dsh-mic-hint"'), '应有麦克风不可用提示浮层');
  assert.ok(html.includes("allowsFeature('microphone')"), '应通过 Permissions Policy 自检');
  assert.ok(html.includes('data-action="openExternal"'), '提示里应能一键在浏览器中打开');
  // 关闭一次后应彻底不再渲染（扩展侧持久化，不是每次打开都弹）
  assert.ok(html.includes("postMessage({ type: 'dismissMicHint' })"), '关闭按钮应通知扩展持久化');
  const dismissed = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true }, 1, false);
  assert.ok(!dismissed.includes('id="dsh-mic-hint"'), '已关闭时不得再渲染提示块');
});

test('authRequiredPage 按 pairingSupported 门控设备配对区块（0.2.2 宿主不显示按钮）', () => {
  const legacy = authRequiredPage(t, ctx());
  assert.ok(!legacy.includes('pair-request-btn'), '默认/0.2.2 不应渲染配对按钮');
  const disabled = authRequiredPage(t, ctx(), { pairingSupported: false });
  assert.ok(!disabled.includes('pair-request-btn'), 'pairingSupported=false 不应渲染配对按钮');
  const enabled = authRequiredPage(t, ctx(), { pairingSupported: true });
  assert.ok(enabled.includes('id="pair-request-btn"'), 'pairingSupported=true 应渲染配对按钮');
  assert.ok(enabled.includes('id="pair-code"'), 'pairingSupported=true 应渲染配对码容器');
  assert.ok(enabled.includes('authRequestPairing'), 'pairingSupported=true 应绑定配对消息');
});

test('readyPage 为 DSH iframe 焦点环提供浮层、主题色描边与 iframeFocus 状态切换', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  assert.ok(html.includes('class="frame-ring"'), '应渲染焦点环浮层');
  assert.ok(html.includes('.frame-ring.visible { opacity: 1; }'), '获得焦点时显示焦点环');
  assert.ok(html.includes('pointer-events: none'), '焦点环不得拦截点击');
  assert.ok(html.includes('--vscode-focusBorder'), '描边应使用 VS Code 主题焦点色');
  assert.ok(html.includes('border-radius: var(--vscode-cornerRadius-large, 8px)'), '焦点环应跟随 VS Code 面板圆角');
  assert.ok(html.includes("kind === 'iframeFocus'"), '应接收 iframe 的焦点状态上报');
  assert.ok(html.includes('setFrameFocus(d.focused)'), '应按上报切换焦点环');
  assert.match(html, /function resetHandshake\(\) \{\s*setFrameFocus\(false\)/, 'iframe 重载后应复位焦点环');
  assert.ok(html.includes('iframeEl.onload = resetHandshake'));
});

test('readyPage 把 iframe 的对话图片消息转发给扩展宿主（openImage / imageOpenFailed）', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  assert.ok(html.includes("kind === 'openImage'"), '应接收对话图片 data URL');
  assert.ok(html.includes("type: 'bridgeOpenImage'"), '应转发 bridgeOpenImage');
  assert.ok(html.includes('dataUrl: d.dataUrl'), '应携带 data URL');
  assert.ok(html.includes("kind === 'imageOpenFailed'"), '应接收图片读取失败');
  assert.ok(html.includes("type: 'bridgeImageOpenFailed'"), '应转发失败消息');
});

test('readyPage 携带 Reload 恢复会话 id，并转发桥接的 activeSession 上报', () => {
  const html = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true, restoreSessionId: 'session-restore-1' });
  assert.ok(html.includes('const RESTORE_SESSION_ID = "session-restore-1";'), '应把恢复会话 id 写进握手脚本');
  assert.ok(html.includes('restoreSessionId: RESTORE_SESSION_ID'), 'hello 应携带 restoreSessionId');
  assert.ok(html.includes("kind === 'activeSession'"), '应接收桥接的当前会话上报');
  assert.ok(html.includes("type: 'bridgeActiveSession'"), '应转发 bridgeActiveSession 给扩展宿主');
  const plain = readyPage('http://127.0.0.1:3080/', ctx(), { token: 'tok123', enabled: true });
  assert.ok(plain.includes('const RESTORE_SESSION_ID = "";'), '缺省为空串（不恢复）');
});
