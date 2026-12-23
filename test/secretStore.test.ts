import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecretStore, remoteSessionScope } from '../src/service/secretStore';

const authority = 'localhost:3080';
const key = 'auth-session:' + authority;
const value = { authority, cookie: 'test=1', expiresAt: Date.now() + 60000, issuedAt: Date.now() };

function fixture(fail = false) {
  const old = new Map<string, unknown>([[key, value]]);
  const saved = new Map<string, string>();
  const open = (scope?: string | null) => createSecretStore({
    async get(k) { return saved.get(k); },
    async store(k, v) {
      if (fail) throw new Error('密钥服务不可用');
      saved.set(k, v);
    },
    async delete(k) { saved.delete(k); },
  }, {
    get: <T>(k: string) => old.get(k) as T,
    async update(k, v) { old.set(k, v); },
  }, scope);
  return { store: open(), saved, old, open };
}

test('同端口的远程环境独立保存、恢复和删除登录', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { open, old, saved } = fixture();
  const host = (name: string) => open(remoteSessionScope(join(root, name)));
  saved.set(key, JSON.stringify(value));
  for (const name of ['a', 'b']) {
    const store = host(name);
    await store.load(authority);
    assert.equal(store.get(key), undefined);
    store.set(key, { ...value, cookie: name });
    await store.load('localhost:3081');
  }
  const a = host('a');
  await a.load(authority);
  assert.equal(a.get(key)?.cookie, 'a');
  a.delete(key);
  await a.load('localhost:3081');
  const b = host('b');
  await b.load(authority);
  assert.equal(b.get(key)?.cookie, 'b');
  assert.equal(saved.size, 2);
  assert.equal(saved.get(key), JSON.stringify(value));
  assert.equal(old.get(key), value);
});

test('远程目录不可用时不回退到共享登录', async () => {
  const { open, saved, old } = fixture();
  const store = open(remoteSessionScope(undefined));
  await store.load(authority);
  assert.equal(store.get(key), undefined);
  store.set(key, value);
  assert.equal(store.get(key), value);
  store.delete(key);
  assert.equal(saved.size, 0);
  assert.equal(old.get(key), value);
});

test('损坏的远程标识不能成为共享存储键', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'session-scope'), '');
  assert.equal(remoteSessionScope(root), null);
});

test('会话按目标迁移，写入密钥成功后清除普通存储', async () => {
  const { store, saved, old } = fixture();
  await store.load(authority);
  assert.deepEqual(store.get(key), value);
  assert.deepEqual(JSON.parse(saved.get(key)!), value);
  assert.equal(old.get(key), undefined);
  store.delete(key);
  await store.load('localhost:3081');
  assert.equal(saved.has(key), false);
  assert.equal(store.get(key), undefined);
});

test('密钥迁移失败时保留原记录，新会话只存内存', async () => {
  const { store, old } = fixture(true);
  await store.load(authority);
  store.set(key, { ...value, cookie: 'new=2' });
  await store.load('localhost:3081');
  assert.equal(store.get(key)?.cookie, 'new=2');
  assert.deepEqual(old.get(key), value);
});
