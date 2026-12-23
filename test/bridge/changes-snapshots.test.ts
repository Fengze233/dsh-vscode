// test/bridge/changes-snapshots.test.ts — 每轮改动全文快照（内容寻址持久化）单测
// 覆盖：按坐标/按路径读取、blob 去重、合并、并发、超限跳过、过期、损坏容错、跨实例读取。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChangesSnapshotStore, snapshotStoreFor, type SnapshotFileInput } from '../../src/bridge/changes-snapshots';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function file(index: number, path: string, before: string, after: string): SnapshotFileInput {
  return {
    index,
    path,
    display: path,
    absolutePath: '/ws/' + path,
    before,
    after,
  };
}

async function makeRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'dsh-snap-'));
}

async function blobNames(root: string): Promise<string[]> {
  try {
    return (await readdir(join(root, 'blobs'))).sort();
  } catch {
    return [];
  }
}

test('保存一轮快照后可读取、blob 按内容哈希去重、可按路径查最近快照', async () => {
  const root = await makeRoot();
  const now = 1_000_000_000;
  try {
    const store = new ChangesSnapshotStore(root, () => now);
    await store.saveTurn({
      sessionId: 's1', seq: 7, turn: 2, cwd: '/ws',
      files: [
        file(0, 'src/a.ts', 'a\n', 'b\n'),
        file(1, 'src/b.ts', 'a\n', 'c\n'),
      ],
    });
    const a = await store.findByCoordinates('s1', 7, 0);
    assert.deepEqual(a, {
      index: 0, path: 'src/a.ts', display: 'src/a.ts', absolutePath: '/ws/src/a.ts',
      before: 'a\n', after: 'b\n',
    });
    const b = await store.findByCoordinates('s1', 7, 1);
    assert.equal(b?.before, 'a\n');
    assert.equal(b?.after, 'c\n');

    const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8'));
    const record = index.turns['s1:7'];
    assert.equal(record.turn, 2);
    assert.equal(record.cwd, '/ws');
    assert.match(record.files[0].beforeHash, /^[0-9a-f]{40}$/);
    // 'a\n' 只存一份 = 3 个 blob（a/b/c）
    assert.equal((await blobNames(root)).length, 3);

    // 按绝对路径查，且最近的轮次优先
    const byPath = await store.findByPath('/ws/src/a.ts');
    assert.equal(byPath?.after, 'b\n');
    assert.equal(await store.findByPath('/ws/src/a.ts', 'other-session'), null);
    assert.equal((await store.findByPath('/ws/src/a.ts', 's1'))?.before, 'a\n');
    assert.equal(await store.findByPath('/ws/nope.ts'), null);

    // 不存在的坐标 / 非法输入
    assert.equal(await store.findByCoordinates('s1', 7, 2), null);
    assert.equal(await store.findByCoordinates('s1', 8, 0), null);
    assert.equal(await store.findByCoordinates('', 7, 0), null);
    assert.equal(await store.findByCoordinates('s1', 1.5, 0), null);
    assert.equal(await store.findByPath(''), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('同一轮重复保存按 index 合并：新文件覆盖、没采集成功的旧文件保留', async () => {
  const root = await makeRoot();
  try {
    const store = new ChangesSnapshotStore(root, () => 1_000_000);
    await store.saveTurn({ sessionId: 's1', seq: 1, files: [file(0, 'src/a.ts', 'old\n', 'mid\n')] });
    // 第二次只采到 index 1（例如 a 已经被用户改过，还原不了）
    await store.saveTurn({ sessionId: 's1', seq: 1, files: [file(1, 'src/b.ts', 'x\n', 'y\n')] });
    assert.equal((await store.findByCoordinates('s1', 1, 0))?.after, 'mid\n');
    assert.equal((await store.findByCoordinates('s1', 1, 1))?.after, 'y\n');
    // 第三次采到 index 0 的新值 → 覆盖
    await store.saveTurn({ sessionId: 's1', seq: 1, files: [file(0, 'src/a.ts', 'old\n', 'new\n')] });
    assert.equal((await store.findByCoordinates('s1', 1, 0))?.after, 'new\n');
    assert.equal((await store.findByCoordinates('s1', 1, 1))?.after, 'y\n');
    // 空的保存请求不产生记录
    await store.saveTurn({ sessionId: 's2', seq: 1, files: [] });
    assert.equal(await store.findByCoordinates('s2', 1, 0), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('并发保存/读取不丢数据', async () => {
  const root = await makeRoot();
  try {
    const store = new ChangesSnapshotStore(root, () => 1_000_000);
    await Promise.all(
      [1, 2, 3, 4, 5].map((seq) =>
        store.saveTurn({
          sessionId: 's1', seq,
          files: [file(0, `f${seq}.ts`, `before-${seq}\n`, `after-${seq}\n`)],
        }),
      ),
    );
    const found = await Promise.all([1, 2, 3, 4, 5].map((seq) => store.findByCoordinates('s1', seq, 0)));
    found.forEach((snap, i) => {
      assert.equal(snap?.after, `after-${i + 1}\n`);
      assert.equal(snap?.before, `before-${i + 1}\n`);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('超过单文件大小上限的文件跳过，其余文件照常保存', async () => {
  const root = await makeRoot();
  try {
    const store = new ChangesSnapshotStore(root, () => 1_000_000);
    const huge = 'x'.repeat(2 * 1024 * 1024 + 1);
    await store.saveTurn({
      sessionId: 's1', seq: 1,
      files: [file(0, 'huge.txt', huge, huge), file(1, 'small.txt', 'a', 'b')],
    });
    assert.equal(await store.findByCoordinates('s1', 1, 0), null);
    assert.equal((await store.findByCoordinates('s1', 1, 1))?.after, 'b');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('超过 30 天的快照读不到，保存新快照时清掉旧记录与 blob', async () => {
  const root = await makeRoot();
  const t0 = 1_000_000_000;
  try {
    const store = new ChangesSnapshotStore(root, () => t0);
    await store.saveTurn({ sessionId: 's1', seq: 1, files: [file(0, 'old.ts', 'old-before\n', 'old-after\n')] });
    const oldBlobs = await blobNames(root);

    const later = new ChangesSnapshotStore(root, () => t0 + 31 * DAY);
    assert.equal(await later.findByCoordinates('s1', 1, 0), null);
    assert.equal(await later.findByPath('/ws/old.ts'), null);

    await later.saveTurn({ sessionId: 's1', seq: 2, files: [file(0, 'new.ts', 'new-before\n', 'new-after\n')] });
    const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8'));
    assert.deepEqual(Object.keys(index.turns), ['s1:2']);
    const remaining = await blobNames(root);
    for (const name of oldBlobs) assert.equal(remaining.includes(name), false, `旧 blob ${name} 应被清理`);
    // 另一个实例（模拟扩展重启）从磁盘读回
    const reopened = new ChangesSnapshotStore(root, () => t0 + 31 * DAY);
    assert.equal((await reopened.findByCoordinates('s1', 2, 0))?.after, 'new-after\n');
    assert.equal(await reopened.findByCoordinates('s1', 1, 0), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('超过 200 轮时淘汰最旧的轮次并清理其 blob', async () => {
  const root = await makeRoot();
  let now = 1_000_000_000;
  try {
    const store = new ChangesSnapshotStore(root, () => now);
    for (let seq = 1; seq <= 201; seq += 1) {
      now += 1000;
      await store.saveTurn({
        sessionId: 's1', seq,
        files: [file(0, `f${seq}.ts`, `b-${seq}\n`, `a-${seq}\n`)],
      });
    }
    assert.equal(await store.findByCoordinates('s1', 1, 0), null);
    assert.equal((await store.findByCoordinates('s1', 2, 0))?.after, 'a-2\n');
    assert.equal((await store.findByCoordinates('s1', 201, 0))?.after, 'a-201\n');
    const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8'));
    assert.equal(Object.keys(index.turns).length, 200);
    // 只应有 200*2 个 blob
    assert.equal((await blobNames(root)).length, 400);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('index 损坏时按空处理且后续保存仍可用', async () => {
  const root = await makeRoot();
  try {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'index.json'), '{not-json', 'utf8');
    const store = new ChangesSnapshotStore(root, () => 1_000_000);
    assert.equal(await store.findByCoordinates('s1', 1, 0), null);
    await store.saveTurn({ sessionId: 's1', seq: 1, files: [file(0, 'a.ts', 'x', 'y')] });
    assert.equal((await store.findByCoordinates('s1', 1, 0))?.after, 'y');
    // 重新实例化（扩展重启）仍读得到
    const again = new ChangesSnapshotStore(root, () => 1_000_000);
    assert.equal((await again.findByCoordinates('s1', 1, 0))?.before, 'x');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('snapshotStoreFor 在指定目录下使用 changes-snapshots 子目录', async () => {
  const base = await makeRoot();
  try {
    const store = snapshotStoreFor(base);
    await store.saveTurn({ sessionId: 's1', seq: 1, files: [file(0, 'a.ts', 'x', 'y')] });
    const entries = await readdir(join(base, 'changes-snapshots'));
    assert.ok(entries.includes('index.json'));
    assert.ok(entries.includes('blobs'));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('indices：按轮次返回已存快照的文件下标（排序），过期/未知返回空', async () => {
  const root = await makeRoot();
  const t0 = 1_000_000_000;
  try {
    const store = new ChangesSnapshotStore(root, () => t0);
    await store.saveTurn({
      sessionId: 's1', seq: 1,
      files: [file(2, 'c.ts', 'x', 'y'), file(0, 'a.ts', 'x', 'y')],
    });
    assert.deepEqual(await store.indices('s1', 1), [0, 2]);
    assert.deepEqual(await store.indices('s1', 2), []);
    assert.deepEqual(await store.indices('', 1), []);
    const later = new ChangesSnapshotStore(root, () => t0 + 31 * DAY);
    assert.deepEqual(await later.indices('s1', 1), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('损坏索引：忽略非法内容地址和会话坐标不匹配的记录', async () => {
  const root = await makeRoot();
  try {
    const store = new ChangesSnapshotStore(root);
    await store.saveTurn({ sessionId: 's', seq: 1, files: [file(0, 'a', 'a', 'b')] });
    const path = join(root, 'index.json');
    const index = JSON.parse(await readFile(path, 'utf8'));
    const record = index.turns['s:1'];
    index.turns['other:2'] = structuredClone(record);
    record.files[0].afterHash = 'bad-address';
    await writeFile(path, JSON.stringify(index));
    const next = new ChangesSnapshotStore(root);
    assert.equal(await next.hasTurn('s', 1), false);
    assert.equal(await next.hasTurn('other', 2), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('重复保存完全相同的快照是幂等 no-op：不重写 index.json', async () => {
  const root = await makeRoot();
  try {
    const store = new ChangesSnapshotStore(root, () => 1_000_000);
    const input = { sessionId: 's1', seq: 1, files: [file(0, 'src/a.ts', 'old\n', 'new\n')] };
    await store.saveTurn(input);
    const indexPath = join(root, 'index.json');
    const first = await stat(indexPath);
    await new Promise((r) => setTimeout(r, 30));
    await store.saveTurn({ ...input, files: [file(0, 'src/a.ts', 'old\n', 'new\n')] });
    const second = await stat(indexPath);
    assert.equal(second.mtimeMs, first.mtimeMs, '内容没变时不应重写 index.json（Reload 重放历史 summary 不产生写盘）');
    assert.equal((await store.findByCoordinates('s1', 1, 0))?.after, 'new\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
