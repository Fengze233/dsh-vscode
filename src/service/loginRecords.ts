// 清理 DSH Desktop（Chromium）本地认证 Cookie 中堆积的 dsh-auth-* 记录（issue #64）。
// DSH 官方 bug：每次随机端口启动都会新增一条环回 dsh-auth-* Cookie，长期累积后
// 请求头超过 Node 16KB 限制，登录/启动失败；这里只清理这类 Cookie，不动账号凭据。
import { copyFileSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

/** 自动清理阈值：超过后保留最新一条、删除其余环回 dsh-auth-* Cookie */
export const DEFAULT_MAX_AUTH_COOKIES = 48;
/** 清理前备份保留数量与最长保留天数 */
export const DEFAULT_BACKUP_KEEP = 3;
export const DEFAULT_BACKUP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** 环回 host_key 白名单（只清本地认证 Cookie，避免误删远端站点） */
const LOOPBACK_HOSTS_SQL = "('127.0.0.1','localhost','::1')";
const AUTH_COOKIE_PATTERN = "name LIKE 'dsh-auth-%'";

export interface LoginCookieCleanupOptions {
  /** 忽略阈值，直接清理（命令手动触发时使用） */
  force?: boolean;
  /** 自动模式阈值，默认 48 */
  threshold?: number;
  /** 清理后保留最新的几条，默认 1；0 表示全删 */
  keepNewest?: number;
  /** 备份最多保留几个，默认 3 */
  backupsToKeep?: number;
  /** 备份最长保留毫秒，默认 30 天 */
  backupMaxAgeMs?: number;
  now?: Date;
}

export interface LoginCookieCleanupResult {
  dbPath: string;
  /** 清理前匹配的环回认证 Cookie 总数 */
  total: number;
  /** 实际删除数 */
  removed: number;
  backupPath: string | null;
  /** 跳过原因（缺失/无 sqlite/被占用/无 cookies 表等） */
  skipped?: string;
}

export interface DesktopCookieDiscoveryOptions {
  homeDir?: string;
  exists?: (p: string) => boolean;
  listDir?: (p: string) => string[];
  /** 测试时可替换 /mnt/c/Users 根路径 */
  wslUsersRoot?: string;
}

/**
 * 发现可能的 DSH Desktop Cookie 数据库路径。
 * 支持 Windows 原生、macOS、Linux，以及 WSL 中挂载的 Windows 用户目录。
 */
export function desktopCookieDbCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  opts: DesktopCookieDiscoveryOptions = {},
): string[] {
  const home = opts.homeDir ?? homedir();
  const exists = opts.exists ?? existsSync;
  const listDir = opts.listDir ?? ((p: string) => readdirSync(p));
  const raw: string[] = [];
  const override = env.DSH_DESKTOP_COOKIES_PATH;
  if (override !== undefined && override !== '') raw.push(override);
  if (platform === 'win32') {
    if (env.APPDATA) raw.push(join(env.APPDATA, '@deepseek-ai', 'dsh-desktop', 'Network', 'Cookies'));
  } else if (platform === 'darwin') {
    raw.push(join(home, 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop', 'Network', 'Cookies'));
  } else {
    const configHome = env.XDG_CONFIG_HOME || join(home, '.config');
    raw.push(join(configHome, '@deepseek-ai', 'dsh-desktop', 'Network', 'Cookies'));
    // WSL2 默认把 Windows 盘挂到 /mnt/c：用户可能在 Windows 侧运行 DSH Desktop
    const usersRoot = opts.wslUsersRoot ?? '/mnt/c/Users';
    try {
      if (exists(usersRoot)) {
        for (const user of listDir(usersRoot)) {
          if (!user || user === 'Public' || user === 'Default' || user === 'Default User' || user === 'All Users') continue;
          const candidate = join(usersRoot, user, 'AppData', 'Roaming', '@deepseek-ai', 'dsh-desktop', 'Network', 'Cookies');
          if (exists(candidate)) raw.push(candidate);
        }
      }
    } catch {
      // 无 /mnt/c/Users（非 WSL 或权限受限）：忽略 Windows 路径
    }
  }
  return [...new Set(raw)].filter((p) => exists(p));
}

/** 打开数据库后的会话类型（动态加载 node:sqlite，旧 Node 上为 null） */
type SqliteModule = typeof import('node:sqlite');

async function loadSqlite(): Promise<SqliteModule | null> {
  try {
    return await import('node:sqlite');
  } catch {
    return null;
  }
}

/** 备份文件名：Cookies.dsh-cleanup-<时间戳>.bak */
function backupPathFor(dbPath: string, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `${dbPath}.dsh-cleanup-${stamp}.bak`;
}

/** 清理本插件生成的旧备份：按后缀匹配、按时间与数量淘汰 */
export function pruneLoginCookieBackups(
  dbPath: string,
  opts: Pick<LoginCookieCleanupOptions, 'backupsToKeep' | 'backupMaxAgeMs' | 'now'> = {},
): string[] {
  const dir = dirname(dbPath);
  const prefix = `${basename(dbPath)}.dsh-cleanup-`;
  const keep = opts.backupsToKeep ?? DEFAULT_BACKUP_KEEP;
  const maxAge = opts.backupMaxAgeMs ?? DEFAULT_BACKUP_MAX_AGE_MS;
  const now = (opts.now ?? new Date()).getTime();
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith('.bak'));
  } catch {
    return [];
  }
  const entries = names.map((n) => {
    const full = join(dir, n);
    let mtime = 0;
    try { mtime = statSync(full).mtimeMs; } catch { /* 文件刚被删：按 0 处理 */ }
    return { full, mtime };
  });
  entries.sort((a, b) => b.mtime - a.mtime);
  const removed: string[] = [];
  entries.forEach((e, idx) => {
    if (idx < keep && now - e.mtime <= maxAge) return;
    try {
      unlinkSync(e.full);
      removed.push(e.full);
    } catch {
      // 删除失败不影响主流程（下次启动再试）
    }
  });
  return removed;
}

/** 清理单个 Cookie 数据库；动态加载 sqlite 失败或数据库被占用时返回 skipped */
export async function cleanupLoginCookieDb(
  dbPath: string,
  opts: LoginCookieCleanupOptions = {},
): Promise<LoginCookieCleanupResult> {
  const result: LoginCookieCleanupResult = { dbPath, total: 0, removed: 0, backupPath: null };
  const sqlite = await loadSqlite();
  if (sqlite === null) {
    return { ...result, skipped: 'node:sqlite-unavailable' };
  }
  const now = opts.now ?? new Date();
  const threshold = opts.threshold ?? DEFAULT_MAX_AUTH_COOKIES;
  const keepNewest = Math.max(0, opts.keepNewest ?? 1);
  try {
    const countDb = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    let total = 0;
    try {
      const hasCookies = countDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cookies'").get();
      if (hasCookies === undefined) {
        return { ...result, skipped: 'no-cookies-table' };
      }
      const countRow = countDb.prepare(
        `SELECT COUNT(*) AS n FROM cookies WHERE ${AUTH_COOKIE_PATTERN} AND host_key IN ${LOOPBACK_HOSTS_SQL}`,
      ).get() as { n?: number | bigint } | undefined;
      total = Number(countRow?.n ?? 0);
    } finally {
      countDb.close();
    }
    result.total = total;
    if (!opts.force && total <= threshold) return result;
    if (total === 0) return result;

    const backupPath = backupPathFor(dbPath, now);
    try {
      // 优先用 SQLite 在线备份 API：Desktop 的 Cookies 库可能存在尚未合并的 -wal 帧，
      // 直接复制主文件会丢最近的 Cookie；旧 Node 没有 backup() 时再退回文件复制。
      if (typeof sqlite.backup === 'function') {
        const source = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
        try {
          await sqlite.backup(source, backupPath);
        } finally {
          source.close();
        }
      } else {
        copyFileSync(dbPath, backupPath);
      }
      result.backupPath = backupPath;
    } catch {
      return { ...result, skipped: 'backup-failed' };
    }

    const db = new sqlite.DatabaseSync(dbPath, { timeout: 1500 });
    try {
      db.exec('PRAGMA busy_timeout = 1500');
      db.exec('BEGIN IMMEDIATE');
      try {
        const deleteSql = keepNewest > 0
          ? `DELETE FROM cookies WHERE ${AUTH_COOKIE_PATTERN} AND host_key IN ${LOOPBACK_HOSTS_SQL}
             AND rowid NOT IN (SELECT rowid FROM cookies WHERE ${AUTH_COOKIE_PATTERN}
             AND host_key IN ${LOOPBACK_HOSTS_SQL} ORDER BY last_update_utc DESC, creation_utc DESC LIMIT ?)`
          : `DELETE FROM cookies WHERE ${AUTH_COOKIE_PATTERN} AND host_key IN ${LOOPBACK_HOSTS_SQL}`;
        const info = keepNewest > 0 ? db.prepare(deleteSql).run(keepNewest) : db.prepare(deleteSql).run();
        db.exec('COMMIT');
        result.removed = Number(info.changes ?? 0);
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* 事务已结束：忽略 */ }
        throw err;
      }
    } finally {
      db.close();
    }
    pruneLoginCookieBackups(dbPath, { ...opts, now });
    return result;
  } catch (err) {
    // 常见为 SQLITE_BUSY（Desktop 正在运行持有数据库锁）
    return { ...result, skipped: `数据库不可用或被占用: ${String(err)}` };
  }
}

/** 扫描默认位置并清理全部 Desktop 登录 Cookie 记录 */
export async function cleanupDesktopLoginCookies(
  opts: LoginCookieCleanupOptions = {},
): Promise<LoginCookieCleanupResult[]> {
  const dbs = desktopCookieDbCandidates();
  const out: LoginCookieCleanupResult[] = [];
  for (const db of dbs) out.push(await cleanupLoginCookieDb(db, opts));
  return out;
}
