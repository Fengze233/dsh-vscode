// 代理同步读取内存，凭据只通过 VS Code 的密钥存储持久化。
import type { Memento, SecretStorage } from 'vscode';
import { SESSION_KEY_PREFIX, type SessionStore, type StoredSession } from './session';

export function createSecretStore(secrets: Pick<SecretStorage, 'get' | 'store' | 'delete'>,
  legacy: Pick<Memento, 'get' | 'update'>): SessionStore & { load(authority: string): Promise<void> } {
  const cache = new Map<string, StoredSession | undefined>();
  let pending = Promise.resolve();
  // 顺序写入，避免旧的兑换结果覆盖后来的登出。密钥服务不可用时仅在内存中使用。
  function enqueue(task: () => Promise<void>): Promise<void> {
    pending = pending.then(task).catch(() => {});
    return pending;
  }
  return {
    get: key => cache.get(key),
    set(key, value) {
      cache.set(key, value);
      void enqueue(async () => {
        await secrets.store(key, JSON.stringify(value));
        await legacy.update(key, undefined);
      });
    },
    delete(key) {
      cache.set(key, undefined);
      void enqueue(async () => {
        await legacy.update(key, undefined);
        await secrets.delete(key);
      });
    },
    async load(authority) {
      const key = SESSION_KEY_PREFIX + authority;
      if (cache.has(key)) return;
      await enqueue(async () => {
        if (cache.has(key)) return;
        const raw = await secrets.get(key);
        if (cache.has(key)) return;
        const old = legacy.get<StoredSession>(key);
        let value: StoredSession | undefined;
        try {
          value = raw === undefined ? old : JSON.parse(raw);
        } catch { /* 无效记录交给正常登录流程恢复 */ }
        if (value && value.authority === authority && Number.isFinite(value.expiresAt) &&
            value.expiresAt > Date.now() && typeof value.cookie === 'string' && !/[\r\n]/.test(value.cookie)) {
          cache.set(key, value);
          if (raw === undefined) await secrets.store(key, JSON.stringify(value));
        } else if (raw !== undefined) {
          await secrets.delete(key);
        }
        // 写入失败时保留原记录，下一次激活仍可以迁移。
        if (old !== undefined) await legacy.update(key, undefined);
      });
    },
  };
}
