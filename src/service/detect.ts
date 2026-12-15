// src/service/detect.ts — 端口探测：判断目标地址上是否运行着 DSH web 服务
// 纯模块：不依赖 vscode，可用 node:test 直接单测。

/** 探测结果 */
export type ProbeResult = 'dsh' | 'foreign' | 'down';

/** 带能力标记的探测结果（DSH ≥0.2.3-alpha.2 / 0.3.0 的设备配对门控） */
export interface ProbeDetail {
  result: ProbeResult;
  /** 401/403 响应体明确出现 `<dsh-device-pairing>` 时为 true，0.2.2 及更早版本为 false */
  pairingSupported: boolean;
}

/** DSH 首页的稳定识别特征（首页 HTML 内联了 window.__DSH_BOOT__ 启动数据，已实测确认） */
const DSH_MARKER = '__DSH_BOOT__';
/**
 * DSH ≥0.1.2 鉴权 401 响应体特征（无 cookie 访问任意路径时返回，对真实 0.1.2-rc.1 实测）：
 * `dsh web authentication required; reopen the URL printed by dsh web.`
 * 403 的 fence 拒绝（/api 的 untrusted-host 等）也以 dsh web 名义出现。
 * 用「dsh web」两个词判定，避免把普通站点的 401/403 误认成 DSH。
 *
 * DSH 0.3 起，带 Remote connection 的 Web profile 会把未登录首页渲染成 HTML 登录页
 * （`Connect to this Host`），不再包含字面量 `dsh web`；页面里的
 * `enterAuthenticationPage` 与 `dsh-device-pairing` 是稳定标记，旧版纯文本 401 仍保留。
 */
// 旧版识别 `dsh web` 文本；0.3 登录页识别 `enterAuthenticationPage` / `dsh-device-pairing`
// 标记，避免把新版 DSH 误判成「端口被别的程序占用」。
const DSH_AUTH_MARKERS = ['dsh web', 'enterAuthenticationPage', 'dsh-device-pairing'] as const;
/** DSH ≥0.2.3-alpha.2 / 0.3.0 匿名鉴权页的设备配对标记（`<dsh-device-pairing>`） */
const DSH_PAIRING_MARKER = 'dsh-device-pairing';

/**
 * 探测 host:port 上运行的服务及其设备配对能力：
 * - 200 且首页含 DSH 标记 → `{ result: 'dsh', pairingSupported: false }`
 * - 401/403 且 body 含 `dsh-device-pairing` → `{ result: 'dsh', pairingSupported: true }`
 * - 401/403 且 body 含 `dsh web`（0.1.2–0.2.2）→ `{ result: 'dsh', pairingSupported: false }`
 * - 其余 HTTP 响应 → `{ result: 'foreign', pairingSupported: false }`
 * - 连接失败/超时/拒绝 → `{ result: 'down', pairingSupported: false }`
 */
export async function probeServiceDetail(
  host: string,
  port: number,
  timeoutMs = 3000,
  fetchImpl: typeof fetch = fetch,
): Promise<ProbeDetail> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://${host}:${port}/`, {
      signal: controller.signal,
      redirect: 'manual',
    });
    if (!res.ok) {
      // 非 200：只有鉴权拒绝需要读 body 判定身份（401/403 body 较小），
      // 其余错误（404/500 等）一律按“非 DSH”处理，不再消费 body。
      if (res.status === 401 || res.status === 403) {
        const body = await res.text();
        const pairingSupported = body.includes(DSH_PAIRING_MARKER);
        const isDsh = DSH_AUTH_MARKERS.some((marker) => body.includes(marker));
        return { result: isDsh ? 'dsh' : 'foreign', pairingSupported };
      }
      return { result: 'foreign', pairingSupported: false };
    }
    const body = await res.text();
    return { result: body.includes(DSH_MARKER) ? 'dsh' : 'foreign', pairingSupported: false };
  } catch {
    // 网络错误 / 超时中断：一律视为未运行
    return { result: 'down', pairingSupported: false };
  } finally {
    clearTimeout(timer);
  }
}

/** 探测 host:port 上运行的服务（向后兼容接口，返回 ProbeResult） */
export async function probeService(
  host: string,
  port: number,
  timeoutMs = 3000,
  fetchImpl: typeof fetch = fetch,
): Promise<ProbeResult> {
  return (await probeServiceDetail(host, port, timeoutMs, fetchImpl)).result;
}

/** 端口被占用时自动替换的候选尝试次数（从原端口 +1 起依次探测） */
export const PORT_FALLBACK_ATTEMPTS = 50;

/**
 * 从 startPort+1 开始依次探测，返回第一个「未运行」的端口号（探测结果为 down 视为空闲）。
 * 全部候选都被占用或超出 65535 时返回 null，由调用方保持原「端口被占用」错误。
 *
 * @param host       目标主机（与 probeService 一致）
 * @param startPort  被占用端口（候选从其 +1 开始）
 * @param attempts   最多尝试的候选数
 * @param probeImpl  探测实现（默认 probeService；单测可注入假实现）
 * @param timeoutMs  单次探测超时（透传给 probeImpl）
 */
export async function findFreePort(
  host: string,
  startPort: number,
  attempts: number,
  probeImpl: (host: string, port: number, timeoutMs?: number) => Promise<ProbeResult> = probeService,
  timeoutMs?: number,
): Promise<number | null> {
  for (let offset = 1; offset <= attempts; offset++) {
    const candidate = startPort + offset;
    if (candidate > 65535) break; // 超出合法端口范围，停止
    const result = await probeImpl(host, candidate, timeoutMs);
    if (result === 'down') return candidate;
  }
  return null;
}
