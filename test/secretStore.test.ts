import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSecretStore } from '../src/service/secretStore';

const authority = 'localhost:3080';
const key = 'auth-session:' + authority;
const value = { authority, cookie: 'test=1', expiresAt: Date.now() + 60000, issuedAt: Date.now() };

function fixture(fail = false) {
  const old = new Map<string, unknown>([[key, value]]);
  const saved = new Map<string, string>();
  const store = createSecretStore({
    async get(k) { return saved.get(k); },
    async store(k, v) {
      if (fail) throw new Error('密钥服务不可用');
      saved.set(k, v);
    },
    async delete(k) { saved.delete(k); },
  }, {
    get: <T>(k: string) => old.get(k) as T,
    async update(k, v) { old.set(k, v); },
  });
  return { store, saved, old };
}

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
