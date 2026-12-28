// test/bridge/core.test.ts — 桥接纯逻辑单测
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedExternalUrl,
  anchorClickAction,
  buildOpenExternalMessage,
  buildOpenDiffMessage,
  buildOpenFileMessage,
  cwdMissReason,
  resolveSessionCwd,
  resolveCurrentSessionId,
  buildSyncWorkspaceAck,
  buildCopyTextMessage,
  buildCopyTextAck,
  isBridgeMessage,
  HANDSHAKE_TOKEN_KEY,
  getShortcutCommand,
  isEditableElement,
  computeInsertedValue,
  buildReadTextMessage,
  buildReadTextAck,
  FILE_ENTRY_SELECTOR,
  resolveFileEntryPath,
  resolveFileEntryTarget,
  resolveChangedFilePath,
  isFileMutationTool,
  resolveWorkspacePath,
  sameWorkspacePath,
  isTextChangesDiff,
  workspaceBootstrapRoot,
  workspaceListsReady,
  buildWorkspaceBootstrapAck,
} from '../../bridge-client/lib/core.js';

/** 构造最小按钮替身（只实现 resolveFileEntryPath 需要的接口） */
function fakeBtn(attrs: { title?: string; 'aria-label'?: string; text?: string; haspopup?: boolean }) {
  return {
    getAttribute: (name: string) => {
      if (name === 'title') return attrs.title ?? null;
      if (name === 'aria-label') return attrs['aria-label'] ?? null;
      return null;
    },
    textContent: attrs.text ?? '',
    matches: (sel: string) => (sel === '[aria-haspopup]' ? attrs.haspopup === true : false),
  };
}

// ——— issue #22：文件入口解析（原先 classList.contains('fileMention') 恒不命中） ———
test('FILE_ENTRY_SELECTOR 覆盖三类文件入口', () => {
  // markdown 文件名（CSS Module 哈希类名，必须用 class*= 而非精确类名）
  assert.ok(FILE_ENTRY_SELECTOR.includes('button[class*="fileMention"]'));
  // produced 芯片 / present 卡片预览面：稳定 data 属性 + title
  assert.ok(FILE_ENTRY_SELECTOR.includes('[data-produced-files-row] button[title]'));
  assert.ok(FILE_ENTRY_SELECTOR.includes('[data-presented-file] button[title]'));
  // 工具行（chat 处理过程 / trajectory）的文件链接：hashed 类名 + 归属到 data-tool 行
  assert.ok(FILE_ENTRY_SELECTOR.includes('[data-tool] button[class*="fileLink"]'));
  assert.ok(FILE_ENTRY_SELECTOR.includes('[data-tool] button[class*="fileTargetLink"]'));
});

test('isFileMutationTool：write/edit/apply_patch 打开 diff，其余工具打开文件', () => {
  // 与 DSH file-mutation toolview 注册的三个工具保持一致
  assert.equal(isFileMutationTool('write'), true);
  assert.equal(isFileMutationTool('edit'), true);
  assert.equal(isFileMutationTool('apply_patch'), true);
  // 只读工具 / 其它行保持「打开文件」
  assert.equal(isFileMutationTool('read'), false);
  assert.equal(isFileMutationTool('search'), false);
  assert.equal(isFileMutationTool(''), false);
  assert.equal(isFileMutationTool(null), false);
  assert.equal(isFileMutationTool(undefined), false);
});

test('resolveFileEntryPath：title 优先（title 才是路径，aria-label 是动作文案）', () => {
  // produced 芯片：title 是相对路径，aria-label 是「打开 <路径>」的本地化文案
  assert.equal(
    resolveFileEntryPath(fakeBtn({ title: 'docs/progress.md', 'aria-label': '打开 docs/progress.md' })),
    'docs/progress.md',
  );
  // present 卡片：title 已是工作区绝对路径
  assert.equal(
    resolveFileEntryPath(fakeBtn({ title: '/home/u/proj/src/a.ts', 'aria-label': '在侧边栏预览 src/a.ts' })),
    '/home/u/proj/src/a.ts',
  );
  // Windows 盘符绝对路径原样透传（协议判定由扩展侧 resolveBridgePath 负责）
  assert.equal(resolveFileEntryPath(fakeBtn({ title: 'C:\\work\\a.ts' })), 'C:\\work\\a.ts');
});

test('resolveFileEntryPath：title 为空时从 aria-label 抽取引号包裹的路径', () => {
  assert.equal(resolveFileEntryPath(fakeBtn({ 'aria-label': '打开 `docs/progress.md`' })), 'docs/progress.md');
  assert.equal(resolveFileEntryPath(fakeBtn({ 'aria-label': '在侧边栏预览 "src/a.ts"' })), 'src/a.ts');
  assert.equal(resolveFileEntryPath(fakeBtn({ 'aria-label': 'Open \u201cREADME.md\u201d' })), 'README.md');
});

test('resolveFileEntryPath：aria-label 无引号路径时判为不可用（不把整串文案当路径）', () => {
  // 旧实现会把「打开 docs/progress.md」整串下发，扩展侧解析不到文件
  assert.equal(resolveFileEntryPath(fakeBtn({ 'aria-label': '打开 docs/progress.md' })), null);
  assert.equal(resolveFileEntryPath(fakeBtn({ 'aria-label': 'queued a.ts, b.ts' })), null);
  assert.equal(resolveFileEntryPath(fakeBtn({ 'aria-label': '在侧边栏打开' })), null);
});

test('resolveFileEntryPath：排除 aria-haspopup 的宿主菜单触发按钮', () => {
  assert.equal(resolveFileEntryPath(fakeBtn({ title: 'docs/a.md', haspopup: true })), null);
});

test('resolveFileEntryPath：无 title/aria-label 时退回纯文本文件名', () => {
  assert.equal(resolveFileEntryPath(fakeBtn({ text: 'src/main.ts' })), 'src/main.ts');
  assert.equal(resolveFileEntryPath(fakeBtn({ text: '   ' })), null);
  assert.equal(resolveFileEntryPath(fakeBtn({})), null);
});

test('resolveFileEntryPath：非法输入不抛错', () => {
  assert.equal(resolveFileEntryPath(null as unknown as never), null);
  assert.equal(resolveFileEntryPath(undefined as unknown as never), null);
  assert.equal(resolveFileEntryPath({} as unknown as never), null);
});

test('resolveChangedFilePath：从 aria-describedby 指向的隐藏 span 取绝对路径', () => {
  // ChangedFiles 卡片：文件行/单文件卡头带 aria-describedby，路径在隐藏 span 的文本里
  const btn = (described: string | null) => ({
    getAttribute: (name: string) => (name === 'aria-describedby' ? described : null),
  });
  const els: Record<string, { textContent: string }> = {
    p0: { textContent: '/ws/src/a.ts' },
    'p0-1': { textContent: '/ws/src/b.ts' },
    '  ': { textContent: '/ws/trim.ts' },
  };
  const getById = (id: string) => els[id] ?? null;

  assert.equal(resolveChangedFilePath(btn('p0'), getById), '/ws/src/a.ts');
  // 多文件卡头没有 aria-describedby（打开整轮 review）：返回 null，保持 DSH 行为
  assert.equal(resolveChangedFilePath(btn(null), getById), null);
  assert.equal(resolveChangedFilePath(btn(''), getById), null);
  // 隐藏 span 存在但为空 / id 不存在 / id 带空白：都返回 null（不能把空串当路径）
  assert.equal(resolveChangedFilePath(btn('missing'), getById), null);
  assert.equal(resolveChangedFilePath(btn('p0  p0-1'), getById), '/ws/src/a.ts');
  assert.equal(resolveChangedFilePath(btn(' p0-1 '), getById), '/ws/src/b.ts');
  // 防御：非法按钮 / getById 缺失或抛错不抛异常
  assert.equal(resolveChangedFilePath(null as unknown as never, getById), null);
  assert.equal(resolveChangedFilePath({} as unknown as never, getById), null);
  assert.equal(resolveChangedFilePath(btn('p0'), undefined as unknown as never), null);
  assert.equal(resolveChangedFilePath(btn('p0'), () => { throw new Error('x'); }), null);
  assert.equal(resolveChangedFilePath(btn('p0'), () => ({})), null);
});

test('isAllowedExternalUrl 放行 http/https/mailto，拒绝其它协议', () => {
  assert.equal(isAllowedExternalUrl('https://example.com/a'), true);
  assert.equal(isAllowedExternalUrl('http://127.0.0.1:3080/x'), true);
  // mailto：会话里的邮箱地址渲染成 <a href="mailto:…">，必须放行才能交给系统邮件客户端
  assert.equal(isAllowedExternalUrl('mailto:312780179@qq.com'), true);
  assert.equal(isAllowedExternalUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedExternalUrl('file:///etc/passwd'), false);
  assert.equal(isAllowedExternalUrl('tel:10086'), false);
  assert.equal(isAllowedExternalUrl(''), false);
});

test('anchorClickAction 分类 <a> 点击（防 iframe 导航成空白页）', () => {
  assert.equal(anchorClickAction('https://a.b/c'), 'open');
  assert.equal(anchorClickAction('mailto:312780179@qq.com'), 'open');
  // 未列入白名单的显式协议：必须拦截，绝不能放行 iframe 自己导航
  assert.equal(anchorClickAction('tel:10086'), 'block');
  assert.equal(anchorClickAction('javascript:alert(1)'), 'block');
  assert.equal(anchorClickAction('file:///C:/x'), 'block');
  // 空/非法 URL 不干预（点击交给页面默认行为）
  assert.equal(anchorClickAction(''), 'ignore');
  assert.equal(anchorClickAction('http://[::1'), 'ignore');
  assert.equal(anchorClickAction(null as unknown as string), 'ignore');
});

test('buildOpenExternalMessage 构造消息', () => {
  assert.deepEqual(buildOpenExternalMessage('https://a.b/c'), { kind: 'openExternal', url: 'https://a.b/c' });
});

test('buildOpenDiffMessage 与 buildOpenFileMessage 同形（cwd/诊断字段可选）', () => {
  assert.deepEqual(buildOpenDiffMessage('/ws/a.ts', undefined), { kind: 'openDiff', path: '/ws/a.ts' });
  assert.deepEqual(buildOpenDiffMessage('src/a.ts', '/ws'), { kind: 'openDiff', path: 'src/a.ts', cwd: '/ws' });
  assert.deepEqual(buildOpenDiffMessage('src/a.ts', undefined, 'no-ctx'), {
    kind: 'openDiff', path: 'src/a.ts', missReason: 'no-ctx',
  });
  // 可选 diff（DSH turn 快照比较）原样携带，交给扩展侧还原两侧文本
  const diff = {
    kind: 'text' as const, before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
  };
  assert.deepEqual(buildOpenDiffMessage('/ws/a.ts', '/ws', undefined, diff), {
    kind: 'openDiff', path: '/ws/a.ts', cwd: '/ws', diff,
  });
  // 轮次坐标（快照查找用）：只有合法字段才带上
  assert.deepEqual(
    buildOpenDiffMessage('src/a.ts', '/ws', undefined, diff, { sessionId: 's1', seq: 7, index: 0, turn: 2 }),
    { kind: 'openDiff', path: 'src/a.ts', cwd: '/ws', diff, snapshot: { sessionId: 's1', seq: 7, index: 0, turn: 2 } },
  );
  assert.equal(
    (buildOpenDiffMessage('/ws/a.ts', undefined, undefined, diff, { sessionId: '', seq: 7, index: 0 }) as { snapshot?: unknown }).snapshot,
    undefined,
    '缺少 sessionId 的坐标不应带上',
  );
});

test('resolveWorkspacePath / sameWorkspacePath：路径归一与跨平台比较', () => {
  assert.equal(resolveWorkspacePath('src/a.ts', '/ws'), '/ws/src/a.ts');
  assert.equal(resolveWorkspacePath('src\\a.ts', 'C:\\ws'), 'C:/ws/src/a.ts');
  assert.equal(resolveWorkspacePath('C:\\ws\\a.ts', '/ignored'), 'C:/ws/a.ts');
  assert.equal(resolveWorkspacePath('/abs/a.ts', '/ws'), '/abs/a.ts');
  assert.equal(resolveWorkspacePath('', '/ws'), '');
  // Windows 盘符路径大小写不敏感；其它路径按原样比较
  assert.equal(sameWorkspacePath('C:\\ws\\a.ts', 'c:/ws/a.ts'), true);
  assert.equal(sameWorkspacePath('/ws/a.ts', '/ws/a.ts'), true);
  assert.equal(sameWorkspacePath('/ws/a.ts', '/ws/b.ts'), false);
  assert.equal(sameWorkspacePath('', '/ws/a.ts'), false);
});

test('isTextChangesDiff：校验 DSH 的文本比较形状', () => {
  const ok = {
    kind: 'text', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
  };
  assert.equal(isTextChangesDiff(ok), true);
  assert.equal(isTextChangesDiff({ kind: 'binary' }), false);
  assert.equal(isTextChangesDiff(null), false);
  assert.equal(isTextChangesDiff({ ...ok, before: 'yes' }), false);
  assert.equal(isTextChangesDiff({ ...ok, hunks: [{ ...ok.hunks[0], lines: ['?a'] }] }), false);
});

test('buildOpenFileMessage 携带可选 cwd', () => {
  assert.deepEqual(buildOpenFileMessage('src/main.ts', '/proj'), { kind: 'openFile', path: 'src/main.ts', cwd: '/proj' });
  assert.deepEqual(buildOpenFileMessage('/abs/a.ts', undefined), { kind: 'openFile', path: '/abs/a.ts' });
});

// issue #32：相对路径要按「会话 cwd」解析，而不是一律按 VS Code 工作区根。
// 取法必须防御式：DSH 页面结构变化时返回 undefined，由调用方退回旧行为（不能抛错、不能丢点击）。
test('resolveSessionCwd 从 ctx 安全取会话 cwd，任何一层缺失都返回 undefined', () => {
  const ctx = (byId: unknown) => ({ sessions: { list: { getSnapshot: () => ({ byId }) } } });
  assert.equal(resolveSessionCwd(ctx({ s1: { cwd: '/proj' } }), 's1'), '/proj');
  assert.equal(resolveSessionCwd(ctx({ s1: { cwd: '' } }), 's1'), undefined);
  assert.equal(resolveSessionCwd(ctx({ s1: {} }), 's1'), undefined);
  assert.equal(resolveSessionCwd(ctx({}), 's1'), undefined);
  assert.equal(resolveSessionCwd(ctx({ s1: { cwd: '/proj' } }), ''), undefined);
  assert.equal(resolveSessionCwd(undefined, 's1'), undefined);
  assert.equal(resolveSessionCwd({ sessions: {} } as never, 's1'), undefined);
  assert.equal(resolveSessionCwd({} as never, 's1'), undefined);
});

test('resolveSessionCwd / cwdMissReason 兼容 ctx.get("sessions")（没有 ctx.sessions 属性时）', () => {
  const ctx = {
    get: (name: string) => (name === 'sessions'
      ? { list: { getSnapshot: () => ({ byId: { s1: { cwd: '/proj' } } }) } }
      : undefined),
  };
  assert.equal(resolveSessionCwd(ctx, 's1'), '/proj');
  assert.equal(cwdMissReason(ctx, 's2'), 'session-not-in-list');
});

test('resolveSessionCwd：ctx.sessions 抛错时用 ctx.get；会话行缺 cwd 时退回所属工作区目录', () => {
  const throwingCtx = {
    get sessions(): never { throw new Error('not injected'); },
    get: (name: string) => (name === 'sessions'
      ? { list: { getSnapshot: () => ({ byId: { s1: { cwd: '/proj' } } }) } }
      : undefined),
  };
  assert.equal(resolveSessionCwd(throwingCtx, 's1'), '/proj');

  const wsCtx = {
    sessions: { list: { getSnapshot: () => ({ byId: { s1: {} } }) } },
    get: (name: string) => {
      if (name === 'sessions') return { list: { getSnapshot: () => ({ byId: { s1: {} } }) } };
      if (name === 'workspaces') {
        return { list: { getSnapshot: () => ({ items: [{ path: '/ws/proj', sessionIds: ['s1', 's2'] }] }) } };
      }
      return undefined;
    },
  };
  assert.equal(resolveSessionCwd(wsCtx, 's1'), '/ws/proj');
  assert.equal(resolveSessionCwd(wsCtx, 's3'), undefined);
});

test('resolveCurrentSessionId：ctx.get 抛错仍尝试 ctx.uiWorkspace；都没有则退回 fallback', () => {
  const ctx = {
    get: () => { throw new Error('not injected'); },
    uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: 's9' }) } },
  };
  assert.equal(resolveCurrentSessionId(ctx, 's1'), 's9');
  assert.equal(resolveCurrentSessionId({ get: () => { throw new Error('x'); }, uiWorkspace: undefined }, 's1'), 's1');
});

test('resolveCurrentSessionId 从 uiWorkspace.selection 取当前显示的会话，缺失/出错退回 fallback', () => {
  const uiCtx = (selection: unknown) => ({
    get: (name: string) => (name === 'uiWorkspace' ? { selection } : undefined),
  });
  const store = (snap: unknown) => ({ getSnapshot: () => snap });
  // DSH UiWorkspaceService.replaceMain() 选会话时写入 selection.set({ sessionId })
  assert.equal(resolveCurrentSessionId(uiCtx(store({ sessionId: 's2' })), 's1'), 's2');
  // cordis 也支持直接属性访问
  assert.equal(resolveCurrentSessionId({ uiWorkspace: { selection: store({ sessionId: 's3' }) } }, 's1'), 's3');
  // 没有选择 / 空 id / 取不到 / 抛错 → fallback（旧行为）
  assert.equal(resolveCurrentSessionId(uiCtx(store({})), 's1'), 's1');
  assert.equal(resolveCurrentSessionId(uiCtx(store({ sessionId: '' })), 's1'), 's1');
  assert.equal(resolveCurrentSessionId(uiCtx(undefined), 's1'), 's1');
  assert.equal(resolveCurrentSessionId(undefined, 's1'), 's1');
  assert.equal(resolveCurrentSessionId({ get: () => { throw new Error('boom'); } }, 's1'), 's1');
  assert.equal(
    resolveCurrentSessionId({ get: () => ({ selection: { getSnapshot: () => { throw new Error('boom'); } } }) }, undefined),
    undefined,
  );
});

test('buildSyncWorkspaceAck 构造回执', () => {
  assert.deepEqual(buildSyncWorkspaceAck(true), { kind: 'bridgeAck', ok: true });
  assert.deepEqual(buildSyncWorkspaceAck(false, '/proj'), { kind: 'bridgeAck', ok: false, path: '/proj' });
});

test('buildCopyTextMessage / buildCopyTextAck 构造剪贴板桥接消息', () => {
  assert.deepEqual(buildCopyTextMessage('hello', 'req-1'), { kind: 'copyText', text: 'hello', requestId: 'req-1' });
  assert.deepEqual(buildCopyTextAck('req-1', true), { kind: 'copyTextAck', requestId: 'req-1', ok: true });
  assert.deepEqual(buildCopyTextAck('req-2', false), { kind: 'copyTextAck', requestId: 'req-2', ok: false });
});

test('isBridgeMessage 校验 token', () => {
  assert.equal(isBridgeMessage({ token: 't1' }, 't1'), true);
  assert.equal(isBridgeMessage({ token: 't2' }, 't1'), false);
  assert.equal(isBridgeMessage(null, 't1'), false);
});

test('常量取值正确', () => {
  assert.equal(HANDSHAKE_TOKEN_KEY, 'token');
});

// —— 标准编辑快捷键仿真（VS Code 吞掉 iframe 内 Cmd+C/V/A/X/Z 的修复） ——

test('getShortcutCommand 识别 mac/win 标准编辑快捷键', () => {
  // mac: metaKey
  assert.equal(getShortcutCommand({ key: 'c', metaKey: true }), 'copy');
  assert.equal(getShortcutCommand({ key: 'v', metaKey: true }), 'paste');
  assert.equal(getShortcutCommand({ key: 'x', metaKey: true }), 'cut');
  assert.equal(getShortcutCommand({ key: 'a', metaKey: true }), 'selectAll');
  assert.equal(getShortcutCommand({ key: 'z', metaKey: true }), 'undo');
  assert.equal(getShortcutCommand({ key: 'z', metaKey: true, shiftKey: true }), 'redo');
  // win/linux: ctrlKey
  assert.equal(getShortcutCommand({ key: 'C', ctrlKey: true }), 'copy');
  assert.equal(getShortcutCommand({ key: 'V', ctrlKey: true }), 'paste');
  // Shift+Insert（Windows 粘贴惯例）
  assert.equal(getShortcutCommand({ key: 'Insert', shiftKey: true }), 'paste');
  // 大小写不敏感
  assert.equal(getShortcutCommand({ key: 'C', metaKey: true }), 'copy');
  // 未命中：无修饰键、非编辑键、非法输入
  assert.equal(getShortcutCommand({ key: 'c' }), null);
  assert.equal(getShortcutCommand({ key: 'Enter', metaKey: true }), null);
  assert.equal(getShortcutCommand({ key: 'k', ctrlKey: true }), null);
  assert.equal(getShortcutCommand(null), null);
  assert.equal(getShortcutCommand(undefined), null);
  assert.equal(getShortcutCommand({}), null);
});

test('isEditableElement 只认可接收文本编辑的元素', () => {
  // textarea / text input / contenteditable 为可编辑
  assert.equal(isEditableElement({ tagName: 'TEXTAREA' }), true);
  assert.equal(isEditableElement({ tagName: 'INPUT', type: 'text' }), true);
  assert.equal(isEditableElement({ tagName: 'INPUT', type: '' }), true); // type 缺省即 text
  assert.equal(isEditableElement({ tagName: 'DIV', isContentEditable: true }), true);
  // 非文本输入型 input 不可编辑
  assert.equal(isEditableElement({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isEditableElement({ tagName: 'INPUT', type: 'button' }), false);
  // 普通元素 / 空值 / 非对象
  assert.equal(isEditableElement({ tagName: 'DIV' }), false);
  assert.equal(isEditableElement(null), false);
  assert.equal(isEditableElement(undefined), false);
  assert.equal(isEditableElement('textarea'), false);
});

test('computeInsertedValue 在选区插入文本', () => {
  // 正常插入（前不着后不着）
  assert.equal(computeInsertedValue('hello world', 6, 11, 'VS Code'), 'hello VS Code');
  // 全选替换
  assert.equal(computeInsertedValue('hello', 0, 5, 'hi'), 'hi');
  // 空选区 = 光标处插入
  assert.equal(computeInsertedValue('ab', 1, 1, 'X'), 'aXb');
  // 选区顺序/越界归一
  assert.equal(computeInsertedValue('abc', 5, 2, 'X'), 'abcX');
  assert.equal(computeInsertedValue('abc', -1, 2, 'X'), 'Xc');
  // 非字符串值兜底
  assert.equal(computeInsertedValue(undefined, 0, 0, 'x'), 'x');
  assert.equal(computeInsertedValue(null, 0, 0, 'x'), 'x');
});

test('buildReadTextMessage / buildReadTextAck 构造剪贴板读取消息', () => {
  assert.deepEqual(buildReadTextMessage('req-1'), { kind: 'readText', requestId: 'req-1' });
  assert.deepEqual(buildReadTextAck('req-1', true, 'abc'), { kind: 'readTextAck', requestId: 'req-1', ok: true, text: 'abc' });
  // 读取失败：不带 text 字段
  assert.deepEqual(buildReadTextAck('req-2', false), { kind: 'readTextAck', requestId: 'req-2', ok: false });
  assert.deepEqual(buildReadTextAck('req-3', true, ''), { kind: 'readTextAck', requestId: 'req-3', ok: false });
});

test('buildOpenFileMessage：无 cwd 时携带诊断原因，有 cwd 时不带', () => {
  assert.deepEqual(buildOpenFileMessage('a.png', '/proj'), { kind: 'openFile', path: 'a.png', cwd: '/proj' });
  assert.deepEqual(buildOpenFileMessage('a.png', undefined, 'no-ctx'), { kind: 'openFile', path: 'a.png', missReason: 'no-ctx' });
  assert.deepEqual(buildOpenFileMessage('a.png', undefined), { kind: 'openFile', path: 'a.png' });
});

// 真机反馈：只看到「无法解析路径」时无法判断是 cordis 没注入 ctx、还是没抓住 sessionId、还是会话本身没 cwd。
test('cwdMissReason 区分未取到会话 cwd 的各种情形', () => {
  const ctxOf = (byId: unknown) => ({ sessions: { list: { getSnapshot: () => ({ byId }) } } });
  assert.equal(cwdMissReason(undefined, 's1'), 'no-ctx');
  assert.equal(cwdMissReason({}, 's1'), 'no-sessions-api');
  assert.equal(cwdMissReason(ctxOf({ s1: { cwd: '/p' } }), ''), 'no-session-id');
  assert.equal(cwdMissReason(ctxOf({}), 's1'), 'session-not-in-list');
  assert.equal(cwdMissReason(ctxOf({ s1: { cwd: '' } }), 's1'), 'session-has-no-cwd');
  assert.equal(cwdMissReason({ sessions: { list: { getSnapshot: () => { throw new Error('boom'); } } } }, 's1'), 'probe-failed');
});


// v0.5.1：新标签页绑定 VS Code 工作区的两个纯逻辑（hello 重发/列表就绪时序）
test('workspaceBootstrapRoot：只认 bootstrapWorkspace=true 且路径非空的 hello', () => {
  assert.equal(workspaceBootstrapRoot({ bootstrapWorkspace: true, workspaceRoot: '/proj' }), '/proj');
  assert.equal(workspaceBootstrapRoot({ bootstrapWorkspace: true, workspaceRoot: 'D:\\proj' }), 'D:\\proj');
  // 恢复的标签页、没有打开文件夹、旧扩展都不会带有效请求
  assert.equal(workspaceBootstrapRoot({ bootstrapWorkspace: false, workspaceRoot: '/proj' }), null);
  assert.equal(workspaceBootstrapRoot({ workspaceRoot: '/proj' }), null);
  assert.equal(workspaceBootstrapRoot({ bootstrapWorkspace: true, workspaceRoot: '' }), null);
  assert.equal(workspaceBootstrapRoot({ bootstrapWorkspace: true, workspaceRoot: 42 }), null);
  assert.equal(workspaceBootstrapRoot(null), null);
});

test('workspaceListsReady：两个列表都 ready 才放行，服务缺失视为就绪', () => {
  assert.equal(workspaceListsReady('ready', 'ready'), true);
  assert.equal(workspaceListsReady('pending', 'ready'), false);
  assert.equal(workspaceListsReady('ready', 'pending'), false);
  // undefined = 老版本 DSH 没有该列表：不能无限等待
  assert.equal(workspaceListsReady(undefined, 'pending'), false);
  assert.equal(workspaceListsReady(undefined, undefined), true);
});

test('buildWorkspaceBootstrapAck：统一回执形状，ok 只取严格布尔，reason 可选', () => {
  assert.deepEqual(buildWorkspaceBootstrapAck(true), { kind: 'workspaceBootstrapAck', ok: true });
  assert.deepEqual(buildWorkspaceBootstrapAck(false), { kind: 'workspaceBootstrapAck', ok: false });
  assert.deepEqual(buildWorkspaceBootstrapAck('yes'), { kind: 'workspaceBootstrapAck', ok: false });
  // 失败原因带回扩展日志；空串/非字符串不带字段
  assert.deepEqual(buildWorkspaceBootstrapAck(false, 'boom'), {
    kind: 'workspaceBootstrapAck', ok: false, reason: 'boom',
  });
  assert.deepEqual(buildWorkspaceBootstrapAck(false, ''), { kind: 'workspaceBootstrapAck', ok: false });
});

test('resolveFileEntryTarget：title 是不带行号的路径时从链接文字解析 file:line', () => {
  // DSH 的 MarkdownFileLink：title=file.path（无行号），显示文字是 modulejob.cpp:407
  assert.deepEqual(
    resolveFileEntryTarget(fakeBtn({ title: 'C:\\proj\\src\\modulejob.cpp', text: 'modulejob.cpp:407' })),
    { path: 'C:\\proj\\src\\modulejob.cpp', line: 407 },
  );
  // :line:column 取行号（列忽略）；行范围取起始行；#L12-L20 也算
  assert.deepEqual(resolveFileEntryTarget(fakeBtn({ title: 'src/modulejob.cpp', text: 'modulejob.cpp:407:12' })), { path: 'src/modulejob.cpp', line: 407 });
  assert.deepEqual(resolveFileEntryTarget(fakeBtn({ title: 'src/a.ts', text: 'src/a.ts:12-20' })), { path: 'src/a.ts', line: 12 });
  assert.deepEqual(resolveFileEntryTarget(fakeBtn({ title: 'src/a.ts', text: 'src/a.ts#L12-L20' })), { path: 'src/a.ts', line: 12 });
  // title 自身带 :line 也接受
  assert.deepEqual(resolveFileEntryTarget(fakeBtn({ title: 'src/a.ts:33' })), { path: 'src/a.ts', line: 33 });
});

test('resolveFileEntryTarget：没有行号 / 文字指向别的文件 / 行号非法时只返回 path', () => {
  assert.deepEqual(resolveFileEntryTarget(fakeBtn({ title: 'src/a.ts', text: 'a.ts' })), { path: 'src/a.ts' });
  assert.deepEqual(resolveFileEntryTarget(fakeBtn({ title: 'src/a.ts', text: 'other.ts:9' })), { path: 'src/a.ts' });
  assert.deepEqual(resolveFileEntryTarget(fakeBtn({ title: 'src/a.ts', text: 'a.ts:0' })), { path: 'src/a.ts' });
  assert.equal(resolveFileEntryTarget(fakeBtn({})), null);
});
