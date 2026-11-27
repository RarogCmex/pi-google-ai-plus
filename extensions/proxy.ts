/**
 * Выборочный диспетчер для провайдера `google`: запросы к
 * `https://generativelanguage.googleapis.com` идут через прокси (`GOOGLE_PROXY`),
 * весь остальной трафик делегируется прежнему глобальному диспетчеру пи.
 *
 * Модуль чистый: undici не импортируется — диспетчер-родитель, прокси-агент
 * и глобальный реестр инжектируются вызывающим кодом (входная точка берёт
 * экземпляр undici самого пи). Наблюдение за ответами в обёртке даёт
 * диагностику 429/5xx, которую не видно хуку `after_provider_response`
 * (он стреляет только после успешного ретрай-цикла).
 *
 * Референс: `research/04-proxy-mechanics.md` (вариант A).
 */
import { KeyRotator, maskKey, BILLING_COOLDOWN_MS, type RotationRequest } from "./keys.ts";
import { t } from "./i18n.ts";
import {
  PROXY_QUARANTINE_MS,
  isConnectClassError,
  isRequestTimeoutError,
  maskProxy,
  redactProxyCredentials,
  type ProxyPick,
  type ProxyRotator,
} from "./proxy-pool.ts";

export const GOOGLE_ORIGIN = "https://generativelanguage.googleapis.com";

export interface ParsedProxy {
  url?: URL;
  error?: string;
}

/**
 * Разбор `GOOGLE_PROXY` (легаси-одиночка). Без схемы подразумевается
 * `http://`; допустимые схемы — http/https (HTTP CONNECT) и socks5/socks5h/
 * socks (нативный Socks5ProxyAgent ундичи 8.9+, тикет 05); socks5h
 * нормализуется в socks5. Прочее — понятная ошибка разбора, называющая
 * переменную (тикет 18).
 */
export function parseProxyUrl(raw: string | undefined): ParsedProxy {
  const value = raw?.trim();
  if (!value) return {};
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
  // Значение может нести userinfo (пароль прокси) — в сообщении об ошибке
  // показываем только redacted-форму (story 39: креденшелы не покидают шов).
  const shown = redactProxyCredentials(value);
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { error: t("proxyParseError", { value: shown }) };
  }
  if (url.protocol === "socks5h:") url.protocol = "socks5:";
  const allowed = new Set(["http:", "https:", "socks5:", "socks:"]);
  if (!allowed.has(url.protocol)) {
    return { error: t("proxyLegacySchemeError", { scheme: url.protocol.replace(/:$/, ""), value: shown }) };
  }
  return { url };
}

/** Маршрутизация только `https://generativelanguage.googleapis.com`. */
export function isGoogleOrigin(origin: unknown): boolean {
  if (origin === undefined || origin === null) return false;
  try {
    return new URL(origin.toString()).origin === GOOGLE_ORIGIN;
  } catch {
    return false;
  }
}

/** Заголовки из плоского массива ундичи `[k1, v1, k2, v2]` или объекта (`parseHeaders`); ключи в нижний регистр, массивы значений склеиваются. */
export function headersToRecord(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (key: unknown, value: unknown): void => {
    if (typeof key !== "string") return;
    if (typeof value === "string") {
      out[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      const parts = value.filter((v): v is string => typeof v === "string");
      if (parts.length > 0) out[key.toLowerCase()] = parts.join(", ");
    }
  };
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) put(headers[i], headers[i + 1]);
  } else if (headers && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) put(key, value);
  }
  return out;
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

/**
 * CONNECT-класс ошибок прокси. Делегирует единому классификатору шва пула
 * (включая EHOSTUNREACH/ENETUNREACH свежего коннекта — симптом из A/B
 * тикета 30 — и разворачивание `cause`/AggregateError): кольцо и `proxy
 * check` обязаны карантинить один и тот же класс, иначе проба наказывает
 * выход, который живой dispatch счёл бы рабочим (и наоборот).
 */
export function isProxyConnectError(err: unknown): boolean {
  return isConnectClassError(err);
}

/** Понятная ошибка при недоступном прокси. */
export function describeProxyFailure(proxyUrl: string, cause: unknown): string {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const detail = code ?? (cause instanceof Error ? cause.message : String(cause));
  return t("proxyUnreachable", { url: proxyUrl, detail });
}

/**
 * Понятная ошибка при недоступном эндпоинте пула: именует display identity
 * (`host:port`), никогда credentialed URL — иначе ротация пароля утекла бы в
 * уведомление/лог (story 39). `detail` — код соединения.
 */
export function describeEndpointFailure(display: string, cause: unknown): string {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const detail = code ?? (cause instanceof Error ? cause.message : String(cause));
  return t("proxyEndpointUnreachable", { url: display, detail });
}

export interface DispatchTarget {
  dispatch(opts: unknown, handler: unknown): boolean;
}

/* ------------------------------------------------------------------ */
/* Ротация ключей NIM (тикет 15)                                        */
/* ------------------------------------------------------------------ */

/** Кулдаун ключа без `retry-after`, потолок и пол (рейт-лимиты NIM плавают). */
export const DEFAULT_ROTATION_COOLDOWN_MS = 30_000;
export const MAX_ROTATION_COOLDOWN_MS = 300_000;
export const MIN_ROTATION_COOLDOWN_MS = 2_000;

/**
 * Ключ из заголовка `x-goog-api-key` — так его ставит `@google/genai` пи.
 * `Authorization: Bearer …` читается как резервная форма: ротация обязана
 * узнавать текущий ключ пи в любой из двух форм.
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
 * заголовков (плоский массив ундичи или объект). Прежний `authorization`
 * снимается: два разных ключа в одном запросе Google отвергает.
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

/** Кулдаун ключа по заголовкам 429: `retry-after` есть — он (но не ниже пола), нет — дефолт; всегда под капом. */
/**
 * Подсказка паузы из ТЕЛА ответа Google: у 429 в JSON есть
 * `details[].retryDelay: "7s"` — точнее заголовка (заголовок Google часто не
 * шлёт вовсе). Возвращает миллисекунды или undefined.
 */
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

/**
 * Стабильный контроллер запроса (приём из штатного повторителя ундичи): один на
 * все попытки ротации, пробрасывает паузу/резюм/аборт контроллеру текущего
 * соединения. Точка приёма аборта пользователя: феррь зовёт `abort` именно сюда.
 */
export class RotationController {
  target: {
    pause?: () => void;
    resume?: () => void;
    abort?: (reason?: unknown) => void;
    paused?: boolean;
    rawHeaders?: unknown;
  } | null = null;
  /** `onRequestStart` проброшен вниз один раз на запрос. */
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
 * Статусы, ответ по которым буферизуется ради решения о смене ключа.
 * `402` — Google отвечает им на исчерпанный prepay-баланс проекта
 * («prepayment credits are depleted», живая проба 2026-11-27); без него
 * ответ уходил в пи как успешная доставка и ключ без кредитов оставался
 * липким — пи ретраил его до 18 раз подряд, а prompt-кэш терялся со сменой
 * проекта на следующей случайной попытке.
 */
const ROTATABLE_STATUSES = new Set([429, 401, 403, 400, 402]);

/**
 * Хендлер одной попытки: ротируемые статусы буферизует (ответ небольшой),
 * остальное стримит в настоящий хендлер без задержки. Новый протокол ундичи 8 —
   другой в диспетчерах ундичи и не принимается.
 */
/** Позвать метод настоящего хендлера (если есть); `this` — сам хендлер. */
export function callHandlerMethod(real: Record<string, unknown> | null, name: string, ...args: unknown[]): unknown {
  const fn = real?.[name];
  if (typeof fn !== "function") return undefined;
  return (fn as (...a: unknown[]) => unknown).apply(real, args);
}

/** Делегирование close/destroy внутренней цели. */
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
      // в буферизации не зовём: ответ может быть выброшен при смене ключа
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
  /** Сессионное состояние выбора ключей. */
  rotator: KeyRotator;
  /** Пул из файла/окружения (без ключа пи); зовётся на каждый запрос — горячая перезагрузка. */
  getPoolKeys(): string[];
  /** Аварийный выключатель (окружение + команда живой сессии). */
  enabled(): boolean;
  now?: () => number;
  defaultCooldownMs?: number;
  maxCooldownMs?: number;
  /** Ключ сменился (уведомление входной точки; маскировка — там). */
  onSwitch?: (info: { from: string; to: string; status: number }) => void;
  /** Ключ умер 401/403. */
  onDeadKey?: (key: string, status: number) => void;
  /** У ключа кончились кредиты (402): выведен в карантин на `BILLING_COOLDOWN_MS`. */
  onBillingKey?: (key: string, status: number) => void;
  /** Ротация исчерпана (два круга или потолок попыток) — отдаём пи настоящий 429. */
  onExhausted?: (info: { attempts: number; status: number }) => void;
  /** Потолок попыток ротации на запрос (по умолчанию 8, см. keys.ts). */
  maxAttempts?: number;
  /** Все ключи в кулдауне — ждём ближайший откат. */
  onCooldownWait?: (ms: number) => void;
  /** Ответ не лечится сменой ключа (нет квоты у модели, гео-блок, иное). */
  onNoRotate?: (info: { status: number; reason: string }) => void;
  /** Отладочный лог; вызывающий обязан маскировать ключи (см. вызовы ниже). */
  log?: (stage: string, label: string, payload: unknown) => void;
}

/**
 * Модель из пути запроса: у Generative Language API нет поля `model` в теле —
 * модель живёт в URL (`/v1beta/models/<id>:generateContent`). Кулдаун и обход
 * «модель × выход» скоупятся этим id; неизвестный путь даёт глобальный бакет.
 */
export function extractModelFromPath(path: unknown): string | undefined {
  if (typeof path !== "string") return undefined;
  const match = /\/models\/([^/?#]+)/.exec(path);
  if (!match) return undefined;
  const raw = match[1];
  const colon = raw.indexOf(":");
  return colon > 0 ? raw.slice(0, colon) : raw;
}

/** Склейка буферизованных чанков ответа (тело ошибки целиком). */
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
  | { kind: "stop"; reason: "entitlement" | "geo" | "other" };

/**
 * Диалект ошибок Google (живые пробы 2026-11-26):
 *  - `429` + `limit: 0` — у модели нет квоты на free tier у проекта
 *    (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`): смена ключа не
 *    помогает ни одному free-tier ключу, крутить пул бессмысленно;
 *  - `429` + `limit: N>0` — квота выбрана: другой ключ = другая квота;
 *  - `400 INVALID_ARGUMENT` + «API key not valid» — ключ мёртв (не 401!);
 *  - `400/403` + «User location is not supported» — гео-блок выхода: ключом
 *    не лечится, ответ отдаётся пи, карантин ставит гео-страж;
 *  - `402` «prepayment credits are depleted» — у проекта ключа кончились
 *    кредиты: смена ключа лечит (другой проект), но сам ключ бесполезен часами,
 *    а его `retryDelay` (2 с) относится к рейт-лимиту и здесь врёт — карантин;
 *  - `403 PERMISSION_DENIED` — ключ без доступа к API: смерть ключа.
 */
export function classifyRotationResponse(status: number, bodyText: string): RotationVerdict {
  const low = bodyText.toLowerCase();
  if (/location is not supported|not available in your country/.test(low)) return { kind: "stop", reason: "geo" };
  // Биллинг проверяется ДО 429-ветки: у Google это 402, но шлюзы и прокси
  // иногда переклеивают статус, а текст стабилен — он и решает.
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

  // Аборт запроса: сигнал в диспетчерских настройках (если транспорт его несёт) +
  // контроллер, который феррь зовёт при прерывании пользователем.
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

    for (;;) {
      if (controller.aborted) return;
      const pick = request.pick(now());
      if (pick.kind === "exhausted") {
        if (lastResponse) {
          options.onExhausted?.({ attempts, status: lastResponse.status });
          options.log?.("rotation-exhausted", `ротация исчерпана (${attempts} попыток) — отдаю ${lastResponse.status}`, {});
          deliverBufferedResponse(real, controller, lastResponse);
        } else {
          // Все ключи мертвы ещё до первой попытки: ведём себя как сегодня.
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
      options.rotator.noteInFlight(key); // тикет 25: занятость для выбора соседних запросов
      const outcome = await dispatchRotationAttempt(target, attemptOpts, controller, real);
      options.rotator.releaseInFlight(key);
      if (controller.aborted) return;
      if (outcome.type === "delivered") {
        // Тикет 25: доставка гасит кулдаун только своей модели — чужие модельные
        // бакеты ключа, поставленные параллельными сабагентами, не трогаем.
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
      const verdict = classifyRotationResponse(
        outcome.response.status,
        new TextDecoder().decode(concatBytes(outcome.response.chunks)),
      );
      if (verdict.kind === "stop") {
        // Смена ключа не лечит: отдаём настоящий ответ пи (иначе ротация
        // просто выжигала бы квоту остальных ключей).
        options.onNoRotate?.({ status: outcome.response.status, reason: verdict.reason });
        options.log?.("rotation-stop", `${verdict.reason}: отдаю ${outcome.response.status} без смены ключа`, {});
        deliverBufferedResponse(real, controller, outcome.response);
        return;
      }
      if (verdict.reason === "billing") {
        // Кредиты проекта кончились: ключ выводится из ротации на часы, а не
        // на `retryDelay` из тела (2 с) — иначе пи получает 402, ретраит и
        // тратит попытки на тот же оплаченный ноль.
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
      // Подсказка из тела (`retryDelay`) точнее заголовка и есть только у Google:
      // берём максимум из двух — ждать меньше названного смысла нет.
      const bodyText = new TextDecoder().decode(concatBytes(outcome.response.chunks));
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

/**
 * Цель-диспетчер с ротацией ключей: ставится НАД прозрачным повтором (на каждый
 * ключ сначала бюджет повторов тикета 14, потом смена ключа). Выключена/пул не
 * готов — запрос проходит в цель как есть (поведение как сегодня).
 */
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
        passthrough = true; // подготовка не должна ломать запрос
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
/* Прозрачный транспортный повтор 429/5xx (тикет 14)                     */
/* ------------------------------------------------------------------ */

/** Статусы, которые повторяем на транспортном уровне без изменения контекста. */
export const RETRYABLE_STATUSES: readonly number[] = [429, 500, 502, 503, 504];

export interface TransportRetryConfig {
  /** Повторы сверх первой попытки для 4xx-класса (429 — квота/рейт-лимит на ключ). */
  maxRetries: number;
  /**
   * Повторы сверх первой попытки для 5xx-класса (500/502/503/504). По умолчанию
   * = `maxRetries`. `503 «high demand»` — это перегрузка СЕРВЕРА: она держится
   * дольше, чем бакет ключа, а ретрай-after Google в этом случае не отдаёт.
   * Отдельный, более длинный бюджет 5xx выживает пик, не растягивая 429
   * (у которого исчерпанная квота `limit: 0` — постоянная, повторять дорого).
   */
  maxServerRetries?: number;
  /** Стартовая задержка экспоненциального отката, мс. */
  minDelayMs: number;
  /** Потолок задержки (в том числе для `retry-after`), мс. */
  maxDelayMs: number;
  /** Статусы для повтора (по умолчанию `RETRYABLE_STATUSES`). */
  statusCodes?: readonly number[];
  /** Вызывается при каждом запланированном повторе. */
  onRetryScheduled?: (info: { attempt: number; status: number; delayMs: number }) => void;
}

/**
 * Тело запроса в воспроизводимом виде. `fetch` передаёт одноразовый асинхронный
 * итератор; штатный повторитель ундичи не может его переиспользовать (помечает
 * «использованным» после первого прохода). Строки и байты воспроизводимы сами,
 * итераторы буферизуем в байты. Тела запросов NIM — небольшие JSON, буферизация
 * безвредна.
 */
export async function bufferRequestBody(body: unknown): Promise<unknown> {
  if (body === undefined || body === null) return body;
  if (typeof body === "string" || ArrayBuffer.isView(body)) return body;
  if (typeof (body as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== "function") return body;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
    chunks.push(bytes);
    total += bytes.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Задержка перед повтором: экспоненциальный откат `minDelayMs * 2^(attempt-1)`
 * (attempt считается с 1), `retry-after-ms`/`retry-after`/HTTP-дата уважаются,
 * если они БОЛЬШЕ экспоненты; всё снизу ограничено `minDelayMs`, сверху —
 * `maxDelayMs`. Так 503 «high demand» переживает пик (2→4→8→16→30 с), а не
 * долбит сервер плоским коротким интервалом.
 */
export function resolveRetryDelayMs(
  headers: Record<string, string>,
  attempt: number,
  config: { minDelayMs: number; maxDelayMs: number },
  now: number = Date.now(),
): number {
  let fromHeader: number | undefined;
  const ms = headers["retry-after-ms"];
  if (ms !== undefined) {
    const value = Number.parseFloat(ms);
    if (Number.isFinite(value)) fromHeader = value;
  }
  if (fromHeader === undefined) {
    const raw = headers["retry-after"];
    if (raw !== undefined) {
      const seconds = Number.parseFloat(raw);
      if (!Number.isNaN(seconds)) fromHeader = seconds * 1000;
      else {
        const date = Date.parse(raw);
        if (!Number.isNaN(date)) fromHeader = date - now;
      }
    }
  }
  const exp = Math.min(config.minDelayMs * 2 ** Math.max(0, attempt - 1), config.maxDelayMs);
  const base = Math.max(fromHeader ?? exp, exp);
  return Math.min(base, config.maxDelayMs);
}

export interface RetryDecisionContext {
  state: { counter: number };
}

/**
 * Своя функция решения о повторе для штатного повторителя ундичи. Штатная не знает
 * `retry-after-ms` и по умолчанию не повторяет `POST`. Транспортные ошибки (без статуса)
 * не повторяем — их повторяет сам пи, а прокси-ошибки должны показываться сразу.
 */
export function makeNvidiaRetryFunction(
  config: TransportRetryConfig,
): (err: unknown, context: RetryDecisionContext, callback: (err?: unknown) => void) => void {
  const statuses = config.statusCodes ?? RETRYABLE_STATUSES;
  const serverBudget = config.maxServerRetries ?? config.maxRetries;
  return function retry(err: unknown, context: RetryDecisionContext, callback: (err?: unknown) => void): void {
    const statusCode = (err as { statusCode?: unknown } | undefined)?.statusCode;
    const isRetryableStatus = typeof statusCode === "number" && statuses.includes(statusCode);
    // 5xx (перегрузка сервера, 503 «high demand») живёт дольше 429 (бакет ключа).
    const budget = typeof statusCode === "number" && statusCode >= 500 ? serverBudget : config.maxRetries;
    if (!isRetryableStatus || context.state.counter > budget) {
      callback(err);
      return;
    }
    const headers = headersToRecord((err as { headers?: unknown })?.headers);
    const delayMs = resolveRetryDelayMs(headers, context.state.counter, config);
    config.onRetryScheduled?.({ attempt: context.state.counter, status: statusCode, delayMs });
    setTimeout(() => callback(null), delayMs);
  };
}

/** Настройки для штатного повторителя ундичи (`RetryAgent`/`RetryHandler`). */
export function buildRetryAgentOptions(config: TransportRetryConfig): Record<string, unknown> {
  return {
    // Штатный повторитель ундичи не должен обрезать 5xx раньше нашего бюджета.
    maxRetries: Math.max(config.maxRetries, config.maxServerRetries ?? 0),
    statusCodes: [...(config.statusCodes ?? RETRYABLE_STATUSES)],
    // При исчерпании повторов хендлер получает настоящий ответ (429/5xx),
    // а не синтетическую ошибку — поведение без повтора сохранено.
    throwOnError: false,
    // Штатный список не включает POST, а запросы NIM — это POST.
    methods: ["GET", "HEAD", "OPTIONS", "PUT", "DELETE", "TRACE", "QUERY", "POST"],
    retry: makeNvidiaRetryFunction(config),
  };
}

export interface RetryTargetDeps {
  /** Инжектируемый конструктор повторителя (входная точка передаёт `undici.RetryAgent`). */
  createRetryAgent(agent: DispatchTarget, retryOptions: Record<string, unknown>): DispatchTarget;
}

/**
 * Цель-диспетчер с прозрачным повтором: буферизует тело в воспроизводимый вид,
 * передаёт запрос повторителю, обёрнутому вокруг исходной цели. Наблюдатель
 * (`wrapHandler`) ставится выше — видит только конечный исход.
 */
export function withTransparentRetry(
  target: DispatchTarget,
  config: TransportRetryConfig,
  deps: RetryTargetDeps,
): SelectiveDispatcherHandle {
  const retryAgent = deps.createRetryAgent(target, buildRetryAgentOptions(config));
  return {
    dispatch(opts: unknown, handler: unknown): boolean {
      const body = (opts as { body?: unknown } | null)?.body;
      bufferRequestBody(body)
        .then((buffered) => {
          retryAgent.dispatch({ ...(opts as Record<string, unknown>), body: buffered }, handler);
        })
        .catch((err) => {
          (handler as { onResponseError?: (controller: unknown, err: unknown) => void })?.onResponseError?.(null, err);
        });
      return true;
    },
    ...forwardLifecycle(retryAgent),
  };
}

/* ------------------------------------------------------------------ */
/* Прозрачный повтор in-band ошибки перегрузки (тикет 29)                 */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Гео-страж: Google блокирует вызовы по географии выхода                 */
/* ------------------------------------------------------------------ */

/**
 * Google отвечает `400 FAILED_PRECONDITION` («User location is not supported
 * for the API use») на запрос с заблокированного IP. Статусные слои этого не
 * видят: 400 не ретраится, ключ тут ни при чём, а кольцо прокси считает любой
 * HTTP-ответ доказательством достижимости выхода (`markOk`) — и продолжает
 * пинить заблокированный выход, убивая каждый следующий запрос.
 *
 * Слой читает тело ошибки и, если в нём маркер гео-блока, карантинит КОНКРЕТНЫЙ
 * выход (кольцо берёт соседа на следующем запросе) и отдаёт ответ пи как есть:
 * текст Google понятен без перевода, а подмена тела скрыла бы настоящую причину.
 *
 * Гарантии:
 *  - sniffing только `4xx/5xx` и только НЕ `text/event-stream`; успешный поток
 *    идёт без буферизации, задержка первого токена не растёт;
 *  - тело отдаётся пи байт-в-байт в исходном порядке событий хендлера;
 *  - карантин ставит кольцо (TTL), повторных уведомлений нет.
 */

/** Потолок буфера: тело ошибки всегда короткое, кап защищает от аномалий. */
export const GUARD_SNIFF_MAX_BYTES = 65_536;

/**
 * Маркеры гео-блока. Оба статуса (400/403) и все три формулировки подтверждены
 * живыми пробами 2026-11-26: прямой выход блокирующего региона, выход вне его.
 */
const GEO_BLOCK_RE = /location is not supported|not available in your country|unsupported.?region/i;

/** Ответ — кандидат на чтение тела: ошибка и не SSE-поток. */
export function isGuardCandidate(status: number, contentType: string | undefined): boolean {
  if (status < 400) return false;
  return !/text\/event-stream/i.test(contentType ?? "");
}

/** Есть ли в теле маркер гео-блока. Чистая функция — ядро юнит-тестов. */
export function isGeoBlockedBody(body: string): boolean {
  return GEO_BLOCK_RE.test(body);
}

/** Значение `content-type` из заголовков ответа. */
function responseContentType(headers: unknown): string | undefined {
  return headersToRecord(headers)["content-type"];
}

/** Тело буфера строкой (чанки склеиваются как один поток). */
function concatChunksText(chunks: Uint8Array[]): string {
  const decoder = new TextDecoder();
  let out = "";
  for (const chunk of chunks) out += decoder.decode(chunk, { stream: true });
  return out + decoder.decode();
}

export interface GeoGuardConfig {
  /** Выход, на котором пришёл ответ — карантинится при гео-блоке. */
  href: string;
  /** Гео-блок подтверждён: выход заблокирован для этого API. */
  onBlocked: (info: { href: string; display: string; detail: string }) => void;
  /** Отладочный лог вызывающей стороны (креды не пишет). */
  log?: (stage: string, label: string, payload: unknown) => void;
}

interface GuardBuffer {
  status: number;
  headers: unknown;
  statusMessage: unknown;
  chunks: Uint8Array[];
  grew: boolean;
}

/**
 * Хендлер: 4xx/5xx без SSE буферизуется, чтобы прочитать тело; всё остальное
 * проходит сквозь без задержки. Ответ пи отдаётся всегда — слой ничего не
 * выбрасывает и не повторяет.
 */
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
    const confirmed = isGeoBlockedBody(body);
    if (confirmed) {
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

/**
 * Цель-диспетчер с гео-стражем: самый внутренний слой над bare-агентом выхода,
 * поэтому знает свой href и карантинит именно его. Тело отдаётся пи без изменений.
 */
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
/* Таймауты живого пути запроса (исследование 10, §3)                    */
/* ------------------------------------------------------------------ */

/**
 * Надзиратель таймаутов одного запроса: заголовки должны прийти за
 * `headersTimeoutMs` от dispatch, тело — не молчать дольше `bodyTimeoutMs`
 * (таймер бездействия, сбрасывается каждым чанком). Конурация запроса
 * (`conn` из `onRequestStart`) при необходимости получает `abort()`; если
 * надзиратель сработал раньше ундичи, ошибка синтезируется сама — с собственными
 * кодами `PI_GOOGLE_AI_PLUS_*_TIMEOUT` (коды ундичи не переиспользуются: OpenAI SDK
 * внутри пи, увидев `UND_ERR_HEADERS_TIMEOUT` в cause, подменяет сообщение
 * заготовкой «…configure… headersTimeout…»; кольцо классифицирует обе семьи
 * одним классификатором `isRequestTimeoutError` — по коду или тексту).
 *
 * Зачем слой, если ундичи умеет это сам: у нативного пути есть дырка —
 * per-origin Pool внутри `Socks5ProxyAgent` в ундичи 8.10 НЕ принимает опций
 * (проверено по исходникам), то есть socks5-выходы остаются на дефолте 300 с.
 * Свой слой один для всех транспортов и тестируется офлайн на локальном
 * сервере. При этом собственные таймауты пула (http/https) никуда не деваются:
 * сработает тот, что раньше.
 */
export interface RequestTimeoutConfig {
  /** Потолок ожидания заголовков ответа от dispatch, мс. */
  headersTimeoutMs: number;
  /** Потолок бездействия стрима между чанками, мс. */
  bodyTimeoutMs: number;
}

interface AbortableConn {
  pause?: () => void;
  resume?: () => void;
  abort?: (reason?: unknown) => void;
}

function syntheticTimeoutError(kind: "headers" | "body", ms: number, cause?: unknown): Error {
  const err = new Error(
    kind === "headers" ? `Headers timeout after ${ms} ms (GOOGLE_HEADERS_TIMEOUT_MS)` : `Body timeout after ${ms} ms (GOOGLE_BODY_TIMEOUT_MS)`,
  );
  // Свои коды, а не UND_ERR_*: OpenAI SDK внутри пи видит код
  // UND_ERR_HEADERS_TIMEOUT в cause и подменяет сообщение своей заготовкой
  // «…configure a matching undici fetch… headersTimeout…» — совет про
  // ненастроенный диспетчер, а наш таймаут — сознательный потолок надзора.
  // Таймаут SDK распознаёт и по тексту (/timed? ?out/i — проверено по
  // исходникам client.ts), тогда пользователь видит чистое «Request timed
  // out.»; кольцо классифицирует по этим же кодам и тексту (isRequestTimeoutError).
  (err as NodeJS.ErrnoException).code =
    kind === "headers" ? "PI_GOOGLE_AI_PLUS_HEADERS_TIMEOUT" : "PI_GOOGLE_AI_PLUS_BODY_TIMEOUT";
  if (cause !== undefined) (err as { cause?: unknown }).cause = cause;
  return err;
}

/**
 * Цель-диспетчер с надзором таймаутов: самый внутренний слой над bare-агентом
 * (каждая попытка ротации ключей и каждый повтор получает свои надзиратели).
 * Повторяет приём буферизации тела: setTimeout держит ссылку только до
 * конца запроса; аборт ферря (Esc) срабатывает через conn.abort самой ундичи.
 */
export function withRequestTimeouts(target: DispatchTarget, config: RequestTimeoutConfig): SelectiveDispatcherHandle {
  return {
    dispatch(opts: unknown, handler: unknown): boolean {
      const real = (handler && typeof handler === "object" ? handler : null) as Record<string, unknown> | null;
      const call = (name: string, ...args: unknown[]): unknown => callHandlerMethod(real, name, ...args);

      let conn: AbortableConn | null = null;
      let headersTimer: ReturnType<typeof setTimeout> | undefined;
      let bodyTimer: ReturnType<typeof setTimeout> | undefined;
      let fired = false;
      let settled = false;

      const clearTimers = (): void => {
        if (headersTimer !== undefined) {
          clearTimeout(headersTimer);
          headersTimer = undefined;
        }
        if (bodyTimer !== undefined) {
          clearTimeout(bodyTimer);
          bodyTimer = undefined;
        }
      };

      const finish = (): void => {
        settled = true;
        clearTimers();
      };

      const fire = (kind: "headers" | "body"): void => {
        if (settled || fired) return;
        fired = true;
        clearTimers();
        const ms = kind === "headers" ? config.headersTimeoutMs : config.bodyTimeoutMs;
        try {
          conn?.abort?.(); // штатный аборт запроса в пуле, если конн уже есть
        } catch {
          // аборт — best effort: синтетическая ошибка уже доставлена ниже
        }
        call("onResponseError", conn, syntheticTimeoutError(kind, ms));
      };

      const wrap = {
        onRequestStart(c: unknown, context: unknown) {
          conn = (c ?? null) as AbortableConn | null;
          call("onRequestStart", c, context);
        },
        onResponseStarted() {
          if (settled || fired) return;
          call("onResponseStarted");
        },
        onResponseStart(c: unknown, status: number, headers: unknown, statusMessage: unknown) {
          if (settled || fired) return;
          if (headersTimer !== undefined) {
            clearTimeout(headersTimer);
            headersTimer = undefined;
          }
          bodyTimer = setTimeout(() => fire("body"), config.bodyTimeoutMs);
          bodyTimer.unref?.();
          call("onResponseStart", c, status, headers, statusMessage);
        },
        onResponseData(c: unknown, chunk: unknown) {
          if (settled || fired) return;
          if (bodyTimer !== undefined) {
            clearTimeout(bodyTimer);
            bodyTimer = undefined;
          }
          bodyTimer = setTimeout(() => fire("body"), config.bodyTimeoutMs);
          bodyTimer.unref?.();
          call("onResponseData", c, chunk);
        },
        onResponseEnd(c: unknown, trailers: unknown) {
          if (settled || fired) return;
          finish();
          call("onResponseEnd", c, trailers);
        },
        onResponseError(c: unknown, err: unknown) {
          if (settled) return;
          if (fired) {
            // наш аборт пришёл из ундичи — ошибка уже синтезирована и доставлена
            finish();
            return;
          }
          finish();
          call("onResponseError", c, err);
        },
        onRequestUpgrade(c: unknown, status: number, headers: unknown, socket: unknown) {
          if (settled || fired) return;
          finish();
          call("onRequestUpgrade", c, status, headers, socket);
        },
      };

      headersTimer = setTimeout(() => fire("headers"), config.headersTimeoutMs);
      headersTimer.unref?.();
      try {
        return target.dispatch(opts, wrap);
      } catch (err) {
        finish();
        throw err;
      }
    },
    ...forwardLifecycle(target),
  };
}

/* ------------------------------------------------------------------ */
/* Кольцо прокси: pin-инвариант (spec proxy-pool, фаза 1)                 */
/* ------------------------------------------------------------------ */

export interface ProxyRingOptions {
  /** Сессионное состояние выбора выхода. */
  rotator: ProxyRotator;
  /** Пул нормализованных href (без паролей в отчётах); зовётся на каждый dispatch — горячая перезагрузка. */
  getPoolHrefs(): string[];
  /** Аварийный выключатель кольца (окружение + команда живой сессии). */
  rotationEnabled(): boolean;
  /** Opt-in direct: пул ПУСТ (не «все в cooldown») и флаг on — маршрут без прокси. */
  directFallbackEnabled(): boolean;
  /** Создание bare-агента эндпоинта (входная точка передаёт `undici.ProxyAgent`). */
  createBareAgent(href: string): DispatchTarget;
  /** Сборка внутреннего лука поверх bare-агента (гео-страж → повтор → ротация ключей). */
  stackInnerLayers(bare: DispatchTarget, href: string): DispatchTarget;
  /** Закрытие агента выбывшего из пула href. */
  closeAgent?(href: string, agent: DispatchTarget): void;
  /** Pin сменился между dispatch (метрика сессии; display identity). */
  onPinSwitch?(info: { from?: string; to: string }): void;
  /** CONNECT-ошибка → карантин (уведомление; display identity + готовое сообщение). */
  onQuarantine?(info: { display: string; cooldownMs: number; detail: string; message: string }): void;
  /** Таймаут запроса на маршруте «модель × выход» — маршрут обходится TTL (уведомление; display identity + id модели). */
  onRouteTimeout?(info: { display: string; modelId: string; cooldownLeftMs: number }): void;
  /** Пустой пул: `allowed` — маршрут ушёл в direct (флаг on); иначе запрос остановлен (story 35: без флага origin IP не светим). */
  onDirectFallback?(allowed: boolean): void;
  now?: () => number;
}

interface RingEntry {
  bare: DispatchTarget;
  stacked: DispatchTarget;
}

/**
 * Цель-диспетчер с кольцом прокси: pick ОДИН раз на входящий dispatch и на
 * весь внутренний круг ключей/прозрачных повторов этого запроса (pin-
 * инвариант спеки). На каждый href лениво создаётся bare-агент и оборачивается
 * общим луком (все onion-ы разделяют ОДИН key-ротатор — его инжектирует
 * `stackInnerLayers`). Внутризапросный CONNECT-failover — фаза 2, здесь его
 * нет: начавшийся на pin запрос завершается на нём же, даже если CONNECT умирает.
 *
 * Пустой пул: с флагом `directFallbackEnabled` маршрут уходит прежнему
 * глобальному диспетчеру (осознанный «try anyway»); БЕЗ флага запрос
 * останавливается понятной ошибкой — молча светить origin IP на
 * ограниченной сети нельзя (story 35). Все эндпоинты в cooldown — НЕ повод
 * для direct: pick возвращает ближайший expiry (правило 4).
 */
export function withProxyRing(base: DispatchTarget, options: ProxyRingOptions): SelectiveDispatcherHandle {
  const entries = new Map<string, RingEntry>();
  let lastPinDisplay: string | undefined;

  const entryFor = (href: string): RingEntry => {
    let entry = entries.get(href);
    if (!entry) {
      const bare = options.createBareAgent(href);
      entry = { bare, stacked: options.stackInnerLayers(bare, href) };
      entries.set(href, entry);
    }
    return entry;
  };

  const reconcile = (pool: string[]): void => {
    if (entries.size === 0) return;
    const poolSet = new Set(pool);
    for (const [href, entry] of [...entries]) {
      if (poolSet.has(href)) continue;
      entries.delete(href);
      try {
        if (options.closeAgent) options.closeAgent(href, entry.bare);
        else void (entry.bare as { destroy?: () => Promise<void> }).destroy?.();
      } catch {
        // закрытие keep-alive пула — best effort
      }
    }
  };

  return {
    dispatch(opts: unknown, handler: unknown): boolean {
      // Тело буферизуется ДО пика: модель из него скоупит обход зависших
      // маршрутов (исследование 10, §3), а внутренним слоям достаётся уже
      // воспроизводимое тело. Возврат true — сразу, как в ротации ключей:
      // вся работа — в асинхронном продолжении, abort (Esc) работает через
      // signal самого opts и через хендлеры.
      bufferRequestBody((opts as { body?: unknown } | null)?.body)
        .then((body) => {
          const record = (opts ?? {}) as Record<string, unknown>;
          const modelId = extractModelFromPath(record.path);
          let pick: ProxyPick;
          let href: string | undefined;
          try {
            const pool = options.getPoolHrefs();
            options.rotator.setPool(pool);
            reconcile(pool);
            pick = options.rotator.pick((options.now ?? Date.now)(), {
              rotationEnabled: options.rotationEnabled(),
              modelId,
            });
            if (pick.kind === "proxy") href = pick.href;
          } catch {
            pick = { kind: "direct" }; // подготовка не должна ломать запрос
          }
          if (pick.kind !== "proxy" || !href) {
            // Пустой пул: direct только с явным флагом; иначе — понятная ошибка
            // без обращения в сеть (origin IP не покидает машину).
            const allowed = options.directFallbackEnabled();
            options.onDirectFallback?.(allowed);
            if (allowed) return base.dispatch({ ...record, body }, handler);
            deliverRingBlocked(handler);
            return;
          }

          const display = maskProxy(href);
          if (lastPinDisplay !== undefined && lastPinDisplay !== display) {
            options.onPinSwitch?.({ from: lastPinDisplay, to: display });
          }
          lastPinDisplay = display;

          // Наблюдение исхода: CONNECT-класс → карантин + переписывание ошибки в
          // понятную (display identity); успех → markOk (снимает карантин, пишет
          // exit quality) и снимает обход маршрута; таймаут запроса → обход
          // «модель × выход» TTL. 429/401/403/5xx/in-band — НЕ прокси: их
          // обрабатывают внутренние слои (ротация ключей, транспортный повтор).
          // Abort (Esc) — тоже исход: занятость освобождается, карантин не ставится.
          const startedAt = (options.now ?? Date.now)();
          let settled = false;
          let removeAbortListener: (() => void) | undefined;
          const settle = (): boolean => {
            if (settled) return false;
            settled = true;
            options.rotator.releaseInFlight(href!);
            removeAbortListener?.();
            return true;
          };

          // Создание агента — внутри try: конструктор может бросить (старый ундичи
          // без Socks5ProxyAgent на socks-href, битый URL) — тогда выход карантинится
          // и следующий dispatch берёт соседа, а fetch-вызывающий не падает.
          let entry: RingEntry;
          try {
            entry = entryFor(href);
          } catch (err) {
            options.rotator.markConnectFailed(href, startedAt);
            options.onQuarantine?.({
              display,
              cooldownMs: PROXY_QUARANTINE_MS,
              detail: err instanceof Error ? err.message : String(err),
              message: describeEndpointFailure(display, err),
            });
            deliverRingError(handler, href, display, err, options, modelId);
            return;
          }

          const wrapped = wrapRingHandler(handler, href, display, options, startedAt, settle, modelId);
          options.rotator.noteInFlight(href);
          removeAbortListener = hookAbortRelease((opts as { signal?: unknown } | null)?.signal, settle);
          try {
            entry.stacked.dispatch({ ...record, body }, wrapped);
          } catch (err) {
            // Синхронный провал dispatch: отдаём ошибку хендлеру как CONNECT-исход.
            settle();
            deliverRingError(handler, href, display, err, options, modelId);
          }
        })
        .catch((err) => {
          // Буферизация тела сорвалась (прерванный итератор и т.п.) —
          // отдаём ошибку без выбора выхода.
          deliverHandlerError(
            (handler && typeof handler === "object" ? handler : null) as Record<string, unknown> | null,
            new RotationController(),
            err,
          );
        });
      return true;
    },
    close(): Promise<void> {
      const jobs: Array<Promise<void> | undefined> = [Promise.resolve((base as { close?: () => Promise<void> }).close?.())];
      for (const entry of entries.values()) jobs.push(Promise.resolve((entry.bare as { close?: () => Promise<void> }).close?.()));
      return Promise.all(jobs).then(() => undefined);
    },
    destroy(): Promise<void> {
      const jobs: Array<Promise<void> | undefined> = [Promise.resolve((base as { destroy?: () => Promise<void> }).destroy?.())];
      for (const entry of entries.values()) jobs.push(Promise.resolve((entry.bare as { destroy?: () => Promise<void> }).destroy?.()));
      return Promise.all(jobs).then(() => undefined);
    },
    /** Агент эндпоинта (для `proxy check` и `getGoogleDirectDispatcher`). */
    __ringAgentFor(href: string): DispatchTarget {
      return entryFor(href).bare;
    },
  } as SelectiveDispatcherHandle & { __ringAgentFor(href: string): DispatchTarget };
}

/**
 * Обёртка хендлера кольца: наблюдает конечный исход ОДНОЙ попытки на pin
 * (внутренние слои уже отработали свои повторы). Только новый протокол
 * (ундичи 7+) — его использует fetch пи; старый протокол проходит насквозь
 * (наблюдения не будет — как сегодня на редких транспортах).
 */
function wrapRingHandler(
  handler: unknown,
  href: string,
  display: string,
  options: ProxyRingOptions,
  startedAt: number,
  settle: () => boolean,
  modelId: string | undefined,
): unknown {
  if (!handler || typeof handler !== "object") return handler;
  const h = handler as Record<string, unknown>;
  if (typeof h.onResponseStart !== "function" && typeof h.onResponseError !== "function") return handler;
  if (ringWrappedHandlers.has(h)) return handler;

  if (typeof h.onResponseStart === "function") {
    const original = h.onResponseStart as (...args: unknown[]) => unknown;
    h.onResponseStart = function (controller: unknown, status: number, headers: unknown, statusMessage: unknown) {
      if (settle()) {
        // Любой HTTP-статус — выход достижим (exit quality); 429/5xx — бакеты
        // ключа/транспорта, прокси они не трогают. Заголовки дошли — маршрут
        // «модель × выход» жив, его обход (если был) снимается.
        const latencyMs = Math.max(0, ((options.now ?? Date.now)()) - startedAt);
        options.rotator.markOk(href, latencyMs);
        if (modelId) options.rotator.clearRequestTimeout(modelId, href);
      }
      return original.call(this, controller, status, headers, statusMessage);
    };
  }
  if (typeof h.onResponseError === "function") {
    const original = h.onResponseError as (...args: unknown[]) => unknown;
    h.onResponseError = function (controller: unknown, err: unknown) {
      if (settle()) {
        const rewritten = noteRingError(href, display, err, options, modelId);
        return original.call(this, controller, rewritten);
      }
      return original.call(this, controller, err);
    };
  }
  ringWrappedHandlers.add(h);
  return h;
}

const ringWrappedHandlers = new WeakSet<object>();

/** Аборт ферря (Esc) — исход запроса: освобождаем занятость без карантина. */
function hookAbortRelease(signal: unknown, settle: () => boolean): (() => void) | undefined {
  const s = signal as { aborted?: unknown; addEventListener?: unknown; removeEventListener?: unknown } | undefined;
  if (!s || typeof s.addEventListener !== "function" || typeof s.aborted !== "boolean") return undefined;
  if (s.aborted) {
    settle();
    return undefined;
  }
  const onAbort = (): void => {
    settle();
  };
  (s.addEventListener as (t: string, l: () => void, o?: unknown) => void)("abort", onAbort, { once: true });
  return () => (s.removeEventListener as (t: string, l: () => void) => void)("abort", onAbort);
}

/** Пустой пул и direct-fallback выключен: понятная ошибка без обращения в сеть. */
function deliverRingBlocked(handler: unknown): void {
  const h = handler as Record<string, unknown> | null;
  if (typeof h?.onResponseError !== "function") return;
  const err = new Error(t("proxyPoolEmptyNoDirect"));
  (err as NodeJS.ErrnoException).code = "ENOPROXY";
  try {
    (h.onResponseError as (...a: unknown[]) => unknown).call(h, null, err);
  } catch {
    // отдача не должна ронять кольцо
  }
}

/**
 * CONNECT-ошибка → карантин + понятное сообщение; таймаут запроса → обход
 * маршрута «модель × выход» TTL (исследование 10, §3); прочее — как есть.
 */
function noteRingError(
  href: string,
  display: string,
  err: unknown,
  options: ProxyRingOptions,
  modelId: string | undefined,
): unknown {
  if (isRequestTimeoutError(err)) {
    // Таймаут — не CONNECT: выход достижим, но маршрут «модель × выход» молчит.
    // Карантин выхода НЕ ставим (замер 2026-10-12: один и тот же выход в одну
    // минуту виснет на одной модели и отвечает на другой) — только скоупленный
    // обход; следующий пик этой модели берёт соседа, остальные модели не страдают.
    if (modelId) {
      const left = options.rotator.noteRequestTimeout(modelId, href, (options.now ?? Date.now)());
      if (left > 0) {
        options.onRouteTimeout?.({ display, modelId, cooldownLeftMs: left });
      }
    }
    return err;
  }
  if (!isProxyConnectError(err)) return err;
  options.rotator.markConnectFailed(href);
  const message = describeEndpointFailure(display, err);
  options.onQuarantine?.({
    display,
    cooldownMs: PROXY_QUARANTINE_MS,
    detail: (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err)),
    message,
  });
  const wrapped = new Error(message);
  wrapped.cause = err;
  (wrapped as NodeJS.ErrnoException).code = (err as NodeJS.ErrnoException).code;
  return wrapped;
}

/** Синхронный провал dispatch: тот же путь, что onResponseError. */
function deliverRingError(
  handler: unknown,
  href: string,
  display: string,
  err: unknown,
  options: ProxyRingOptions,
  modelId: string | undefined,
): void {
  const rewritten = noteRingError(href, display, err, options, modelId);
  const h = handler as Record<string, unknown> | null;
  if (typeof h?.onResponseError === "function") {
    try {
      (h.onResponseError as (...a: unknown[]) => unknown).call(h, null, rewritten);
    } catch {
      // отдача не должна ронять кольцо
    }
  }
}

export interface SelectiveDispatcherOptions {
  /** Куда идут запросы к NIM (обычно `undici.ProxyAgent`). */
  google: DispatchTarget;
  /** Прежний глобальный диспетчер — для всего остального трафика. */
  fallback: DispatchTarget;
  /** Адрес прокси — для понятных сообщений об ошибках; `undefined` — маршрут без прокси (ошибки соединения не переписываются). */
  proxyUrl?: string;
  /** Вызывается на каждый ответ NIM (после парсинга заголовков). */
  onObserved?: (status: number, headers: Record<string, string>) => void;
  /** Вызывается для ответов 429/5xx. */
  onDiagnostic?: (diagnostic: NimDiagnostic) => void;
  /** Вызывается при ошибках соединения на google-маршруте (после переписывания в понятную). */
  onProxyError?: (message: string, cause: unknown) => void;
}

export const OUR_DISPATCHER_MARK = "__piGoogleAiPlusSelectiveDispatcher";
const wrappedHandlers = new WeakSet<object>();

/**
 * Оборачивает колбэки ответа/ошибки хендлера напрямую (так же, как встроенные
 * интерцепторы ундичи — например, `ProxyAgent` сам подменяет `onResponseStart`).
 * Поддержаны оба протокола: новый (`onResponseStart`/`onResponseError`, ундичи 7+)
 * и старый (`onResponse`/`onError`). Идемпотентно по `WeakSet`.
 */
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
    // Без прокси ошибки соединения не переписываются: это обычный маршрут.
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

  // Новый протокол (ундичи 7+): именно его используют `ProxyAgent` и fetch пи.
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
  // Старый протокол — на случай другого транспорта.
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
  return !!dispatcher && (dispatcher as Record<string, unknown>)[OUR_DISPATCHER_MARK] === true;
}

/** Помечает произвольный объект как нашу обёртку (для адаптеров-подклассов). */
export function markDispatcher(dispatcher: object): void {
  Object.defineProperty(dispatcher, OUR_DISPATCHER_MARK, { value: true, enumerable: false });
}

export interface SelectiveDispatcherHandle extends DispatchTarget {
  close(): Promise<void>;
  destroy(): Promise<void>;
}

/**
 * Обёртка-диспетчер (утиная типизация: наследование от класса undici
 * добавляет входная точка, если нужно). Наблюдает ответы и ошибки соединения
 * на google-маршруте, остальное делегирует как есть.
 */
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

export interface DispatcherDeps {
  getGlobalDispatcher(): unknown;
  setGlobalDispatcher(dispatcher: unknown): void;
  createProxyAgent(url: URL): DispatchTarget;
  /** Необязательный адаптер: превращает утиную обёртку в объект, который можно поставить глобальным диспетчером (например, подкласс реального `undici.Dispatcher`). Маркер должен сохраниться. */
  adapt?: (duck: SelectiveDispatcherHandle) => unknown;
  /** Конструктор штатного повторителя ундичи — для прозрачного повтора 429/5xx. */
  createRetryAgent?: (agent: DispatchTarget, retryOptions: Record<string, unknown>) => DispatchTarget;
}

/** Конфигурация кольца прокси для установки (без `createBareAgent`/`stackInnerLayers` — их собирает `ensureDispatcherInstalled`). */
export type ProxyPoolInstallConfig = Omit<ProxyRingOptions, "createBareAgent" | "stackInnerLayers" | "closeAgent">;

export interface InstallOptions {
  /** Легаси-прокси `GOOGLE_PROXY` (пул из одного). Без него (но при заданной ротации) google-маршрут идёт через прежний глобальный диспетчер. */
  proxyUrl?: URL;
  /** Пул прокси (новая форма). Если задан — ставится кольцо, `proxyUrl` игнорируется. */
  proxyPool?: ProxyPoolInstallConfig;
  /** Надзор таймаутов живого пути (самый внутренний слой над bare-агентом; исследование 10, §3). `undefined` — без надзора (поведение как раньше). */
  requestTimeouts?: RequestTimeoutConfig;
  onObserved?: (status: number, headers: Record<string, string>) => void;
  onDiagnostic?: (diagnostic: NimDiagnostic) => void;
  onProxyError?: (message: string, cause: unknown) => void;
  /** Включает прозрачный транспортный повтор 429/5xx (нужен `deps.createRetryAgent`). */
  retry?: TransportRetryConfig;
  /**
   * Гео-страж (Google): самый внутренний слой над bare-агентом выхода. Нужен
   * адрес выхода, поэтому конфиг собирается фабрикой на каждый href.
   */
  geoGuard?: (href: string) => Omit<GeoGuardConfig, "href">;
  /** Включает ротацию ключей NIM (тикет 15); ставится поверх повтора. */
  rotation?: RotationLayerOptions;
}

export interface InstallResult {
  installed: boolean;
  already: boolean;
  dispatcher?: unknown;
  /** Внутренний google-агент (ProxyAgent или прежний глобальный) — без ротации/повторов. Keys check берёт его, чтобы не открывать новое TCP к прокси. */
  googleDirect?: DispatchTarget;
}

/** Внутренний google-агент последней установки (легаси-одиночка) — keep-alive пул. */
let lastGoogleDirect: DispatchTarget | undefined;
/** Установленное кольцо прокси (пул) и его ротатор — для pin-агента keys check. */
let lastRing: (SelectiveDispatcherHandle & { __ringAgentFor(href: string): DispatchTarget }) | undefined;
let lastRingRotator: ProxyRotator | undefined;

/**
 * Внутренний google-агент без ротации/повторов: для пула — bare-агент текущего
 * pin (keep-alive, не новый TCP к другому выходу); для легаси-одиночки — тот же
 * ProxyAgent, что и раньше. Keys check и discovery ходят сюда.
 */
export function getGoogleDirectDispatcher(): DispatchTarget | undefined {
  if (lastRing && lastRingRotator) {
    const pin = lastRingRotator.effectivePin();
    if (pin) return lastRing.__ringAgentFor(pin);
  }
  return lastGoogleDirect;
}

/**
 * Bare-агент конкретного эндпоинта пула (создаётся лениво). `proxy check`
 * бьёт `GET /v1beta/models` через агент КАЖДОГО выхода, не только pin.
 */
export function getProxyEndpointAgent(href: string): DispatchTarget | undefined {
  return lastRing?.__ringAgentFor(href);
}

/**
 * Идемпотентная установка: оборачивает текущий глобальный диспетчер один раз.
 * Если пи пересоздаст диспетчер (`/reload`, смена настроек), повторный вызов
 * оберкнёт новый.
 */
export function ensureDispatcherInstalled(deps: DispatcherDeps, options: InstallOptions): InstallResult {
  const current = deps.getGlobalDispatcher();
  if (isOurDispatcher(current)) {
    // Для пула googleDirect ленив: агента pin ещё может не быть — вызывающий
    // берёт его `getGoogleDirectDispatcher()` когда понадобится (keys check).
    return { installed: false, already: true, dispatcher: current, googleDirect: lastGoogleDirect };
  }
  const hasPool = !!options.proxyPool;
  // Нечего ставить: ни прокси/пула, ни ротации — поведение как сегодня, обёртка не нужна.
  if (!hasPool && !options.proxyUrl && !options.rotation) return { installed: false, already: false };

  // Сборка внутреннего лука поверх bare-агента: гео-страж → прозрачный повтор
  // 429/5xx → ротация ключей. Все per-href луки разделяют ОДИН key-ротатор и
  // пул ключей (их инжектирует вызывающая сторона в `rotation`). `href` нужен
  // гео-стражу: он карантинит именно свой выход.
  const stackInner = (bare: DispatchTarget, href: string): DispatchTarget => {
    // Надзор таймаутов — самый внутренний слой: каждая попытка ротации ключей
    // и каждый повтор получает свои таймеры; аборт после срабатывания надзора
    // приходит в кольцо как обычная ошибка и классифицируется (обход маршрута).
    const timed = options.requestTimeouts ? withRequestTimeouts(bare, options.requestTimeouts) : bare;
    const guarded = options.geoGuard
      ? withGeoGuard(timed, { ...options.geoGuard(href), href })
      : timed;
    const retried =
      options.retry && deps.createRetryAgent
        ? withTransparentRetry(guarded, options.retry, { createRetryAgent: deps.createRetryAgent })
        : guarded;
    return options.rotation ? withKeyRotation(retried, options.rotation) : retried;
  };

  // Основание google-маршрута.
  let googleTarget: DispatchTarget;
  let legacyBase: DispatchTarget | undefined;
  if (hasPool) {
    const pool = options.proxyPool as ProxyPoolInstallConfig;
    const ring = withProxyRing(current as DispatchTarget, {
      ...pool,
      createBareAgent: (href) => deps.createProxyAgent(new URL(href)),
      stackInnerLayers: (bare: DispatchTarget, href: string) => stackInner(bare, href),
    }) as SelectiveDispatcherHandle & { __ringAgentFor(href: string): DispatchTarget };
    lastRing = ring;
    lastRingRotator = pool.rotator;
    lastGoogleDirect = undefined;
    googleTarget = ring;
  } else {
    // Легаси-одиночка (или только ротация ключей): как сегодня.
    legacyBase = options.proxyUrl ? deps.createProxyAgent(options.proxyUrl) : (current as DispatchTarget);
    // Легаси-одиночка: адрес выхода известен (или «direct» — тогда гео-блок
    // карантинить некуда, но уведомление всё равно уходит).
    googleTarget = stackInner(legacyBase, options.proxyUrl ? options.proxyUrl.toString() : "direct");
    lastRing = undefined;
    lastRingRotator = undefined;
    lastGoogleDirect = legacyBase;
  }

  const duck = createSelectiveDispatcher({
    google: googleTarget,
    fallback: current as DispatchTarget,
    proxyUrl: hasPool ? undefined : options.proxyUrl?.toString(),
    onObserved: options.onObserved,
    onDiagnostic: options.onDiagnostic,
    onProxyError: options.onProxyError,
  });
  const dispatcher = deps.adapt ? deps.adapt(duck) : duck;
  deps.setGlobalDispatcher(dispatcher);
  return { installed: true, already: false, dispatcher, googleDirect: legacyBase };
}
