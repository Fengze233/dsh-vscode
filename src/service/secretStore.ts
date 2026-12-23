// 代理同步读取内存，凭据只通过 VS Code 的密钥存储持久化。
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Memento, SecretStorage } from 'vscode';
import { SESSION_KEY_PREFIX, type SessionStore, type StoredSession } from './session';

// remoteName 只标识连接类型。将非敏感标识保存在远程扩展宿主，跨工作区复用。
export function remoteSessionScope(directory: string | undefined): string | null {
  if (!directory) return null;
  const file = join(directory, 'session-scope');
  try {
    if (!existsSync(file)) {
      mkdirSync(directory, { recursive: true });
      // 多窗口首次启动时只发布写完的标识，已存在的标识由先完成的窗口决定。
      const tmp = file + '.' + randomUUID();
      writeFileSync(tmp, randomUUID(), { flag: 'wx', mode: 0o600 });
      try {
        linkSync(tmp, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      } finally {
        unlinkSync(tmp);
      }
    }
    const id = readFileSync(file, 'utf8');
    return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) ? id : null;
  } catch { return null; }
}

export function createSecretStore(secrets: Pick<SecretStorage, 'get' | 'store' | 'delete'>,
  legacy: Pick<Memento, 'get' | 'update'>, scope?: string | null): SessionStore & { load(authority: string): Promise<void> } {
  // 本地沿用原有迁移路径。远程无法确定宿主时只使用内存。
  const persisted = (key: string) => scope === undefined ? key : `remote:${scope}:${key}`;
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
      if (scope === null) return;
      void enqueue(async () => {
        await secrets.store(persisted(key), JSON.stringify(value));
        if (scope === undefined) await legacy.update(key, undefined);
      });
    },
    delete(key) {
      cache.set(key, undefined);
      if (scope === null) return;
      void enqueue(async () => {
        if (scope === undefined) await legacy.update(key, undefined);
        await secrets.delete(persisted(key));
      });
    },
    async load(authority) {
      if (scope === null) return;
      const key = SESSION_KEY_PREFIX + authority;
      if (cache.has(key)) return;
      await enqueue(async () => {
        if (cache.has(key)) return;
        const raw = await secrets.get(persisted(key));
        if (cache.has(key)) return;
        const old = scope === undefined ? legacy.get<StoredSession>(key) : undefined;
        let value: StoredSession | undefined;
        try {
          value = raw === undefined ? old : JSON.parse(raw);
        } catch { /* 无效记录交给正常登录流程恢复 */ }
        if (value && value.authority === authority && Number.isFinite(value.expiresAt) &&
            value.expiresAt > Date.now() && typeof value.cookie === 'string' && !/[\r\n]/.test(value.cookie)) {
          cache.set(key, value);
          if (raw === undefined) await secrets.store(persisted(key), JSON.stringify(value));
        } else if (raw !== undefined) {
          await secrets.delete(persisted(key));
        }
        // 写入失败时保留原记录，下一次激活仍可以迁移。
        if (old !== undefined) await legacy.update(key, undefined);
      });
    },
  };
}
