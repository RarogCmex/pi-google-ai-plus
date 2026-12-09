/**
 * Выборочный диспетчер для провайдера `google`: запросы к
 * `https://generativelanguage.googleapis.com` идут через `DispatcherHub`
 * (`@rarogcmex/pi-egress-core`) с ротацией ключей, гео-стражем, таймаутами
 * и кольцом прокси.
 *
 * Google-специфичная часть (ротация `x-goog-api-key`, классификация диалекта
 * ошибок Google, `withGeoGuard`, `extractModelFromPath`, `NimDiagnostic`)
 * живёт здесь; общие транспортные слои (кольцо прокси, таймауты, ретраи,
 * разбор URL, хаб) делегированы `@rarogcmex/pi-egress-core`.
 */
import {
  HUB_PRIORITIES,
  RETRYABLE_STATUSES,
  buildRetryAgentOptions as coreBuildRetryAgentOptions,
  bufferRequestBody,
  headersToRecord,
  makeRetryFunction as coreMakeRetryFunction,
  normalizeOrigin,
  parseProxyUrl as coreParseProxyUrl,
  resolveRetryDelayMs as coreResolveRetryDelayMs,
  withProxyRing as coreWithProxyRing,
  withRequestTimeouts as coreWithRequestTimeouts,
  withTransparentRetry as coreWithTransparentRetry,
  type DispatcherHub,
  type DispatcherLike,
  type ProxyRingHandle,
  type ProxyRingOptions as CoreProxyRingOptions,
  type RequestTimeoutsConfig,
  type RetryDecisionContext,
  type RetryDelayConfig,
  type RetryTargetDeps,
  type TransportRetryConfig as CoreTransportRetryConfig,
  type UndiciModuleLike,
} from "@rarogcmex/pi-egress-core";
import { KeyRotator, maskKey, BILLING_COOLDOWN_MS, type RotationPick, type RotationRequest } from "./keys.ts";
import { t } from "./i18n.ts";
import {
  isConnectClassError,
  isRequestTimeoutError,
  maskProxy,
  redactProxyCredentials,
  type ProxyRotator,
} from "./proxy-pool.ts";

export const GOOGLE_ORIGIN = "https://generativelanguage.googleapis.com";

export { RETRYABLE_STATUSES, bufferRequestBody, headersToRecord, type RetryDecisionContext, type RetryTargetDeps };

export interface ParsedProxy {
  url?: URL;
  error?: string;
}

/**
 * Разбор `GOOGLE_PROXY` (легаси-одиночка). Без схемы подразумевается
 * `http://`; допустимые схемы — http/https (HTTP CONNECT) и socks5/socks5h/
 * socks (нативный Socks5ProxyAgent ундичи 8.9+; socks5h/socks нормализуются в
 * socks5). Прочее — понятная ошибка разбора, называющая переменную.
 */
export function parseProxyUrl(raw: string | undefined): ParsedProxy {
  const value = raw?.trim();
  if (!value) return {};
  const parsed = coreParseProxyUrl(value);
  if (parsed.url) return { url: parsed.url };
  const shown = redactProxyCredentials(value);
  const detail = parsed.error ? ` (${redactProxyCredentials(parsed.error)})` : "";
  return { error: `${t("proxyParseError", { value: shown })}${detail}` };
}

/** Маршрутизация только `https://generativelanguage.googleapis.com`. */
export function isGoogleOrigin(origin: unknown): boolean {
  return normalizeOrigin(origin) === GOOGLE_ORIGIN;
}

export interface NimDiagnostic {
  status: number;
  retryAfterMs?: number;
  requestId?: string;
  observedAt: number;
}

const REQUEST_ID_HEADERS = ["x-request-id", "x-goog-request-id", "x-cloud-trace-context"];

function parseRetryAfterMs(headers: Record<string, string>, now: number): number | undefined {
  const ms = headers["retry-after-ms"];
  if (ms !== undefined) {
    const value = Number.parseFloat(ms);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  const raw = headers["retry-after"];
  if (raw === undefined) return undefined;
  const seconds = Number.parseFloat(raw);
  if (!Number.isNaN(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return undefined;
}

function findRequestId(headers: Record<string, string>): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    if (headers[name]) return headers[name];
  }
  for (const [key, value] of Object.entries(headers)) {
    if (/request-?id$/i.test(key)) return value;
  }
  return undefined;
}

/** Диагностика ответов 429 и 5xx: задержка повтора и идентификатор запроса. */
export function extractDiagnostics(status: number, headers: Record<string, string>, now = Date.now()): NimDiagnostic | undefined {
  if (status !== 429 && (status < 500 || status > 599)) return undefined;
  return {
    status,
    retryAfterMs: parseRetryAfterMs(headers, now),
    requestId: findRequestId(headers),
    observedAt: now,
  };
}

export function formatDiagnostic(d: NimDiagnostic): string {
  const retry = d.retryAfterMs !== undefined ? t("diagRetryIn", { seconds: Math.max(1, Math.round(d.retryAfterMs / 1000)) }) : "";
  const request = d.requestId ? t("diagRequestId", { id: d.requestId }) : "";
  if (d.status === 429) return t("diagRateLimit", { retry, request });
  return t("diagServerError", { status: d.status, retry, request });
}

/** CONNECT-класс ошибок прокси: делегирует единому классификатору ядра. */
export function isProxyConnectError(err: unknown): boolean {
  return isConnectClassError(err);
}

/**
 * Транспортная ошибка выхода — повод сменить выход, а не отдавать ошибку пи:
 *  - connect-класс (`UND_ERR_CONNECT_TIMEOUT`, `ECONNRESET`, `EHOSTUNREACH`, …) —
 *    туннель не открылся;
 *  - headers/body timeout (`PI_GOOGLE_AI_PLUS_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`,
 *    живой текст `fetch failed: Headers timeout after 60000 ms (…)`) — туннель
 *    открылся, а ответа нет; кольцо ставит обход «модель × выход» (TTL),
 *    значит следующий pick возьмёт соседа.
 */
export function isExitTransportError(err: unknown): boolean {
  return isConnectClassError(err) || isRequestTimeoutError(err);
}

/** Понятная ошибка при недоступном прокси (креденшелы маскируются). */
export function describeProxyFailure(proxyUrl: string, cause: unknown): string {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const rawDetail = code ?? (cause instanceof Error ? cause.message : String(cause));
  const detail = redactProxyCredentials(rawDetail);
  return t("proxyUnreachable", { url: maskProxy(proxyUrl), detail });
}

/**
 * Понятная ошибка при недоступном эндпоинте пула: именует display identity
 * (`host:port`), никогда credentialed URL.
 */
export function describeEndpointFailure(display: string, cause: unknown): string {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const rawDetail = code ?? (cause instanceof Error ? cause.message : String(cause));
  const detail = redactProxyCredentials(rawDetail);
  return t("proxyEndpointUnreachable", { url: maskProxy(display), detail });
}

export interface DispatchTarget {
  dispatch(opts: unknown, handler: unknown): boolean;
}

/* ------------------------------------------------------------------ */
/* Ротация ключей Google                                                */
/* ------------------------------------------------------------------ */

export const DEFAULT_ROTATION_COOLDOWN_MS = 30_000;
export const MAX_ROTATION_COOLDOWN_MS = 300_000;
export const MIN_ROTATION_COOLDOWN_MS = 2_000;

/**
 * Ключ из заголовка `x-goog-api-key` — так его ставит `@google/genai` пи.
 * `Authorization: Bearer …` читается как резервная форма.
 */
export function extractApiKey(headers: unknown): string | undefined {
  const record = headersToRecord(headers);
  const direct = record["x-goog-api-key"]?.trim();
  if (direct) return direct;
  const auth = record.authorization;
  if (!auth) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  const key = match?.[1]?.trim();
  return key ? key : undefined;
}

/**
 * Ставит ключ в `x-goog-api-key` (форма `@google/genai`), сохраняя форму
 * заголовков (плоский массив ундичи или объект) и снимая `authorization`.
 */
export function withApiKey(headers: unknown, key: string): unknown {
  const HEADER = "x-goog-api-key";
  const isKeyHeader = (name: string): boolean => {
    const lower = name.toLowerCase();
    return lower === HEADER || lower === "authorization";
  };
  if (Array.isArray(headers)) {
    const out: unknown[] = [];
    let replaced = false;
    for (let i = 0; i + 1 < headers.length; i += 2) {
      const name = headers[i];
      if (typeof name === "string" && isKeyHeader(name)) {
        if (!replaced) {
          out.push(HEADER, key);
          replaced = true;
        }
      } else {
        out.push(name, headers[i + 1]);
      }
    }
    if (!replaced) out.push(HEADER, key);
    return out;
  }
  if (headers && typeof headers === "object") {
    const out: Record<string, unknown> = {};
    let replaced = false;
    for (const [name, entry] of Object.entries(headers as Record<string, unknown>)) {
      if (isKeyHeader(name)) {
        if (!replaced) {
          out[HEADER] = key;
          replaced = true;
        }
      } else {
        out[name] = entry;
      }
    }
    if (!replaced) out[HEADER] = key;
    return out;
  }
  return { [HEADER]: key };
}

/** Подсказка паузы из JSON-тела Google: `details[].retryDelay: "7s"`. */
export function retryDelayFromBody(bodyText: string): number | undefined {
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(bodyText);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, DEFAULT_ROTATION_COOLDOWN_MS * 10);
}

export function resolveCooldownMs(
  headers: Record<string, string>,
  config: { defaultCooldownMs?: number; maxCooldownMs?: number; minCooldownMs?: number } = {},
  now: number = Date.now(),
): number {
  const retryAfterMs = extractDiagnostics(429, headers, now)?.retryAfterMs;
  const floor = config.minCooldownMs ?? MIN_ROTATION_COOLDOWN_MS;
  const base = retryAfterMs ?? config.defaultCooldownMs ?? DEFAULT_ROTATION_COOLDOWN_MS;
  const cap = config.maxCooldownMs ?? MAX_ROTATION_COOLDOWN_MS;
  return Math.max(floor, Math.min(base, cap));
}

export class RotationController {
  target: {
    pause?: () => void;
    resume?: () => void;
    abort?: (reason?: unknown) => void;
    paused?: boolean;
    rawHeaders?: unknown;
  } | null = null;
  forwardedStart = false;
  private _aborted = false;
  private _reason: unknown = null;
  private abortListeners = new Set<() => void>();

  pause(): void {
    this.target?.pause?.();
  }
  resume(): void {
    this.target?.resume?.();
  }
  get paused(): boolean {
    return this.target?.paused ?? false;
  }
  get aborted(): boolean {
    return this._aborted;
  }
  get reason(): unknown {
    return this._reason;
  }
  get rawHeaders(): unknown {
    return this.target?.rawHeaders ?? null;
  }
  abort(reason?: unknown): void {
    if (this._aborted) return;
    this._aborted = true;
    this._reason = reason;
    for (const listener of [...this.abortListeners]) listener();
    this.abortListeners.clear();
    this.target?.abort?.(reason);
  }
  onAbortEvent(listener: () => void): () => void {
    if (this._aborted) {
      listener();
      return () => {};
    }
    this.abortListeners.add(listener);
    return () => this.abortListeners.delete(listener);
  }
}

export function interruptibleDelay(ms: number, controller: RotationController): Promise<boolean> {
  if (controller.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = controller.onAbortEvent(() => {
      if (timer !== undefined) clearTimeout(timer);
      resolve(true);
    });
    timer = setTimeout(() => {
      off();
      resolve(false);
    }, ms);
  });
}

export interface BufferedRotationResponse {
  status: number;
  headers: Record<string, string>;
  statusMessage: unknown;
  chunks: Uint8Array[];
  trailers: unknown;
}

type RotationAttemptOutcome =
  | { type: "buffered"; response: BufferedRotationResponse }
  | { type: "delivered" }
  | { type: "error"; error: unknown };

/**
 * Статусы, которые ротация принимает решение: буферизирует ответ и ждёт
 * вердикта классификатора. 503 добавлен 2026-12-06: `UNAVAILABLE` «high
 * demand» — перегрузка модели, а не ключа, поэтому вердикт — повтор тем же
 * ключом (см. `OVERLOAD_*`). Остальные 5xx транспорт уже повторил до ротации.
 */
const ROTATABLE_STATUSES = new Set([429, 401, 403, 400, 402, 503]);

export function callHandlerMethod(real: Record<string, unknown> | null, name: string, ...args: unknown[]): unknown {
  const fn = real?.[name];
  if (typeof fn !== "function") return undefined;
  return (fn as (...a: unknown[]) => unknown).apply(real, args);
}

function forwardLifecycle(target: DispatchTarget): Pick<SelectiveDispatcherHandle, "close" | "destroy"> {
  return {
    close(): Promise<void> {
      return Promise.resolve((target as { close?: () => Promise<void> }).close?.());
    },
    destroy(): Promise<void> {
      return Promise.resolve((target as { destroy?: () => Promise<void> }).destroy?.());
    },
  };
}

function makeRotationAttemptHandler(
  real: Record<string, unknown> | null,
  controller: RotationController,
  settle: (outcome: RotationAttemptOutcome) => void,
): Record<string, unknown> {
  let mode: "pending" | "buffering" | "streaming" = "pending";
  let buffered: BufferedRotationResponse | undefined;
  let settled = false;
  const finish = (outcome: RotationAttemptOutcome): void => {
    if (settled) return;
    settled = true;
    settle(outcome);
  };
  const call = (name: string, ...args: unknown[]): unknown => callHandlerMethod(real, name, ...args);
  return {
    onRequestStart(conn: unknown, context: unknown) {
      controller.target = conn as never;
      if (!controller.forwardedStart && typeof real?.onRequestStart === "function") {
        controller.forwardedStart = true;
        call("onRequestStart", controller, context);
      }
    },
    onResponseStarted() {
      if (mode === "streaming") call("onResponseStarted");
    },
    onResponseStart(conn: unknown, status: number, headers: unknown, statusMessage: unknown) {
      controller.target = conn as never;
      if (ROTATABLE_STATUSES.has(status)) {
        mode = "buffering";
        buffered = { status, headers: headersToRecord(headers), statusMessage, chunks: [], trailers: undefined };
        return;
      }
      mode = "streaming";
      finish({ type: "delivered" });
      call("onResponseStart", controller, status, headers, statusMessage);
    },
    onResponseData(_conn: unknown, chunk: unknown) {
      if (mode === "streaming") return call("onResponseData", controller, chunk);
      if (mode === "buffering" && buffered) {
        buffered.chunks.push(chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk)));
      }
      return undefined;
    },
    onResponseEnd(trailers: unknown) {
      if (mode === "streaming") return call("onResponseEnd", controller, trailers);
      if (mode === "buffering" && buffered) {
        buffered.trailers = trailers;
        finish({ type: "buffered", response: buffered });
      }
      return undefined;
    },
    onResponseError(conn: unknown, err: unknown) {
      if (conn) controller.target = conn as never;
      if (mode === "streaming") {
        call("onResponseError", controller, err);
        return;
      }
      finish({ type: "error", error: err });
    },
    onRequestUpgrade(conn: unknown, status: number, headers: unknown, socket: unknown) {
      controller.target = conn as never;
      mode = "streaming";
      finish({ type: "delivered" });
      return call("onRequestUpgrade", controller, status, headers, socket);
    },
  };
}

function dispatchRotationAttempt(
  target: DispatchTarget,
  opts: Record<string, unknown>,
  controller: RotationController,
  real: Record<string, unknown> | null,
): Promise<RotationAttemptOutcome> {
  return new Promise((resolve) => {
    const handler = makeRotationAttemptHandler(real, controller, resolve);
    try {
      target.dispatch(opts, handler);
    } catch (err) {
      resolve({ type: "error", error: err });
    }
  });
}

function deliverBufferedResponse(real: Record<string, unknown> | null, controller: RotationController, response: BufferedRotationResponse): void {
  if (!real) return;
  try {
    callHandlerMethod(real, "onResponseStarted");
    callHandlerMethod(real, "onResponseStart", controller, response.status, response.headers, response.statusMessage);
    for (const chunk of response.chunks) callHandlerMethod(real, "onResponseData", controller, chunk);
    callHandlerMethod(real, "onResponseEnd", controller, response.trailers ?? {});
  } catch {
    // отдача не должна ронять цикл ротации
  }
}

function deliverHandlerError(real: Record<string, unknown> | null, controller: RotationController, err: unknown): void {
  if (!real) return;
  try {
    callHandlerMethod(real, "onResponseError", controller, err);
  } catch {
    // отдача не должна ронять цикл ротации
  }
}

export interface RotationLayerOptions {
  rotator: KeyRotator;
  getPoolKeys(): string[];
  enabled(): boolean;
  now?: () => number;
  defaultCooldownMs?: number;
  maxCooldownMs?: number;
  onSwitch?: (info: { from: string; to: string; status: number }) => void;
  onDeadKey?: (key: string, status: number) => void;
  onBillingKey?: (key: string, status: number) => void;
  onExhausted?: (info: { attempts: number; status: number }) => void;
  maxAttempts?: number;
  onCooldownWait?: (ms: number) => void;
  onNoRotate?: (info: { status: number; reason: string }) => void;
  /** 503 «high demand»: пауза перед повтором тем же ключом. */
  onOverloadRetry?: (info: { status: number; delayMs: number; attempt: number; total: number }) => void;
  /** Задержки/потолок повторов перегрузки (тесты ужимают до миллисекунд). */
  overloadRetryBaseMs?: number;
  overloadRetryMaxMs?: number;
  maxOverloadRetries?: number;
  log?: (stage: string, label: string, payload: unknown) => void;
}

/**
 * Модель из пути запроса: у Generative Language API модель живёт в URL
 * (`/v1beta/models/<id>:generateContent`).
 */
export function extractModelFromPath(path: unknown): string | undefined {
  if (typeof path !== "string") return undefined;
  const match = /\/models\/([^/?#]+)/.exec(path);
  if (!match) return undefined;
  const raw = match[1];
  const colon = raw.indexOf(":");
  return colon > 0 ? raw.slice(0, colon) : raw;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export type RotationVerdict =
  | { kind: "rotate"; reason: "quota" | "key-invalid" | "permission" | "billing" }
  /** 503 «high demand»: ключ и квота не при чём — повтор тем же ключом после паузы. */
  | { kind: "retry"; reason: "overloaded" }
  | { kind: "stop"; reason: "entitlement" | "geo" | "other" };

/**
 * 503 `UNAVAILABLE` «This model is currently experiencing high demand»:
 * перегрузка на стороне модели, а не ключа. Ключ жив, квота не тронута,
 * поэтому ключ не кулдаунится и не ротируется (см. `key-check.ts`: тот же
 * диалект там — `busy`). Транспорт уже повторяет 5xx пять раз с экспонентой
 * 2→4→8→16→30 с (≈60 с); этот слой — последний рубеж после исчерпания того
 * бюджета, ещё 5/10/20/30/30 с (≈95 с). Живой замер 2026-12-06 (сессия
 * 01a243cc): пик «high demand» держится дольше 30 с, поэтому три повтора
 * (35 с) не покрывали его и 503 долетал до пи как ошибка хода.
 */
export const OVERLOAD_RETRY_BASE_MS = 5_000;
export const OVERLOAD_RETRY_MAX_MS = 30_000;
export const MAX_OVERLOAD_RETRIES = 5;

const OVERLOAD_RE = /high demand|temporarily|unavailable|overload/;

export function classifyRotationResponse(status: number, bodyText: string): RotationVerdict {
  const low = bodyText.toLowerCase();
  if (/location is not supported|not available in your country/.test(low)) return { kind: "stop", reason: "geo" };
  if (status === 503 && OVERLOAD_RE.test(low)) return { kind: "retry", reason: "overloaded" };
  if (/prepayment credits are depleted|insufficient credits|billing account is disabled/.test(low)) {
    return { kind: "rotate", reason: "billing" };
  }
  if (status === 402) return { kind: "rotate", reason: "billing" };
  if (status === 429) {
    if (/limit:\s*0\b/.test(low)) return { kind: "stop", reason: "entitlement" };
    return { kind: "rotate", reason: "quota" };
  }
  if (status === 400) {
    if (/api key not valid|api_key_invalid|invalid api key/.test(low)) return { kind: "rotate", reason: "key-invalid" };
    return { kind: "stop", reason: "other" };
  }
  if (status === 401) return { kind: "rotate", reason: "key-invalid" };
  if (status === 403) {
    if (/permission_denied|permission denied|api key expired|api_key_expired/.test(low)) {
      return { kind: "rotate", reason: "permission" };
    }
    return { kind: "stop", reason: "other" };
  }
  return { kind: "stop", reason: "other" };
}

async function runRotationLoop(
  target: DispatchTarget,
  opts: Record<string, unknown>,
  real: Record<string, unknown> | null,
  request: RotationRequest,
  options: RotationLayerOptions,
): Promise<void> {
  const now = (): number => (options.now ?? Date.now)();
  const controller = new RotationController();

  const signal = opts.signal as { aborted?: unknown; addEventListener?: unknown; reason?: unknown; removeEventListener?: unknown } | undefined;
  let removeSignalListener: (() => void) | undefined;
  const hasSignal = !!signal && typeof signal.addEventListener === "function" && typeof signal.aborted === "boolean";
  if (hasSignal) {
    if (signal.aborted) controller.abort(signal.reason);
    else {
      const onAbort = () => controller.abort(signal.reason);
      (signal.addEventListener as (t: string, l: () => void, o?: unknown) => void)("abort", onAbort, { once: true });
      removeSignalListener = () => (signal.removeEventListener as (t: string, l: () => void) => void)("abort", onAbort);
    }
  }

  try {
    const body = await bufferRequestBody(opts.body);
    if (controller.aborted) return;

    let lastKey: string | undefined;
    let lastResponse: BufferedRotationResponse | undefined;
    let attempts = 0;
    /** Повтор после 503 «high demand»: тот же ключ, минуя `pick` и его лимиты. */
    let forcedKey: string | undefined;
    let overloadRetries = 0;

    for (;;) {
      if (controller.aborted) return;
      let pick: RotationPick;
      if (forcedKey !== undefined) {
        pick = { kind: "key", key: forcedKey };
        forcedKey = undefined;
      } else {
        pick = request.pick(now());
      }
      if (pick.kind === "exhausted") {
        if (lastResponse) {
          options.onExhausted?.({ attempts, status: lastResponse.status });
          options.log?.("rotation-exhausted", `ротация исчерпана (${attempts} попыток) — отдаю ${lastResponse.status}`, {});
          deliverBufferedResponse(real, controller, lastResponse);
        } else {
          target.dispatch({ ...opts, body }, real);
        }
        return;
      }
      if (pick.kind === "wait") {
        options.onCooldownWait?.(pick.ms);
        options.log?.("rotation-wait", `все ключи в кулдауне, жду ${pick.ms} мс`, {});
        const aborted = await interruptibleDelay(pick.ms, controller);
        if (aborted || controller.aborted) return;
        continue;
      }

      const key = pick.key;
      attempts += 1;
      if (lastKey !== undefined && lastKey !== key) {
        options.onSwitch?.({ from: lastKey, to: key, status: lastResponse?.status ?? 429 });
      }
      options.log?.("rotation-attempt", `попытка ${attempts}, ключ ${maskKey(key)}`, { ключ: maskKey(key) });
      const attemptOpts: Record<string, unknown> = {
        ...opts,
        headers: withApiKey(opts.headers, key),
        body,
      };
      options.rotator.noteInFlight(key);
      const outcome = await dispatchRotationAttempt(target, attemptOpts, controller, real);
      options.rotator.releaseInFlight(key);
      if (controller.aborted) return;
      if (outcome.type === "delivered") {
        options.rotator.markDelivered(key, request.model);
        options.log?.("rotation-delivered", `ответ ушёл в пи, ключ ${maskKey(key)}`, {});
        return;
      }
      if (outcome.type === "error") {
        deliverHandlerError(real, controller, outcome.error);
        return;
      }
      lastResponse = outcome.response;
      lastKey = key;
      const bodyText = new TextDecoder().decode(concatBytes(outcome.response.chunks));
      const verdict = classifyRotationResponse(outcome.response.status, bodyText);
      if (verdict.kind === "retry") {
        const base = options.overloadRetryBaseMs ?? OVERLOAD_RETRY_BASE_MS;
        const cap = options.overloadRetryMaxMs ?? OVERLOAD_RETRY_MAX_MS;
        const limit = options.maxOverloadRetries ?? MAX_OVERLOAD_RETRIES;
        overloadRetries += 1;
        const delayMs = Math.min(cap, base * 2 ** (overloadRetries - 1));
        if (overloadRetries > limit) {
          options.rotator.markDelivered(key, request.model);
          options.onNoRotate?.({ status: outcome.response.status, reason: verdict.reason });
          options.log?.(
            "rotation-overload-exhausted",
            `503 «high demand»: ${overloadRetries - 1} повтора не помогли — отдаю ${outcome.response.status}`,
            {},
          );
          deliverBufferedResponse(real, controller, outcome.response);
          return;
        }
        options.onOverloadRetry?.({ status: outcome.response.status, delayMs, attempt: overloadRetries, total: limit });
        options.log?.(
          "rotation-overload",
          `503 «high demand»: пауза ${delayMs} мс, повторяю ключ ${maskKey(key)} (ключ и квота не при чём)`,
          {},
        );
        const aborted = await interruptibleDelay(delayMs, controller);
        if (aborted || controller.aborted) return;
        forcedKey = key;
        continue;
      }
      if (verdict.kind === "stop") {
        // Ответ всё равно дошёл до пи (ошибка, но доставка): ключ живой и
        // остаётся липким, чтобы не терять prompt-кэш проекта. Кулдауна здесь
        // нет — его не ставит ни одна stop-ветка.
        options.rotator.markDelivered(key, request.model);
        options.onNoRotate?.({ status: outcome.response.status, reason: verdict.reason });
        options.log?.("rotation-stop", `${verdict.reason}: отдаю ${outcome.response.status} без смены ключа`, {});
        deliverBufferedResponse(real, controller, outcome.response);
        return;
      }
      if (verdict.reason === "billing") {
        options.rotator.markBillingExhausted(key, now());
        options.onBillingKey?.(key, outcome.response.status);
        options.log?.(
          "rotation-billing",
          `у ключа ${maskKey(key)} исчерпаны кредиты — карантин ${Math.round(BILLING_COOLDOWN_MS / 60_000)} мин`,
          {},
        );
        continue;
      }
      if (verdict.reason === "key-invalid" || verdict.reason === "permission") {
        options.rotator.markDead(key);
        options.onDeadKey?.(key, outcome.response.status);
        options.log?.("rotation-dead", `ключ ${maskKey(key)} мёртв (${outcome.response.status})`, {});
        continue;
      }
      const hintMs = retryDelayFromBody(bodyText);
      const cooldownMs = Math.max(
        resolveCooldownMs(outcome.response.headers, options, now()),
        hintMs !== undefined ? Math.max(MIN_ROTATION_COOLDOWN_MS, hintMs) : 0,
      );
      options.rotator.markRateLimited(key, cooldownMs, now(), request.model);
      options.log?.("rotation-cooldown", `ключ ${maskKey(key)} в кулдауне ${cooldownMs} мс`, {});
    }
  } finally {
    removeSignalListener?.();
  }
}

export function withKeyRotation(target: DispatchTarget, options: RotationLayerOptions): SelectiveDispatcherHandle {
  return {
    dispatch(opts: unknown, handler: unknown): boolean {
      let passthrough = false;
      let request: RotationRequest | undefined;
      try {
        if (!options.enabled()) {
          passthrough = true;
        } else {
          const requestKey = extractApiKey((opts as { headers?: unknown } | null)?.headers);
          options.rotator.setPool(options.getPoolKeys());
          const model = extractModelFromPath((opts as { path?: unknown } | null)?.path);
          request = options.rotator.beginRequest(requestKey, (options.now ?? Date.now)(), model, options.maxAttempts);
          if (!request.isUseful()) passthrough = true;
        }
      } catch {
        passthrough = true;
      }
      if (passthrough || !request) return target.dispatch(opts, handler);
      const real = (handler && typeof handler === "object" ? handler : null) as Record<string, unknown> | null;
      void runRotationLoop(target, (opts ?? {}) as Record<string, unknown>, real, request, options).catch((err) => {
        deliverHandlerError(real, new RotationController(), err);
      });
      return true;
    },
    ...forwardLifecycle(target),
  };
}

/* ------------------------------------------------------------------ */
/* Прозрачный транспортный повтор 429/5xx (через pi-egress-core)       */
/* ------------------------------------------------------------------ */

export type TransportRetryConfig = CoreTransportRetryConfig;

export function resolveRetryDelayMs(
  headers: Record<string, string>,
  attempt: number,
  config: RetryDelayConfig,
  now: number = Date.now(),
): number {
  return coreResolveRetryDelayMs(headers, attempt, config, now);
}

export function makeNvidiaRetryFunction(
  config: TransportRetryConfig,
): (err: unknown, context: RetryDecisionContext, callback: (err?: unknown) => void) => void {
  return coreMakeRetryFunction(config);
}

export function buildRetryAgentOptions(config: TransportRetryConfig): Record<string, unknown> {
  return coreBuildRetryAgentOptions(config);
}

export function withTransparentRetry(
  target: DispatchTarget,
  config: TransportRetryConfig,
  deps: RetryTargetDeps,
): SelectiveDispatcherHandle {
  return coreWithTransparentRetry(target as DispatcherLike, config, deps);
}

/* ------------------------------------------------------------------ */
/* Гео-страж: Google блокирует вызовы по географии выхода                 */
/* ------------------------------------------------------------------ */

export const GUARD_SNIFF_MAX_BYTES = 65_536;

const GEO_BLOCK_RE = /location is not supported|not available in your country|unsupported.?region/i;

export function isGuardCandidate(status: number, contentType: string | undefined): boolean {
  if (status < 400) return false;
  return !/text\/event-stream/i.test(contentType ?? "");
}

export function isGeoBlockedBody(body: string): boolean {
  return GEO_BLOCK_RE.test(body);
}

function responseContentType(headers: unknown): string | undefined {
  return headersToRecord(headers)["content-type"];
}

function concatChunksText(chunks: Uint8Array[]): string {
  const decoder = new TextDecoder();
  let out = "";
  for (const chunk of chunks) out += decoder.decode(chunk, { stream: true });
  return out + decoder.decode();
}

export interface GeoGuardConfig {
  href: string;
  onBlocked: (info: { href: string; display: string; detail: string }) => void;
  log?: (stage: string, label: string, payload: unknown) => void;
}

interface GuardBuffer {
  status: number;
  headers: unknown;
  statusMessage: unknown;
  chunks: Uint8Array[];
  grew: boolean;
}

function makeGeoGuardHandler(
  real: Record<string, unknown> | null,
  controller: RotationController,
  config: GeoGuardConfig,
): Record<string, unknown> {
  let mode: "pending" | "sniffing" | "streaming" = "pending";
  let buffered: GuardBuffer | undefined;
  let startedSeen = false;
  const call = (name: string, ...args: unknown[]): unknown => callHandlerMethod(real, name, ...args);

  const commit = (): void => {
    if (!buffered) return;
    const snapshot = buffered;
    buffered = undefined;
    mode = "streaming";
    if (startedSeen) call("onResponseStarted");
    startedSeen = false;
    call("onResponseStart", controller, snapshot.status, snapshot.headers, snapshot.statusMessage);
    for (const chunk of snapshot.chunks) call("onResponseData", controller, chunk);
  };

  const inspect = (final: boolean): void => {
    if (!buffered) return;
    const body = concatChunksText(buffered.chunks);
    if (isGeoBlockedBody(body)) {
      config.onBlocked({
        href: config.href,
        display: maskProxy(config.href),
        detail: body.slice(0, 200).replace(/\s+/g, " "),
      });
      config.log?.("geo-blocked", `выход ${maskProxy(config.href)} заблокирован по гео`, {});
      commit();
      return;
    }
    if (final || body.length >= GUARD_SNIFF_MAX_BYTES) commit();
  };

  return {
    onRequestStart(conn: unknown, context: unknown) {
      controller.target = conn as never;
      if (!controller.forwardedStart && typeof real?.onRequestStart === "function") {
        controller.forwardedStart = true;
        call("onRequestStart", controller, context);
      }
    },
    onResponseStarted() {
      startedSeen = true;
      if (mode === "streaming") {
        startedSeen = false;
        call("onResponseStarted");
      }
    },
    onResponseStart(conn: unknown, status: number, headers: unknown, statusMessage: unknown) {
      controller.target = conn as never;
      if (!isGuardCandidate(status, responseContentType(headers))) {
        mode = "streaming";
        if (startedSeen) {
          startedSeen = false;
          call("onResponseStarted");
        }
        call("onResponseStart", controller, status, headers, statusMessage);
        return;
      }
      mode = "sniffing";
      buffered = { status, headers, statusMessage, chunks: [], grew: false };
    },
    onResponseData(_conn: unknown, chunk: unknown) {
      if (mode === "streaming") return call("onResponseData", controller, chunk);
      if (mode === "sniffing" && buffered) {
        const bytes = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk));
        buffered.chunks.push(bytes);
        buffered.grew = true;
        inspect(false);
      }
      return undefined;
    },
    onResponseEnd(trailers: unknown) {
      if (mode === "streaming") return call("onResponseEnd", controller, trailers);
      if (mode === "sniffing" && buffered) {
        inspect(true);
        if (!buffered) call("onResponseEnd", controller, trailers);
      }
      return undefined;
    },
    onResponseError(conn: unknown, err: unknown) {
      if (conn) controller.target = conn as never;
      buffered = undefined;
      call("onResponseError", controller, err);
    },
    onRequestUpgrade(conn: unknown, status: number, headers: unknown, socket: unknown) {
      mode = "streaming";
      return call("onRequestUpgrade", controller, status, headers, socket);
    },
  };
}

export function withGeoGuard(target: DispatchTarget, config: GeoGuardConfig): SelectiveDispatcherHandle {
  return {
    dispatch(opts: unknown, handler: unknown): boolean {
      const real = (handler && typeof handler === "object" ? handler : null) as Record<string, unknown> | null;
      const controller = new RotationController();
      try {
        return target.dispatch((opts ?? {}) as Record<string, unknown>, makeGeoGuardHandler(real, controller, config));
      } catch (err) {
        deliverHandlerError(real, controller, err);
        return true;
      }
    },
    ...forwardLifecycle(target),
  };
}

/* ------------------------------------------------------------------ */
/* 503 внутри 200-стрима («in-band» перегрузка)                          */
/* ------------------------------------------------------------------ */

/**
 * Google умеет отдавать `503 UNAVAILABLE` НЕ статусом, а чанком внутри
 * успешного SSE-ответа: `200` → `data: {"error":{…},"code":503,…}`. SDK
 * `@google/genai` бросает такое как `ApiError` (`got status: UNAVAILABLE. …`),
 * минуя все HTTP-слои: `RetryAgent` видит `200` и ничего не повторяет,
 * ротация тоже не срабатывает — статус уже доставлен. Живой замер
 * 2026-12-09 (сессия 01a243cc): `rotation-delivered` в 04:51:44, ошибка в пи
 * в 04:51:52 — ровно этот случай.
 *
 * Этот слой буферизует НАЧАЛО стрима, пока не станет ясно, что это:
 *  - чанк с `error` до первого контента → попытка считается неуспешной и
 *    повторяется (соединение обрывается, пауза — как у транспортного повтора);
 *  - первый чанк с `candidates` / `usageMetadata` / `promptFeedback` → это
 *    настоящий ответ: буфер сразу отдаётся пи, дальше — прозрачный проход;
 *  - ошибка после начала контента → повторить нельзя (ответ уже частично
 *    отдан); событие пишется в журнал, решение — за пи.
 *
 * Классификация ретраебельности — порт тикета 29 `pi-nvidia-plus` (там та же
 * болезнь: `200` + SSE `{"error":{…"temporarily overloaded"}}`). Два разных
 * диалекта в двух плагинах — цена копипасты: когда то же самое понадобится
 * третий раз, слой стоит вынести в `@rarogcmex/pi-egress-core`.
 */
export const IN_BAND_PEEK_MAX_BYTES = 65_536;
const IN_BAND_WATCH_MAX_BYTES = IN_BAND_PEEK_MAX_BYTES * 8;

export type SseChunkVerdict = "content" | "error" | "unknown";

/**
 * Есть ли в кандидате реальный вывод. Живой замер 2026-12-09 показал, зачем
 * это нужно: Google присылает первым чанком пустую заготовку
 * (`"parts":[{"text":""}]`), а через мгновение — `503` посреди стрима
 * (68 случаев за 5 часов, у 22 из них буфер к моменту ошибки был 383 байта).
 * Раньше мы считали такие чанки началом ответа и теряли шанс на повтор.
 */
function hasSubstantivePart(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== "object") return false;
  const record = candidate as Record<string, unknown>;
  if (record.finishReason !== undefined) return true;
  const content = record.content;
  if (!content || typeof content !== "object") return false;
  const parts = (content as { parts?: unknown }).parts;
  if (!Array.isArray(parts)) return false;
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (typeof p.text === "string" && p.text.trim().length > 0) return true;
    for (const key of ["functionCall", "functionResponse", "executableCode", "codeExecutionResult", "inlineData", "fileData"]) {
      if (p[key] !== undefined) return true;
    }
  }
  return false;
}

/** Кандидаты с настоящим выводом (пустые заготовки — не в счёт). */
function hasSubstantiveCandidates(candidates: unknown): boolean {
  if (!Array.isArray(candidates)) return false;
  return candidates.some((candidate) => hasSubstantivePart(candidate));
}

/** Вердикт по одной строке SSE: это контент, ошибка сервера или служебная строка. */
export function classifySseLine(line: string): SseChunkVerdict {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith(":") || trimmed.startsWith("event:") || trimmed.startsWith("id:")) {
    return "unknown";
  }
  const payload = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
  if (payload === "[DONE]") return "content";
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return "unknown";
  }
  if (!parsed || typeof parsed !== "object") return "unknown";
  const record = parsed as Record<string, unknown>;
  const error = record.error;
  if (error && typeof error === "object") return "error";
  if (record.usageMetadata !== undefined || record.promptFeedback !== undefined) return "content";
  // `candidates` без вывода (например `"parts":[{"text":""}]`) — ещё не ответ:
  // ждём дальше, чтобы успеть заметить перегрузку и повторить.
  if (hasSubstantiveCandidates(record.candidates)) return "content";
  return "unknown";
}

/** Потоковый сниффер SSE: кормится чанками, говорит, что видит. */export function createSseSniffer(maxBytes: number = IN_BAND_PEEK_MAX_BYTES): { feed(chunk: Uint8Array): SseChunkVerdict; bytes(): number } {
  const decoder = new TextDecoder();
  let rest = "";
  let seen = 0;
  return {
    feed(chunk: Uint8Array): SseChunkVerdict {
      seen += chunk.length;
      rest += decoder.decode(chunk, { stream: true });
      for (;;) {
        const newline = rest.indexOf("\n");
        if (newline < 0) break;
        const line = rest.slice(0, newline);
        rest = rest.slice(newline + 1);
        const verdict = classifySseLine(line);
        if (verdict !== "unknown") return verdict;
      }
      return seen >= maxBytes ? "content" : "unknown";
    },
    bytes: () => seen,
  };
}

/**
 * Текст ошибки из уже накопленного начала потока — чтобы отличить перегрузку
 * от детерминированного отказа (фильтр, невалидный запрос, контекст).
 * Правило взято у тикета 29 `pi-nvidia-plus`: повторять имеет смысл только то,
 * что пройдёт само.
 */
export function inBandErrorMessage(chunks: Uint8Array[]): string | undefined {
  const text = new TextDecoder().decode(concatBytes(chunks));
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const error = (parsed as Record<string, unknown>).error;
    if (!error || typeof error !== "object") continue;
    const record = error as Record<string, unknown>;
    for (const key of ["message", "detail", "title", "status"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) return value;
    }
    return JSON.stringify(record);
  }
  return undefined;
}

const IN_BAND_NON_RETRYABLE_RE =
  /content.?filter|invalid|unauthoriz|forbidden|permission|denied|authenticat|api.?key|insufficient.?quota|out of budget|quota exceeded|billing|context.?(length|window)|exceeds.{0,20}context|too long|bad request|malformed|unsupported|not.?(found|supported)|deprecated|moderation/i;
const IN_BAND_RETRYABLE_RE =
  /overload|temporaril|rate.?limit|too many requests|retry|try again|later|unavailable|capacity|resource.?exhausted|server.?error|internal.?error|bad.?gateway|gateway.?time|timed?.?out|timeout|upstream|\b429\b|\b50[0234]\b|\b524\b|high demand/i;

/** Повторять ли in-band ошибку: non-retryable → сразу пи, неизвестное → повтор. */
export function inBandErrorRetryable(message: string | undefined): boolean {
  if (message === undefined) return true;
  if (IN_BAND_NON_RETRYABLE_RE.test(message)) return false;
  if (IN_BAND_RETRYABLE_RE.test(message)) return true;
  return true;
}

export interface InBandOverloadConfig {
  /** Сколько раз повторить до отдачи ошибки пи. */
  maxRetries: number;
  baseMs: number;
  maxMs: number;
  onRetry?: (info: { attempt: number; total: number; delayMs: number }) => void;
  onExhausted?: (info: { attempts: number }) => void;
  onMidStream?: (info: { bytes: number }) => void;
  log?: (stage: string, label: string, payload: unknown) => void;
}

type InBandOutcome =
  | { kind: "delivered" }
  /** Ошибка до контента: `deliver` отдаёт буфер пи, если бюджет кончился. */
  | { kind: "inband"; deliver: () => void }
  | { kind: "error"; error: unknown };

function isEventStream(headers: unknown): boolean {
  return /text\/event-stream/i.test(headersToRecord(headers)["content-type"] ?? "");
}

function dispatchInBandAttempt(
  target: DispatchTarget,
  opts: Record<string, unknown>,
  real: Record<string, unknown> | null,
  config: InBandOverloadConfig,
): Promise<InBandOutcome> {
  return new Promise((resolve) => {
    const controller = new RotationController();
    let mode: "pending" | "peek" | "streaming" | "paused" = "pending";
    let settled = false;
    let startedSeen = false;
    let buffered: { status: number; headers: unknown; statusMessage: unknown; chunks: Uint8Array[] } | undefined;
    let sniffer = createSseSniffer();
    let watchBytes = 0;
    let watchChunks: Uint8Array[] = [];
    let watchTailBytes = 0;
    const call = (name: string, ...args: unknown[]): unknown => callHandlerMethod(real, name, ...args);

    const releaseStart = (): void => {
      if (!startedSeen) return;
      startedSeen = false;
      call("onResponseStarted");
    };

    /** Отдать пи то, что уже накопили, и дальше не вмешиваться. */
    const flush = (): void => {
      if (!buffered) return;
      const snapshot = buffered;
      buffered = undefined;
      mode = "streaming";
      releaseStart();
      call("onResponseStart", controller, snapshot.status, snapshot.headers, snapshot.statusMessage);
      for (const chunk of snapshot.chunks) call("onResponseData", controller, chunk);
    };

    const finish = (outcome: InBandOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    target.dispatch(opts, {
      onRequestStart(conn: unknown, context: unknown) {
        controller.target = conn as never;
        if (!controller.forwardedStart) {
          controller.forwardedStart = true;
          call("onRequestStart", controller, context);
        }
      },
      onResponseStarted() {
        startedSeen = true;
        if (mode === "streaming") {
          startedSeen = false;
          call("onResponseStarted");
        }
      },
      onResponseStart(conn: unknown, status: number, headers: unknown, statusMessage: unknown) {
        controller.target = conn as never;
        if (status !== 200 || !isEventStream(headers)) {
          mode = "streaming";
          releaseStart();
          call("onResponseStart", controller, status, headers, statusMessage);
          finish({ kind: "delivered" });
          return;
        }
        mode = "peek";
        buffered = { status, headers, statusMessage, chunks: [] };
      },
      onResponseData(_conn: unknown, chunk: unknown) {
        const bytes = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk));
        if (mode === "streaming") {
          call("onResponseData", controller, bytes);
          // Ошибка после начала контента: повторить нельзя (часть ответа уже у
          // пи), но событие обязано остаться в журнале.
          if (watchBytes < IN_BAND_WATCH_MAX_BYTES) {
            watchBytes += bytes.length;
            if (watchTailBytes < 4_096) {
              watchChunks.push(bytes);
              watchTailBytes += bytes.length;
            }
            if (sniffer.feed(bytes) === "error") {
              const detail = inBandErrorMessage(watchChunks) ?? "";
              config.onMidStream?.({ bytes: watchBytes });
              config.log?.("inband-overload-midstream", "503 пришёл после начала ответа — повтора нет, ошибка уходит в пи", {
                bytes: watchBytes,
                error: detail.slice(0, 160),
              });
              watchChunks = [];
              watchTailBytes = 0;
            }
          }
          return undefined;
        }
        if (mode === "peek" && buffered) {
          buffered.chunks.push(bytes);
          const verdict = sniffer.feed(bytes);
          if (verdict === "error") {
            const deliver = (): void => {
              mode = "paused";
              flush();
              call("onResponseEnd", controller, {});
            };
            // Детерминированный отказ (фильтр, невалидный запрос) повтором не
            // лечится — отдаём пи сразу, бюджет не жжём.
            if (!inBandErrorRetryable(inBandErrorMessage(buffered.chunks))) {
              const detail = inBandErrorMessage(buffered.chunks) ?? "";
              config.log?.("inband-nonretryable", `ошибка в стриме без повтора: ${detail.slice(0, 160)}`, {});
              mode = "paused";
              flush();
              call("onResponseEnd", controller, {});
              finish({ kind: "delivered" });
              controller.abort();
              return undefined;
            }
            // До решения о повторе события этого потока пи не отдаём; abort
            // закроет соединение, его onResponseError/end — уже не наши.
            mode = "paused";
            finish({ kind: "inband", deliver });
            controller.abort();
          } else if (verdict === "content") {
            flush();
            // После старта контента следим только за журналом.
            sniffer = createSseSniffer();
          }
        }
        return undefined;
      },
      onResponseEnd(trailers: unknown) {
        if (mode === "streaming") return call("onResponseEnd", controller, trailers);
        if (mode === "peek" && buffered) {
          // Стрим кончился, а контента не было: отдаём пи как есть (пустой или
          // служебный), повторять нечего.
          flush();
          call("onResponseEnd", controller, trailers);
          finish({ kind: "delivered" });
        }
        return undefined;
      },
      onResponseError(conn: unknown, err: unknown) {
        if (conn) controller.target = conn as never;
        if (mode === "paused") return undefined;
        if (mode === "peek") {
          buffered = undefined;
          finish({ kind: "error", error: err });
          return;
        }
        call("onResponseError", controller, err);
        return undefined;
      },
      onRequestUpgrade(conn: unknown, status: number, headers: unknown, socket: unknown) {
        controller.target = conn as never;
        mode = "streaming";
        finish({ kind: "delivered" });
        return call("onRequestUpgrade", controller, status, headers, socket);
      },
    });
  });
}

async function runInBandLoop(
  target: DispatchTarget,
  opts: Record<string, unknown>,
  real: Record<string, unknown> | null,
  config: InBandOverloadConfig,
): Promise<void> {
  const signal = opts.signal as { aborted?: boolean } | undefined;
  const gone = (): boolean => signal?.aborted === true;
  let attempt = 0;
  for (;;) {
    if (gone()) return;
    const outcome = await dispatchInBandAttempt(target, opts, real, config);
    if (outcome.kind === "error") {
      deliverHandlerError(real, new RotationController(), outcome.error);
      return;
    }
    if (outcome.kind !== "inband") return;
    attempt += 1;
    if (attempt > config.maxRetries) {
      config.onExhausted?.({ attempts: attempt - 1 });
      config.log?.(
        "inband-overload-exhausted",
        `503 в стриме: ${attempt - 1} повторов не помогли — отдаю поток как есть`,
        { attempts: attempt - 1 },
      );
      outcome.deliver();
      return;
    }
    const delayMs = Math.min(config.maxMs, config.baseMs * 2 ** (attempt - 1));
    config.onRetry?.({ attempt, total: config.maxRetries, delayMs });
    config.log?.(
      "inband-overload",
      `503 внутри 200-стрима: пауза ${delayMs} мс, повтор ${attempt}/${config.maxRetries}`,
      { attempt, total: config.maxRetries, delayMs },
    );
    const controller = new RotationController();
    const stop = await interruptibleDelay(delayMs, controller);
    if (stop || gone()) return;
  }
}

export function withInBandOverloadRetry(target: DispatchTarget, config: InBandOverloadConfig): SelectiveDispatcherHandle {
  return {
    dispatch(opts: unknown, handler: unknown): boolean {
      const real = (handler && typeof handler === "object" ? handler : null) as Record<string, unknown> | null;
      const record = (opts ?? {}) as Record<string, unknown>;
      const signal = record.signal as { aborted: boolean; reason?: unknown } | undefined;
      // Тело должно пережить повтор: у fetch это одноразовый стрим.
      // (Когда слой стоит под ротацией, тело уже буферизовано — no-op.)
      void bufferRequestBody(record.body, signal)
        .then((body) => runInBandLoop(target, { ...record, body }, real, config))
        .catch((err) => {
          deliverHandlerError(real, new RotationController(), err);
        });
      return true;
    },
    ...forwardLifecycle(target),
  };
}

/* ------------------------------------------------------------------ */
/* Failover по выходам кольца при connect-ошибках                        */
/* ------------------------------------------------------------------ */

/**
 * Выходы кольца умирают двумя способами (живой замер 2026-12-05…09):
 *  - на уровне TCP: `fetch failed: Connect Timeout Error (attempted address:
 *    103.133.69.139:1080, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)`,
 *    реже `ECONNRESET` / `EHOSTUNREACH`;
 *  - без ответа после открытого туннеля: `fetch failed: Headers timeout after
 *    60000 ms (PI_GOOGLE_AI_PLUS_HEADERS_TIMEOUT)` — 60 с тишины, ход падает.
 * Кольцо само карантинит виновный выход (connect) или ставит обход
 * «модель × выход» (timeout), но сам запрос не повторяет: ошибка уходит в пи,
 * и пользователь видит упавший ход ровно тогда, когда рядом живые выходы.
 *
 * Слой стоит НАД кольцом (один dispatch = один выход), поэтому повтор — это
 * новый dispatch: кольцо выберет другого соседа, потому что виновный уже в
 * карантине. Повтор только до первого ответа: если стрим уже начался,
 * повторять нельзя (часть вывода у пи). Не-connect ошибки не трогаем —
 * это работа ротации и пи.
 */
export interface ConnectFailoverConfig {
  /** Всего попыток включая первую (1..N). */
  maxAttempts: number;
  baseMs: number;
  maxMs: number;
  /**
   * Потолок времени на всё (мс). Timeout-ошибки стоят десятков секунд каждая,
   * поэтому три попытки вслепую — это три минуты: после бюджета сдаёмся сразу.
   */
  budgetMs?: number;
  isConnectError?: (err: unknown) => boolean;
  /** Есть ли куда переключаться (пул > 1). Без альтернатив повтор бессмыслен. */
  hasAlternatives?: () => boolean;
  onRetry?: (info: { attempt: number; total: number; delayMs: number; detail: string }) => void;
  onExhausted?: (info: { attempts: number; detail: string }) => void;
  log?: (stage: string, label: string, payload: unknown) => void;
}

type ConnectOutcome = { kind: "delivered" } | { kind: "error"; error: unknown };

function dispatchConnectAttempt(
  target: DispatchTarget,
  opts: Record<string, unknown>,
  real: Record<string, unknown> | null,
): Promise<ConnectOutcome> {
  return new Promise((resolve) => {
    const controller = new RotationController();
    let settled = false;
    const call = (name: string, ...args: unknown[]): unknown => callHandlerMethod(real, name, ...args);
    const finish = (outcome: ConnectOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    try {
      target.dispatch(opts, {
        onRequestStart(conn: unknown, context: unknown) {
          controller.target = conn as never;
          if (!controller.forwardedStart) {
            controller.forwardedStart = true;
            call("onRequestStart", controller, context);
          }
        },
        onResponseStarted() {
          call("onResponseStarted");
        },
        onResponseStart(conn: unknown, status: number, headers: unknown, statusMessage: unknown) {
          controller.target = conn as never;
          call("onResponseStart", controller, status, headers, statusMessage);
          // Ответ пошёл — дальше падение уже нельзя лечить повтором.
          finish({ kind: "delivered" });
        },
        onResponseData(_conn: unknown, chunk: unknown) {
          return call("onResponseData", controller, chunk);
        },
        onResponseEnd(trailers: unknown) {
          return call("onResponseEnd", controller, trailers);
        },
        onResponseError(conn: unknown, err: unknown) {
          if (conn) controller.target = conn as never;
          // Ответ уже пошёл — ошибка принадлежит пи, а не повороту failover.
          if (settled) {
            call("onResponseError", controller, err);
            return;
          }
          finish({ kind: "error", error: err });
        },
        onRequestUpgrade(conn: unknown, status: number, headers: unknown, socket: unknown) {
          controller.target = conn as never;
          finish({ kind: "delivered" });
          return call("onRequestUpgrade", controller, status, headers, socket);
        },
      });
    } catch (err) {
      finish({ kind: "error", error: err });
    }
  });
}

/** Код/строка причины — в журнал без креденшелов выхода. */
function connectErrorDetail(err: unknown): string {
  const record = err as { code?: unknown; message?: unknown; cause?: unknown } | null;
  if (record && typeof record.code === "string") return record.code;
  const cause = record?.cause as { code?: unknown; message?: unknown } | undefined;
  if (cause && typeof cause.code === "string") return cause.code;
  const message = record && typeof record.message === "string" ? record.message : String(err);
  return redactProxyCredentials(message).slice(0, 160);
}
/**
 * Аборт — не повод менять выход: это пи отменил запрос (Esc), а не выход умер.
 * Живой журнал 2026-12-09 показывает `UND_ERR_ABORTED` в connect-failover —
 * такие строки значили, что мы тратили попытки на уже отменённый запрос.
 */
export function isAbortLikeError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current; depth++) {
    const record = current as { name?: unknown; code?: unknown; cause?: unknown };
    if (record.name === "AbortError" || record.code === "ABORT_ERR" || record.code === "UND_ERR_ABORTED") return true;
    current = record.cause;
  }
  return false;
}

export function withConnectFailover(target: DispatchTarget, config: ConnectFailoverConfig): SelectiveDispatcherHandle {
  const isConnect = config.isConnectError ?? ((err: unknown): boolean => isExitTransportError(err));
  return {
    dispatch(opts: unknown, handler: unknown): boolean {
      const real = (handler && typeof handler === "object" ? handler : null) as Record<string, unknown> | null;
      const record = (opts ?? {}) as Record<string, unknown>;
      const signal = record.signal as { aborted: boolean; reason?: unknown } | undefined;
      void bufferRequestBody(record.body, signal)
        .then(async (body): Promise<void> => {
          const total = Math.max(1, config.maxAttempts);
          const startedAt = Date.now();
          for (let attempt = 1; ; attempt++) {
            if (signal?.aborted) return;
            const outcome = await dispatchConnectAttempt(target, { ...record, body }, real);
            if (outcome.kind === "delivered") return;
            const detail = connectErrorDetail(outcome.error);
            const cancelled = signal?.aborted === true || isAbortLikeError(outcome.error);
            const noAlternatives = config.hasAlternatives?.() === false;
            const outOfBudget =
              config.budgetMs !== undefined && attempt < total && Date.now() - startedAt >= config.budgetMs;
            if (cancelled || !isConnect(outcome.error) || attempt >= total || noAlternatives || outOfBudget) {
              if (!cancelled && isConnect(outcome.error)) {
                if (noAlternatives) {
                  config.log?.(
                    "connect-failover-single",
                    `единственный выход недоступен (${detail}) — повторять некуда`,
                    { detail },
                  );
                } else if (outOfBudget && attempt < total) {
                  config.log?.(
                    "connect-failover-budget",
                    `выход недоступен (${detail}): бюджет ${config.budgetMs} мс исчерпан — отдаю ошибку пи`,
                    { attempts: attempt, detail, budgetMs: config.budgetMs },
                  );
                } else {
                  config.onExhausted?.({ attempts: attempt, detail });
                  config.log?.(
                    "connect-failover-exhausted",
                    `выход недоступен (${detail}): ${attempt} попыток не помогли — ошибка уходит в пи`,
                    { attempts: attempt, detail },
                  );
                }
              }
              deliverHandlerError(real, new RotationController(), outcome.error);
              return;
            }
            const delayMs = Math.min(config.maxMs, config.baseMs * 2 ** (attempt - 1));
            config.onRetry?.({ attempt, total: total - 1, delayMs, detail });
            config.log?.(
              "connect-failover",
              `выход недоступен (${detail}): пауза ${delayMs} мс, повтор ${attempt}/${total - 1} на другом выходе`,
              { attempt, total: total - 1, delayMs, detail },
            );
            const stop = await interruptibleDelay(delayMs, new RotationController());
            if (stop || signal?.aborted) return;
          }
        })
        .catch((err) => {
          deliverHandlerError(real, new RotationController(), err);
        });
      return true;
    },
    ...forwardLifecycle(target),
  };
}

/* ------------------------------------------------------------------ */
/* Таймауты живого пути запроса (через pi-egress-core)                 */
/* ------------------------------------------------------------------ */

export type RequestTimeoutConfig = RequestTimeoutsConfig;

export function withRequestTimeouts(target: DispatchTarget, config: RequestTimeoutConfig): SelectiveDispatcherHandle {
  return coreWithRequestTimeouts(target as DispatcherLike, {
    codePrefix: "PI_GOOGLE_AI_PLUS",
    extractModelId: ({ path }) => extractModelFromPath(path),
    ...config,
  });
}

/* ------------------------------------------------------------------ */
/* Кольцо прокси: pin-инвариант (через pi-egress-core)                  */
/* ------------------------------------------------------------------ */

export type ProxyRingOptions = Omit<CoreProxyRingOptions, "rotator"> & {
  rotator: ProxyRotator;
};

export type ProxyRingDispatcher = ProxyRingHandle;

export function withProxyRing(base: DispatchTarget, options: ProxyRingOptions): ProxyRingDispatcher & { __ringAgentFor(href: string): DispatchTarget } {
  const ring = coreWithProxyRing(base as DispatcherLike, {
    origin: GOOGLE_ORIGIN,
    extractModelId: ({ path }) => extractModelFromPath(path),
    emptyPoolMessage: t("proxyPoolEmptyNoDirect"),
    ...options,
  });
  return Object.assign(ring, {
    __ringAgentFor(href: string): DispatchTarget {
      return ring.getEndpointAgent(href);
    },
  });
}

/* ------------------------------------------------------------------ */
/* Выборочный диспетчер + интеграция с DispatcherHub                  */
/* ------------------------------------------------------------------ */

export interface SelectiveDispatcherOptions {
  google: DispatchTarget;
  fallback: DispatchTarget;
  proxyUrl?: string;
  onObserved?: (status: number, headers: Record<string, string>) => void;
  onDiagnostic?: (diagnostic: NimDiagnostic) => void;
  onProxyError?: (message: string, cause: unknown) => void;
}

export const OUR_DISPATCHER_MARK = "__piGoogleAiPlusSelectiveDispatcher";
const HUB_DISPATCHER_MARK = Symbol.for("pi.egress.hub.dispatcher.v1");
const wrappedHandlers = new WeakSet<object>();

function wrapHandler(
  handler: unknown,
  proxyUrl: string | undefined,
  onObserved?: (status: number, headers: Record<string, string>) => void,
  onDiagnostic?: (diagnostic: NimDiagnostic) => void,
  onProxyError?: (message: string, cause: unknown) => void,
): unknown {
  if (!handler || typeof handler !== "object" || wrappedHandlers.has(handler as object)) return handler;
  const h = handler as Record<string, unknown>;

  const observe = (statusCode: number, headers: unknown): void => {
    try {
      const record = headersToRecord(headers);
      onObserved?.(statusCode, record);
      const diagnostic = extractDiagnostics(statusCode, record);
      if (diagnostic) onDiagnostic?.(diagnostic);
    } catch {
      // наблюдение не должно ломать запрос
    }
  };

  const rewriteError = (err: unknown): unknown => {
    if (!proxyUrl) return err;
    if (!isProxyConnectError(err)) return err;
    const message = describeProxyFailure(proxyUrl, err);
    const wrapped = new Error(message);
    wrapped.cause = err;
    (wrapped as NodeJS.ErrnoException).code = (err as NodeJS.ErrnoException).code;
    try {
      onProxyError?.(message, err);
    } catch {
      // наблюдение не должно ломать запрос
    }
    return wrapped;
  };

  if (typeof h.onResponseStart === "function") {
    const original = h.onResponseStart as (...args: unknown[]) => unknown;
    h.onResponseStart = function (controller: unknown, statusCode: number, headers: unknown, statusMessage: unknown) {
      observe(statusCode, headers);
      return original.call(this, controller, statusCode, headers, statusMessage);
    };
  }
  if (typeof h.onResponseError === "function") {
    const original = h.onResponseError as (...args: unknown[]) => unknown;
    h.onResponseError = function (controller: unknown, err: unknown) {
      return original.call(this, controller, rewriteError(err));
    };
  }
  if (typeof h.onResponse === "function") {
    const original = h.onResponse as (...args: unknown[]) => unknown;
    h.onResponse = function (statusCode: number, headers: unknown) {
      observe(statusCode, headers);
      return original.call(this, statusCode, headers);
    };
  }
  if (typeof h.onError === "function") {
    const original = h.onError as (...args: unknown[]) => unknown;
    h.onError = function (err: unknown) {
      return original.call(this, rewriteError(err));
    };
  }

  wrappedHandlers.add(h as object);
  return h;
}

export function isOurDispatcher(dispatcher: unknown): boolean {
  if (!dispatcher || typeof dispatcher !== "object") return false;
  const record = dispatcher as Record<string | symbol, unknown>;
  return record[OUR_DISPATCHER_MARK] === true || record[HUB_DISPATCHER_MARK] === true;
}

export function markDispatcher(dispatcher: object): void {
  Object.defineProperty(dispatcher, OUR_DISPATCHER_MARK, { value: true, enumerable: false });
}

export interface SelectiveDispatcherHandle extends DispatchTarget {
  close(): Promise<void>;
  destroy(): Promise<void>;
}

export function createSelectiveDispatcher(options: SelectiveDispatcherOptions): SelectiveDispatcherHandle & Record<string, unknown> {
  const { google, fallback, proxyUrl, onObserved, onDiagnostic } = options;

  return {
    [OUR_DISPATCHER_MARK]: true,
    dispatch(opts: unknown, handler: unknown): boolean {
      let origin: unknown;
      try {
        origin = (opts as { origin?: unknown } | null)?.origin;
      } catch {
        origin = undefined;
      }
      if (isGoogleOrigin(origin)) {
        return google.dispatch(opts, wrapHandler(handler, proxyUrl, onObserved, onDiagnostic, options.onProxyError));
      }
      return fallback.dispatch(opts, handler);
    },
    close(): Promise<void> {
      return Promise.all([
        (google as { close?: () => Promise<void> }).close?.(),
        (fallback as { close?: () => Promise<void> }).close?.(),
      ]).then(() => undefined);
    },
    destroy(): Promise<void> {
      return Promise.all([
        (google as { destroy?: () => Promise<void> }).destroy?.(),
        (fallback as { destroy?: () => Promise<void> }).destroy?.(),
      ]).then(() => undefined);
    },
  };
}

function wrapObservedGoogleTarget(
  target: DispatchTarget,
  proxyUrl: string | undefined,
  onObserved?: (status: number, headers: Record<string, string>) => void,
  onDiagnostic?: (diagnostic: NimDiagnostic) => void,
  onProxyError?: (message: string, cause: unknown) => void,
): DispatcherLike {
  if (!onObserved && !onDiagnostic && !onProxyError && !proxyUrl) {
    return target as DispatcherLike;
  }
  return {
    dispatch(opts: Record<string, unknown>, handler: unknown): boolean {
      return target.dispatch(opts, wrapHandler(handler, proxyUrl, onObserved, onDiagnostic, onProxyError));
    },
    close(): Promise<void> {
      return Promise.resolve((target as { close?: () => Promise<void> }).close?.());
    },
    destroy(): Promise<void> {
      return Promise.resolve((target as { destroy?: () => Promise<void> }).destroy?.());
    },
  };
}

export interface DispatcherDeps {
  getGlobalDispatcher(): unknown;
  setGlobalDispatcher(dispatcher: unknown): void;
  createProxyAgent(url: URL): DispatchTarget;
  adapt?: (duck: SelectiveDispatcherHandle) => unknown;
  createRetryAgent?: (agent: DispatchTarget, retryOptions: Record<string, unknown>) => DispatchTarget;
  /** Класс `undici.Dispatcher` для регистрации `DispatcherHub`. */
  Dispatcher?: UndiciModuleLike["Dispatcher"];
}

export type ProxyPoolInstallConfig = Omit<ProxyRingOptions, "createBareAgent" | "stackInnerLayers" | "closeAgent">;

export interface InstallOptions {
  proxyUrl?: URL;
  proxyPool?: ProxyPoolInstallConfig;
  /** Явный `direct`-маршрут (например `egress.json` -> `routes.google: "direct"`). */
  direct?: boolean;
  requestTimeouts?: RequestTimeoutConfig;
  onObserved?: (status: number, headers: Record<string, string>) => void;
  onDiagnostic?: (diagnostic: NimDiagnostic) => void;
  onProxyError?: (message: string, cause: unknown) => void;
  retry?: TransportRetryConfig;
  /**
   * 503 внутри 200-стрима: повтор до начала контента. Ставится даже когда
   * `GOOGLE_TRANSPORT_RETRY=0` — HTTP-слой этот диалект не видит.
   */
  inBandOverload?: InBandOverloadConfig;
  /**
   * Повтор на другом выходе при connect-ошибке (кольцо): применяется только
   * когда есть пул — менять выход имеет смысл только там.
   */
  connectFailover?: ConnectFailoverConfig;
  geoGuard?: (href: string) => Omit<GeoGuardConfig, "href">;
  rotation?: RotationLayerOptions;
  /** Общий `DispatcherHub` v1: регистрация `https://generativelanguage.googleapis.com` на приоритете 100. */
  hub?: DispatcherHub;
  hubRouteId?: string;
  hubPriority?: number;
  hubMeta?: Record<string, unknown>;
}

export interface InstallResult {
  installed: boolean;
  already: boolean;
  dispatcher?: unknown;
  googleDirect?: DispatchTarget;
}

export type HubRegistrationMode = "ring" | "legacy" | "direct";

let lastGoogleDirect: DispatchTarget | undefined;
let lastRing: ProxyRingHandle | undefined;
let lastRingRotator: ProxyRotator | undefined;
let lastRegisteredHub: DispatcherHub | undefined;
let lastRegisteredRouteId: string | undefined;
let lastRegisteredMode: HubRegistrationMode | undefined;
let lastRegisteredLegacyUrl: string | undefined;
let lastRegisteredRotation: boolean | undefined;
/** Ставился ли слой «503 внутри 200-стрима» — часть ключа идемпотентности. */
let lastRegisteredInBand: boolean | undefined;
/** Ставился ли failover по выходам — часть ключа идемпотентности. */
let lastRegisteredConnectFailover: boolean | undefined;
let lastRegisteredMetaSource: string | undefined;

export function getGoogleDirectDispatcher(): DispatchTarget | undefined {
  if (lastRing && lastRingRotator) {
    const pin = lastRingRotator.effectivePin();
    if (pin) return lastRing.getEndpointAgent(pin);
  }
  return lastGoogleDirect;
}

export function getProxyEndpointAgent(href: string): DispatchTarget | undefined {
  return lastRing?.getEndpointAgent(href);
}

export function ensureDispatcherInstalled(deps: DispatcherDeps, options: InstallOptions): InstallResult {
  const current = deps.getGlobalDispatcher();
  const hasPool = !!options.proxyPool;
  const hasHub = !!options.hub;

  const stackInner = (bare: DispatchTarget, href: string): DispatchTarget => {
    const timed = options.requestTimeouts ? withRequestTimeouts(bare, options.requestTimeouts) : bare;
    const guarded = options.geoGuard
      ? withGeoGuard(timed, { ...options.geoGuard(href), href })
      : timed;
    const retried =
      options.retry && deps.createRetryAgent
        ? withTransparentRetry(guarded, options.retry, { createRetryAgent: deps.createRetryAgent })
        : guarded;
    const sniffed = options.inBandOverload ? withInBandOverloadRetry(retried, options.inBandOverload) : retried;
    return options.rotation ? withKeyRotation(sniffed, options.rotation) : sniffed;
  };

  if (hasHub) {
    const hub = options.hub!;
    if (!hasPool && !options.proxyUrl && !options.rotation && !options.direct && !options.inBandOverload) {
      return { installed: false, already: false };
    }
    const routeId = options.hubRouteId ?? "pi-google-ai-plus";
    const mode: HubRegistrationMode = hasPool ? "ring" : options.proxyUrl ? "legacy" : "direct";
    const legacyUrl = mode === "legacy" ? options.proxyUrl!.toString() : undefined;
    const hasRotation = Boolean(options.rotation);
    const hasInBand = Boolean(options.inBandOverload);
    const hasConnectFailover = Boolean(options.connectFailover && options.proxyPool);
    const metaSource = typeof options.hubMeta?.source === "string" ? options.hubMeta.source : undefined;
    const routeRegistered = hub.listRoutes().some((r) => r.id === routeId);
    const isHubGlobal =
      Boolean(current && typeof current === "object" && (current as Record<symbol, unknown>)[HUB_DISPATCHER_MARK] === true);
    if (
      lastRegisteredHub === hub &&
      isHubGlobal &&
      routeRegistered &&
      lastRegisteredRouteId === routeId &&
      lastRegisteredMode === mode &&
      lastRegisteredLegacyUrl === legacyUrl &&
      lastRegisteredRotation === hasRotation &&
      lastRegisteredInBand === hasInBand &&
      lastRegisteredConnectFailover === hasConnectFailover &&
      lastRegisteredMetaSource === metaSource
    ) {
      return { installed: false, already: true, dispatcher: current, googleDirect: lastGoogleDirect };
    }

    const prevRing = lastRing;
    const prevGoogleDirect = lastGoogleDirect;

    const fallbackDelegate: DispatchTarget = {
      dispatch(opts: unknown, handler: unknown): boolean {
        const fb = hub.getFallback();
        if (!fb) return false;
        return fb.dispatch(opts as Record<string, unknown>, handler);
      },
    };

    let rawGoogleTarget: DispatchTarget;
    let legacyBase: DispatchTarget | undefined;
    const maskedLegacyUrl = !hasPool && options.proxyUrl ? maskProxy(options.proxyUrl) : undefined;
    if (hasPool) {
      const pool = options.proxyPool as ProxyPoolInstallConfig;
      const ring = withProxyRing(fallbackDelegate, {
        ...pool,
        createBareAgent: (href) => deps.createProxyAgent(new URL(href)) as DispatcherLike,
        stackInnerLayers: (bare: DispatchTarget, href: string) => stackInner(bare, href) as DispatcherLike,
      });
      lastRing = ring;
      lastRingRotator = pool.rotator;
      lastGoogleDirect = undefined;
      rawGoogleTarget = options.connectFailover
        ? withConnectFailover(ring, options.connectFailover)
        : ring;
    } else if (options.proxyUrl) {
      legacyBase = deps.createProxyAgent(options.proxyUrl);
      rawGoogleTarget = stackInner(legacyBase, maskedLegacyUrl!);
      lastRing = undefined;
      lastRingRotator = undefined;
      lastGoogleDirect = legacyBase;
    } else {
      rawGoogleTarget =
        options.rotation || options.requestTimeouts || options.geoGuard
          ? stackInner(fallbackDelegate, "direct")
          : fallbackDelegate;
      lastRing = undefined;
      lastRingRotator = undefined;
      lastGoogleDirect = undefined;
    }

    const observedTarget = wrapObservedGoogleTarget(
      rawGoogleTarget,
      maskedLegacyUrl,
      options.onObserved,
      options.onDiagnostic,
      options.onProxyError,
    );

    hub.register({
      id: routeId,
      origin: GOOGLE_ORIGIN,
      priority: options.hubPriority ?? HUB_PRIORITIES.SPECIALIZED_PROVIDER,
      target: observedTarget,
      meta: options.hubMeta,
    });
    hub.ensureInstalled({
      getGlobalDispatcher: deps.getGlobalDispatcher as () => DispatcherLike,
      setGlobalDispatcher: deps.setGlobalDispatcher as (d: DispatcherLike) => void,
      Dispatcher: deps.Dispatcher,
    });
    lastRegisteredHub = hub;
    lastRegisteredRouteId = routeId;
    lastRegisteredMode = mode;
    lastRegisteredLegacyUrl = legacyUrl;
    lastRegisteredRotation = hasRotation;
    lastRegisteredInBand = hasInBand;
    lastRegisteredConnectFailover = hasConnectFailover;
    lastRegisteredMetaSource = metaSource;

    if (prevRing && prevRing !== lastRing) {
      void Promise.resolve(prevRing.close()).catch(() => {});
    }
    if (prevGoogleDirect && prevGoogleDirect !== lastGoogleDirect) {
      const closeFn = (prevGoogleDirect as { close?: () => unknown }).close;
      if (typeof closeFn === "function") {
        void Promise.resolve(closeFn.call(prevGoogleDirect)).catch(() => {});
      }
    }
    return {
      installed: true,
      already: false,
      dispatcher: deps.getGlobalDispatcher(),
      googleDirect: legacyBase,
    };
  }

  if (isOurDispatcher(current)) {
    return { installed: false, already: true, dispatcher: current, googleDirect: lastGoogleDirect };
  }
  if (!hasPool && !options.proxyUrl && !options.rotation && !options.inBandOverload) return { installed: false, already: false };

  let googleTarget: DispatchTarget;
  let legacyBase: DispatchTarget | undefined;
  const maskedLegacyUrl = !hasPool && options.proxyUrl ? maskProxy(options.proxyUrl) : undefined;
  if (hasPool) {
    const pool = options.proxyPool as ProxyPoolInstallConfig;
    const ring = withProxyRing(current as DispatchTarget, {
      ...pool,
      createBareAgent: (href) => deps.createProxyAgent(new URL(href)) as DispatcherLike,
      stackInnerLayers: (bare: DispatchTarget, href: string) => stackInner(bare, href) as DispatcherLike,
    });
    lastRing = ring;
    lastRingRotator = pool.rotator;
    lastGoogleDirect = undefined;
    googleTarget = options.connectFailover ? withConnectFailover(ring, options.connectFailover) : ring;
  } else {
    legacyBase = options.proxyUrl ? deps.createProxyAgent(options.proxyUrl) : (current as DispatchTarget);
    googleTarget = stackInner(legacyBase, maskedLegacyUrl ?? "direct");
    lastRing = undefined;
    lastRingRotator = undefined;
    lastGoogleDirect = legacyBase;
  }

  const duck = createSelectiveDispatcher({
    google: googleTarget,
    fallback: current as DispatchTarget,
    proxyUrl: maskedLegacyUrl,
    onObserved: options.onObserved,
    onDiagnostic: options.onDiagnostic,
    onProxyError: options.onProxyError,
  });
  const dispatcher = deps.adapt ? deps.adapt(duck) : duck;
  deps.setGlobalDispatcher(dispatcher);
  return { installed: true, already: false, dispatcher, googleDirect: legacyBase };
}
