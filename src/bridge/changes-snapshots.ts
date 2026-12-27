// src/bridge/changes-snapshots.ts — 每轮改动的全文快照（内容寻址、持久化）
//
// DSH 的 Host 只在「进程 + 会话存活期间」内存里/临时目录保存每轮改动的快照，
// 重启后 /api/changes.summary 和 /api/changes.diff 一律 404；而 VS Code 扩展若只用
// 「当前磁盘内容 + 反向套用 hunk」还原改前侧，文件被还原/后续修改后就再也显示不了
// 历史 diff。这里学 VS Code 自己的 Chat Editing / Checkpoint 存储：把每轮每个文件的
// 改前/改后全文存成按内容哈希命名的 blob（去重），再加一份 index 元数据（每轮一条），
// 点击历史卡片时直接读两份全文开 diff，完全不依赖当前磁盘、git 或 DSH 进程。
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

/** 单文件最大字节数（与 DSH workspace-changes 的 maxFileBytes 默认值对齐） */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 全部快照 blob 的总字节上限（超出后按轮次从旧到新淘汰） */
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** 最多保留的轮次数 */
const MAX_TURNS = 200;
/** 快照有效期：超过 30 天视为过期 */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** 采集时提交的一个文件（两侧文本都已还原好） */
export interface SnapshotFileInput {
  /** 文件在该轮 summary.files 里的下标 */
  index: number;
  /** DSH summary 里的路径（相对 cwd 或绝对） */
  path: string;
  /** 显示路径（可选） */
  display?: string;
  /** 扩展侧解析出的绝对路径，用于按路径回退查找 */
  absolutePath: string;
  before: string;
  after: string;
}

/** 采集时提交的一轮快照 */
export interface SnapshotTurnInput {
  sessionId: string;
  /** workspace/changes 事件的序号（与 summary URL 的 seq 一致） */
  seq: number;
  turn?: number;
  cwd?: string;
  files: SnapshotFileInput[];
}

/** 读出来的一个文件快照（两侧全文） */
export interface SnapshotFile {
  index: number;
  path: string;
  display?: string;
  absolutePath: string;
  before: string;
  after: string;
}

interface FileRecord {
  index: number;
  path: string;
  display?: string;
  absolutePath: string;
  beforeHash: string;
  afterHash: string;
}

interface TurnRecord {
  sessionId: string;
  seq: number;
  turn?: number;
  cwd?: string;
  /** 首次采集时间（毫秒），用于过期与淘汰 */
  capturedAt: number;
  files: FileRecord[];
}

interface IndexFile {
  version: 1;
  turns: Record<string, TurnRecord>;
}

function sha1(text: string): string {
  return createHash('sha1').update(text, 'utf8').digest('hex');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 把绝对路径归一成比较用的形式（Windows 不区分大小写） */
function normalizeForCompare(path: string): string {
  return process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;
}

/**
 * 跨重启保留每轮改动全文的快照仓库。
 *
 * 存储布局（与 VS Code chatEditingSessions 的思路一致）：
 *   <root>/index.json       轮次与文件元数据（指向 blob 哈希）
 *   <root>/blobs/<sha1>     完整文本，按内容哈希去重
 *
 * 所有写操作串行执行；读操作会等挂起的写入完成。任何磁盘错误都不抛给调用方
 * （快照是锦上添花，不能影响面板本身）。
 */
export class ChangesSnapshotStore {
  private indexCache: IndexFile | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(
    private readonly root: string,
    now?: () => number,
  ) {
    this.now = now ?? Date.now;
  }

  private indexFile(): string {
    return join(this.root, 'index.json');
  }

  private blobFile(hash: string): string {
    return join(this.root, 'blobs', hash);
  }

  private key(sessionId: string, seq: number): string {
    return `${sessionId}:${seq}`;
  }

  /** 读取 index（带内存缓存；损坏/缺失按空处理） */
  private async loadIndex(): Promise<IndexFile> {
    if (this.indexCache !== null) return this.indexCache;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(this.indexFile(), 'utf8'));
    } catch {
      parsed = null;
    }
    const index: IndexFile = { version: 1, turns: {} };
    if (isObject(parsed) && isObject(parsed.turns)) {
      for (const [key, value] of Object.entries(parsed.turns)) {
        const record = normalizeRecord(value);
        if (record !== null && key === this.key(record.sessionId, record.seq)) index.turns[key] = record;
      }
    }
    this.indexCache = index;
    return index;
  }

  private async writeIndex(index: IndexFile): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
    const tmp = this.indexFile() + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(index), 'utf8');
    await fs.rename(tmp, this.indexFile());
  }

  /** 该轮是否已经有可用的快照（没必要再采一遍） */
  async hasTurn(sessionId: string, seq: number): Promise<boolean> {
    await this.writeChain;
    const index = await this.loadIndex();
    const record = index.turns[this.key(sessionId, seq)];
    return record !== undefined && record.files.length > 0;
  }

  /**
   * 该轮已存快照的文件下标（只读元数据、不读 blob，很快）。
   * 桥接据此判断点击时能否走快路径（直接用持久化快照，不再向 Host 请求 diff）。
   */
  async indices(sessionId: string, seq: number): Promise<number[]> {
    await this.writeChain;
    if (typeof sessionId !== 'string' || sessionId === '' || !Number.isSafeInteger(seq)) return [];
    const db = await this.loadIndex();
    const record = db.turns[this.key(sessionId, seq)];
    if (record === undefined) return [];
    if (this.now() - record.capturedAt > MAX_AGE_MS) return [];
    return record.files.map((file) => file.index).sort((a, b) => a - b);
  }

  /**
   * 保存一轮快照。同一 (sessionId, seq) 重复保存时按文件 index 合并：
   * 新采集到的文件覆盖旧记录，没采集成功的旧文件保留（首次采集优先，避免后续
   * 磁盘已变化时把好数据冲掉）。
   */
  saveTurn(input: SnapshotTurnInput): Promise<void> {
    const task = this.writeChain.then(async () => {
      await this.doSaveTurn(input);
    });
    this.writeChain = task.catch(() => {});
    return task;
  }

  private async doSaveTurn(input: SnapshotTurnInput): Promise<void> {
    if (typeof input.sessionId !== 'string' || input.sessionId === '') return;
    if (!Number.isSafeInteger(input.seq) || input.seq < 0) return;
    if (!Array.isArray(input.files) || input.files.length === 0) return;

    const index = await this.loadIndex();
    const key = this.key(input.sessionId, input.seq);
    const existing = index.turns[key];
    const files = new Map<number, FileRecord>();
    for (const file of existing?.files ?? []) files.set(file.index, file);

    let added = false;
    for (const file of input.files) {
      if (!Number.isSafeInteger(file.index) || file.index < 0) continue;
      if (typeof file.path !== 'string' || file.path === '') continue;
      if (typeof file.absolutePath !== 'string' || file.absolutePath === '') continue;
      if (typeof file.before !== 'string' || typeof file.after !== 'string') continue;
      if (Buffer.byteLength(file.before, 'utf8') > MAX_FILE_BYTES) continue;
      if (Buffer.byteLength(file.after, 'utf8') > MAX_FILE_BYTES) continue;
      const next: FileRecord = {
        index: file.index,
        path: file.path,
        ...(typeof file.display === 'string' && file.display !== '' ? { display: file.display } : {}),
        absolutePath: file.absolutePath,
        beforeHash: sha1(file.before),
        afterHash: sha1(file.after),
      };
      const previous = files.get(file.index);
      if (previous !== undefined
        && previous.path === next.path
        && previous.display === next.display
        && previous.absolutePath === next.absolutePath
        && previous.beforeHash === next.beforeHash
        && previous.afterHash === next.afterHash) {
        // 已有完全相同的快照：不改记录，也不触发重写 index / gc（Reload 后历史 summary 重放时省磁盘和 CPU）
        continue;
      }
      files.set(file.index, next);
      added = true;
    }
    if (files.size === 0) return;
    // 请求里的文件全都与已有记录一致：幂等 no-op，不重写 index.json，也不遍历 stat 全部 blob
    if (!added && existing !== undefined) return;

    const record: TurnRecord = {
      sessionId: input.sessionId,
      seq: input.seq,
      ...(Number.isSafeInteger(input.turn) ? { turn: input.turn } : {}),
      ...(typeof input.cwd === 'string' && input.cwd !== '' ? { cwd: input.cwd } : {}),
      capturedAt: existing?.capturedAt ?? this.now(),
      files: [...files.values()].sort((a, b) => a.index - b.index),
    };
    index.turns[key] = record;

    const removed = this.pruneRecords(index);

    // 先把新记录引用的 blob 写出来，再写 index：index 永远不会指向不存在的 blob
    if (added || existing === undefined) {
      await this.writeBlobsFor(record, input.files);
    }
    await this.writeIndex(index);
    if (removed || added || existing === undefined) await this.gcBlobs(index);
  }

  private async writeBlobsFor(record: TurnRecord, inputs: SnapshotFileInput[]): Promise<void> {
    await fs.mkdir(join(this.root, 'blobs'), { recursive: true });
    const byIndex = new Map(inputs.map((file) => [file.index, file]));
    for (const file of record.files) {
      const input = byIndex.get(file.index);
      if (input === undefined) continue;
      await this.writeBlob(file.beforeHash, input.before);
      await this.writeBlob(file.afterHash, input.after);
    }
  }

  private async writeBlob(hash: string, text: string): Promise<void> {
    const target = this.blobFile(hash);
    try {
      await fs.access(target);
      return;
    } catch {
      /* 还没写过这个内容 */
    }
    const tmp = target + '.' + Math.random().toString(36).slice(2) + '.tmp';
    await fs.writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
    try {
      await fs.rename(tmp, target);
    } catch {
      // 并发写入同内容：别的写入已经落盘，tmp 清理掉即可
      await fs.rm(tmp, { force: true }).catch(() => {});
      await fs.access(target).catch(async () => {
        await fs.writeFile(target, text, { mode: 0o600, flag: 'wx' });
      });
    }
  }

  /** 过期 / 超轮次数 / 超总字节数时淘汰最旧的轮次；返回是否删除了记录 */
  private pruneRecords(index: IndexFile): boolean {
    const now = this.now();
    const keys = Object.keys(index.turns);
    let removed = false;
    for (const key of keys) {
      const record = index.turns[key]!;
      if (now - record.capturedAt > MAX_AGE_MS) {
        delete index.turns[key];
        removed = true;
      }
    }
    const oldestFirst = (): string[] =>
      Object.keys(index.turns).sort((a, b) => index.turns[a]!.capturedAt - index.turns[b]!.capturedAt);
    while (Object.keys(index.turns).length > MAX_TURNS) {
      const victim = oldestFirst()[0];
      if (victim === undefined) break;
      delete index.turns[victim];
      removed = true;
    }
    return removed;
  }

  /** 删除没有任何轮次引用的 blob，防止历史快照无限增长 */
  private async gcBlobs(index: IndexFile): Promise<void> {
    const sizeCache = new Map<string, number>();
    const sizeOf = async (hash: string): Promise<number> => {
      const cached = sizeCache.get(hash);
      if (cached !== undefined) return cached;
      let size = 0;
      try {
        size = (await fs.stat(this.blobFile(hash))).size;
      } catch {
        size = 0;
      }
      sizeCache.set(hash, size);
      return size;
    };
    const collect = async (): Promise<{ referenced: Set<string>; total: number }> => {
      const referenced = new Set<string>();
      let total = 0;
      for (const record of Object.values(index.turns)) {
        for (const file of record.files) {
          referenced.add(file.beforeHash);
          referenced.add(file.afterHash);
        }
      }
      for (const hash of referenced) total += await sizeOf(hash);
      return { referenced, total };
    };
    let { referenced, total } = await collect();
    const oldestFirst = (): string[] =>
      Object.keys(index.turns).sort((a, b) => index.turns[a]!.capturedAt - index.turns[b]!.capturedAt);
    let prunedMore = false;
    while (total > MAX_TOTAL_BYTES && Object.keys(index.turns).length > 1) {
      const victim = oldestFirst()[0];
      if (victim === undefined) break;
      delete index.turns[victim];
      prunedMore = true;
      ({ referenced, total } = await collect());
    }
    if (prunedMore) await this.writeIndex(index);

    let names: string[] = [];
    try {
      names = await fs.readdir(join(this.root, 'blobs'));
    } catch {
      return;
    }
    for (const name of names) {
      if (referenced.has(name)) continue;
      await fs.rm(join(this.root, 'blobs', name), { force: true }).catch(() => {});
    }
  }

  /** 按精确坐标取一个文件快照；没有/文件缺失返回 null */
  findByCoordinates(sessionId: string, seq: number, index: number): Promise<SnapshotFile | null> {
    const task = this.writeChain.then(async () => {
      if (typeof sessionId !== 'string' || sessionId === '' || !Number.isSafeInteger(seq) || !Number.isSafeInteger(index)) {
        return null;
      }
      const db = await this.loadIndex();
      const record = db.turns[this.key(sessionId, seq)];
      if (record === undefined) return null;
      if (this.now() - record.capturedAt > MAX_AGE_MS) return null;
      const file = record.files.find((entry) => entry.index === index);
      if (file === undefined) return null;
      return await this.readSnapshot(file);
    });
    this.writeChain = task.then(() => {}, () => {});
    return task.catch(() => null);
  }

  /** 按绝对路径找最近一次快照（供没有精确坐标时兜底）；可按会话过滤 */
  findByPath(absolutePath: string, sessionId?: string): Promise<SnapshotFile | null> {
    const task = this.writeChain.then(async () => {
      if (typeof absolutePath !== 'string' || absolutePath === '') return null;
      const db = await this.loadIndex();
      const wanted = normalizeForCompare(absolutePath);
      const records = Object.values(db.turns)
        .filter((record) => sessionId === undefined || record.sessionId === sessionId)
        .filter((record) => this.now() - record.capturedAt <= MAX_AGE_MS)
        .sort((a, b) => b.capturedAt - a.capturedAt);
      for (const record of records) {
        for (const file of record.files) {
          if (normalizeForCompare(file.absolutePath) !== wanted) continue;
          const snapshot = await this.readSnapshot(file);
          if (snapshot !== null) return snapshot;
        }
      }
      return null;
    });
    this.writeChain = task.then(() => {}, () => {});
    return task.catch(() => null);
  }

  private async readSnapshot(file: FileRecord): Promise<SnapshotFile | null> {
    try {
      const [before, after] = await Promise.all([
        fs.readFile(this.blobFile(file.beforeHash), 'utf8'),
        fs.readFile(this.blobFile(file.afterHash), 'utf8'),
      ]);
      return {
        index: file.index,
        path: file.path,
        ...(file.display !== undefined ? { display: file.display } : {}),
        absolutePath: file.absolutePath,
        before,
        after,
      };
    } catch {
      return null;
    }
  }
}

/** 校验并归一化 index 里的一条轮次记录（防损坏/旧格式） */
function normalizeRecord(value: unknown): TurnRecord | null {
  if (!isObject(value)) return null;
  if (typeof value.sessionId !== 'string' || value.sessionId === '') return null;
  if (!Number.isSafeInteger(value.seq)) return null;
  if (typeof value.capturedAt !== 'number') return null;
  if (!Array.isArray(value.files)) return null;
  const files: FileRecord[] = [];
  for (const entry of value.files) {
    if (!isObject(entry)) continue;
    if (!Number.isSafeInteger(entry.index)) continue;
    if (typeof entry.path !== 'string' || entry.path === '') continue;
    if (typeof entry.absolutePath !== 'string' || entry.absolutePath === '') continue;
    if (typeof entry.beforeHash !== 'string' || typeof entry.afterHash !== 'string') continue;
    // 索引中的内容地址必须是固定格式的文件名。
    if (!/^[a-f0-9]{40}$/.test(entry.beforeHash) || !/^[a-f0-9]{40}$/.test(entry.afterHash)) continue;
    files.push({
      index: entry.index as number,
      path: entry.path,
      ...(typeof entry.display === 'string' ? { display: entry.display } : {}),
      absolutePath: entry.absolutePath,
      beforeHash: entry.beforeHash,
      afterHash: entry.afterHash,
    });
  }
  return {
    sessionId: value.sessionId,
    seq: value.seq as number,
    ...(Number.isSafeInteger(value.turn) ? { turn: value.turn as number } : {}),
    ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
    capturedAt: value.capturedAt,
    files,
  };
}

/** 供扩展入口按 `context.globalStorageUri` 直接构造 */
export function snapshotStoreFor(globalStoragePath: string): ChangesSnapshotStore {
  return new ChangesSnapshotStore(join(globalStoragePath, 'changes-snapshots'));
}
