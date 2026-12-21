// test/bridge/installer.test.ts — 桥接安装器单测（内存 fs）
// 全部用例通过注入的 InstallerFs 内存实现完成，不依赖真实文件系统；
// 生产侧的 Node fs 适配（createNodeFs）只做结构校验，不触碰磁盘。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  installBridge,
  uninstallBridge,
  detectProfileDir,
  createNodeFs,
  bridgeTargetDirs,
  npmNodeModulesRootFrom,
  shouldSkipForeignTarget,
  BRIDGE_BEGIN_MARK,
  BRIDGE_END_MARK,
  BRIDGE_BEGIN_MARK_WAS_EMPTY,
  BRIDGE_PACKAGE_NAME,
  type InstallerFs,
} from '../../src/bridge/installer';

import { join, resolve } from 'node:path';

// 测试路径跨平台：Windows 上 isAbsolute('/home/u') 为假，且生产用 path.join 拼路径，
// 断言里写死 POSIX 分隔符会全部对不上。统一从 HOME 基址用 join 构造。
const HOME = resolve('/home/u');
const DSH_HOME = join(HOME, '.dsh');
const WEB_PROFILE = join(DSH_HOME, 'profiles', 'web');
const CUSTOM_PROFILE = join(DSH_HOME, 'profiles', 'custom-profile');
const EXT_SRC = join(HOME, 'ext', 'bridge-client');
// npm 全局位置是 Windows 的 AppData 布局，无法由 POSIX 基址拼出，按平台取字面量。
// 目录包含判断：mock fs 用字符串当键，生产路径在 Windows 上是反斜杠，两种都要认。
const SEP = process.platform === 'win32' ? '\\' : '/';
const under = (entry: string, dir: string): boolean => entry.startsWith(dir + '/') || entry.startsWith(dir + SEP);
const relOf = (entry: string, dir: string): string => entry.slice(dir.length + 1);

const NPM_GLOBAL = process.platform === 'win32'
  ? 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules'
  : '/c/Users/u/AppData/Roaming/npm/node_modules';

// 内存 fs：files 是路径→内容，dirs 是目录集合。
// copyDir 落一个含 `"name"` 的 package.json，满足幂等分支「读 package.json 验证」的要求，
// 同时让 exists(dest) 为真；真实递归复制由生产侧的 createNodeFs（fs.cpSync recursive）负责，此处不模拟。
// copyPkgVersion 指定时，复制产物带该版本号（模拟真实复制「随附版本的包」），
// 供「版本不一致强制重装」用例断言刷新结果。
function makeMemFs(
  init: Record<string, string> = {},
  copyPkgVersion?: string,
  copyClientContent?: string,
  copyHostIndexContent?: string,
): InstallerFs {
  const files = new Map(Object.entries(init));
  const dirs = new Set<string>();
  return {
    exists: (p) => files.has(p) || dirs.has(p),
    readFile: (p) => { const v = files.get(p); if (v === undefined) throw new Error(`no such file: ${p}`); return v; },
    writeFile: (p, c) => { files.set(p, c); },
    mkdir: (p) => { dirs.add(p); },
    copyDir: (src, dest) => {
      dirs.add(dest);
      files.set(join(dest, 'package.json'), copyPkgVersion
        ? `{"name":"dsh-vscode-bridge","version":"${copyPkgVersion}"}`
        : `{"name":"dsh-vscode-bridge","copied":"${src}"}`);
      if (copyClientContent !== undefined) {
        files.set(join(dest, 'lib', 'client.js'), copyClientContent);
      }
      if (copyHostIndexContent !== undefined) {
        files.set(join(dest, 'lib', 'index.js'), copyHostIndexContent);
      }
    },
    // 目录前缀判断要兼容两种分隔符：Windows 上生产代码用 join 拼出反斜杠路径
    rmDir: (p) => { dirs.delete(p); for (const k of [...files.keys()]) { if (under(k, p)) files.delete(k); } },
    readdir: (p) => [...new Set([...files.keys(), ...dirs]
      .filter((entry) => under(entry, p))
      .map((entry) => relOf(entry, p).split(/[\\/]/)[0]))],
  };
}

test('detectProfileDir 默认 web，支持自定义 profile 路径', () => {
  const fs = makeMemFs();
  fs.mkdir(WEB_PROFILE);
  assert.equal(detectProfileDir(DSH_HOME, fs), WEB_PROFILE);
  assert.equal(detectProfileDir(DSH_HOME + '2', fs), null);
  fs.mkdir(CUSTOM_PROFILE);
  assert.equal(detectProfileDir(DSH_HOME, fs, 'custom-profile'), CUSTOM_PROFILE);
  assert.equal(detectProfileDir(DSH_HOME, fs, 'missing'), null);
});

test('installBridge 默认/自定义 profile 幂等：第二次安装不重复追加条目', () => {
  for (const name of [undefined, 'web', 'custom-profile']) {
    const profile = join(DSH_HOME, 'profiles', name ?? 'web');
    const patchPath = join(profile, 'cordis.patch.yml');
    const fs = makeMemFs({ [patchPath]: '# 用户自己的内容\n- id: user-plugin\n  name: user-plugin\n' });
    fs.mkdir(profile);
    const opts = { dshHome: DSH_HOME, profile: name, bridgeSourceDir: EXT_SRC, fs };
    const r1 = installBridge(opts);
    const after1 = fs.readFile(patchPath);
    const r2 = installBridge(opts);
    assert.equal(r1.status, 'ok');
    assert.equal(r1.profileDir, profile);
    assert.equal(r1.bridgeDir, join(profile, 'node_modules', 'dsh-vscode-bridge'));
    for (const target of bridgeTargetDirs(profile)) assert.ok(fs.exists(target));
    if (name === 'custom-profile') assert.equal(fs.exists(join(WEB_PROFILE, 'cordis.patch.yml')), false);
    assert.equal(r2.status, 'ok');
    assert.equal(fs.readFile(patchPath), after1); // 幂等
    assert.ok(after1.includes(BRIDGE_BEGIN_MARK));
    assert.ok(after1.includes('- id: dsh-vscode-bridge'));
    assert.ok(after1.includes('# 用户自己的内容')); // 不覆盖用户内容
  }
});

test('已装包版本与随附版本不一致：强制重装刷新为新版本', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const source = EXT_SRC;
  // 源包带版本 0.2.2，复制产物同样带 0.2.2（模拟真实递归复制随附包）
  const fs = makeMemFs({
    [patchPath]: '[]\n',
    [join(source, 'package.json')]: JSON.stringify({ name: 'dsh-vscode-bridge', version: '0.2.2' }),
  }, '0.2.2');
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: source, fs };
  installBridge(opts); // 首次安装：版本 0.2.2
  // 模拟升级前的旧版本残留（例如 0.2.1 安装的包，version 不一致）
  for (const t of bridgeTargetDirs(profile)) {
    fs.writeFile(join(t, 'package.json'), JSON.stringify({ name: 'dsh-vscode-bridge', version: '0.2.1' }));
  }
  const r = installBridge(opts); // 幂等分支：版本不一致 → 判定不可用 → 强制重装
  assert.equal(r.status, 'ok');
  for (const t of bridgeTargetDirs(profile)) {
    const pkg = JSON.parse(fs.readFile(join(t, 'package.json')));
    assert.equal(pkg.version, '0.2.2'); // 已刷新为随附版本
  }
});

test('同版本但 client.js 内容不同：强制重装刷新（版本统一后的防残留）', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const source = EXT_SRC;
  // 随附源：版本 0.3.1 + 新 client.js；复制产物同样带 0.3.1 + 新 client.js
  const fs = makeMemFs({
    [patchPath]: '[]\n',
    [join(source, 'package.json')]: '{"name":"dsh-vscode-bridge","version":"0.3.1"}',
    [join(source, 'lib', 'client.js')]: 'NEW-CLIENT',
  }, '0.3.1', 'NEW-CLIENT');
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: source, fs };
  assert.equal(installBridge(opts).status, 'ok'); // 首次安装
  // 模拟残留旧桥接：版本号相同（0.3.1），但 client.js 是旧代码
  for (const t of bridgeTargetDirs(profile)) {
    fs.writeFile(join(t, 'lib', 'client.js'), 'OLD-CLIENT');
  }
  // 幂等分支：版本一致但内容不同 → 判定不可用 → 强制重装，恢复为新 client.js
  const r = installBridge(opts);
  assert.equal(r.status, 'ok');
  for (const t of bridgeTargetDirs(profile)) {
    assert.equal(fs.readFile(join(t, 'lib', 'client.js')), 'NEW-CLIENT', '同版本旧代码应被重装刷新');
  }
});

test('同版本且 client.js 内容一致：跳过重装（幂等）', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const source = EXT_SRC;
  const fs = makeMemFs({
    [patchPath]: '[]\n',
    [join(source, 'package.json')]: '{"name":"dsh-vscode-bridge","version":"0.3.1"}',
    [join(source, 'lib', 'client.js')]: 'SAME',
  }, '0.3.1', 'SAME');
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: source, fs };
  assert.equal(installBridge(opts).status, 'ok');
  const r2 = installBridge(opts); // 幂等：内容一致 → 跳过重装
  assert.equal(r2.status, 'ok');
  for (const t of bridgeTargetDirs(profile)) {
    assert.equal(fs.readFile(join(t, 'lib', 'client.js')), 'SAME', '内容一致不应重装');
  }
});

test('同版本 client.js 一致但 host index.js 内容不同：强制重装刷新（自动发现依赖 host 半更新）', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const source = EXT_SRC;
  const fs = makeMemFs({
    [patchPath]: '[]\n',
    [join(source, 'package.json')]: '{"name":"dsh-vscode-bridge","version":"0.5.2"}',
    [join(source, 'lib', 'client.js')]: 'SAME-CLIENT',
    [join(source, 'lib', 'index.js')]: 'NEW-HOST-INDEX',
  }, '0.5.2', 'SAME-CLIENT', 'NEW-HOST-INDEX');
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: source, fs };
  assert.equal(installBridge(opts).status, 'ok');
  for (const t of bridgeTargetDirs(profile)) {
    fs.writeFile(join(t, 'lib', 'index.js'), 'OLD-HOST-INDEX');
  }
  assert.equal(installBridge(opts).status, 'ok');
  for (const t of bridgeTargetDirs(profile)) {
    assert.equal(fs.readFile(join(t, 'lib', 'index.js')), 'NEW-HOST-INDEX', '同版本旧 host 半应被重装刷新');
  }
});

test('随附版本未知（源包不可读）：不比版本，可用即跳过（防误重装）', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  // source 目录无 package.json → 版本读取失败 → 退回「只看 name」的旧行为
  const fs = makeMemFs({ [patchPath]: '[]\n' });
  fs.mkdir(profile);
  let copies = 0;
  const countingFs: InstallerFs = {
    ...fs,
    copyDir: (src, dest) => { copies += 1; fs.copyDir(src, dest); },
  };
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs: countingFs };
  installBridge(opts);
  const afterFirst = copies; // 首次安装的复制次数（双位置 = 2）
  assert.ok(afterFirst > 0);
  const r = installBridge(opts);
  assert.equal(r.status, 'ok');
  assert.equal(copies, afterFirst); // 无重装：复制次数不变
});

test('uninstallBridge 默认/自定义 profile 还原用户内容并删除桥接目录', () => {
  for (const name of [undefined, 'web', 'custom-profile']) {
    const profile = join(DSH_HOME, 'profiles', name ?? 'web');
    const patchPath = join(profile, 'cordis.patch.yml');
    const original = '# 用户自己的内容\n';
    const fs = makeMemFs({ [patchPath]: original });
    fs.mkdir(profile);
    const opts = { dshHome: DSH_HOME, profile: name, bridgeSourceDir: EXT_SRC, fs };
    installBridge(opts);
    uninstallBridge(opts);
    assert.equal(fs.readFile(patchPath), original);
    assert.equal(fs.exists(join(profile, 'node_modules', 'dsh-vscode-bridge')), false);
  }
});

test('profile 目录缺失时返回 degraded 并带原因', () => {
  const fs = makeMemFs({});
  const r = installBridge({ dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs });
  assert.equal(r.status, 'degraded');
  assert.ok(r.reason);
  const custom = installBridge({ dshHome: DSH_HOME, profile: 'custom-profile', bridgeSourceDir: EXT_SRC, fs });
  assert.equal(custom.status, 'degraded');
  assert.equal(custom.reason, 'custom-profile profile not found');
});

test('[] 空数组场景：安装改写为块序列，卸载还原为 []', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '[]\n';
  const fs = makeMemFs({ [patchPath]: original });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  const r = installBridge(opts);
  assert.equal(r.status, 'ok');
  const after = fs.readFile(patchPath);
  assert.ok(after.includes(BRIDGE_BEGIN_MARK));
  assert.ok(after.includes(BRIDGE_END_MARK));
  assert.ok(after.includes('- insert:'));
  assert.ok(after.includes(`- id: ${BRIDGE_PACKAGE_NAME}`));
  // 卸载后必须还原为安装前的 []
  uninstallBridge(opts);
  assert.equal(fs.readFile(patchPath), original);
});

test('默认模板（注释 + []）改写为块序列，而非在 [] 后追加', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  // 模拟 DSH 初始化的真实默认文件：说明注释 + 顶层流式空数组 []
  const original = '# Your patch layer for this dsh profile\n# a top-level YAML array of loader patch entries\n[]\n';
  const fs = makeMemFs({ [patchPath]: original });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  installBridge(opts);
  const after = fs.readFile(patchPath);
  assert.ok(after.includes(BRIDGE_BEGIN_MARK));
  assert.ok(after.includes(BRIDGE_BEGIN_MARK_WAS_EMPTY)); // 空数组改写分支需带元数据
  assert.ok(after.includes('- insert:'));
  assert.ok(after.includes(`- id: ${BRIDGE_PACKAGE_NAME}`));
  // 关键：不得出现「[] 后直接跟块序列」的非法形状（Task 0 实测会导致整个 YAML 解析失败 fail-loud）
  assert.ok(!/\[\]\s*\n# dsh-vscode-bridge: begin/.test(after));
  // 卸载按字节级还原安装前内容（注释头 + []，而非仅剩 []）
  uninstallBridge(opts);
  assert.equal(fs.readFile(patchPath), original);
});

test('注释头 + [] 空数组：安装→卸载后字节级还原（不丢注释头）', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  // 模拟默认 profile 原始文件：3 行注释头 + []（实测 217 字节的形态）
  const init = '# Your patch layer for this dsh profile, applied after every bundle layer:\n# a top-level YAML array of loader patch entries (id-targeted config\n# overrides, disables, and insert lists; `!!js` expressions allowed).\n[]\n';
  const fs = makeMemFs({ [patchPath]: init });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  const r = installBridge(opts);
  assert.equal(r.status, 'ok');
  const after = fs.readFile(patchPath);
  // 安装后应保留注释头，并用带元数据的 begin 标记包裹条目
  assert.ok(after.startsWith(init.slice(0, init.indexOf('[]'))));
  assert.ok(after.includes(BRIDGE_BEGIN_MARK_WAS_EMPTY));
  assert.ok(after.includes('- insert:'));
  uninstallBridge(opts);
  // 断言最终内容与 init 字节一致（逐字节还原）
  assert.equal(fs.readFile(patchPath), init);
  assert.equal(fs.exists(join(profile, 'node_modules', 'dsh-vscode-bridge')), false);
});

test('createNodeFs 返回 InstallerFs 的 7 个方法', () => {
  const fs = createNodeFs();
  for (const m of ['exists', 'readFile', 'writeFile', 'mkdir', 'copyDir', 'rmDir', 'readdir'] as const) {
    assert.equal(typeof fs[m], 'function', `${m} 应为函数`);
  }
});

// 可注入单路径失败的 fs：在原 makeMemFs 之上按路径覆盖某方法的实现。
// 用于模拟 chmod 000（package.json 读抛错，rmDir 操作抛错）等坏包场景，
// 不影响其余路径的正常读写。
interface FailPathFs extends InstallerFs {
  failReadPaths: Set<string>;
  failRmPaths: Set<string>;
  failCopy: boolean;
}
function makeFailableFs(init: Record<string, string> = {}): FailPathFs {
  const base = makeMemFs(init);
  const failReadPaths = new Set<string>();
  const failRmPaths = new Set<string>();
  let failCopy = false;
  return {
    ...base,
    failReadPaths,
    failRmPaths,
    get failCopy() { return failCopy; },
    set failCopy(v: boolean) { failCopy = v; },
    readFile: (p) => {
      if (failReadPaths.has(p)) throw new Error(`EACCES: permission denied: ${p}`);
      const v = base.readFile(p);
      return v;
    },
    rmDir: (p) => {
      if (failRmPaths.has(p)) throw new Error(`EBUSY: cannot remove: ${p}`);
      base.rmDir(p);
    },
    copyDir: (src, dest) => {
      if (failCopy) throw new Error(`EACCES: copy failed: ${src}`);
      base.copyDir(src, dest);
    },
  };
}

test('首次安装 copyDir 抛错 → degraded、patch 字节级还原、无桥接目录', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '# 用户自己的内容\n- id: user-plugin\n  name: user-plugin\n';
  const fs = makeFailableFs({ [patchPath]: original });
  fs.mkdir(profile);
  fs.failCopy = true;
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  const r = installBridge(opts);
  assert.equal(r.status, 'degraded');
  assert.ok(r.reason && /copy/i.test(r.reason), 'reason 应包含失败原因');
  // patch 必须回滚为安装前字节（绝不残留「有条目但包不可用」）
  assert.equal(fs.readFile(patchPath), original);
  // 无桥接目录
  assert.equal(fs.exists(join(profile, 'node_modules', 'dsh-vscode-bridge')), false);
});

test('幂等分支 package.json 不可读且 rmDir 抛错 → degraded、patch 回滚为无条目', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  // 注释头 + []（空数组形态），安装→卸载应字节级还原为原始内容
  const original = '# Your patch layer for this dsh profile\n[]\n';
  const fs = makeFailableFs({ [patchPath]: original });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  installBridge(opts); // 正常完成一次安装

  // 模拟 chmod 000：package.json 读取抛错 → 进入强制重装；rmDir 也抛错 → 回滚条目
  const bridgeDir = join(profile, 'node_modules', 'dsh-vscode-bridge');
  const pkgPath = join(bridgeDir, 'package.json');
  fs.failReadPaths.add(pkgPath);
  fs.failRmPaths.add(bridgeDir);

  const r = installBridge(opts);
  assert.equal(r.status, 'degraded');
  assert.ok(r.reason);
  // patch 回滚为「无桥接条目」的原始内容（注释头 + []，与 uninstallBridge 的 was-empty-array 还原一致）
  assert.equal(fs.readFile(patchPath), original);
});

test('幂等分支 package.json 不可读、rmDir+copyDir 成功 → ok、patch 保留、目录为 source 副本', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '# 用户自己的内容\n';
  const fs = makeFailableFs({ [patchPath]: original });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  installBridge(opts);
  const after = fs.readFile(patchPath);

  // 坏包（package.json 读抛错），但 rmDir/copyDir 正常 → 强制重装成功
  const bridgeDir = join(profile, 'node_modules', 'dsh-vscode-bridge');
  const pkgPath = join(bridgeDir, 'package.json');
  fs.failReadPaths.add(pkgPath);

  const r = installBridge(opts);
  assert.equal(r.status, 'ok');
  // patch 保留条目（不删除、不追加）
  assert.equal(fs.readFile(patchPath), after);
  // 强装成功后坏包标记清除，目录内容应为 source 副本（含 name）
  fs.failReadPaths.delete(pkgPath);
  const pkg = fs.readFile(join(bridgeDir, 'package.json'));
  assert.ok(pkg.includes('"name"'));
  assert.ok(pkg.includes(opts.bridgeSourceDir));
});

// —— 双位置安装（Windows/WSL 兼容）：primary=profiles/web/node_modules，secondary=profiles/node_modules ——

test('bridgeTargetDirs 不传 npm 位置时返回 primary 与 secondary 两个目标目录', () => {
  const profile = WEB_PROFILE;
  const dirs = bridgeTargetDirs(profile);
  assert.deepEqual(dirs, [
    join(WEB_PROFILE, 'node_modules', 'dsh-vscode-bridge'),
    join(DSH_HOME, 'profiles', 'node_modules', 'dsh-vscode-bridge'),
  ]);
});

test('bridgeTargetDirs 传入 npm 位置时返回三个目标目录（顺序固定）', () => {
  const profile = WEB_PROFILE;
  const npmGlobal = NPM_GLOBAL;
  const dirs = bridgeTargetDirs(profile, npmGlobal);
  assert.deepEqual(dirs, [
    join(WEB_PROFILE, 'node_modules', 'dsh-vscode-bridge'),
    join(DSH_HOME, 'profiles', 'node_modules', 'dsh-vscode-bridge'),
    join(NPM_GLOBAL, 'dsh-vscode-bridge'),
  ]);
});

test('首次安装：primary 与 secondary 两处目录均被创建', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '# 用户自己的内容\n';
  const fs = makeMemFs({ [patchPath]: original });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  const r = installBridge(opts);
  assert.equal(r.status, 'ok');
  const [primary, secondary] = bridgeTargetDirs(profile);
  assert.equal(fs.exists(primary), true);
  assert.equal(fs.exists(secondary), true);
  // bridgeDir 语义保持为 primary 路径（兼容既有）。
  assert.equal(r.bridgeDir, primary);
});

test('首次安装 secondary copyDir 抛错 → degraded、patch 字节还原、primary 也已清理', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '# 用户自己的内容\n- id: user-plugin\n  name: user-plugin\n';
  const fs = makeFailableFs({ [patchPath]: original });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };

  // 仅让 secondary copyDir 失败：首次 primary 复制后，secondary 复制抛错。
  const secondary = join(profile, '..', 'node_modules', 'dsh-vscode-bridge');
  const realCopy = fs.copyDir.bind(fs);
  let primaryCopied = false;
  fs.copyDir = (src, dest) => {
    // 第一次调用（primary）成功；第二次调用（secondary）抛错。
    if (dest === secondary || primaryCopied) {
      throw new Error(`EACCES: copy failed: ${src}`);
    }
    primaryCopied = true;
    realCopy(src, dest);
  };

  const r = installBridge(opts);
  assert.equal(r.status, 'degraded');
  assert.ok(r.reason && /copy/i.test(r.reason), 'reason 应包含失败位置');
  assert.equal(fs.readFile(patchPath), original); // patch 字节级还原
  const [pDir, sDir] = bridgeTargetDirs(profile);
  assert.equal(fs.exists(pDir), false); // primary 已清理
  assert.equal(fs.exists(sDir), false);
});

test('幂等分支 secondary 缺失（dsh 升级清理 fallback）→ 自愈补回 secondary 且 primary 不动', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '# 用户自己的内容\n';
  const fs = makeFailableFs({ [patchPath]: original });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  installBridge(opts); // 正常完成首次安装，两处均存在

  // 记录 primary 副本内容，再模拟 dsh 升级清理 secondary。
  const [primary, secondary] = bridgeTargetDirs(profile);
  const primaryPkg = fs.readFile(join(primary, 'package.json'));
  fs.rmDir(secondary);
  assert.equal(fs.exists(secondary), false);

  const r = installBridge(opts); // 幂等分支：secondary 缺失 → 自愈补回
  assert.equal(r.status, 'ok');
  assert.equal(fs.exists(secondary), true);
  // primary 保持原样（未被重装覆盖）。
  assert.equal(fs.readFile(join(primary, 'package.json')), primaryPkg);
});

test('uninstallBridge：最后一个 profile 卸载后删除共享副本', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '# 用户自己的内容\n';
  const fs = makeMemFs({ [patchPath]: original });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  installBridge(opts);
  const [primary, secondary] = bridgeTargetDirs(profile);
  assert.equal(fs.exists(primary), true);
  assert.equal(fs.exists(secondary), true);
  uninstallBridge(opts);
  assert.equal(fs.exists(primary), false);
  assert.equal(fs.exists(secondary), false);
  // 多 profile 共用 fallback 副本：先卸载其中一个，另一个仍能正常解析桥接。
  for (const first of ['web', 'custom-profile']) {
    const sharedFs = makeMemFs();
    const dshHome = DSH_HOME;
    const npmGlobalNodeModules = '/npm/node_modules';
    const common = { dshHome, bridgeSourceDir: EXT_SRC, fs: sharedFs, npmGlobalNodeModules };
    for (const name of ['web', 'custom-profile']) {
      sharedFs.mkdir(join(dshHome, 'profiles', name));
      installBridge({ ...common, profile: name });
    }
    const other = first === 'web' ? 'custom-profile' : 'web';
    const firstDir = join(dshHome, 'profiles', first);
    const otherDir = join(dshHome, 'profiles', other);
    const otherPatch = sharedFs.readFile(join(otherDir, 'cordis.patch.yml'));
    uninstallBridge({ ...common, profile: first });
    assert.equal(sharedFs.exists(bridgeTargetDirs(firstDir)[0]), false);
    assert.equal(sharedFs.readFile(join(firstDir, 'cordis.patch.yml')), '[]\n');
    assert.equal(sharedFs.readFile(join(otherDir, 'cordis.patch.yml')), otherPatch);
    for (const target of bridgeTargetDirs(otherDir, npmGlobalNodeModules)) {
      assert.ok(sharedFs.exists(target), `${target} 应保留`);
    }
    uninstallBridge({ ...common, profile: other });
    for (const target of bridgeTargetDirs(otherDir, npmGlobalNodeModules)) {
      assert.equal(sharedFs.exists(target), false);
    }
  }
});

// —— 第三安装目标：npm 全局 node_modules（Windows 扩展宿主 ESM 解析可达位置）——

test('传入 npmGlobalNodeModules：首次安装创建三个目标目录', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '# 用户自己的内容\n';
  const npmGlobal = NPM_GLOBAL;
  // 预创建 npm 全局目录，模拟真实环境 npm 全局 node_modules 已存在
  const fs = makeMemFs({ [patchPath]: original });
  fs.mkdir(profile);
  fs.mkdir(npmGlobal);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs, npmGlobalNodeModules: npmGlobal };
  const r = installBridge(opts);
  assert.equal(r.status, 'ok');
  const targets = bridgeTargetDirs(profile, npmGlobal);
  assert.equal(targets.length, 3);
  for (const t of targets) {
    assert.equal(fs.exists(t), true, `${t} 应被创建`);
  }
  // bridgeDir 仍指向 primary
  assert.equal(r.bridgeDir, targets[0]);
});

test('npm 目标 copyDir 失败 → degraded + patch 字节还原 + primary/secondary 已清理', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '# 用户自己的内容\n- id: user-plugin\n  name: user-plugin\n';
  const npmGlobal = NPM_GLOBAL;
  const fs = makeFailableFs({ [patchPath]: original });
  fs.mkdir(profile);
  fs.mkdir(npmGlobal);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs, npmGlobalNodeModules: npmGlobal };

  // 仅让 npm 目标（第三个）copyDir 失败：前两个成功后，第三个复制抛错。
  const npmTarget = join(npmGlobal, 'dsh-vscode-bridge');
  const realCopy = fs.copyDir.bind(fs);
  fs.copyDir = (src, dest) => {
    if (dest === npmTarget) {
      throw new Error(`EACCES: copy failed: ${src}`);
    }
    realCopy(src, dest);
  };

  const r = installBridge(opts);
  assert.equal(r.status, 'degraded');
  assert.ok(r.reason && r.reason.includes(npmTarget), 'reason 应包含失败目标路径');
  // patch 字节级还原
  assert.equal(fs.readFile(patchPath), original);
  // 三个目标全部清理（primary/secondary 已复制也要回滚清除）
  for (const t of bridgeTargetDirs(profile, npmGlobal)) {
    assert.equal(fs.exists(t), false, `${t} 应被清理`);
  }
});

test('幂等分支 npm 目标缺失 → 自愈补回该目标且其他不动', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '# 用户自己的内容\n';
  const npmGlobal = NPM_GLOBAL;
  const fs = makeMemFs({ [patchPath]: original });
  fs.mkdir(profile);
  fs.mkdir(npmGlobal);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs, npmGlobalNodeModules: npmGlobal };
  installBridge(opts); // 正常完成首次安装，三处均存在

  // 记录 primary 副本内容，再模拟 npm 全局目标被清理。
  const [primary, secondary, npmTarget] = bridgeTargetDirs(profile, npmGlobal);
  const primaryPkg = fs.readFile(join(primary, 'package.json'));
  const secondaryPkg = fs.readFile(join(secondary, 'package.json'));
  fs.rmDir(npmTarget);
  assert.equal(fs.exists(npmTarget), false);

  const r = installBridge(opts); // 幂等分支：npm 目标缺失 → 自愈补回
  assert.equal(r.status, 'ok');
  assert.equal(fs.exists(npmTarget), true);
  // primary / secondary 保持原样（未被重装覆盖）。
  assert.equal(fs.readFile(join(primary, 'package.json')), primaryPkg);
  assert.equal(fs.readFile(join(secondary, 'package.json')), secondaryPkg);
});

test('uninstall：三个目标目录全删', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const original = '# 用户自己的内容\n';
  const npmGlobal = NPM_GLOBAL;
  const fs = makeMemFs({ [patchPath]: original });
  fs.mkdir(profile);
  fs.mkdir(npmGlobal);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs, npmGlobalNodeModules: npmGlobal };
  installBridge(opts);
  const targets = bridgeTargetDirs(profile, npmGlobal);
  for (const t of targets) {
    assert.equal(fs.exists(t), true);
  }
  uninstallBridge(opts);
  for (const t of targets) {
    assert.equal(fs.exists(t), false, `${t} 应被删除`);
  }
});

test('不传 npmGlobalNodeModules：目标数组仅两项，与旧双位置行为完全一致', () => {
  const profile = WEB_PROFILE;
  const dirs = bridgeTargetDirs(profile);
  assert.equal(dirs.length, 2);
  assert.deepEqual(dirs, [
    join(WEB_PROFILE, 'node_modules', 'dsh-vscode-bridge'),
    join(DSH_HOME, 'profiles', 'node_modules', 'dsh-vscode-bridge'),
  ]);
});

// ——— issue #20：安装目标不得写进第三方私有目录 ———
test('npmNodeModulesRootFrom：从包内 bin.js 上溯到 node_modules 根', () => {
  // DSH Desktop 场景（issue #20 报告的配置）
  assert.equal(
    npmNodeModulesRootFrom('C:\\App\\DSH Desktop\\resources\\app.asar.unpacked\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'),
    'C:\\App\\DSH Desktop\\resources\\app.asar.unpacked\\node_modules',
  );
  // npm 全局安装（pnpm/npm 包内入口）
  assert.equal(
    npmNodeModulesRootFrom('C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'),
    'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules',
  );
  // 路径中没有 node_modules 段 → 放弃该目标（宁可只装 profiles 双位置）
  assert.equal(npmNodeModulesRootFrom('C:\\tools\\dsh\\lib\\bin.js'), undefined);
});

test('shouldSkipForeignTarget：判据是「父目录含命令垫片(.cmd)」而不是「父目录有他人条目」', () => {
  // 父目录不存在 → 可写
  const empty = { exists: () => false, readdir: () => [] };
  assert.equal(shouldSkipForeignTarget('C:\\any\\node_modules', empty), false);
});

test('shouldSkipForeignTarget：node_modules 里有一堆别人的包也要放行（回归防线）', () => {
  // 真实场景：~/.dsh/profiles/node_modules 里有 180+ 个 DSH 依赖包，但桥接本来就该装在这里。
  // 曾用"父目录含非本扩展条目就跳过"的判据，导致 secondary 位置的桥接永远刷不了新版本。
  const npmLike = {
    exists: () => true,
    readdir: () => ['@babel', '@aws-sdk', '@deepseek-ai', 'express', 'ws', BRIDGE_PACKAGE_NAME],
  };
  assert.equal(shouldSkipForeignTarget('C:\\Users\\u\\.dsh\\profiles\\node_modules', npmLike), false);
  assert.equal(shouldSkipForeignTarget(join(DSH_HOME, 'profiles', 'node_modules'), npmLike), false);
});

test('shouldSkipForeignTarget：父目录含 .cmd 命令垫片 → 跳过（issue #20 的受害目录）', () => {
  // 复刻 %APPDATA%\DSH Desktop\host-commands\desktop\bin：被桌面独占，只允许它自己的 dsh.cmd
  const victim = { exists: () => true, readdir: () => ['dsh.cmd'] };
  assert.equal(shouldSkipForeignTarget('C:\\Users\\u\\AppData\\Roaming\\DSH Desktop\\host-commands\\desktop\\bin', victim), true);
  // 大小写不敏感（Windows 实际可能给 .CMD）
  const upper = { exists: () => true, readdir: () => ['DSH.CMD'] };
  assert.equal(shouldSkipForeignTarget('C:\\somewhere\\bin', upper), true);
});

test('shouldSkipForeignTarget：父目录不可读 → 保守跳过（不冒写坏他人目录的风险）', () => {
  const boom = {
    exists: () => true,
    readdir: () => { throw new Error('EACCES'); },
  };
  assert.equal(shouldSkipForeignTarget('C:\\locked\\node_modules', boom), true);
});

test('installBridge：父目录被他人占用时不写入其子目录（issue #20 的核心场景）', () => {
  // 端到端复刻：目标 `…/desktop/bin/dsh-vscode-bridge` 不存在，但父目录 `…/desktop/bin` 里有 dsh.cmd。
  // 修复前会新建子目录（污染宿主私有目录）；修复后必须跳过。
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const desktopBin = 'C:\\Users\\u\\AppData\\Roaming\\DSH Desktop\\host-commands\\desktop\\bin';
  const memFs = makeMemFs({ [patchPath]: '[]\n' });
  memFs.mkdir(profile);
  const fs: InstallerFs = {
    ...memFs,
    exists: (p) => (p === desktopBin ? true : memFs.exists(p)),
    readdir: (p) => (p === desktopBin ? ['dsh.cmd'] : memFs.readdir(p)),
  };

  const r = installBridge({
    dshHome: DSH_HOME,
    bridgeSourceDir: EXT_SRC,
    fs,
    npmGlobalNodeModules: desktopBin,
  });
  assert.equal(r.status, 'ok');
  assert.ok(memFs.exists(join(profile, 'node_modules', 'dsh-vscode-bridge', 'package.json')), 'profiles 位置照常安装');
  assert.equal(memFs.exists(`${desktopBin}\\dsh-vscode-bridge/package.json`), false, '不得在宿主私有目录里新建条目');
  assert.equal(fs.readdir(desktopBin).length, 1, '宿主目录条目数不变');
});

test('installBridge：npm 目标目录含他人产物时跳过该目标，其余位置照常安装（issue #20）', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const desktopBin = 'C:\\Users\\u\\AppData\\Roaming\\DSH Desktop\\host-commands\\desktop\\bin';
  const desktopBinBridge = `${desktopBin}\\dsh-vscode-bridge`;
  const memFs = makeMemFs({ [patchPath]: '[]\n' });
  memFs.mkdir(profile);
  // 模拟真实受害目录：父目录里只有桌面自己的 dsh.cmd（子目录不存在）
  const fs: InstallerFs = {
    ...memFs,
    exists: (p) => (p === desktopBin ? true : memFs.exists(p)),
    readdir: (p) => (p === desktopBin ? ['dsh.cmd'] : memFs.readdir(p)),
  };

  const r = installBridge({
    dshHome: DSH_HOME,
    bridgeSourceDir: EXT_SRC,
    fs,
    npmGlobalNodeModules: desktopBin,
  });
  assert.equal(r.status, 'ok');
  // profiles 双位置照常安装
  assert.ok(memFs.exists(join(profile, 'node_modules', 'dsh-vscode-bridge', 'package.json')));
  assert.ok(memFs.exists(join(DSH_HOME, 'profiles', 'node_modules', 'dsh-vscode-bridge', 'package.json')));
  // 第三方私有目录未被写入：memfs 的 copyDir 会在此路径落 package.json，不存在即证明被跳过
  assert.equal(memFs.exists(join(desktopBinBridge, 'package.json')), false);
});

// ——— issue #19：cordis.patch.yml 的桥接条目不得重复（重复会让插件树崩溃） ———
test('installBridge 对含重复桥接条目的 patch 自愈去重（issue #19）', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const block = [
    `${BRIDGE_BEGIN_MARK}`,
    '- insert:',
    `    - id: ${BRIDGE_PACKAGE_NAME}`,
    `      name: ${BRIDGE_PACKAGE_NAME}`,
    `${BRIDGE_END_MARK}`,
  ].join('\n');
  // 复刻用户现场：同一段条目被追加了两次
  const fs = makeMemFs({ [patchPath]: `# 用户自己的内容\n- id: user-plugin\n  name: user-plugin\n\n${block}\n\n${block}\n` });
  fs.mkdir(profile);

  const r = installBridge({ dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs });
  assert.equal(r.status, 'ok');
  const after = fs.readFile(patchPath);
  // 只保留一份 begin 标记
  assert.equal(after.split(BRIDGE_BEGIN_MARK).length - 1, 1, '重复条目应被去重');
  assert.equal(after.split(BRIDGE_END_MARK).length - 1, 1);
  // 用户自己的内容不能被动
  assert.ok(after.includes('user-plugin'));
});

test('installBridge 并发/重复调用不产生重复条目（issue #19）', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const fs = makeMemFs({ [patchPath]: '# 用户插件\n- id: u\n  name: u\n' });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  // 模拟两个扩展宿主（多个 VS Code 窗口）几乎同时安装
  const r1 = installBridge(opts);
  const r2 = installBridge(opts);
  assert.equal(r1.status, 'ok');
  assert.equal(r2.status, 'ok');
  const after = fs.readFile(patchPath);
  assert.equal(after.split(BRIDGE_BEGIN_MARK).length - 1, 1, '两次安装后仍只应有一条桥接条目');
  assert.ok(after.includes('id: u'), '用户插件条目保留');
});

test('installBridge 在 patch 为默认空数组模板时也只写一条条目（issue #19）', () => {
  const profile = WEB_PROFILE;
  const patchPath = join(profile, 'cordis.patch.yml');
  const fs = makeMemFs({ [patchPath]: '# 注释头\n# 再一行\n[]\n' });
  fs.mkdir(profile);
  const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
  installBridge(opts);
  installBridge(opts);
  const after = fs.readFile(patchPath);
  assert.equal(after.split(BRIDGE_BEGIN_MARK).length - 1, 1);
  assert.ok(after.includes('# 注释头'), '头部注释保留（卸载时才能字节级还原）');
});

test('安装与卸载均跳过链接指向的配置文件，安装不写入链接目录', () => {
  const patch = join(WEB_PROFILE, 'cordis.patch.yml');
  for (const link of [WEB_PROFILE, patch, join(WEB_PROFILE, 'node_modules'), bridgeTargetDirs(WEB_PROFILE)[0]]) {
    const fs = makeMemFs({ [patch]: '[]\n' });
    fs.mkdir(WEB_PROFILE);
    fs.isSymlink = p => p === link;
    const opts = { dshHome: DSH_HOME, bridgeSourceDir: EXT_SRC, fs };
    assert.equal(installBridge(opts).status, 'degraded');
    uninstallBridge(opts);
    assert.equal(fs.readFile(patch), '[]\n');
  }
});
