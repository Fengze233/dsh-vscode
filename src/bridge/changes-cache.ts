// src/bridge/changes-cache.ts — 「本轮改动」清单缓存（扩展宿主持久化）
// DSH 的 Host 只在「进程 + 会话存活期间」按需服务 workspace/changes 的 summary，
// 重启后同一坐标一律 404，会话历史里的改动卡片随之消失。这里把页面成功拿到的
// summary 存进 VS Code 的 globalState，之后 404 时回放（桥接层据此合成 200 响应）。
// 只缓存清单（文件/行数，通常几 KB），不缓存 diff。
import type * as vscode from 'vscode';

/** 只用到 globalState / workspaceState 的 get/update 两个方法，便于单测注入 */
export interface CacheMemento {
  get<T>(key: string): T | undefined;
  update<T>(key: string, value: T): Thenable<void>;
}

interface Entry {
  /** 写入时间（毫秒），用于过期与淘汰 */
  cachedAt: number;
  /** Host 原样返回的 summary JSON（形状由 DSH 校验，这里不做二次解释） */
  payload: unknown;
}

type Store = Record<string, Entry>;

/** globalState 里的存储键（前缀避免与其他扩展状态冲突） */
export const CHANGES_CACHE_STORAGE_KEY = 'dsh.bridge.changesSummaryCache';
/** 最多保留的会话条目数 */
const MAX_ENTRIES = 200;
/** 条目有效期：超过 30 天视为过期（旧会话的改动卡片不再回放） */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** 整个缓存序列化后的字节上限（globalState 是 JSON 存储，过大会拖慢写入） */
const MAX_BYTES = 512 * 1024;

/**
 * 一个扩展实例的 summary 缓存。
 *
 * 键为 `sessionId:seq`（与桥接侧一致）；读写都是同步读 + 异步写，
 * 高频率写入（每轮卡片一次）时可接受。
 */
export class ChangesSummaryCache {
  private readonly now: () => number;

  constructor(
    private readonly memento: CacheMemento,
    now?: () => number,
  ) {
    this.now = now ?? Date.now;
  }

  /**
   * 读一条缓存；过期条目会顺手清掉。
   *
   * @param key `sessionId:seq`
   * @returns 缓存 payload；没有/过期/形状不对返回 undefined
   */
  get(key: string): unknown | undefined {
    if (typeof key !== 'string' || key === '') return undefined;
    const store = this.read();
    const entry = store[key];
    if (entry === undefined || typeof entry.cachedAt !== 'number') return undefined;
    if (this.now() - entry.cachedAt > MAX_AGE_MS) {
      delete store[key];
      void this.write(store);
      return undefined;
    }
    return entry.payload;
  }

  /**
   * 写入一条缓存（payload 必须是对象，避免把 404 页面之类的东西存进去）。
   *
   * @param key `sessionId:seq`
   * @param payload Host 返回的 summary JSON
   */
  async put(key: string, payload: unknown): Promise<void> {
    if (typeof key !== 'string' || key === '' || payload === null || typeof payload !== 'object') return;
    const store = this.read();
    const entry = { cachedAt: this.now(), payload };
    // 超大条目直接跳过，保留其他历史会话的缓存。
    if (Buffer.byteLength(JSON.stringify({ [key]: entry })) > MAX_BYTES) return;
    store[key] = entry;
    this.prune(store);
    await this.write(store);
  }

  private read(): Store {
    const value = this.memento.get<Store>(CHANGES_CACHE_STORAGE_KEY);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    const store: Store = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== null && typeof entry === 'object' && typeof entry.cachedAt === 'number') {
        store[key] = entry as Entry;
      }
    }
    return store;
  }

  private async write(store: Store): Promise<void> {
    try {
      await this.memento.update(CHANGES_CACHE_STORAGE_KEY, store);
    } catch {
      /* 配额/写入失败：缓存是锦上添花，不能影响面板本身 */
    }
  }

  /** 过期、超条数、超字节数时按 cachedAt 从旧到新淘汰 */
  private prune(store: Store): void {
    const now = this.now();
    for (const [key, entry] of Object.entries(store)) {
      if (now - entry.cachedAt > MAX_AGE_MS) delete store[key];
    }
    const oldestFirst = (): string[] =>
      Object.keys(store).sort((a, b) => store[a]!.cachedAt - store[b]!.cachedAt);
    while (Object.keys(store).length > MAX_ENTRIES) {
      const victim = oldestFirst()[0];
      if (victim === undefined) break;
      delete store[victim];
    }
    while (Object.keys(store).length > 0 && Buffer.byteLength(JSON.stringify(store)) > MAX_BYTES) {
      const victim = oldestFirst()[0];
      if (victim === undefined) break;
      delete store[victim];
    }
  }
}

/** 便于扩展入口直接传 `context.globalState`（结构上满足 CacheMemento） */
export type GlobalStateLike = Pick<vscode.Memento, 'get' | 'update'>;
