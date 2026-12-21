// test/bridge/changes-cache.test.ts — 「本轮改动」清单缓存单测
// 覆盖：读写往返、过期清理、条数/字节上限淘汰、非法 payload 与损坏存储的容错。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChangesSummaryCache, CHANGES_CACHE_STORAGE_KEY } from '../../src/bridge/changes-cache';

/** 内存版 Memento：与 VS Code globalState 的 get/update 同形 */
function memoryMemento() {
  const store = new Map<string, unknown>();
  return {
    store,
    memento: {
      get<T>(key: string): T | undefined { return store.get(key) as T | undefined; },
      update<T>(key: string, value: T): Promise<void> { store.set(key, value); return Promise.resolve(); },
    },
  };
}

test('ChangesSummaryCache：写入后按 sessionId:seq 读回', async () => {
  const { memento, store } = memoryMemento();
  const cache = new ChangesSummaryCache(memento);
  const summary = { turn: 1, total: 1, added: 2, deleted: 1, files: [{ path: 'a.ts', display: 'a.ts', added: 2, deleted: 1 }] };
  await cache.put('s1:7', summary);
  assert.deepEqual(cache.get('s1:7'), summary);
  const persisted = store.get(CHANGES_CACHE_STORAGE_KEY) as Record<string, unknown>;
  assert.ok(persisted['s1:7'] !== undefined);
  // 未知/空键返回 undefined
  assert.equal(cache.get('s1:8'), undefined);
  assert.equal(cache.get(''), undefined);
});

test('ChangesSummaryCache：只接受对象 payload（不把 404/HTML 之类写进缓存）', async () => {
  const { memento, store } = memoryMemento();
  const cache = new ChangesSummaryCache(memento);
  await cache.put('s1:1', null);
  await cache.put('s1:2', 'oops');
  await cache.put('s1:3', 42);
  await cache.put('', { turn: 1 });
  assert.equal(cache.get('s1:1'), undefined);
  assert.equal(cache.get('s1:2'), undefined);
  assert.equal(cache.get('s1:3'), undefined);
  // 非法 payload 不产生任何写入
  assert.equal(store.get(CHANGES_CACHE_STORAGE_KEY), undefined);
});

test('ChangesSummaryCache：超过 30 天的条目读出时清掉', async () => {
  let now = 1_000_000;
  const { memento, store } = memoryMemento();
  const cache = new ChangesSummaryCache(memento, () => now);
  await cache.put('s1:7', { turn: 1 });
  now += 30 * 24 * 60 * 60 * 1000 + 1;
  assert.equal(cache.get('s1:7'), undefined);
  // 过期条目在读取时被删除并落盘
  const persisted = store.get(CHANGES_CACHE_STORAGE_KEY) as Record<string, unknown>;
  assert.deepEqual(persisted, {});
});

test('ChangesSummaryCache：超过 200 条时淘汰最旧的，保留最新', async () => {
  let now = 1_000_000;
  const { memento } = memoryMemento();
  const cache = new ChangesSummaryCache(memento, () => now);
  for (let i = 0; i < 205; i += 1) {
    now += 1000;
    await cache.put(`s1:${i}`, { turn: i });
  }
  assert.equal(cache.get('s1:0'), undefined, '最早的条目应被淘汰');
  assert.deepEqual(cache.get('s1:204'), { turn: 204 }, '最新条目保留');
});

test('ChangesSummaryCache：超过 512KB 时继续按写入时间淘汰', async () => {
  let now = 1_000_000;
  const { memento, store } = memoryMemento();
  const cache = new ChangesSummaryCache(memento, () => now);
  const big = { turn: 1, blob: 'x'.repeat(200 * 1024) };
  for (let i = 0; i < 5; i += 1) {
    now += 1000;
    await cache.put(`s1:${i}`, big);
  }
  const persisted = store.get(CHANGES_CACHE_STORAGE_KEY) as Record<string, unknown>;
  assert.ok(Object.keys(persisted).length < 5, '字节上限应触发淘汰');
  assert.ok(JSON.stringify(persisted).length <= 512 * 1024, '剩余缓存不超过字节上限');
  assert.deepEqual(cache.get('s1:4'), big, '最新条目保留');
});

test('ChangesSummaryCache：存储损坏/写入失败都不抛异常', async () => {
  const { memento, store } = memoryMemento();
  store.set(CHANGES_CACHE_STORAGE_KEY, 'not-an-object');
  const cache = new ChangesSummaryCache(memento);
  assert.equal(cache.get('s1:7'), undefined);
  await cache.put('s1:7', { turn: 1 });
  assert.deepEqual(cache.get('s1:7'), { turn: 1 });

  const throwing = new ChangesSummaryCache({
    get: () => undefined,
    update: () => Promise.reject(new Error('quota exceeded')),
  });
  await throwing.put('s1:7', { turn: 1 }); // 不应抛出
  assert.equal(throwing.get('s1:7'), undefined);
});

test('超大中文清单按 UTF-8 字节拒绝，保留较小的历史清单', async () => {
  const { memento } = memoryMemento();
  const cache = new ChangesSummaryCache(memento);
  await cache.put('old', { ok: true });
  await cache.put('large', { text: '鲸'.repeat(200000) });
  assert.equal(cache.get('large'), undefined);
  assert.deepEqual(cache.get('old'), { ok: true });
});
