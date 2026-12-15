// src/config.ts — dsh.* 设置项读取与规范化
// 纯函数（normalizeConfig / isLoopbackHost）不依赖 vscode，可直接单测；
// readConfig 是 vscode 设置的薄封装，供 extension.ts 使用。
import * as vscode from 'vscode';
// profile 名称规则放在无 vscode 依赖的模块里（卸载钩子也要用同一份，见 src/uninstall.ts）
import { PROFILE_NAME_PATTERN } from './bridge/profile-name';

/** 扩展界面与日志语言覆盖（dsh.language：auto/en/zh-cn；非法值回退 auto） */
export const LANGUAGES = ['auto', 'en', 'zh-cn'] as const;
export type DshLanguage = (typeof LANGUAGES)[number];

/** 用户可配置的原始值（可能缺失/非法） */
export interface RawDshConfig {
  profile?: string;
  /** 首选启动来源（dsh.launchPreference：auto/npm/desktop；非法值回退 auto） */
  launchPreference?: string;
  /** 桌面端命令绝对路径（dsh.desktopCommandPath；空串 = 自动探测默认位置） */
  desktopCommandPath?: string;
  host?: string;
  port?: number;
  autoStart?: boolean;
  stopOnExit?: boolean;
  extraArgs?: string[];
  /** 是否启用桥接（dsh.bridge.enabled） */
  bridgeEnabled?: boolean;
  /** 多根工作区取第几个根目录（dsh.workspaceRootIndex） */
  workspaceRootIndex?: number;
  /** 新开编辑区标签页时是否绑定 VS Code 工作区（dsh.workspace.autoOpen；默认开） */
  workspaceAutoOpen?: boolean;
  /** 是否抑制桥接警告（dsh.bridge.silenceWarning） */
  silenceWarning?: boolean;
  /** dsh 可执行文件绝对路径（空串 = 用 PATH 里的 dsh） */
  executablePath?: string;
  /** 是否在启动 dsh web 时允许打开浏览器（默认 false，即默认追加 --no-open） */
  openInBrowser?: boolean;
  /** 是否启用 SSH Remote 等远程场景（在远端运行 dsh 并建立隧道；默认关闭） */
  remoteEnabled?: boolean;
  /** 模型无视觉能力时是否自动把图片降级为文本+路径转发（默认开启） */
  imageFallback?: boolean;
  /** 等待 dsh web 就绪的总超时毫秒（dsh.startTimeoutMs） */
  startTimeoutMs?: number;
  /** 注入 DSH 子进程的额外环境变量（dsh.env） */
  env?: Record<string, string>;
  /** 是否自动为子进程追加 Node 的 --use-env-proxy（dsh.useEnvProxy） */
  useEnvProxy?: boolean;
  /** 面板内网页缩放档位（dsh.panel.zoomLevel，issue #8） */
  panelZoomLevel?: number;
  /** 显示语言覆盖（dsh.language：auto / en / zh-cn） */
  language?: string;
}

/** 规范化后的配置（均有合法默认值） */
export interface DshConfig {
  profile: string;
  /** 首选启动来源（v0.4.3：auto = npm 优先，没有再桌面端） */
  launchPreference: LaunchPreference;
  /** 桌面端命令绝对路径（空串 = 按平台默认位置自动探测） */
  desktopCommandPath: string;
  host: string;
  port: number;
  autoStart: boolean;
  stopOnExit: boolean;
  extraArgs: string[];
  /** 是否启用桥接（dsh.bridge.enabled） */
  bridgeEnabled: boolean;
  /** 多根工作区取第几个根目录（dsh.workspaceRootIndex） */
  workspaceRootIndex: number;
  /** 新开编辑区标签页时把 DSH 切到当前 VS Code 工作区并在其中打开空白会话（dsh.workspace.autoOpen） */
  workspaceAutoOpen: boolean;
  /** 是否抑制桥接警告（dsh.bridge.silenceWarning） */
  silenceWarning: boolean;
  /** dsh 可执行文件绝对路径（空串 = 用 PATH 里的 dsh） */
  executablePath: string;
  /** 是否允许 dsh web 启动时打开浏览器（true=不追加 --no-open） */
  openInBrowser: boolean;
  /** 是否启用远程（SSH Remote/WSL/Dev Container/Codespaces）隧道支持 */
  remoteEnabled: boolean;
  /** 非视觉模型下发图自动降级为文本+路径转发 */
  imageFallback: boolean;
  /** 等待 dsh web 就绪的总超时毫秒（dsh.startTimeoutMs） */
  startTimeoutMs: number;
  /** 注入 DSH 子进程的额外环境变量（dsh.env；未配置为空对象） */
  env: Record<string, string>;
  /** 是否自动为子进程追加 --use-env-proxy（dsh.useEnvProxy） */
  useEnvProxy: boolean;
  /** 面板内网页缩放档位（dsh.panel.zoomLevel） */
  panelZoomLevel: number;
  /** 显示语言覆盖（dsh.language） */
  language: DshLanguage;
}

/** 默认配置 */
export const DEFAULTS: DshConfig = {
  profile: 'web',
  launchPreference: 'auto',
  desktopCommandPath: '',
  host: '127.0.0.1',
  port: 3080,
  autoStart: true,
  stopOnExit: true,
  extraArgs: [],
  bridgeEnabled: true,
  workspaceRootIndex: 0,
  // 新标签页绑定 VS Code 工作区：默认开启（DSH 默认 workspace 与 VS Code 文件夹无关，issue 反馈的核心诉求）
  workspaceAutoOpen: true,
  silenceWarning: false,
  executablePath: '',
  openInBrowser: false,
  remoteEnabled: false,
  imageFallback: true,
  // 启动总超时：默认 45s。Windows 冷启动（插件多、磁盘慢）实测可达 17–23s，
  // 旧的 15s 硬编码会让服务其实已起来却报「未就绪」（issue #23）。
  startTimeoutMs: 45000,
  // 子进程额外环境变量：默认空（保持原有的"直接继承父进程环境"行为）
  env: {},
  // 是否自动追加 --use-env-proxy：默认关，避免改变任何现有用户的行为（issue #18）
  useEnvProxy: false,
  // 面板缩放：默认 1（= 当前行为，零变化）
  panelZoomLevel: 1,
  // 语言：默认 auto（跟随 VS Code 显示语言，非 zh-* 回退英文）
  language: 'auto',
};

/** 面板缩放允许的范围（issue #8）：0.5–1.5 之间的任意数值都接受，用于"自定义缩放"。
 *  下面的档位只作为设置 UI 的下拉候选。上下限经真机几何实测：区间内缩放后 iframe 物理尺寸
 *  恰好覆盖面板可用区域（无留白、无滚动条、点击命中准确）。 */
export const MIN_PANEL_ZOOM = 0.5;
export const MAX_PANEL_ZOOM = 1.5;
/** 设置 UI 的推荐档位（含自定义输入） */
export const PANEL_ZOOM_LEVELS = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;

/** 启动超时允许的下限（毫秒）：低于 5s 对真实 DSH 冷启动没有意义 */
export const MIN_START_TIMEOUT_MS = 5000;
/** 启动超时允许的上限（毫秒）：超过 10 分钟视为配置错误 */
export const MAX_START_TIMEOUT_MS = 600000;

// 对外仍从 config 导出该正则（package.test.ts 与 package.json 的 pattern 守卫依赖它）
export { PROFILE_NAME_PATTERN };

/** 首选启动来源取值（与 src/service/launcher.ts 的 LaunchPreference 一致） */
export const LAUNCH_PREFERENCES = ['auto', 'npm', 'desktop'] as const;
export type LaunchPreference = (typeof LAUNCH_PREFERENCES)[number];

/** 安全边界：仅允许回环地址 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** 判断是否为回环地址 */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

/**
 * 规范化原始配置：非法值回退默认并记录错误描述
 * （安全规则：host 只允许回环地址，端口必须为 0..65535 的整数）
 */
export function normalizeConfig(raw: RawDshConfig): { config: DshConfig; errors: string[] } {
  const errors: string[] = [];

  // profile 必须是 DSH_HOME/profiles 下的目录名，不能是路径。
  let profile = typeof raw.profile === 'string' ? raw.profile.trim() : raw.profile ?? DEFAULTS.profile;
  if (typeof profile !== 'string' || !PROFILE_NAME_PATTERN.test(profile)) {
    errors.push(`dsh.profile must be a valid profile name (letters, numbers, dots, underscores, hyphens; no leading hyphen), got ${JSON.stringify(raw.profile)}`);
    profile = DEFAULTS.profile;
  }

  // launchPreference（dsh.launchPreference）：只接受三个枚举值，非法值记错误并回退 auto
  let launchPreference: LaunchPreference;
  if (raw.launchPreference === undefined) {
    launchPreference = DEFAULTS.launchPreference;
  } else if (!LAUNCH_PREFERENCES.includes(raw.launchPreference as LaunchPreference)) {
    errors.push(
      `dsh.launchPreference must be one of ${LAUNCH_PREFERENCES.join(' / ')}, got ${JSON.stringify(raw.launchPreference)}`,
    );
    launchPreference = DEFAULTS.launchPreference;
  } else {
    launchPreference = raw.launchPreference as LaunchPreference;
  }

  // desktopCommandPath（dsh.desktopCommandPath）：空串合法（= 自动探测）；非字符串静默回退默认；
  // 提供了字符串但不是绝对路径 → 记错误并视为空（避免把相对路径交给 spawn）。
  // 判定同时接受 Windows 盘符（C:\…/C:/…）与 POSIX（/…）形态：该设置只对 Windows 生效，
  // 但配置文件可能在多平台间同步，不能因为平台不同就把合法值判成非法。
  const DESKTOP_COMMAND_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\/)/;
  let desktopCommandPath: string;
  if (typeof raw.desktopCommandPath !== 'string') {
    desktopCommandPath = DEFAULTS.desktopCommandPath;
  } else {
    const trimmed = raw.desktopCommandPath.trim();
    if (trimmed === '') {
      desktopCommandPath = '';
    } else if (!DESKTOP_COMMAND_ABSOLUTE.test(trimmed)) {
      errors.push(`dsh.desktopCommandPath must be an absolute path, got ${JSON.stringify(raw.desktopCommandPath)}`);
      desktopCommandPath = '';
    } else {
      desktopCommandPath = trimmed;
    }
  }

  // 缺失与非法需区分：字段未配置时静默回退默认（不算错误），
  // 只有提供了非法值才记录错误并回退默认。
  let host: string;
  if (typeof raw.host !== 'string') {
    host = DEFAULTS.host;
  } else {
    host = raw.host.trim();
    if (!isLoopbackHost(host)) {
      errors.push(`dsh.host must be a loopback address, got ${JSON.stringify(raw.host)}`);
      host = DEFAULTS.host;
    }
  }

  let port = raw.port;
  if (port === undefined) {
    port = DEFAULTS.port;
  } else if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    errors.push(`dsh.port must be an integer in 0..65535, got ${JSON.stringify(raw.port)}`);
    port = DEFAULTS.port;
  }

  const autoStart = typeof raw.autoStart === 'boolean' ? raw.autoStart : DEFAULTS.autoStart;
  const stopOnExit = typeof raw.stopOnExit === 'boolean' ? raw.stopOnExit : DEFAULTS.stopOnExit;
  const extraArgs = Array.isArray(raw.extraArgs)
    ? raw.extraArgs.filter((a): a is string => typeof a === 'string')
    : DEFAULTS.extraArgs;

  // 布尔设置沿用 autoStart 的缺省处理模式：仅接受布尔值，否则回退默认（不记错误）
  const bridgeEnabled = typeof raw.bridgeEnabled === 'boolean' ? raw.bridgeEnabled : DEFAULTS.bridgeEnabled;
  const silenceWarning = typeof raw.silenceWarning === 'boolean' ? raw.silenceWarning : DEFAULTS.silenceWarning;

  // workspaceRootIndex：必须为非负整数，非法值回退默认并记录错误
  let workspaceRootIndex: number;
  if (raw.workspaceRootIndex === undefined) {
    workspaceRootIndex = DEFAULTS.workspaceRootIndex;
  } else if (
    typeof raw.workspaceRootIndex !== 'number' ||
    !Number.isInteger(raw.workspaceRootIndex) ||
    raw.workspaceRootIndex < 0
  ) {
    errors.push(`dsh.workspaceRootIndex must be a non-negative integer, got ${JSON.stringify(raw.workspaceRootIndex)}`);
    workspaceRootIndex = DEFAULTS.workspaceRootIndex;
  } else {
    workspaceRootIndex = raw.workspaceRootIndex;
  }

  // workspaceAutoOpen（dsh.workspace.autoOpen）：布尔设置沿用既有缺省处理（非法静默回退）
  const workspaceAutoOpen = typeof raw.workspaceAutoOpen === 'boolean' ? raw.workspaceAutoOpen : DEFAULTS.workspaceAutoOpen;

  // executablePath：非字符串静默回退默认 ''；空字符串合法（表示用 PATH 里的 dsh）
  const executablePath = typeof raw.executablePath === 'string' ? raw.executablePath : DEFAULTS.executablePath;

  // v0.3.0 新布尔设置：沿用 bridgeEnabled 的缺省处理——仅接受布尔，否则回退默认（不记错误）
  const openInBrowser = typeof raw.openInBrowser === 'boolean' ? raw.openInBrowser : DEFAULTS.openInBrowser;
  const remoteEnabled = typeof raw.remoteEnabled === 'boolean' ? raw.remoteEnabled : DEFAULTS.remoteEnabled;
  const imageFallback = typeof raw.imageFallback === 'boolean' ? raw.imageFallback : DEFAULTS.imageFallback;

  // startTimeoutMs：5000..600000 整数，非法回退默认并记录错误（issue #23）
  let startTimeoutMs: number;
  if (raw.startTimeoutMs === undefined) {
    startTimeoutMs = DEFAULTS.startTimeoutMs;
  } else if (
    typeof raw.startTimeoutMs !== 'number' ||
    !Number.isInteger(raw.startTimeoutMs) ||
    raw.startTimeoutMs < MIN_START_TIMEOUT_MS ||
    raw.startTimeoutMs > MAX_START_TIMEOUT_MS
  ) {
    errors.push(
      `dsh.startTimeoutMs must be an integer in ${MIN_START_TIMEOUT_MS}..${MAX_START_TIMEOUT_MS}, got ${JSON.stringify(raw.startTimeoutMs)}`,
    );
    startTimeoutMs = DEFAULTS.startTimeoutMs;
  } else {
    startTimeoutMs = raw.startTimeoutMs;
  }

  // env（dsh.env）：只接受「键与值都是非空字符串」的条目；非法条目跳过并记录错误。
  // 键名不得含 '=' 或 NUL（Node 对 env 键的要求），否则 spawn 行为未定义。
  const env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (typeof raw.env !== 'object' || raw.env === null || Array.isArray(raw.env)) {
      errors.push(`dsh.env must be an object of string values, got ${JSON.stringify(raw.env)}`);
    } else {
      for (const [k, v] of Object.entries(raw.env)) {
        if (k === '' || k.includes('=') || k.includes('\0') || typeof v !== 'string') {
          errors.push(`dsh.env entry ignored (key/value must be non-empty strings): ${JSON.stringify(k)}`);
          continue;
        }
        env[k] = v;
      }
    }
  }

  // useEnvProxy（dsh.useEnvProxy）：布尔设置沿用既有缺省处理（非法静默回退）
  const useEnvProxy = typeof raw.useEnvProxy === 'boolean' ? raw.useEnvProxy : DEFAULTS.useEnvProxy;

  // panelZoomLevel（dsh.panel.zoomLevel）：接受 0.5–1.5 的任意数值（支持自定义缩放，
  // 例如 1.15）；越界或非数字回退默认并记录错误（手改 settings.json 可能写入脏值）
  let panelZoomLevel: number;
  if (raw.panelZoomLevel === undefined) {
    panelZoomLevel = DEFAULTS.panelZoomLevel;
  } else if (
    typeof raw.panelZoomLevel !== 'number' ||
    !Number.isFinite(raw.panelZoomLevel) ||
    raw.panelZoomLevel < MIN_PANEL_ZOOM ||
    raw.panelZoomLevel > MAX_PANEL_ZOOM
  ) {
    errors.push(
      `dsh.panel.zoomLevel must be a number in ${MIN_PANEL_ZOOM}..${MAX_PANEL_ZOOM}, got ${JSON.stringify(raw.panelZoomLevel)}`,
    );
    panelZoomLevel = DEFAULTS.panelZoomLevel;
  } else {
    panelZoomLevel = raw.panelZoomLevel;
  }

  // language（dsh.language）：只接受 auto / en / zh-cn，非法值记错误并回退 auto
  let language: DshLanguage;
  if (raw.language === undefined) {
    language = DEFAULTS.language;
  } else if (typeof raw.language !== 'string' || !LANGUAGES.includes(raw.language as DshLanguage)) {
    errors.push(`dsh.language must be one of ${LANGUAGES.join(' / ')}, got ${JSON.stringify(raw.language)}`);
    language = DEFAULTS.language;
  } else {
    language = raw.language as DshLanguage;
  }

  return {
    config: {
      profile, launchPreference, desktopCommandPath,
      host, port, autoStart, stopOnExit, extraArgs, bridgeEnabled, workspaceRootIndex, workspaceAutoOpen,
      silenceWarning, executablePath, openInBrowser, remoteEnabled, imageFallback,
      startTimeoutMs, env, useEnvProxy, panelZoomLevel, language,
    },
    errors,
  };
}

/**
 * 计算注入 DSH 子进程的最终环境变量（纯函数，便于单测）。
 *
 * 语义（issue #18）：
 * - 以 dsh.env 为基础；
 * - useEnvProxy=true 时确保 NODE_OPTIONS 含 `--use-env-proxy`（Node 原生 fetch 才会读
 *   HTTP(S)_PROXY；实测不带该参数时环境变量被完全忽略），已存在则不重复追加、也不覆盖
 *   用户原有的其它 NODE_OPTIONS 选项。
 */
export function buildChildEnv(
  env: Record<string, string>,
  useEnvProxy: boolean,
): Record<string, string> {
  const out: Record<string, string> = { ...env };
  if (!useEnvProxy) return out;
  const flag = '--use-env-proxy';
  const existing = (out.NODE_OPTIONS ?? '').trim();
  if (existing.split(/\s+/).includes(flag)) return out;
  out.NODE_OPTIONS = existing === '' ? flag : `${existing} ${flag}`;
  return out;
}

/** 从 VS Code 设置读取（薄封装，供 extension.ts 使用） */
export function readConfig(): { config: DshConfig; errors: string[] } {
  const ws = vscode.workspace.getConfiguration('dsh');
  return normalizeConfig({
    profile: ws.get<string>('profile'),
    launchPreference: ws.get<string>('launchPreference'),
    desktopCommandPath: ws.get<string>('desktopCommandPath'),
    host: ws.get<string>('host'),
    port: ws.get<number>('port'),
    autoStart: ws.get<boolean>('autoStart'),
    stopOnExit: ws.get<boolean>('stopOnExit'),
    extraArgs: ws.get<string[]>('extraArgs'),
    bridgeEnabled: ws.get<boolean>('bridge.enabled'),
    workspaceRootIndex: ws.get<number>('workspaceRootIndex'),
    workspaceAutoOpen: ws.get<boolean>('workspace.autoOpen'),
    silenceWarning: ws.get<boolean>('bridge.silenceWarning'),
    executablePath: ws.get<string>('executablePath'),
    openInBrowser: ws.get<boolean>('openInBrowser'),
    remoteEnabled: ws.get<boolean>('remote.enabled'),
    imageFallback: ws.get<boolean>('image.fallback'),
    startTimeoutMs: ws.get<number>('startTimeoutMs'),
    env: ws.get<Record<string, string>>('env'),
    useEnvProxy: ws.get<boolean>('useEnvProxy'),
    panelZoomLevel: ws.get<number>('panel.zoomLevel'),
    language: ws.get<string>('language'),
  });
}
