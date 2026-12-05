/**
 * Пул прокси Google и сессионный выбор выхода — тонкая обёртка над
 * `@rarogcmex/pi-egress-core` с дефолтами и env-ручками провайдера `google`.
 *
 * Экспорты и типы сохранены для совместимости с тестами и входной точкой.
 */
import {
  CONNECT_ERROR_CODES,
  PROXY_CHECK_CONCURRENCY,
  PROXY_PROBE_TIMEOUT_MS,
  PROXY_QUARANTINE_MS,
  PROXY_ROUTE_AVOID_MS,
  ProxyPool as CoreProxyPool,
  ProxyRotator as CoreProxyRotator,
  classifyProxyProbe as coreClassifyProxyProbe,
  fastestOk as coreFastestOk,
  interpolateEnvValue,
  isConnectClassError,
  isRequestTimeoutError,
  maskProxy,
  parseProxiesFileContent,
  parseProxyUrl,
  redactProxyCredentials,
  runProxyProbes as coreRunProxyProbes,
  type AttachSharedStateOptions,
  type ProxiesFileContent,
  type ProxyEndpointStatus,
  type ProxyPick,
  type ProxyPoolOptions as CoreProxyPoolOptions,
  type ProxyPoolWinningSource,
  type ProxyProbeAttempt as CoreProxyProbeAttempt,
  type ProxyProbeEndpoint,
  type ProxyProbeOutcome as CoreProxyProbeOutcome,
  type ProxyProbeResultRow as CoreProxyProbeResultRow,
  type ProxyRotatorOptions,
  type SharedStateTarget,
} from "@rarogcmex/pi-egress-core";

export const DEFAULT_PROXIES_FILE_NAME = "google-proxies.json";

export {
  CONNECT_ERROR_CODES,
  PROXY_CHECK_CONCURRENCY,
  PROXY_PROBE_TIMEOUT_MS,
  PROXY_QUARANTINE_MS,
  PROXY_ROUTE_AVOID_MS,
  isConnectClassError,
  isRequestTimeoutError,
  maskProxy,
  parseProxiesFileContent,
  redactProxyCredentials,
  type AttachSharedStateOptions,
  type ProxiesFileContent,
  type ProxyEndpointStatus,
  type ProxyPick,
  type ProxyPoolWinningSource,
  type ProxyProbeEndpoint,
  type ProxyRotatorOptions,
  type SharedStateTarget,
};

/** Потолок ожидания заголовков ответа от dispatch (Google-дефолт, мс). */
export const PROXY_REQUEST_HEADERS_TIMEOUT_MS = 60_000;
/** Потолок бездействия стрима между чанками (Google-дефолт, мс). */
export const PROXY_REQUEST_BODY_TIMEOUT_MS = 120_000;
/** Границы env-ручек таймаутов, мс. */
export const PROXY_TIMEOUT_MIN_MS = 5_000;
export const PROXY_TIMEOUT_MAX_MS = 600_000;

export interface RequestTimeouts {
  headersTimeoutMs: number;
  bodyTimeoutMs: number;
}

export type RequestTimeoutWarning =
  | { name: string; value: string; usedMs: number; reason: "not-integer" }
  | { name: string; value: string; usedMs: number; reason: "out-of-range" };

/**
 * Разбор `GOOGLE_HEADERS_TIMEOUT_MS` / `GOOGLE_BODY_TIMEOUT_MS`: целые мс с
 * зажимом [5с..600с] и предупреждениями при некорректных значениях.
 */
export function parseRequestTimeouts(
  env: Record<string, string | undefined>,
  defaults: RequestTimeouts = {
    headersTimeoutMs: PROXY_REQUEST_HEADERS_TIMEOUT_MS,
    bodyTimeoutMs: PROXY_REQUEST_BODY_TIMEOUT_MS,
  },
): RequestTimeouts & { warnings: RequestTimeoutWarning[] } {
  const warnings: RequestTimeoutWarning[] = [];
  const read = (name: string, fallback: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    if (!/^\d+$/.test(raw)) {
      warnings.push({ name, value: raw, usedMs: fallback, reason: "not-integer" });
      return fallback;
    }
    const value = Number.parseInt(raw, 10);
    const clamped = Math.min(Math.max(value, PROXY_TIMEOUT_MIN_MS), PROXY_TIMEOUT_MAX_MS);
    if (clamped !== value) warnings.push({ name, value: raw, usedMs: clamped, reason: "out-of-range" });
    return clamped;
  };
  return {
    headersTimeoutMs: read("GOOGLE_HEADERS_TIMEOUT_MS", defaults.headersTimeoutMs),
    bodyTimeoutMs: read("GOOGLE_BODY_TIMEOUT_MS", defaults.bodyTimeoutMs),
    warnings,
  };
}

export interface ParsedProxyEndpoint {
  href?: string;
  display?: string;
  error?: string;
}

export function parseProxyEndpoint(raw: string | undefined): ParsedProxyEndpoint {
  const parsed = parseProxyUrl(raw);
  return {
    href: parsed.href,
    display: parsed.display,
    error: parsed.error,
  };
}

/** Список прокси через запятую (`GOOGLE_PROXIES`); пустые элементы отбрасываются. */
export function parseInlineProxies(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export interface ProxyCleanupPlan {
  keep: string[];
  dropped: Array<{ raw: string; display: string }>;
  unmatched: string[];
  refused?: "would-empty-pool";
}

export function planProxyCleanup(
  entries: readonly string[],
  deadDisplays: readonly string[],
  env: Record<string, string | undefined>,
): ProxyCleanupPlan {
  const dead = new Set(deadDisplays);
  const keep: string[] = [];
  const dropped: ProxyCleanupPlan["dropped"] = [];
  const unmatched: string[] = [];
  let live = 0;
  for (const raw of entries) {
    const resolved = interpolateEnvValue(raw, env);
    const parsed = resolved ? parseProxyEndpoint(resolved) : undefined;
    if (!parsed?.href || !parsed.display) {
      unmatched.push(raw);
      keep.push(raw);
      continue;
    }
    if (dead.has(parsed.display)) {
      dropped.push({ raw, display: parsed.display });
      continue;
    }
    live += 1;
    keep.push(raw);
  }
  if (live === 0 && dropped.length > 0) {
    return { keep: [...entries], dropped: [], unmatched, refused: "would-empty-pool" };
  }
  return { keep, dropped, unmatched };
}

export type ProxyPoolOptions = CoreProxyPoolOptions;

/**
 * Пул прокси Google с 5-уровневой лестницей источников:
 * `GOOGLE_PROXIES` > `GOOGLE_PROXIES_FILE` > `google-proxies.json` > `GOOGLE_PROXY` > `egress.json`.
 */
export class ProxyPool extends CoreProxyPool {
  constructor(opts: ProxyPoolOptions = {}) {
    super({
      provider: "google",
      origin: "https://generativelanguage.googleapis.com",
      envPrefix: "GOOGLE",
      label: "pi-google-ai-plus",
      ...opts,
    });
  }
}

export type ProxyProbeOutcome = CoreProxyProbeOutcome | "geo";

export interface ProxyProbeAttempt extends CoreProxyProbeAttempt {
  geo?: boolean;
}

export interface ProxyProbeResultRow extends Omit<CoreProxyProbeResultRow, "outcome"> {
  outcome: ProxyProbeOutcome;
}

export interface ProxyProbePlan {
  rows: ProxyProbeResultRow[];
  aborted: boolean;
  probed: number;
  skipped: number;
}

export function classifyProxyProbe(result: { status?: number; error?: unknown; geo?: boolean }): ProxyProbeOutcome {
  if (result.geo) return "geo";
  return coreClassifyProxyProbe(result);
}

export function fastestOk(rows: readonly ProxyProbeResultRow[]): ProxyProbeResultRow | undefined {
  return coreFastestOk(rows as readonly CoreProxyProbeResultRow[]) as ProxyProbeResultRow | undefined;
}

export async function runProxyProbes(
  endpoints: readonly ProxyProbeEndpoint[],
  probe: (endpoint: ProxyProbeEndpoint) => Promise<ProxyProbeAttempt>,
  options: { concurrency?: number; isAborted?: () => boolean; now?: () => number } = {},
): Promise<ProxyProbePlan> {
  const geoDisplays = new Set<string>();
  const plan = await coreRunProxyProbes(
    endpoints,
    async (endpoint) => {
      const attempt = await probe(endpoint);
      if (attempt.geo) geoDisplays.add(endpoint.display);
      return attempt;
    },
    options,
  );
  return {
    ...plan,
    rows: plan.rows.map((row) =>
      geoDisplays.has(row.display) ? { ...row, outcome: "geo" as const, latencyMs: undefined } : row,
    ),
  };
}

/**
 * Сессионный ротатор прокси Google поверх `@rarogcmex/pi-egress-core`
 * с поддержкой `applyProbeResults` (включая гео-блок).
 */
export class ProxyRotator extends CoreProxyRotator {
  applyProbeResults(rows: readonly ProxyProbeResultRow[], now: number = Date.now()): string | undefined {
    for (const row of rows) {
      const href = this.hrefForDisplay(row.display);
      if (!href) continue;
      if (row.outcome === "ok") this.markOk(href, row.latencyMs ?? 0, now);
      // Гео-блок карантинится как недостижимый: для Google этот выход мёртв.
      else if (row.outcome === "unreachable" || row.outcome === "geo") this.markConnectFailed(href, now);
    }
    const fastest = fastestOk(rows);
    if (!fastest) return undefined;
    const href = this.hrefForDisplay(fastest.display);
    if (!href) return undefined;
    this.pin(href);
    return fastest.display;
  }
}
