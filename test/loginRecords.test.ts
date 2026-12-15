// test/loginRecords.test.ts — DSH Desktop 本地认证 Cookie 清理的单元测试（issue #64）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanupLoginCookieDb,
  desktopCookieDbCandidates,
  pruneLoginCookieBackups,
} from '../src/service/loginRecords';

/** 创建 Chromium Cookies 表的最小可用子集（清理 SQL 只用到这些列） */
function createCookiesDb(sqlite: typeof import('node:sqlite'), dbPath: string, rows: { host: string; name: string }[]): void {
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE cookies (
      creation_utc INTEGER NOT NULL,
      host_key TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      path TEXT NOT NULL,
      expires_utc INTEGER NOT NULL,
      is_secure INTEGER NOT NULL,
      is_httponly INTEGER NOT NULL,
      last_access_utc INTEGER NOT NULL,
      has_expires INTEGER NOT NULL,
      is_persistent INTEGER NOT NULL,
      priority INTEGER NOT NULL,
      samesite INTEGER NOT NULL,
      source_scheme INTEGER NOT NULL,
      source_port INTEGER NOT NULL,
      last_update_utc INTEGER NOT NULL
    )
  `);
  const insert = db.prepare(
    `INSERT INTO cookies (creation_utc, host_key, name, value, path, expires_utc, is_secure,
      is_httponly, last_access_utc, has_expires, is_persistent, priority, samesite, source_scheme,
      source_port, last_update_utc) VALUES (?, ?, ?, '', '/', 0, 0, 0, 0, 0, 0, 1, 0, 1, 80, ?)`,
  );
  let i = 0;
  for (const row of rows) {
    i += 1;
    insert.run(i, row.host, row.name, i);
  }
  db.close();
}

test('cleanupLoginCookieDb：超过阈值只删环回 dsh-auth-*，保留最新一条与非认证 Cookie，并生成备份', async () => {
  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return; // 旧 Node 无 node:sqlite：清理逻辑会返回 skipped，本用例跳过
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-login-records-'));
  try {
    const dbPath = join(dir, 'Cookies');
    const rows = [
      ...Array.from({ length: 55 }, (_, i) => ({ host: '127.0.0.1', name: `dsh-auth-${i}` })),
      ...Array.from({ length: 2 }, (_, i) => ({ host: 'localhost', name: `dsh-auth-local-${i}` })),
      { host: 'example.com', name: 'dsh-auth-remote' },
      { host: '127.0.0.1', name: 'dsh-regular-session' },
    ];
    createCookiesDb(sqlite, dbPath, rows);

    const now = new Date('2026-12-15T00:00:00.000Z');
    const res = await cleanupLoginCookieDb(dbPath, { now, keepNewest: 1 });
    assert.equal(res.total, 57);
    assert.equal(res.removed, 56);
    assert.equal(res.skipped, undefined);
    assert.ok(res.backupPath !== null && existsSync(res.backupPath), '清理前必须生成备份');

    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const left = db.prepare('SELECT host_key, name FROM cookies ORDER BY name').all() as { host_key: string; name: string }[];
    db.close();
    assert.equal(left.length, 3, '只剩最新一条环回认证 Cookie 与两条无关 Cookie');
    assert.ok(left.some((r) => r.host_key === 'example.com' && r.name === 'dsh-auth-remote'));
    assert.ok(left.some((r) => r.host_key === '127.0.0.1' && r.name === 'dsh-regular-session'));
    assert.equal(left.filter((r) => r.name.startsWith('dsh-auth-') && r.host_key !== 'example.com').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanupLoginCookieDb：未超过阈值时不删除也不创建备份；force 可越过阈值', async () => {
  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-login-records-'));
  try {
    const dbPath = join(dir, 'Cookies');
    createCookiesDb(sqlite, dbPath, [
      { host: '127.0.0.1', name: 'dsh-auth-a' },
      { host: '127.0.0.1', name: 'dsh-auth-b' },
    ]);
    const normal = await cleanupLoginCookieDb(dbPath, { threshold: 10 });
    assert.equal(normal.total, 2);
    assert.equal(normal.removed, 0);
    assert.equal(normal.backupPath, null);

    const forced = await cleanupLoginCookieDb(dbPath, { threshold: 10, force: true, keepNewest: 1 });
    assert.equal(forced.removed, 1);
    assert.ok(forced.backupPath !== null && existsSync(forced.backupPath));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanupLoginCookieDb：无 cookies 表或文件不存在时返回 skipped 且不崩溃', async () => {
  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-login-records-'));
  try {
    const dbPath = join(dir, 'Cookies');
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec('CREATE TABLE other (id INTEGER)');
    db.close();
    const noTable = await cleanupLoginCookieDb(dbPath);
    assert.equal(noTable.skipped, 'no-cookies-table');

    const missing = await cleanupLoginCookieDb(join(dir, 'missing'));
    assert.ok(missing.skipped?.includes('数据库不可用或被占用'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneLoginCookieBackups：只删除本插件备份后缀，按数量与时间保留最新', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-login-backups-'));
  try {
    const dbPath = join(dir, 'Cookies');
    const names = [
      'Cookies.dsh-cleanup-1.bak',
      'Cookies.dsh-cleanup-2.bak',
      'Cookies.dsh-cleanup-3.bak',
      'Cookies.other.bak',
    ];
    const now = new Date('2026-12-15T00:00:00.000Z');
    for (let i = 0; i < names.length; i += 1) {
      const p = join(dir, names[i]);
      writeFileSync(p, 'x');
      // 第 1 个很旧，其余在保留期内
      const t = i === 0 ? now.getTime() - 60 * 24 * 3600 * 1000 : now.getTime() - i * 1000;
      utimesSync(p, new Date(t), new Date(t));
    }
    const removed = pruneLoginCookieBackups(dbPath, { backupsToKeep: 2, now });
    assert.ok(removed.some((p) => p.endsWith('Cookies.dsh-cleanup-1.bak')));
    assert.ok(existsSync(join(dir, 'Cookies.dsh-cleanup-2.bak')));
    assert.ok(existsSync(join(dir, 'Cookies.dsh-cleanup-3.bak')));
    assert.ok(existsSync(join(dir, 'Cookies.other.bak')), '无关备份文件不得误删');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktopCookieDbCandidates：支持显式路径覆盖与 WSL 挂载路径发现', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-login-discovery-'));
  try {
    const userRoot = join(dir, 'Users');
    const candidate = join(userRoot, 'alice', 'AppData', 'Roaming', '@deepseek-ai', 'dsh-desktop', 'Network', 'Cookies');
    const fakeExists = (p: string): boolean => p === candidate || p === join(dir, 'override') || p === userRoot;
    const found = desktopCookieDbCandidates(
      { DSH_DESKTOP_COOKIES_PATH: join(dir, 'override') },
      'linux',
      { homeDir: join(dir, 'home'), exists: fakeExists, wslUsersRoot: userRoot, listDir: () => ['alice', 'Public'] },
    );
    assert.deepEqual(found, [join(dir, 'override'), candidate]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
