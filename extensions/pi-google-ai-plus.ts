/**
 * pi-google-ai-plus — улучшение встроенного провайдера `google` на месте.
 *
 * Архитектура: хук-онли, без `registerProvider`. Авторизация, стриминг,
 * ретраи и атрибут-хедеры встроенного провайдера остаются нетронутыми;
 * расширение добавляет только то, чего встроенный не умеет.
 *
 *  1) оверрайды метаданных в формате pi (ранняя авто-компакция через
 *     `contextWindow`) применяются командой `/google-ai-plus apply` и
 *     автоматически на старте сессии;
 *  2) предупреждения о мёртвых моделях — статическое при выборе
 *     (`model_select`) и динамическое по коду ответа в наблюдателе диспетчера:
 *     `after_provider_response` на ошибках не стреляет, поэтому 404/410/429/5xx
 *     ловит транспортный слой;
 *  3) идемпотентное применение оверрайдов в `~/.pi/agent/models.json`, владение
 *     только своими `id`; леджер — `~/.pi/agent/google-ai-plus-models.json`;
 *  4) все обработчики гейтятся по `provider === "google"`.
 *
 * Сосуществование с другими расширениями: провайдеры чужих расширений имеют
 * собственные `id` (`merge`, `tokenrouter`, …), поэтому гейты по провайдеру
 * исключают пересечение; статус-ключ `google-ai-plus` не пересекается с чужими;
 * `models.json` трогается только в провайдере `google` и только по своему леджеру.
 *
 * Отладка: `PI_GOOGLE_AI_PLUS_DEBUG=1` пишет финальные пейлоады в
 * `<agentDir>/google-ai-plus-debug.log` (каталог конфига пи: `~/.pi/agent` по
 * умолчанию, `$PI_CODING_AGENT_DIR` — если задан).
 *
 * Прокси: `GOOGLE_PROXIES[_FILE]` (легаси — одиночный `GOOGLE_PROXY`,
 * например `http://127.0.0.1:8870`) маршрутизирует только запросы к
 * `https://generativelanguage.googleapis.com` через `DispatcherHub`
 * (вариант A из `research/04-proxy-mechanics.md`); остальной трафик не
 * трогается. Обёртка наблюдает ответы и показывает диагностику 429/5xx
 * (retry-after, request ID) прямо во время ретрай-пауз pi.
 *
 * Ротация ключей: пул `~/.pi/agent/google-keys.json` (или `GOOGLE_KEYS[_FILE]`)
 * ставит обёртку даже без прокси; на 429 после исчерпания повторов ключ меняется,
 * на 401/403 — исключается до конца сессии; аварийные выключатели —
 * `GOOGLE_KEY_ROTATION=0` и `/google-ai-plus keys off|on`. При выключенном прозрачном
 * повторе (`GOOGLE_TRANSPORT_RETRY=0`) ротация вырождается в переключение на первый же 429.
 *
 * Наблюдаемость: прокси-интро и префлайт — только при выбранной модели `google`
 * (на старте сессии или при выборе); на не-`google` сессиях расширение себя не проявляет.
 */
import { appendFileSync, chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  HUB_PRIORITIES,
  createBareProxyAgent,
  getOrCreateDispatcherHub,
  resolvePiUndici as coreResolvePiUndici,
  type UndiciModuleLike,
} from "@rarogcmex/pi-egress-core";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { agentFile, applyFiles, contextFilePath, loadState, rollbackFiles, writeDiscovered, modelsJsonPath, stateFilePath } from "./store.ts";
import { parseModelsResponse, classifyDiscovery, isAddableFamily, isChatModel } from "./discovery.ts";
import { KeyPool, KeyRotator, maskKey, BILLING_COOLDOWN_MS, DEFAULT_KEYS_FILE_NAME, interpolateEnvValue, parseKeysFileContent, parseMaxRotationAttempts } from "./keys.ts";
import {
  DEFAULT_RESERVE_TOKENS,
  MAX_CONTEXT_LIMIT,
  MIN_CONTEXT_LIMIT,
  contextWindowFor,
  formatTokenCount,
  loadContextLimitState,
  parseContextLimit,
  saveContextLimitState,
} from "./context-limit.ts";
import {
  DEFAULT_PROXIES_FILE_NAME,
  PROXY_CHECK_CONCURRENCY,
  PROXY_PROBE_TIMEOUT_MS,
  ProxyPool,
  ProxyRotator,
  maskProxy,
  parseProxiesFileContent,
  parseRequestTimeouts,
  planProxyCleanup,
  redactProxyCredentials,
  runProxyProbes,
  type ProxyProbeAttempt,
  type ProxyProbeEndpoint,
  type ProxyProbeOutcome,
  type ProxyProbeResultRow,
} from "./proxy-pool.ts";
import {
  classifyKeyAuthProbe,
  classifyKeyProbeStatus,
  keyCheckSummaryParams,
  keyCheckUnknownSample,
  planKeyCleanup,
  type KeyAuthOutcome,
  type KeyCheckOutcome,
  type KeyCleanupEntry,
} from "./key-check.ts";
import { isTruncatedStreamError } from "./stream-errors.ts";
import { classifyDegenerate, toDegenerateSource, type DegenerateVerdict } from "./degenerate.ts";
import { DEAD_MODELS } from "./dead-models.ts";
import { SessionMetrics } from "./metrics.ts";
import { formatTransportTail, recordTransportEvent } from "./transport-journal.ts";
import { t } from "./i18n.ts";
import { completeArgs, formatCommandLine, googleAiPlusArgSuggestions, googleAiPlusCommands, setDynamicPinIds } from "./commands.ts";
import {
  isGeoBlockedBody,
  isOurDispatcher,
  parseProxyUrl,
  ensureDispatcherInstalled,
  isProxyConnectError,
  describeProxyFailure,
  describeEndpointFailure,
  formatDiagnostic,
  GOOGLE_ORIGIN,
  getGoogleDirectDispatcher,
  getProxyEndpointAgent,
  MAX_OVERLOAD_RETRIES,
  type NimDiagnostic,
  type RequestTimeoutConfig,
} from "./proxy.ts";

const PROVIDER = "google";
// Сессионные счётчики транспортного слоя (тикет 20): питаются из коллбэков
// диспетчера, показываются в /google-ai-plus status и /google-ai-plus keys.
const metrics = new SessionMetrics();

/** Компактная сводка метрик для команд; пустую сессию не рябит. */
function metricsSummary(): string {
  // Обрыв потока виден и без транспортного наблюдения (нет пула/прокси —
  // ответов в счётчике нет, а message_end всё равно ловит ошибку).
  if (metrics.totalResponses() === 0 && metrics.truncatedStreams === 0 && metrics.degenerateResponses === 0) {
    return t("metricsNoResponses");
  }
  const { responses, groups } = metrics.formatParts();
  const groupLabels: Record<string, string> = {
    retries: t("metricsGroupRetries", { n: metrics.retries }),
    geoBlocks: t("metricsGroupGeoBlocks", { n: metrics.geoBlocks }),
    keySwitches: t("metricsGroupKeySwitches", { n: metrics.keySwitches }),
    deadKeys: t("metricsGroupDeadKeys", { n: metrics.deadKeys }),
    cooldownWaits: t("metricsGroupCooldownWaits", { n: metrics.cooldownWaits }),
    proxySwitches: t("metricsGroupProxySwitches", { n: metrics.proxySwitches }),
    routeTimeouts: t("metricsGroupRouteTimeouts", { n: metrics.routeTimeouts }),
    truncatedStreams: t("metricsGroupTruncatedStreams", { n: metrics.truncatedStreams }),
    degenerateResponses: t("metricsGroupDegenerateResponses", { n: metrics.degenerateResponses }),
  };
  const extra = groups.length > 0 ? `; ${groups.map((g) => groupLabels[g.kind]).join("; ")}` : "";
  return t("metricsSummary", {
    total: metrics.totalResponses(),
    statuses: responses.join(", ") || "—",
    groups: extra,
  });
}
const DEBUG = process.env.PI_GOOGLE_AI_PLUS_DEBUG === "1";
// Каталог конфига пи, а не зашитый `~/.pi`: резолвится при вызове (см. `agentFile`).
const debugLogPath = (): string => agentFile("google-ai-plus-debug.log");

// ── Мёртвые модели встроенного каталога ────────────────────────────────────
// Таблица вынесена в `dead-models.ts`: её импортируют и входная точка, и
// `scripts/discover-models.mjs` — копии уже расходились (в скрипте не было
// `starcoder` из discovery.ts, исследование 06, §2). Правила датирования,
// словарь причин и правило «значения видны пользователю» — в шапке того
// модуля и в test/dead-models.test.ts.
export { DEAD_MODELS };

/**
 * Журнал транспорта пишется ВСЕГДА (в отличие от `debug`): разбор 503 после
 * факта иначе невозможен. Успешные ответы (200) не пишем — иначе файл забьётся
 * обычными ходами; всё, что слой счёл событием (статус ≠ 200, план повтора,
 * стадия ротации, карантин/таймаут выхода), пишется.
 */
function journal(stage: string, label: string, payload: unknown): void {
  const status = payload && typeof payload === "object" && "status" in payload ? (payload as { status?: unknown }).status : undefined;
  if (stage === "google-response" && status === 200) return;
  recordTransportEvent(stage, label, payload);
}

function debug(stage: string, label: string, payload: unknown): void {
  if (!DEBUG) return;
  try {
    appendFileSync(
      debugLogPath(),
      `--- ${new Date().toISOString()} ${stage} ${label} ---\n${JSON.stringify(payload, null, 2)}\n`,
    );
  } catch {
    // спайк: лог не критичен
  }
}

function findRequestId(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (/request[-_]?id/i.test(key) && typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

// ── Прокси: состояние и установка (тикеты 10/11) ─────────────────────────────
// Нужен экземпляр undici самого пи: у расширения свой node_modules, и его undici
// на глобальный диспетчер пи не влияет. Ищем от входа пи (process.argv[1]).
type Notifier = (message: string, type?: "info" | "warning" | "error") => void;
interface ProxyState {
  configured: boolean;
  url?: URL;
  installError?: string;
  installed: boolean;
  preflightDone: boolean;
  preflightError?: string;
  notify?: Notifier;
}

const proxyState: ProxyState = { configured: false, installed: false, preflightDone: false };
let proxyErrorNotified = false;
// Карантин CONNECT: одно уведомление на display identity за сессию — веер
// пи-сабагентов не должен заваливать пользователя одинаковыми ошибками.
const notifiedQuarantines = new Set<string>();
/** Таймауты маршрута «модель × выход»: одно уведомление на пару за сессию. */
const notifiedRouteTimeouts = new Set<string>();
let proxyEmptyPoolNotified = false;
// Диагностика 429/5xx после повторов: не чаще раза в минуту на модель+статус,
// чтобы ретрай-цикл пи не заваливал пользователя одинаковыми предупреждениями.
const lastDiagnosticNotify = new Map<string, number>();
// Обрыв потока без finish_reason (сервер обрывает SSE на длинном thinking-выводе):
// тот же дроссель — раз в минуту на модель. pi ретраит «ended without …» сам,
// поэтому уведомление приходит только когда повторы исчерпаны; веер дочерних
// процессов pi не должен дублировать его.
const lastTruncatedNotify = new Map<string, number>();
// Дегенеративный вывод при HTTP 200 (исследование 06, §3): тот же дроссель —
// раз в минуту на модель. Отказ интермиттирующий и лечится повтором, поэтому
// уведомление — подсказка, а не диагноз каждого ответа.
const lastDegenerateNotify = new Map<string, number>();
let lastGoogleModelId: string | undefined;
// Дроссель уведомлений о переключении ключей (тикет 25, pi-subagents).
let lastSwitchNotifyAt = 0;
let suppressedSwitchCount = 0;

// Прозрачный транспортный повтор 429/5xx: короткие рейт-лимиты и шлюзовые
// ошибки повторяются под наблюдателем, и pi с моделью их не видят.
// Задержка — ЭКСПОНЕНЦИАЛЬНЫЙ откат `minDelayMs * 2^(n-1)` с потолком `maxDelayMs`
// (2с → 4 → 8 → 16 → 30с). Бюджеты раздельные: 429 (квота/рейт-лимит на ключ) —
// короткий (`maxRetries`), чтобы не висеть на исчерпанной квоте `limit: 0`;
// 5xx (500/502/503/504, «high demand»/перегрузка сервера) — длинный
// (`maxServerRetries`): пик нагрузки Google держится дольше бакета ключа, а
// retry-after в 503 не отдаётся вовсе. Обе ручки — через env.
const TRANSPORT_RETRY = {
  maxRetries: parseRetryAttempts(process.env.GOOGLE_TRANSPORT_RETRY_ATTEMPTS, 2),
  maxServerRetries: parseRetryAttempts(process.env.GOOGLE_TRANSPORT_SERVER_RETRY_ATTEMPTS, 5),
  minDelayMs: 2_000,
  maxDelayMs: 30_000,
};
// Потолок попыток ротации на один запрос: квоты Google считаются на проект,
// поэтому при массовом 429 обход большого пула не помогает, но стоит минуты
// (каждый ключ — до четырёх транспортных повторов, плюс ожидание кулдауна).
// Обоснование и живой замер — в `DEFAULT_MAX_ROTATION_ATTEMPTS` (keys.ts).
const rotationMaxAttempts = parseMaxRotationAttempts(process.env.GOOGLE_ROTATION_MAX_ATTEMPTS);
// Прозрачный повтор 429/503: у Google перегрузка — это обычный 503
// UNAVAILABLE («model is currently experiencing high demand»), плюс 429 с
// выбранной квотой. Статусные повторы ундичи это лечат, поэтому откат чуть
// длиннее ротационного: перегрузка сервиса рассасывается медленнее бакета ключа.
/** 503 в SSE-чанке успешного ответа: тот же экспоненциальный откат, что у 5xx. */
const IN_BAND_OVERLOAD = {
  maxRetries: parseRetryAttempts(process.env.GOOGLE_INBAND_OVERLOAD_RETRY_ATTEMPTS, 4),
  baseMs: 2_000,
  maxMs: 30_000,
};

function transportRetryEnabled(): boolean {
  const raw = process.env.GOOGLE_TRANSPORT_RETRY?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
}

// Failover по выходам кольца: connect-ошибка одного выхода не должна быть
// ошибкой хода — повтор идёт через другого соседа (виновный уже в карантине).
// Паузы короче статусных: TCP-отказ виден сразу, ждать нечего.
const CONNECT_FAILOVER = {
  maxAttempts: parseRetryAttempts(process.env.GOOGLE_CONNECT_FAILOVER_ATTEMPTS, 3),
  baseMs: 250,
  maxMs: 2_000,
  // Timeout-ошибка стоит до 60 с, поэтому потолок на всё — две такие попытки.
  budgetMs: 120_000,
};

function connectFailoverEnabled(): boolean {
  const raw = process.env.GOOGLE_CONNECT_FAILOVER?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
}

/** 503 внутри 200-стрима: выключатель отдельный (`GOOGLE_INBAND_OVERLOAD=0`). */
function inBandRetryEnabled(): boolean {
  const raw = process.env.GOOGLE_INBAND_OVERLOAD?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
}

/** Разбор ручки бюджета повторов (1..12), дефолт — при мусоре/пустоте. */
function parseRetryAttempts(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(12, n));
}

// ── Ротация ключей Google (тикет 15) ───────────────────────────────────────────
// Пул читается из файла/окружения (расширение его никогда не пишет); ключ пи всегда первый в кольце — его подставляет сам пи в `Authorization`.
// `defaultPath` резолвится один раз на импорте расширения: пи стартует с уже
// заданным окружением, а вот сообщения пользователю обязаны показывать путь
// живьём — поэтому ниже они строятся через `agentFile()`, а не этой константой.
const keyPool = new KeyPool({
  defaultPath: agentFile(DEFAULT_KEYS_FILE_NAME),
  env: process.env as Record<string, string | undefined>,
  onWarn: (message) => proxyState.notify?.(message, "warning"),
});
const keyRotator = new KeyRotator();
// Тикет 26: общая память о мёртвых/кулдаунах между процессами pi (дети
// pi-subagents — отдельные процессы со своим KeyRotator). Выключатель:
// GOOGLE_SHARED_ROTATION=0. Включается только при заданном пуле.
if (keyPool.hasSource() && !/^(0|false|no|off)$/i.test(process.env.GOOGLE_SHARED_ROTATION?.trim() ?? "")) {
  keyRotator.attachSharedState(agentFile("google-keys-state.json"));
}
const keyRotationState = {
  enabled: (() => {
    const raw = process.env.GOOGLE_KEY_ROTATION?.trim().toLowerCase();
    return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
  })(),
  installedWithRotation: false,
};

// ── Лимит контекста: ранняя авто-компакция (research/06) ───────────────────
// Штатный порог pi — `contextWindow - reserveTokens` (у Gemini 4 окно 1M), то
// есть на практике не срабатывает; а цена хода линейна по промпту, и каждый
// промах implicit-кэша на 300k стоит ~$0.9.
//
// Механика — оверрайд `contextWindow` в `models.json` (ровно тот слой, что
// читает pi), а не `ctx.compact()` из хука: `AgentSession.compact()` начинается
// с `abort()` текущего прогона, поэтому компакция из `turn_end` убивала
// tool-loop и ход не продолжался. С суженым окном компакцию делает сам pi —
// вместе со штатным продолжением работы.
//
// Рычаг выключен по умолчанию: компакция меняет качество работы агента —
// включать её без явного запроса нельзя.
let contextLimit: number | undefined;

/** Тело файла настройки в каталоге конфига pi. */
function contextLimitFilePath(): string {
  return contextFilePath();
}

/** Перечитать настройку (env → файл). Дёшево: JSON в одну строку в agentDir. */
function refreshContextLimit(): number | undefined {
  const fromEnv = parseContextLimit(process.env.GOOGLE_CONTEXT_LIMIT);
  contextLimit = fromEnv.limit ?? loadContextLimitState(contextLimitFilePath()).limit;
  return contextLimit;
}

/** id чат-моделей google по каталогу pi — списком, без своих карточек. */
function googleModelIds(registry: { getModelsOfType?: (type: "chat", provider?: string) => readonly { id: string }[] }): string[] {
  const models = registry.getModelsOfType?.("chat", PROVIDER) ?? [];
  return models.map((model) => model.id);
}


// Представление ротации — один раз и только при выбранной модели google:
// на старте сессии (если она уже стоит) или при выборе модели.
let rotationIntroNotified = false;
function notifyRotationIntro(ui: { notify: Notifier }): void {
  if (rotationIntroNotified || !keyPool.hasSource()) return;
  rotationIntroNotified = true;
  const poolSize = keyPool.refresh().length;
  const state = keyRotationState.enabled ? t("rotationStateOn") : t("rotationStateOff");
  ui.notify(
    t("rotationIntro", { state, source: keyPool.describe(), count: poolSize }),
    "info",
  );
}

// ── Пул прокси Google (spec proxy-pool) ──────────────────────────
// Та же форма, что у пула ключей: один победивший источник (инлайн / файл /
// легаси-одиночка / egress.json), горячая перезагрузка, расширение файл не пишет.
const proxyPool = new ProxyPool({
  agentDir: dirname(agentFile(DEFAULT_PROXIES_FILE_NAME)),
  defaultPath: agentFile(DEFAULT_PROXIES_FILE_NAME),
  env: process.env as Record<string, string | undefined>,
  onWarn: (message) => proxyState.notify?.(message, "warning"),
});
const proxyRotator = new ProxyRotator();
// Тикет 04: общая память о карантинах между процессами pi (дети pi-subagents).
// Выключатель: GOOGLE_SHARED_PROXY=0 (те же falsey-токены, что у ключей).
// Подключается только когда источник — ПУЛ (легаси-одиночка живёт как сегодня).
function proxySharedStateEnabled(): boolean {
  return !/^(0|false|no|off)$/i.test(process.env.GOOGLE_SHARED_PROXY?.trim() ?? "");
}
let attachedSharedStateKey: string | undefined;
function syncProxySharedState(): void {
  const winning = proxyPool.winningSource();
  const isDirectEgress = winning?.kind === "egress" && winning.direct === true;
  if (winning && winning.kind !== "legacy" && !isDirectEgress && proxySharedStateEnabled()) {
    const sharedTarget = proxyPool.sharedStateTarget();
    if (sharedTarget) {
      const nextKey = `${sharedTarget.mode}:${sharedTarget.origin ?? ""}:${sharedTarget.path}`;
      if (attachedSharedStateKey !== nextKey) {
        proxyRotator.attachSharedState(sharedTarget.path, {
          mode: sharedTarget.mode,
          origin: sharedTarget.origin,
        });
        attachedSharedStateKey = nextKey;
      }
      return;
    }
  }
  if (attachedSharedStateKey !== undefined) {
    proxyRotator.detachSharedState();
    attachedSharedStateKey = undefined;
  }
}
syncProxySharedState();
const proxyRotationState = {
  enabled: (() => {
    const raw = process.env.GOOGLE_PROXY_ROTATION?.trim().toLowerCase();
    return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
  })(),
};
function proxyDirectFallbackEnabled(): boolean {
  const raw = process.env.GOOGLE_PROXY_FALLBACK_DIRECT?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function isEgressDirect(): boolean {
  const winning = proxyPool.winningSource();
  return winning?.kind === "egress" && winning.direct === true;
}

/** Пул (не легаси-одиночка и не explicit direct) задан — ставится кольцо. */
function proxyPoolActive(): boolean {
  const winning = proxyPool.winningSource();
  if (!winning || winning.kind === "legacy") return false;
  if (winning.kind === "egress" && winning.direct) return false;
  return true;
}

/** Display identity текущего эффективного pin (или «—»). */
function pinnedProxyDisplay(): string {
  const pin = proxyRotator.effectivePin();
  return pin ? maskProxy(pin) : t("proxyNonePinned");
}

// Представление кольца прокси — один раз и только при выбранной модели google
// (тикет 16: на Claude/OpenAI-сессиях расширение молчит).
let proxyPoolIntroNotified = false;
function notifyProxyPoolIntro(ui: { notify: Notifier }): void {
  // Легаси-одиночка представляется прежним proxyIntro — кольцо только для пула.
  if (proxyPoolIntroNotified || !proxyPoolActive()) return;
  proxyPoolIntroNotified = true;
  const pool = proxyPool.refresh();
  const errors = proxyPool.parseErrors();
  if (errors.length > 0 && pool.length === 0) {
    // Опечатка/socks в источнике — не «не настроен», а видимая ошибка (тикет 18).
    ui.notify(t("proxyPoolIntroParseErrors", { source: proxyPool.describe(), errors: errors.join("; ") }), "error");
    return;
  }
  proxyRotator.setPool(pool);
  const state = proxyRotationState.enabled ? t("proxyRingStateOn") : t("proxyRingStateOff");
  ui.notify(
    t("proxyPoolIntro", { state, source: proxyPool.describe(), count: pool.length, pin: pinnedProxyDisplay() }),
    "info",
  );
  // Story 23: часть записей не разобралась (socks/опечатка) — интро называет их
  // явно, даже когда пул в целом рабочий: ошибка не должна молчать.
  if (errors.length > 0) {
    ui.notify(t("proxyPoolIntroParseErrors", { source: proxyPool.describe(), errors: errors.join("; ") }), "warning");
  }
  void preflightProxy();
}

// Прокси-интро (тикет 16) — один раз и только при выбранной модели google:
// на старте сессии (если она уже стоит) или при выборе модели. На не-`google`
// сессиях расширение не должно проявляться (критерий приёмки №5).
let proxyIntroNotified = false;
function notifyProxyIntro(ui: { notify: Notifier }): void {
  // Тикет 18: ошибка разбора GOOGLE_PROXY тоже проявляется здесь —
  // при ней configured сброшен, и гейт вида `configured && url` её молча
  // проглатывал. Показываем один раз и только при выбранной google-модели.
  if (proxyIntroNotified) return;
  if (!proxyState.installError && !(proxyState.configured && proxyState.url)) return;
  proxyIntroNotified = true;
  if (proxyState.installError) {
    ui.notify(t("proxyNotEnabled", { error: proxyState.installError }), "error");
    return;
  }
  ui.notify(t("proxyIntro", { url: maskProxy(proxyState.url!) }), "info");
  void preflightProxy();
}

// ── Проверка пула ключей: `/google-ai-plus keys check` ─────────────────────────
// Проба идёт в обход ротации/повторов, но через ТОТ ЖЕ внутренний агент, что и
// чат (`getGoogleDirectDispatcher`): новый ProxyAgent открывает свежий TCP к
// прокси и на этой сети получает EHOSTUNREACH, пока keep-alive чата жив.
//
// Что именно проверяется, зависит от ключа и модели: «модель есть в /models»
// ничего не значит — квота живёт на уровне проекта. Поэтому проба настоящая
// (крошечный generateContent), а вердикт читается из тела: 429 с `limit: 0`
// отделяет «у модели нет free-квоты» от «квота этого ключа на сегодня выбрана».
type KeyCheckProbe = { outcome: KeyCheckOutcome; status?: number; error?: string };

/** Модель пробы по умолчанию: free tier у неё есть на всех проверенных ключах. */
const DEFAULT_PROBE_MODEL = "gemini-4-hydrogen";

async function probeKeyOnce(undici: any, dispatcher: unknown, modelId: string, key: string): Promise<KeyCheckProbe> {
  try {
    const res = await undici.request(`${GOOGLE_ORIGIN}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`, {
      method: "POST",
      dispatcher,
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "Reply with exactly: OK" }] }],
        // Мышление ест бюджет: 128 хватает на «OK» и на короткий thinking у flash-lite.
        generationConfig: { maxOutputTokens: 128 },
      }),
      headersTimeout: 30_000,
      bodyTimeout: 30_000,
    });
    const text = await res.body.text();
    const outcome = classifyKeyProbeStatus(res.statusCode, text);
    if (outcome === "unknown") debug("keys-check", `ключ ${maskKey(key)} — статус ${res.statusCode}`, {});
    return { outcome, status: res.statusCode };
  } catch (e) {
    const error = redactProxyCredentials(String(e)).slice(0, 120);
    debug("keys-check", `ключ ${maskKey(key)} — ${error}`, {});
    return { outcome: "unknown", error };
  }
}

/**
 * Параллельность проб. По умолчанию 4: ключи разные, поэтому минутные квоты
 * не сталкиваются, но общий прокси-выход — общий, и десяток параллельных
 * запросов через один туннель даёт таймауты вместо вердиктов. Медленные
 * прогоны (63 ключа ≈ 2 минуты) ускоряются `GOOGLE_PLUS_PROBE_CONCURRENCY`.
 */
export function probeConcurrency(): number {
  const raw = Number(process.env.GOOGLE_PLUS_PROBE_CONCURRENCY);
  if (!Number.isFinite(raw) || raw < 1) return 4;
  return Math.max(1, Math.min(8, Math.round(raw)));
}
async function checkKeyPool(modelId: string, keysToCheck: string[]): Promise<Map<string, KeyCheckProbe>> {
  ensureTransportInstalled();
  const { undici, error } = resolvePiUndici();
  if (!undici) throw new Error(error ?? "undici недоступен");
  const dispatcher = getGoogleDirectDispatcher();
  const results = new Map<string, KeyCheckProbe>();
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < keysToCheck.length) {
      const key = keysToCheck[cursor++];
      results.set(key, await probeKeyOnce(undici, dispatcher, modelId, key));
    }
  };
  await Promise.all(Array.from({ length: Math.min(probeConcurrency(), keysToCheck.length) }, worker));
  return results;
}

// ── Auth-оракул без генерации: `keys auth-check` ────────────────────────────
// `GET /v1beta/models?pageSize=1` валидирует ключ и ничего не генерирует:
// квота не тратится вовсе, что важно для пула из десятков ключей и для
// проверки после каждой вставки ключа.
type KeyAuthProbe = { outcome: KeyAuthOutcome; status?: number; error?: string };

async function probeKeyAuthOnce(undici: any, dispatcher: unknown, key: string): Promise<KeyAuthProbe> {
  try {
    const res = await undici.request(`${GOOGLE_ORIGIN}/v1beta/models?pageSize=1`, {
      method: "GET",
      dispatcher,
      headers: { "x-goog-api-key": key },
      headersTimeout: 20_000,
      bodyTimeout: 20_000,
    });
    const text = await res.body.text();
    const outcome = classifyKeyAuthProbe(res.statusCode, text);
    if (outcome === "unknown") debug("keys-auth", `ключ ${maskKey(key)} — статус ${res.statusCode}`, {});
    return { outcome, status: res.statusCode };
  } catch (e) {
    const error = redactProxyCredentials(String(e)).slice(0, 120);
    debug("keys-auth", `ключ ${maskKey(key)} — ${error}`, {});
    return { outcome: "unknown", error };
  }
}

/**
 * Прогон оракула по пулу. `dead` подтверждается второй пробой — ключи это
 * доступ, ложное удаление дороже повтора; `alive`/`unknown` дальше не дублируем.
 */
async function authCheckKeyPool(keysToCheck: string[]): Promise<Map<string, KeyAuthProbe>> {
  ensureTransportInstalled();
  const { undici, error } = resolvePiUndici();
  if (!undici) throw new Error(error ?? "undici недоступен");
  const dispatcher = getGoogleDirectDispatcher();
  const results = new Map<string, KeyAuthProbe>();
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < keysToCheck.length) {
      const key = keysToCheck[cursor++];
      let probe = await probeKeyAuthOnce(undici, dispatcher, key);
      if (probe.outcome === "dead") {
        await new Promise((resolve) => setTimeout(resolve, 300));
        probe = await probeKeyAuthOnce(undici, dispatcher, key);
      }
      results.set(key, probe);
    }
  };
  await Promise.all(Array.from({ length: Math.min(probeConcurrency(), keysToCheck.length) }, worker));
  return results;
}

function resolvePiUndici(): { undici?: any; error?: string } {
  const res = coreResolvePiUndici({ extraCandidates: [import.meta.url] });
  if (res.undici) return { undici: res.undici };
  return { error: res.error ?? t("proxyUndiciNotFound", { bases: t("basesNone") }) };
}

/** Транспорт активен по конфигурации (пул/прокси/ротация ключей/egress direct). */
function transportExpected(): boolean {
  return proxyPoolActive() || !!proxyState.url || keyPool.hasSource() || isEgressDirect();
}

/**
 * Гард против `/reload`: пи перезагружает расширения, но подмена глобального
 * диспетчера может не переехать в новое состояние runtime. Тогда обычные ходы
 * ещё идут (транспорт берётся из старой сборки), а отдельные пути — компакция со
 * своей авторизацией `_getSummarizationRequestAuth` — уходят **напрямую** и
 * получают `400 User location is not supported` с российского IP.
 *
 * Живой случай 2026-11-28: после `/reload` компакция упала гео-блоком, файл
 * состояния пула не обновлялся (гео-страж не в цепочке), полный перезапуск пи
 * починил. Проверка дешёвая (флаг на объекте диспетчера), поэтому стоит в
 * каждом `session_start`.
 */
function verifyTransportInstalled(): boolean {
  if (proxyState.installError || !transportExpected()) return false;
  const { undici } = resolvePiUndici();
  if (!undici) return false;
  if (isOurDispatcher(undici.getGlobalDispatcher())) return false;
  ensureTransportInstalled();
  const repaired = isOurDispatcher(undici.getGlobalDispatcher());
  debug("proxy-reinstalled", repaired ? "диспетчер был не наш — переустановлен" : "переустановка не дала эффекта", {});
  return repaired;
}

/** Метаданные маршрута для `DispatcherHub` (`/egress status`). */
function buildHubMeta(): Record<string, unknown> {
  const winning = proxyPool.winningSource();
  const ringMode = proxyPoolActive();
  const egressDirect = isEgressDirect();
  const pool = ringMode ? proxyPool.refresh() : [];
  if (ringMode) proxyRotator.setPool(pool);
  const pin = ringMode ? proxyRotator.effectivePin() : undefined;
  const legacyUrl = proxyState.configured && proxyState.url ? maskProxy(proxyState.url) : undefined;
  const source = ringMode
    ? proxyPool.describe()
    : egressDirect
      ? proxyPool.describe()
      : legacyUrl
        ? "GOOGLE_PROXY"
        : keyPool.hasSource()
          ? keyPool.describe()
          : "none";
  return {
    owner: "pi-google-ai-plus",
    provider: PROVIDER,
    source,
    sourceKind: winning?.kind ?? (legacyUrl ? "legacy" : "none"),
    pin: pin ? maskProxy(pin) : legacyUrl,
    poolCount: ringMode ? pool.length : legacyUrl ? 1 : 0,
    rotation: proxyRotationState.enabled,
    getStatus: () => {
      const now = Date.now();
      const currentRingMode = proxyPoolActive();
      const currentEgressDirect = isEgressDirect();
      const currentLegacyUrl = proxyState.configured && proxyState.url ? maskProxy(proxyState.url) : undefined;
      const exits = currentRingMode ? proxyRotator.statusFor(now) : [];
      const currentPin = currentRingMode
        ? proxyRotator.effectivePin()
        : currentLegacyUrl;
      const currentSource = currentRingMode
        ? proxyPool.describe()
        : currentEgressDirect
          ? proxyPool.describe()
          : currentLegacyUrl
            ? "GOOGLE_PROXY"
            : keyPool.hasSource()
              ? keyPool.describe()
              : "none";
      return {
        owner: "pi-google-ai-plus",
        provider: PROVIDER,
        source: currentSource,
        pin: currentPin ? maskProxy(currentPin) : undefined,
        rotation: proxyRotationState.enabled,
        poolCount: exits.length || (currentLegacyUrl ? 1 : 0),
        exits,
      };
    },
  };
}

/** Идемпотентная установка обёртки через DispatcherHub; безопасно вызывать перед каждым запросом. */
function ensureTransportInstalled(): void {
  if (proxyState.installError) return;
  const proxyReady = !!(proxyState.configured && proxyState.url);
  // Пул прокси (spec proxy-pool): кольцо ставится при пул-источнике;
  // легаси-одиночка идёт прежним путём `proxyUrl` (пул из одного).
  const ringMode = proxyPoolActive();
  const egressDirect = isEgressDirect();
  // Пул ключей (тикет 15): обёртка ставится и без прокси, если пул задан.
  const poolPresent = keyPool.hasSource();
  // Синхронизируем shared-state и пул при горячей перезагрузке egress.json.
  syncProxySharedState();
  if (ringMode) {
    proxyState.configured = true;
    proxyRotator.setPool(proxyPool.refresh());
  } else if (egressDirect) {
    proxyState.configured = false;
    proxyRotator.setPool([]);
  }
  if (!ringMode && !proxyReady && !poolPresent && !egressDirect) return; // без конфигурации поведение не меняется
  const { undici, error } = resolvePiUndici();
  if (!undici) {
    proxyState.installError = error;
    debug("proxy-install-error", "undici не найден", { error });
    return;
  }
  const DispatcherBase = undici.Dispatcher;
  const rotation = poolPresent
    ? {
        rotator: keyRotator,
        getPoolKeys: () => keyPool.refresh(),
        enabled: () => keyRotationState.enabled,
        maxAttempts: rotationMaxAttempts,
        // Бюджет повторов на 503 «high demand»: ручка рядом с транспортной.
        maxOverloadRetries: parseRetryAttempts(process.env.GOOGLE_OVERLOAD_RETRY_ATTEMPTS, MAX_OVERLOAD_RETRIES),
        onSwitch: (info: { from: string; to: string; status: number }) => {
          metrics.keySwitches++;
          debug("google-rotation-switch", `${maskKey(info.from)} → ${maskKey(info.to)}`, {
            from: maskKey(info.from),
            to: maskKey(info.to),
            status: info.status,
          });
          // Тикет 25 (pi-subagents): веер детей не должен заваливать
          // пользователя — не чаще одного уведомления в 5 с, подавленные
          // переключения суммируются и доезжают в следующем видимом.
          const nowMs = Date.now();
          if (nowMs - lastSwitchNotifyAt < 5_000) {
            suppressedSwitchCount++;
            return;
          }
          const more = suppressedSwitchCount;
          suppressedSwitchCount = 0;
          lastSwitchNotifyAt = nowMs;
          proxyState.notify?.(
            t("rotationSwitch", { status: info.status, from: maskKey(info.from), to: maskKey(info.to) }) +
              (more > 0 ? t("rotationSwitchMore", { count: more }) : ""),
            "info",
          );
        },
        onDeadKey: (key: string, status: number) => {
          metrics.deadKeys++;
          debug("google-rotation-dead", `ключ ${maskKey(key)} мёртв (${status})`, { ключ: maskKey(key), статус: status });
          proxyState.notify?.(
            t("rotationDeadKey", { status, key: maskKey(key) }),
            "warning",
          );
        },
        onBillingKey: (key: string, status: number) => {
          const hours = Math.round(BILLING_COOLDOWN_MS / 3_600_000);
          debug("google-rotation-billing", `у ключа ${maskKey(key)} кончились кредиты (${status})`, {
            ключ: maskKey(key),
            статус: status,
            карантин_ч: hours,
          });
          proxyState.notify?.(t("rotationBillingKey", { status, key: maskKey(key), hours }), "warning");
        },
        onExhausted: (info: { attempts: number; status: number }) => {
          debug("google-rotation-exhausted", `${info.attempts} попыток — пул исчерпан`, info);
          proxyState.notify?.(
            t("rotationExhausted", { status: info.status, attempts: info.attempts }),
            "warning",
          );
        },
        onCooldownWait: (ms: number) => {
          metrics.cooldownWaits++;
          const seconds = Math.max(1, Math.round(ms / 1000));
          debug("google-rotation-wait", `все ключи в кулдауне, жду ${ms} мс`, {});
          proxyState.notify?.(t("rotationCooldownWait", { seconds }), "info");
        },
        onOverloadRetry: (info: { status: number; delayMs: number; attempt: number; total: number }) => {
          const seconds = Math.max(1, Math.round(info.delayMs / 1000));
          debug(
            "google-rotation-overload",
            `503 «high demand»: пауза ${info.delayMs} мс, повтор ${info.attempt}/${info.total}`,
            { пауза_мс: info.delayMs, попытка: info.attempt },
          );
          journal("rotation-overload", `503 «high demand»: повтор ${info.attempt}/${info.total} через ${seconds} с`, {
            status: info.status,
            delayMs: info.delayMs,
            attempt: info.attempt,
            total: info.total,
          });
          proxyState.notify?.(
            t("rotationOverloadRetry", {
              status: info.status,
              seconds,
              attempt: info.attempt,
              total: info.total,
            }),
            "info",
          );
        },
        log: (stage: string, label: string, payload: unknown) => {
          debug(stage, label, payload);
          journal(stage, label, payload);
        },
      }
    : undefined;
  // Таймауты живого пути (исследование 10, §3): надзор — самый внутренний слой
  // каждого лука; предупреждения о битых env-ручках — одно на поле.
  const parsedTimeouts = parseRequestTimeouts(process.env);
  for (const warning of parsedTimeouts.warnings) {
    proxyState.notify?.(
      t("proxyTimeoutEnvInvalid", { name: warning.name, value: warning.value, ms: warning.usedMs }),
      "warning",
    );
  }
  const requestTimeouts: RequestTimeoutConfig = {
    headersTimeoutMs: parsedTimeouts.headersTimeoutMs,
    bodyTimeoutMs: parsedTimeouts.bodyTimeoutMs,
  };
  // Кольцо прокси: pick один на dispatch, весь внутренний круг ключей и
  // повторов — на том же выходе (pin-инвариант). Все per-href луки разделяют
  // ОДИН key-ротатор (`rotation` выше инжектится в каждый через stackInner).
  const proxyRing = ringMode
    ? {
        rotator: proxyRotator,
        getPoolHrefs: () => proxyPool.refresh(),
        rotationEnabled: () => proxyRotationState.enabled,
        directFallbackEnabled: proxyDirectFallbackEnabled,
        onPinSwitch: (info: { from?: string; to: string }) => {
          metrics.proxySwitches++;
          debug("proxy-pin-switch", `${info.from ?? "—"} → ${info.to}`, info);
        },
        onQuarantine: (info: { display: string; cooldownMs: number; detail: string; message: string }) => {
          debug("proxy-quarantine", `${info.display} — ${info.detail}, карантин ${info.cooldownMs} мс`, {});
          proxyState.preflightError ??= info.message;
          // Не спамим на веере: одно уведомление на display за сессию (дети
          // pi-subagents headless — уведомляет только родитель).
          if (notifiedQuarantines.has(info.display)) return;
          notifiedQuarantines.add(info.display);
          proxyState.notify?.(`pi-google-ai-plus: ${info.message}`, "error");
        },
        // Таймаут запроса на «модели × выходе» (исследование 10, §3): маршрут
        // обходится TTL, выход НЕ карантинится — зависание зависит от модели
        // (замер: один и тот же выход в одну минуту виснет на одной модели и
        // отвечает на другой). Одно уведомление на пару за сессию.
        onRouteTimeout: (info: { display: string; modelId: string; cooldownLeftMs: number }) => {
          metrics.routeTimeouts++;
          debug(
            "proxy-route-timeout",
            `${info.display} — таймаут запроса, модель ${info.modelId} обходит маршрут ${info.cooldownLeftMs} мс`,
            info,
          );
          const key = `${info.modelId}|${info.display}`;
          if (notifiedRouteTimeouts.has(key)) return;
          notifiedRouteTimeouts.add(key);
          proxyState.notify?.(
            t("proxyRouteTimeout", {
              host: info.display,
              model: info.modelId,
              seconds: Math.max(1, Math.round(info.cooldownLeftMs / 1000)),
            }),
            "warning",
          );
        },
        onDirectFallback: (allowed: boolean) => {
          if (proxyEmptyPoolNotified) return;
          proxyEmptyPoolNotified = true;
          debug("proxy-direct-fallback", allowed ? "пустой пул — direct по флагу" : "пустой пул — direct запрещён", {});
          proxyState.notify?.(
            t(allowed ? "proxyPoolEmptyDirect" : "proxyPoolEmptyNoDirect"),
            allowed ? "warning" : "error",
          );
        },
      }
    : undefined;
  const hub = getOrCreateDispatcherHub();
  const result = ensureDispatcherInstalled(
    {
      getGlobalDispatcher: () => undici.getGlobalDispatcher(),
      setGlobalDispatcher: (d) => undici.setGlobalDispatcher(d),
      Dispatcher: DispatcherBase,
      createProxyAgent: (url: URL) => {
        if ((url.protocol === "socks5:" || url.protocol === "socks:") && !undici.Socks5ProxyAgent) {
          throw new Error(t("proxySocksUnsupported", { display: maskProxy(url) }));
        }
        return createBareProxyAgent(undici as UndiciModuleLike, url.toString());
      },
      createRetryAgent: (agent, retryOptions) => new undici.RetryAgent(agent, retryOptions),
    },
    {
      proxyUrl: !ringMode && proxyReady ? proxyState.url : undefined,
      proxyPool: proxyRing,
      direct: egressDirect,
      requestTimeouts,
      rotation,
      hub,
      hubRouteId: "pi-google-ai-plus",
      hubPriority: HUB_PRIORITIES.SPECIALIZED_PROVIDER,
      hubMeta: buildHubMeta(),
      onObserved: (status, headers) => {
        metrics.noteResponse(status);
        debug("google-response", `status=${status}`, { status, headers });
        journal("google-response", `ответ ${status}`, { status });
      },
      onDiagnostic: (d: NimDiagnostic) => {
        debug("google-diagnostic", `status=${d.status}`, d);
        const key = `${d.status}:${lastGoogleModelId ?? "?"}`;
        const now = Date.now();
        const last = lastDiagnosticNotify.get(key);
        if (last !== undefined && now - last < 60_000) return;
        lastDiagnosticNotify.set(key, now);
        proxyState.notify?.(formatDiagnostic(d), "warning");
      },
      onProxyError: (message) => {
        debug("proxy-error", message, {});
        proxyState.preflightError ??= message;
        if (!proxyErrorNotified) {
          proxyErrorNotified = true;
          proxyState.notify?.(`pi-google-ai-plus: ${message}`, "error");
        }
      },
      retry: transportRetryEnabled()
        ? {
            ...TRANSPORT_RETRY,
            onRetryScheduled: (info) => {
              metrics.retries++;
              debug("google-retry", `статус=${info.status}, повтор ${info.attempt}, задержка ${info.delayMs} мс`, info);
              const seconds = Math.max(1, Math.round(info.delayMs / 1000));
              journal("google-retry", `повтор ${info.status} через ${seconds} с`, info);
              proxyState.notify?.(
                t("retryScheduled", {
                  status: info.status,
                  attempt: info.attempt + 1,
                  total: (info.status >= 500 ? TRANSPORT_RETRY.maxServerRetries : TRANSPORT_RETRY.maxRetries) + 1,
                  seconds,
                }),
                "info",
              );
            },
          }
        : undefined,
      // 503 внутри 200-стрима: Google присылает перегрузку чанком SSE, а не
      // статусом. HTTP-слой этого не видит (ответ уже 200), ротация тоже —
      // поэтому есть свой слой с буферизацией начала потока.
      inBandOverload: inBandRetryEnabled()
        ? {
            ...IN_BAND_OVERLOAD,
            onRetry: (info) => {
              metrics.retries++;
              const seconds = Math.max(1, Math.round(info.delayMs / 1000));
              journal("inband-overload", `503 в стриме: повтор ${info.attempt}/${info.total} через ${seconds} с`, info);
              proxyState.notify?.(
                t("retryScheduledInBand", { reason: "high demand", seconds, attempt: info.attempt, total: info.total }),
                "info",
              );
            },
            onExhausted: (info) => {
              journal("inband-overload-exhausted", `503 в стриме: ${info.attempts} повторов не помогли — отдаю ошибку пи`, info);
              proxyState.notify?.(t("retryInBandExhausted", { reason: "high demand", attempts: info.attempts }), "warning");
            },
            onMidStream: (info) => {
              proxyState.notify?.(t("inbandOverloadMidStream", { bytes: info.bytes }), "warning");
            },
            log: (stage: string, label: string, payload: unknown) => {
              debug(stage, label, payload);
              journal(stage, label, payload);
            },
          }
        : undefined,
      // Failover по выходам: connect-ошибка (Connect Timeout / ECONNRESET /
      // EHOSTUNREACH) на одном выходе — повтор на другом, а не ошибка хода.
      connectFailover:
        ringMode && connectFailoverEnabled()
          ? {
              ...CONNECT_FAILOVER,
              // Пул из одного выхода: переключаться некуда, повтор — трата времени.
              hasAlternatives: () => proxyPool.refresh().length > 1,
              onRetry: (info) => {
                metrics.retries++;
                journal("connect-failover", `выход недоступен (${info.detail}): повтор ${info.attempt}/${info.total}`, info);
                proxyState.notify?.(t("connectFailoverRetry", { detail: info.detail, attempt: info.attempt, total: info.total }), "info");
              },
              onExhausted: (info) => {
                journal("connect-failover-exhausted", `выходы недоступны (${info.detail}): ${info.attempts} попыток`, info);
                proxyState.notify?.(t("connectFailoverExhausted", { detail: info.detail, attempts: info.attempts }), "error");
              },
              log: (stage: string, label: string, payload: unknown) => {
                debug(stage, label, payload);
                journal(stage, label, payload);
              },
            }
          : undefined,
      // Гео-страж: Google блокирует вызовы по географии выхода (400 «User
      // location is not supported»). Слой читает тело ошибки и карантинит
      // выход, чтобы следующая попытка пи ушла через соседа. Ставится всегда,
      // когда есть прокси-пул: без него заблокированный выход пинится вечно.
      geoGuard: ringMode
        ? (href: string) => ({
            onBlocked: ({ display, detail }) => {
              metrics.geoBlocks++;
              proxyRotator.markConnectFailed(href);
              debug("geo-blocked", `выход ${display} заблокирован`, { detail });
              proxyState.notify?.(t("geoBlocked", { exit: display }), "warning");
            },
            log: (...args) => debug(...args),
          })
        : undefined,
    },
  );
  if (result.installed) {
    proxyState.installed = true;
    keyRotationState.installedWithRotation = !!rotation;
    debug(
      "proxy-installed",
      ringMode ? `(кольцо прокси: ${proxyPool.describe()})` : proxyReady ? maskProxy(proxyState.url!) : "(без прокси — ротация ключей)",
      { fallback: "предыдущий глобальный диспетчер", повтор: transportRetryEnabled(), ротация: !!rotation, кольцо: ringMode },
    );
  } else {
    debug(
      "proxy-install-skip",
      ringMode ? "(кольцо прокси)" : proxyReady ? maskProxy(proxyState.url!) : "(без прокси)",
      { already: result.already },
    );
  }
}

async function preflightProxy(): Promise<void> {
  if (proxyState.preflightDone) return;
  if (proxyPoolActive()) {
    // Story 22: префлайт бьёт ТОЛЬКО pin/первый — десять жилых CONNECT-ов не
    // должны блокировать выбор модели. Любой HTTP-ответ — выход достижим.
    proxyState.preflightDone = true;
    ensureTransportInstalled();
    const pin = proxyRotator.effectivePin();
    if (!pin) return;
    const { undici } = resolvePiUndici();
    const agent = getProxyEndpointAgent(pin);
    if (!undici || !agent) return;
    const display = maskProxy(pin);
    const startedAt = Date.now();
    try {
      const res = await undici.request(`${GOOGLE_ORIGIN}/v1beta/models`, {
        method: "GET",
        dispatcher: agent,
        headersTimeout: PROXY_PROBE_TIMEOUT_MS,
        bodyTimeout: PROXY_PROBE_TIMEOUT_MS,
      });
      await res.body.text();
      proxyRotator.markOk(pin, Date.now() - startedAt);
    } catch (e) {
      const cause = (e as { cause?: unknown } | null)?.cause ?? e;
      if (isProxyConnectError(e) || isProxyConnectError(cause)) {
        proxyRotator.markConnectFailed(pin);
        proxyState.preflightError = describeEndpointFailure(display, cause);
        // Не ошибка: выход в карантине, кольцо возьмёт соседа. Ошибкой это
        // выглядело при старте, когда pin ещё не знал о 407-стене.
        proxyState.notify?.(`${proxyState.preflightError} (${t("proxyPreflightRotated")})`, "warning");
      }
    }
    return;
  }
  if (!proxyState.configured || !proxyState.url) return;
  proxyState.preflightDone = true;
  try {
    // Любой HTTP-ответ — прокси достижим. Идём на `/v1beta/models` (200 без
    // авторизации), а не на корень: корень отдаёт 404, и наблюдатель не должен
    // показывать пользователю ложное предупреждение о мёртвой модели.
    await fetch(`${GOOGLE_ORIGIN}/v1beta/models`, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    const cause = (e as { cause?: unknown } | null)?.cause ?? e;
    if (isProxyConnectError(e) || isProxyConnectError(cause)) {
      proxyState.preflightError = describeProxyFailure(maskProxy(proxyState.url), cause);
      proxyState.notify?.(proxyState.preflightError, "error");
    }
  }
}

function initProxyFromEnv(): void {
  const winning = proxyPool.winningSource();
  if (winning && winning.kind === "egress" && winning.direct) {
    proxyRotator.setPool([]);
    proxyState.configured = false;
    debug("proxy-init", "egress direct", { source: proxyPool.describe() });
    ensureTransportInstalled();
    return;
  }
  if (winning && winning.kind !== "legacy") {
    // Пул (инлайн/файл): разбираем сейчас, чтобы ошибки/предупреждения доехали
    // до интро; кольцо ставится в ensureTransportInstalled.
    const hrefs = proxyPool.refresh();
    proxyRotator.setPool(hrefs);
    proxyState.configured = true;
    debug("proxy-init", "пул прокси", {
      source: proxyPool.describe(),
      count: hrefs.length,
      displays: hrefs.map((h) => maskProxy(h)),
      errors: proxyPool.parseErrors(),
    });
    ensureTransportInstalled();
    return;
  }
  // Легаси-одиночка (или ничего): байт-в-байт как сегодня.
  const parsed = parseProxyUrl(process.env.GOOGLE_PROXY);
  // Story 39: даже в отладочном логе userinfo не показываем.
  debug("proxy-init", "разбор GOOGLE_PROXY", {
    raw: process.env.GOOGLE_PROXY ? redactProxyCredentials(process.env.GOOGLE_PROXY) : "(не задана)",
    url: parsed.url ? maskProxy(parsed.url) : undefined,
    error: parsed.error,
  });
  if (parsed.error) {
    proxyState.configured = false;
    proxyState.installError = parsed.error;
    return;
  }
  if (parsed.url) {
    proxyState.configured = true;
    proxyState.url = parsed.url;
  }
  ensureTransportInstalled(); // ставится и без прокси, если задан пул ключей (тикет 15)
  // Ошибка разбора/установки показывается в notifyProxyIntro при выборе
  // google-модели (тикеты 16/18): здесь, на загрузке, UI-нотификатора ещё нет.
}

/**
 * Строка статус-бара для моделей `google`: модель, масштаб пула ключей и
 * закреплённый выход пула прокси. Thinking-план здесь не показывается
 * намеренно — его целиком ведёт встроенный адаптер пи (`thinkingLevelMap` из
 * каталога + `thinkingConfig` на проводе), расширение в пейлоад не лезет.
 * `undefined` очищает ключ для остальных провайдеров.
 */
function statusLine(ctx: ExtensionContext): string | undefined {
  const model = ctx.model;
  if (!model || model.provider !== PROVIDER) return undefined;
  const keys = keyPool.hasSource() ? `${keyPool.refresh().length}` : t("statusKeysPiOnly");
  const exit = proxyPoolActive()
    ? pinnedProxyDisplay()
    : proxyState.configured && proxyState.url
      ? maskProxy(proxyState.url)
      : t("statusExitDirect");
  return `g+ ${model.id} · ${t("statusKeysShort", { keys })} · ${exit}` +
    (contextLimit === undefined ? "" : ` · ctx ${formatTokenCount(contextLimit)}`);
}

export default function piGoogleAiPlus(pi: ExtensionAPI): void {
  // ── Прокси и диагностика (тикеты 10/11) ────────────────────────────────
  initProxyFromEnv();

  /** `compaction.reserveTokens` pi — столько окно получает сверху, чтобы порог был ровно `limit`. */
  const reserveTokens = (): number => {
    const settings = pi.getSettings() as { compaction?: { reserveTokens?: number } } | undefined;
    const value = settings?.compaction?.reserveTokens;
    return typeof value === "number" && value > 0 ? Math.round(value) : DEFAULT_RESERVE_TOKENS;
  };

  /**
   * Применить настройку к `models.json` и в живую сессию: без `refresh`+`setModel`
   * новая `contextWindow` не попадёт в текущую модель — pi держит объект модели
   * в состоянии агента и обновляет его только при смене модели.
   */
  const applyContextLimit = async (ctx: ExtensionContext): Promise<{ changed: boolean; conflicts: number }> => {
    const result = applyFiles(false);
    await ctx.modelRegistry.refresh({ allowNetwork: false });
    const current = ctx.model;
    if (current && current.provider === PROVIDER) {
      const fresh = ctx.modelRegistry.find(PROVIDER, current.id);
      if (fresh && fresh !== current) await pi.setModel(fresh);
    }
    return { changed: result.changed, conflicts: result.conflicts.length };
  };

  // ── Автоприменение оверрайдов (вариант «b», тикет 05) ──────────────────
  // Хука на чтение models.json в пи нет. Применяем на загрузке расширения —
  // пи перечитывает конфиг встроенным `refresh()` сразу после загрузки
  // расширений, поэтому оверрайды подхватываются уже в первой сессии.
  // `session_start` досвечивает результат и повторяет попытку при сбое.
  // Политика: пользовательские правки никогда не перезаписываются без `force`.
  let factoryApplied = false;
  try {
    if (loadState()?.enabled !== false) {
      factoryApplied = applyFiles(false).changed;
    }
  } catch {
    // session_start повторит и сообщит об ошибке.
  }

  pi.on("session_start", async (_event, ctx) => {
    // Проверка транспорта до всего остального: после `/reload` запросы мимо
    // кольца дают `400 User location is not supported` (как на компакции).
    if (verifyTransportInstalled() && ctx.hasUI) {
      ctx.ui.notify(t("transportReinstalled"), "warning");
    }
    refreshContextLimit();
    // Лимит контекста: дописать новые модели в список (новая модель в каталоге
    // или файл v1 без списка) и применить. Без этого рычаг молча перестал бы
    // действовать на новые модели — он живёт в `contextWindow` каждой модели.
    const stored = loadContextLimitState(contextFilePath());
    if (stored.limit !== undefined) {
      const union = [...new Set([...stored.models, ...googleModelIds(ctx.modelRegistry)])];
      if (union.length !== stored.models.length) {
        try {
          saveContextLimitState(contextFilePath(), { limit: stored.limit, reserve: stored.reserve, models: union });
          await applyContextLimit(ctx);
          debug("context-limit", `список моделей обновлён: ${union.length}`, { limit: stored.limit });
        } catch (error) {
          debug("context-limit", `применение на старте сорвалось: ${error instanceof Error ? error.message : String(error)}`, {});
        }
      }
    }
    if (ctx.hasUI) {
      proxyState.notify = (message, type) => ctx.ui.notify(message, type);
      // Третий уровень автодополнения `proxy pin <id>`: id текущего пула.
      setDynamicPinIds(proxyPinIds);
      // Tab после `/google-ai-plus ` в TUI идёт с force=true и минует
      // getArgumentCompletions (файлы вместо подкоманд). Перехват сверху.
      ctx.ui.addAutocompleteProvider((current) => ({
        async getSuggestions(lines, cursorLine, cursorCol, options) {
          const text = (lines[cursorLine] ?? "").slice(0, cursorCol);
          const ours = googleAiPlusArgSuggestions(text);
          if (ours) return ours;
          return current.getSuggestions(lines, cursorLine, cursorCol, options);
        },
        applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
          return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
        },
        shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
          return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
        },
      }));
    }
    // Пи мог пересоздать глобальный диспетчер до загрузки расширения.
    ensureTransportInstalled();
    // Прокси и ротация представляются только при выбранной модели google (тикет 16).
    if (ctx.hasUI && ctx.model?.provider === PROVIDER) {
      notifyProxyPoolIntro(ctx.ui);
      notifyProxyIntro(ctx.ui);
      notifyRotationIntro(ctx.ui);
    }
    try {
      if (loadState()?.enabled === false) return; // погашено откатом
      const result = applyFiles(false);
      if (result.changed) {
        await ctx.modelRegistry.refresh({ allowNetwork: false });
      }
      if (!ctx.hasUI) return;
      if (result.changed || factoryApplied) {
        ctx.ui.notify(
          t("applyAutoApplied", { overrides: result.summary.overrideIds.length, models: result.summary.modelIds.length }),
          "info",
        );
      }
      factoryApplied = false;
      for (const conflict of result.conflicts) {
        ctx.ui.notify(
          t("applyConflictSkipped", {
            providerId: conflict.providerId,
            modelId: conflict.modelId,
            kind: conflict.kind,
            reason: conflict.reason,
          }),
          "warning",
        );
      }
    } catch (e) {
      if (ctx.hasUI) {
        ctx.ui.notify(t("applyAutoFailed", { error: e instanceof Error ? e.message : String(e) }), "error");
      }
    }
  });

  // ── Интерактивная статус-строка: выбор модели и смена уровня ─────────────
  pi.on("model_select", (event, ctx) => {
    refreshContextLimit();
    if (!ctx.hasUI) return;
    ctx.ui.setStatus("google-ai-plus", statusLine(ctx));
    if (event.model.provider !== PROVIDER) {
      // При уходе на другой провайдер модельный контекст google сбрасывается,
      // чтобы фоновые запросы без модели не приписывались старой модели.
      lastGoogleModelId = undefined;
      return;
    }
    notifyProxyPoolIntro(ctx.ui);
    notifyProxyIntro(ctx.ui);
    notifyRotationIntro(ctx.ui);
  });

  pi.on("thinking_level_select", (_event, ctx) => {
    if (!ctx.hasUI || ctx.model?.provider !== PROVIDER) return;
    ctx.ui.setStatus("google-ai-plus", statusLine(ctx));
  });

  // ── Поведение — кодом: расширение НЕ правит пейлоад ─────────────────────
  // Встроенный адаптер `google-generative-ai` пи уже умеет всё, что нужно
  // модели: `thinkingLevel`/`thinkingBudget` из `thinkingLevelMap` каталога,
  // `thoughtSignature`, system instruction, tool calling. Живой замер 2026-11-26
  // (payload capture на всех уровнях, весь каталог) не нашёл ни одной формы,
  // которую Google отвергает, поэтому хука трансформации здесь нет.
  // Отсутствие — измеренный результат, а не недоделка: `test/entry-wire.test.ts`
  // краснеет, если кто-то добавит сюда правку пейлоада.
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx.model?.provider !== PROVIDER) return; // (5) другие провайдеры не трогаем
    lastGoogleModelId = ctx.model.id;
    // Пи пересоздаёт глобальный диспетчер при /reload и смене настроек —
    // переустанавливаем обёртку лениво перед каждым запросом (идемпотентно).
    ensureTransportInstalled();
    if (ctx.hasUI) ctx.ui.setStatus("google-ai-plus", statusLine(ctx));
    debug("request-before", `${ctx.model.id} level=${ctx.thinkingLevel}`, event.payload);
    return undefined;
  });

  // ── Динамические предупреждения + диагностика 429/5xx ────────────────────
  // Внимание: событие не стреляет на ошибках (404/410/429 минуют хук) — см. тикет 05.
  pi.on("after_provider_response", (event, ctx) => {
    if (ctx.model?.provider !== PROVIDER) return;
    debug("response", `${ctx.model.id} status=${event.status}`, {
      status: event.status,
      headers: event.headers,
    });
    if (!ctx.hasUI) return;
    const { status } = event;
    if (status < 400) return;
    const modelId = ctx.model.id;
    const requestId = findRequestId(event.headers);
    const ref = requestId ? t("respRef", { id: requestId }) : "";
    if (status === 429) {
      const retryAfter = event.headers?.["retry-after"];
      ctx.ui.notify(
        t("respRateLimit", {
          modelId,
          retryAfter: retryAfter ? t("respRateLimitRetryAfter", { value: retryAfter }) : t("respRateLimitNoHeader"),
          ref,
        }),
        "warning",
      );
    } else if (status === 404 || status === 410) {
      ctx.ui.notify(t("respError", { status, modelId, ref }), "warning");
    } else {
      ctx.ui.notify(t("respErrorPlain", { status, modelId, ref }), "warning");
    }
  });

  // ── Обрыв потока без finish_reason ──────────────────────────────────────
  // Сервер обрывает SSE посреди генерации (часто на длинном thinking-выводе):
  // pi-ai бросает «Stream ended without finish_reason». Пи ретраит её сам
  // (паттерн «ended without» в его каталоге), поэтому `message_end` с такой
  // ошибкой означает: повторы исчерпаны, ответ усечён. Транспортный слой тут
  // бессилен — контент уже у пи, прозрачный повтор удвоил бы вывод. Остаётся
  // наблюдаемость: счётчик в /google-ai-plus status, отладочный лог и одно
  // дросселированное уведомление с подсказкой (уровень мышления / выход прокси).
  pi.on("message_end", (event, ctx) => {
    if (ctx.model?.provider !== PROVIDER) return;
    if (isTruncatedStreamError(event.message)) {
      metrics.truncatedStreams++;
      const message = event.message as { errorMessage?: string };
      debug("stream-truncated", `${ctx.model.id}: ${message.errorMessage}`, {});
      if (!ctx.hasUI) return;
      const now = Date.now();
      const last = lastTruncatedNotify.get(ctx.model.id);
      if (last !== undefined && now - last < 60_000) return;
      lastTruncatedNotify.set(ctx.model.id, now);
      ctx.ui.notify(t("streamTruncated", { modelId: ctx.model.id }), "warning");
      return;
    }
    // ── Дегенеративный вывод при HTTP 200 (исследование 06, §3–4) ────────────
    // Поток не оборван, finish_reason есть, но содержимое — коллапс повторений,
    // утечка special-токена или пустой ответ при `stop`. Транспорт бессилен
    // (контент уже у пи), поэтому уровень тот же, что у обрыва: наблюдение,
    // счётчик в /google-ai-plus status, одно дросселированное уведомление.
    const source = toDegenerateSource(event.message as never);
    if (!source) return;
    const verdict: DegenerateVerdict = classifyDegenerate(source);
    if (verdict.kind === "ok") return;
    metrics.degenerateResponses++;
    debug("degenerate-response", `${ctx.model.id}: ${verdict.kind}`, verdict);
    if (!ctx.hasUI) return;
    const now = Date.now();
    const last = lastDegenerateNotify.get(ctx.model.id);
    if (last !== undefined && now - last < 60_000) return;
    lastDegenerateNotify.set(ctx.model.id, now);
    const modelId = ctx.model.id;
    if (verdict.kind === "collapse") {
      const where = t(verdict.where === "text" ? "degenerateWhereText" : "degenerateWhereThinking");
      ctx.ui.notify(t("degenerateCollapse", { modelId, where }), "warning");
    } else if (verdict.kind === "token-leak") {
      ctx.ui.notify(t("degenerateTokenLeak", { modelId, token: verdict.token }), "warning");
    } else if (verdict.kind === "empty-stop") {
      ctx.ui.notify(t("degenerateEmptyStop", { modelId }), "warning");
    } else {
      // empty-length: честная нехватка бюджета — не брак, а подсказка.
      ctx.ui.notify(t("degenerateEmptyLength", { modelId }), "info");
    }
  });

  // ── Обработчики подкоманд (тикет 24): регистрация одной командой ниже ──
  // ── (4) Метаданные — данными: применение/откат оверрайдов ────────────────
  const cmdApply = async (args: string | undefined, ctx: Parameters<Parameters<typeof pi.registerCommand>[1]["handler"]>[1]) => {
      try {
        const force = /\bforce\b/i.test(args ?? "");
        const result = applyFiles(force);
        for (const conflict of result.conflicts) {
          ctx.ui.notify(
            t("applyConflictHead", {
              providerId: conflict.providerId,
              modelId: conflict.modelId,
              kind: conflict.kind,
              reason: conflict.reason,
            }) + (force ? t("applyConflictOverwritten") : t("applyConflictPending")),
            "warning",
          );
        }
        if (result.changed) {
          await ctx.modelRegistry.refresh({ allowNetwork: false });
          ctx.ui.notify(
            t("applyApplied", {
              overrides: result.summary.overrideIds.length,
              models: result.summary.modelIds.length,
              path: modelsJsonPath(),
              ledger: stateFilePath(),
            }),
            "info",
          );
          return;
        }
        ctx.ui.notify(
          result.conflicts.length > 0 ? t("applyNothingConflicts") : t("applyUpToDate"),
          "info",
        );
      } catch (e) {
        ctx.ui.notify(t("applyFailed", { error: e instanceof Error ? e.message : String(e) }), "error");
      }
  };

  const cmdRollback = async (_args: string | undefined, ctx: Parameters<Parameters<typeof pi.registerCommand>[1]["handler"]>[1]) => {
      try {
        const result = rollbackFiles();
        if (!result.hadState) {
          ctx.ui.notify(t("rollbackNothing"), "info");
          return;
        }
        for (const k of result.kept) {
          ctx.ui.notify(
            t("rollbackKept", { providerId: k.providerId, modelId: k.modelId, kind: k.kind }),
            "warning",
          );
        }
        if (result.changed) {
          await ctx.modelRegistry.refresh({ allowNetwork: false });
          ctx.ui.notify(
            t("rollbackRemoved", { count: result.removed.length }),
            "info",
          );
          return;
        }
        ctx.ui.notify(t("rollbackClean"), "info");
      } catch (e) {
        ctx.ui.notify(t("rollbackFailed", { error: e instanceof Error ? e.message : String(e) }), "error");
      }
  };

  // ── Диагностика: что видит хук ────────────────────────────────────────────
  const cmdStatus = async (_args: string | undefined, ctx: Parameters<Parameters<typeof pi.registerCommand>[1]["handler"]>[1]) => {
      const auto = loadState()?.enabled === false ? t("statusAutoOff") : t("statusAutoOn");
      // Тикет 18: при битом разборе configured сброшен — показываем ошибку,
      // а не «не настроен», чтобы опечатка в переменной не молчала.
      // Story 18 (proxy-pool): заголовок называет pin и count; полное кольцо —
      // только в панели `/google-ai-plus proxy`.
      const proxy = proxyPoolActive()
        ? t(proxyState.installed ? "statusProxyPoolInstalled" : "statusProxyPool", {
            rotation: proxyRotationState.enabled ? t("proxyRingStateOn") : t("proxyRingStateOff"),
            source: proxyPool.describe(),
            count: proxyPool.refresh().length,
            pin: pinnedProxyDisplay(),
          }) +
          (proxyState.preflightError ? ` — ${proxyState.preflightError}` : "") +
          // Story 23: ошибки разбора видны и в status, не только в панели.
          (proxyPool.parseErrors().length > 0
            ? ` — ${t("proxyPanelParseErrors", { errors: proxyPool.parseErrors().join("; ") }).replace(/^; /, "")}`
            : "")
        : proxyState.configured && proxyState.url
          ? proxyState.installError
            ? t("statusProxyInstallError", { url: maskProxy(proxyState.url), error: redactProxyCredentials(proxyState.installError) })
            : proxyState.preflightError
              ? t("statusProxyPreflightError", { url: maskProxy(proxyState.url), error: redactProxyCredentials(proxyState.preflightError) })
              : proxyState.installed
                ? t("statusProxyInstalled", { url: maskProxy(proxyState.url) })
                : t("statusProxyPlain", { url: maskProxy(proxyState.url) })
          : proxyState.installError
            ? t("statusProxyInstallError", { url: "?", error: redactProxyCredentials(proxyState.installError) })
            : t("statusProxyNotConfigured");
      const retryState = (proxyState.configured && proxyState.url) || proxyPoolActive() || keyPool.hasSource()
        ? transportRetryEnabled()
          ? t("statusRetryOn", { count: TRANSPORT_RETRY.maxServerRetries })
          : t("statusRetryOff")
        : undefined;
      const metricsState = metricsSummary();
      const rotationState = keyPool.hasSource()
        ? t(keyRotationState.enabled ? "statusRotationOn" : "statusRotationOff", {
            source: keyPool.describe(),
            count: keyPool.refresh().length,
          })
        : t("statusRotationNoPool");
      const model = ctx.model;
      // Хвост журнала транспорта — единственный след после пика 503/429.
      const tail = formatTransportTail(2);
      const journalState = tail ? t("statusJournalTail", { tail }) : undefined;
      const tailSuffix = journalState ? `; ${journalState}` : "";
      if (!model || model.provider !== PROVIDER) {
        ctx.ui.notify(
          `pi-google-ai-plus (${auto}; ${proxy}${retryState ? `; ${retryState}` : ""}; ${rotationState}; ${metricsState}${tailSuffix}): ${t("statusNotNvidia", { model: model ? `${model.provider}/${model.id}` : "none" })}`,
          "info",
        );
        return;
      }
      const level = ctx.thinkingLevel;
      ctx.ui.notify(
        `pi-google-ai-plus (${auto}; ${proxy}${retryState ? `; ${retryState}` : ""}; ${rotationState}; ${metricsState}${tailSuffix}): ${t("statusModel", {
          modelId: model.id,
          level: ctx.thinkingLevel ?? "?",
          exit: proxyPoolActive()
            ? pinnedProxyDisplay()
            : proxyState.configured && proxyState.url
              ? maskProxy(proxyState.url)
              : t("statusExitDirect"),
          keys: keyPool.refresh().length,
        })}${tailSuffix}`,
        "info",
      );
  };

  // ── Пул ключей Google (тикеты 15/23) ────────────────────────────────────
  const cmdKeys = async (args: string | undefined, ctx: Parameters<Parameters<typeof pi.registerCommand>[1]["handler"]>[1]) => {
      const arg = (args ?? "").trim().toLowerCase();
      // Белый список деривится из каталога команд, а не дублируется вручную:
      // новый аргумент в commands.ts не должен молча попадать в «неизвестные»
      // (так сломались auth-check и cleanup-dead).
      const knownArgs = (googleAiPlusCommands().find((c) => c.name === "keys")?.args ?? []).map((a) => a.name.trimEnd());
      if (arg && !knownArgs.includes(arg)) {
        const list = (googleAiPlusCommands().find((c) => c.name === "keys")?.args ?? [])
          .map((a) => `${a.name} — ${a.description}`)
          .join("; ");
        ctx.ui.notify(t("cmdKeysUnknown", { command: arg, list }), "info");
        return;
      }
      if (arg === "check") {
        // Проверка пула по выбранной модели google; если выбрана чужая —
        // по DEFAULT_PROBE_MODEL (понятный дефолт вместо «нет модели»).
        const model = ctx.model && ctx.model.provider === PROVIDER ? ctx.model : undefined;
        const probeModelId = model?.id ?? DEFAULT_PROBE_MODEL;
        const poolKeys = keyPool.refresh();
        if (poolKeys.length === 0) {
          ctx.ui.notify(t("keysPoolNotSet", { file: agentFile(DEFAULT_KEYS_FILE_NAME) }), "info");
          return;
        }
        ctx.ui.notify(t("keysCheckStart", { count: poolKeys.length, modelId: probeModelId }), "info");
        const startedAt = Date.now();
        try {
          const results = await checkKeyPool(probeModelId, poolKeys);
          const groups: Record<KeyCheckOutcome, string[]> = { ok: [], dead: [], quota: [], noaccess: [], geo: [], busy: [], unknown: [] };
          const unknownProbes: KeyCheckProbe[] = [];
          for (const [key, probe] of results) {
            groups[probe.outcome].push(key);
            if (probe.outcome === "unknown") unknownProbes.push(probe);
          }
          // Мёртвые сразу помечаем в ротаторе — сессия их больше не трогает.
          for (const key of groups.dead) keyRotator.markDead(key);
          const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
          const deadList = groups.dead.length > 0 ? t("keysCheckDeadList", { ids: groups.dead.map(maskKey).join(", ") }) : "";
          const sample = keyCheckUnknownSample(unknownProbes);
          const unknownHint = sample ? t("keysCheckUnknownHint", { sample }) : "";
          ctx.ui.notify(
            t(
              "keysCheckSummary",
              keyCheckSummaryParams({
                modelId: probeModelId,
                seconds,
                counts: {
                  ok: groups.ok.length,
                  dead: groups.dead.length,
                  quota: groups.quota.length,
                  noaccess: groups.noaccess.length,
                  geo: groups.geo.length,
                  busy: groups.busy.length,
                  unknown: groups.unknown.length,
                },
                deadList,
                unknownHint,
              }),
            ),
            groups.dead.length > 0 || (groups.unknown.length > 0 && groups.ok.length === 0) ? "warning" : "info",
          );
        } catch (e) {
          ctx.ui.notify(t("keysCheckFailed", { error: redactProxyCredentials(e instanceof Error ? e.message : String(e)) }), "error");
        }
        return;
      }
      if (arg === "auth-check" || arg === "cleanup-dead") {
        // Исследование 09: ключ проверяется БЕЗ генерации — авторизация в Google API
        // идёт раньше резолва chat-функции. `cleanup-dead` дополнительно вычищает
        // мёртвые из пул-файла (резерв рядом, права 0600); инлайн-источник
        // окружения не трогает — его нечем переписать.
        const cleanup = arg === "cleanup-dead";
        const poolKeys = keyPool.refresh();
        if (poolKeys.length === 0) {
          ctx.ui.notify(t("keysPoolNotSet", { file: agentFile(DEFAULT_KEYS_FILE_NAME) }), "info");
          return;
        }
        if (cleanup && !keyPool.fileSource()) {
          ctx.ui.notify(t("keysCleanupNoFile", { source: keyPool.describe() }), "error");
          return;
        }
        const startedAt = Date.now();
        ctx.ui.notify(t("keysAuthStart", { count: poolKeys.length }), "info");
        try {
          const results = await authCheckKeyPool(poolKeys);
          const groups: Record<KeyAuthOutcome, string[]> = { alive: [], dead: [], unknown: [] };
          for (const [key, probe] of results) groups[probe.outcome].push(key);
          // Мёртвые сразу помечаем в ротаторе — сессия их больше не трогает.
          for (const key of groups.dead) keyRotator.markDead(key);
          const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
          const deadList = groups.dead.length > 0 ? t("keysCheckDeadList", { ids: groups.dead.map(maskKey).join(", ") }) : "";
          if (!cleanup) {
            ctx.ui.notify(
              t("keysAuthSummary", {
                seconds,
                alive: groups.alive.length,
                dead: groups.dead.length,
                unknown: groups.unknown.length,
                deadList,
              }),
              groups.dead.length > 0 ? "warning" : "info",
            );
            return;
          }
          // cleanup-dead: перечитываем файл, чтобы удалить ИСХОДНЫЕ записи
          // (сохраняя порядок), а не резолвы из ротации.
          const file = keyPool.fileSource();
          if (!file) {
            ctx.ui.notify(t("keysCleanupNoFile", { source: keyPool.describe() }), "error");
            return;
          }
          const parsed = parseKeysFileContent(readFileSync(file, "utf8"));
          if (!parsed.keys) {
            ctx.ui.notify(t("keysCheckFailed", { error: parsed.error ?? "?" }), "error");
            return;
          }
          const outcomeByResolved = new Map<string, KeyAuthOutcome>();
          for (const [key, probe] of results) outcomeByResolved.set(key, probe.outcome);
          const entries: KeyCleanupEntry[] = parsed.keys.map((rawEntry) => {
            const isLiteral =
              !rawEntry.startsWith("$") &&
              (rawEntry.startsWith("AIza") || rawEntry.startsWith("AQ."));
            const resolved = isLiteral ? rawEntry : interpolateEnvValue(rawEntry, process.env);
            return { raw: rawEntry, probeKey: resolved, outcome: resolved ? outcomeByResolved.get(resolved) : undefined };
          });
          const plan = planKeyCleanup(entries);
          // Гварды проверяем ДО записи: отказ — файл не трогаем.
          if (plan.refusal === "too-many-dead") {
            ctx.ui.notify(t("keysCleanupRefusedTooMany", { dead: plan.droppedCount, probed: plan.probedCount }), "error");
            return;
          }
          if (plan.refusal === "empty-result") {
            ctx.ui.notify(t("keysCleanupRefusedEmpty"), "error");
            return;
          }
          if (plan.droppedCount === 0) {
            ctx.ui.notify(t("keysCleanupNoneDead"), "info");
            return;
          }
          const backup = `${file}.bak-${Date.now()}`;
          copyFileSync(file, backup);
          chmodSync(backup, 0o600);
          writeFileSync(file, `${JSON.stringify({ keys: plan.keep }, null, 2)}\n`, { mode: 0o600 });
          chmodSync(file, 0o600);
          ctx.ui.notify(t("keysCleanupApplied", { removed: plan.droppedCount, kept: plan.keep.length, backup }), "info");
        } catch (e) {
          ctx.ui.notify(t("keysCheckFailed", { error: redactProxyCredentials(e instanceof Error ? e.message : String(e)) }), "error");
        }
        return;
      }
      if (arg === "off" || arg === "on") {
        keyRotationState.enabled = arg === "on";
        ctx.ui.notify(
          t("rotationToggled", { state: arg === "on" ? t("rotationToggledOn") : t("rotationToggledOff") }),
          "info",
        );
        return;
      }
      const poolKeys = keyPool.refresh();
      if (!keyPool.hasSource() && poolKeys.length === 0) {
        ctx.ui.notify(
          t("keysPoolNotSet", { file: agentFile(DEFAULT_KEYS_FILE_NAME) }),
          "info",
        );
        return;
      }
      const piKey = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER).catch(() => undefined);
      const ring = [...(piKey ? [piKey] : []), ...poolKeys.filter((k) => k !== piKey)];
      const now = Date.now();
      // Кулдауны — на пару (ключ, модель): показываем состояние для текущей модели.
      const displayModel = ctx.model?.provider === PROVIDER ? ctx.model.id : undefined;
      const rows = keyRotator.statusFor(ring, now, displayModel).map((row, index) => {
        const piMark = index === 0 && piKey ? t("keysPiKeyMark") : "";
        const state =
          row.state === "dead"
            ? t("keysStateDead")
            : row.state === "cooldown"
              ? t("keysStateCooldown", { seconds: Math.max(1, Math.round(row.cooldownLeftMs / 1000)) })
              : row.active
                ? t("keysStateActive")
                : t("keysStateReady");
        return `${row.masked}${piMark} — ${state}`;
      });
      const rotation = keyRotationState.enabled ? t("rotationStateOn") : t("rotationStateOff");
      const installedHint =
        !keyRotationState.installedWithRotation && proxyState.installed
          ? t("keysInstalledWithoutRotation")
          : "";
      ctx.ui.notify(
        t("keysStatusSummary", {
          state: rotation,
          source: keyPool.describe(),
          count: poolKeys.length,
          rows: rows.join("; ") + (rows.length > 0 ? "; " : ""),
          hint: installedHint ? `${installedHint}; ${metricsSummary()}` : metricsSummary(),
        }),
        "info",
      );
  };

  // ── Пул прокси Google (spec proxy-pool): `/google-ai-plus proxy …` ────────
  // TUI-панель настроек (сестра `keys`): файл пула остаётся пользовательским,
  // глаголы мутируют только состояние сессии (pin, кольцо, побочный эффект check).
  const proxyPanelText = (): string => {
    const pool = proxyPool.refresh();
    proxyRotator.setPool(pool);
    if (!proxyPool.hasSource() && pool.length === 0) {
      return t("proxyPoolNotSet", { file: agentFile(DEFAULT_PROXIES_FILE_NAME) });
    }
    const now = Date.now();
    const errors = proxyPool.parseErrors();
    if (pool.length === 0 && errors.length > 0) {
      // Ошибка разбора — не «не настроен» (тикет 18): показываем её явно.
      return t("proxyPoolIntroParseErrors", { source: proxyPool.describe(), errors: errors.join("; ") });
    }
    const statuses = proxyRotator.statusFor(now);
    const rows = statuses.map((row) => {
      const state =
        row.state === "cooldown"
          ? t("proxyRowCooldown", { seconds: Math.max(1, Math.round(row.cooldownLeftMs / 1000)) })
          : t("proxyRowReady");
      const pinnedMark = row.pinned ? t("proxyRowPinnedMark") : "";
      const latency = row.lastLatencyMs !== undefined ? t("proxyRowLatency", { ms: row.lastLatencyMs }) : "";
      return `${row.display}${pinnedMark} — ${state}${latency}`;
    });
    const pin = proxyRotator.effectivePin();
    const pinLatency = statuses.find((s) => s.pinned)?.lastLatencyMs;
    const edit = t("proxyPanelEdit", { source: proxyPool.describe() });
    const metricsPart = metrics.proxySwitches > 0 ? t("proxyPanelMetrics", { n: metrics.proxySwitches }) : "";
    const parsePart = errors.length > 0 ? t("proxyPanelParseErrors", { errors: errors.join("; ") }) : "";
    const state = proxyRotationState.enabled ? t("proxyRingStateOn") : t("proxyRingStateOff");
    return t("proxyPanelSummary", {
      state,
      source: proxyPool.describe(),
      count: pool.length,
      pin: pin ? maskProxy(pin) : t("proxyNonePinned"),
      pinLatency: pinLatency !== undefined ? t("proxyRowLatency", { ms: pinLatency }) : "",
      rows: rows.length > 0 ? rows.join("; ") : t("proxyPanelEmptyRows"),
      edit,
      metrics: metricsPart,
      parseErrors: parsePart,
    });
  };

  /** Display identity пула для автодополнения `proxy pin <id>`. */
  const proxyPinIds = (): Array<{ id: string; description: string }> => {
    const pool = proxyPool.refresh();
    proxyRotator.setPool(pool);
    const now = Date.now();
    return proxyRotator.statusFor(now).map((row) => ({
      id: row.display,
      description:
        row.state === "cooldown"
          ? t("proxyRowCooldown", { seconds: Math.max(1, Math.round(row.cooldownLeftMs / 1000)) })
          : t("proxyRowReady"),
    }));
  };

  /**
   * Одна проба `proxy check`: `GET /v1beta/models?pageSize=1` через агент
   * конкретного выхода. Ключ обязателен: без него Google отвечает одинаковым
   * 403 «Permission denied» и с заблокированного, и с чистого выхода, то есть
   * гео-блок неотличим от нормы. С ключом list-метод не генерирует и не тратит
   * квоту, но разница видна: 200/429 — выход годен, «User location is not
   * supported» — выход бесполезен для этого API (`geo`).
   */
  const probeProxyEndpoint = async (
    undici: { request: (url: string, init: unknown) => Promise<{ statusCode: number; body: { text(): Promise<string> } }> },
    endpoint: ProxyProbeEndpoint,
    probeKey: string | undefined,
  ): Promise<ProxyProbeAttempt> => {
    try {
      const agent = getProxyEndpointAgent(endpoint.href);
      if (!agent) return { error: new Error("no agent") };
      const res = await undici.request(`${GOOGLE_ORIGIN}/v1beta/models?pageSize=1`, {
        method: "GET",
        dispatcher: agent,
        headers: probeKey ? { "x-goog-api-key": probeKey } : undefined,
        headersTimeout: PROXY_PROBE_TIMEOUT_MS,
        bodyTimeout: PROXY_PROBE_TIMEOUT_MS,
      });
      const body = await res.body.text();
      // Любой HTTP-ответ — выход достижим (story 13: проба про выход, не про auth),
      // кроме одного: гео-блок делает выход непригодным для этого API.
      return { status: res.statusCode, geo: isGeoBlockedBody(body) };
    } catch (e) {
      return { error: e };
    }
  };

  /** Ключ для проб выходов: ключ пи, иначе первый из пула. Без ключа probes → keyless. */
  const resolveProbeKey = async (
    ctx: Parameters<Parameters<typeof pi.registerCommand>[1]["handler"]>[1],
  ): Promise<string | undefined> =>
    (await ctx.modelRegistry.getApiKeyForProvider(PROVIDER).catch(() => undefined)) ?? keyPool.refresh()[0];

  /**
   * Человекочитаемая причина неудачной пробы выхода. Без неё сводка
   * `proxy check` говорила только «не определены: 8» — и это число ни о чём
   * не информировало: выход-то «неизвестен» был по разным причинам (стена
   * авторизации прокси, таймаут, обрыв), а лечатся они по-разному.
   * Текст ошибки уже обезличен (redactProxyCredentials) и обрезан до 120
   * символов в шве проб.
   */
  const describeProbeFailure = (row: ProxyProbeResultRow): string => {
    const detail = (row.error ?? "").replace(/^.*?(Proxy response \(|Error|Error:)/, "$1").slice(0, 60);
    if (/Proxy response \(\d{3}\) !== 200 when HTTP Tunneling/.test(row.error ?? "")) {
      return t("proxyCheckReasonTunnelRejected");
    }
    if (row.outcome === "geo") return t("proxyCheckReasonGeo");
    if (row.outcome === "unreachable") {
      return t("proxyCheckReasonConnectFailed", { detail: detail || "—" });
    }
    if (/timeout/i.test(row.error ?? "")) {
      return t("proxyCheckReasonTimeout");
    }
    return t("proxyCheckReasonUnknown", { detail: detail || "—" });
  };

  const cmdProxy = async (args: string | undefined, ctx: Parameters<Parameters<typeof pi.registerCommand>[1]["handler"]>[1]) => {
    const trimmed = (args ?? "").trim();
    const [verb, ...verbRest] = trimmed.split(/\s+/).filter(Boolean);
    // Белый список глаголов — из каталога команд (как у `keys`): новый
    // аргумент не должен молча попадать в «неизвестные».
    const knownVerbs = (googleAiPlusCommands().find((c) => c.name === "proxy")?.args ?? []).map((a) => a.name.trimEnd());
    if (verb && !knownVerbs.includes(verb)) {
      // Story 20: неизвестный аргумент — список глаголов, а не молчаливая панель.
      const list = (googleAiPlusCommands().find((c) => c.name === "proxy")?.args ?? [])
        .map((a) => `${a.name.trimEnd()} — ${a.description}`)
        .join("; ");
      ctx.ui.notify(t("cmdProxyUnknown", { command: verb, list }), "info");
      return;
    }
    if (verb === "on" || verb === "off") {
      proxyRotationState.enabled = verb === "on";
      ctx.ui.notify(
        t("proxyRotationToggled", {
          state: verb === "on" ? t("proxyRotationToggledOn") : t("proxyRotationToggledOff"),
        }),
        "info",
      );
      return;
    }
    if (verb === "pin") {
      const ids = proxyPinIds();
      if (ids.length === 0) {
        ctx.ui.notify(t("proxyPoolNotSet", { file: agentFile(DEFAULT_PROXIES_FILE_NAME) }), "info");
        return;
      }
      const id = verbRest.join(" ").trim();
      if (!id) {
        // Story 55: без id — usage + список id (info, не молчаливая панель).
        ctx.ui.notify(t("proxyPinUsage", { ids: ids.map((entry) => entry.id).join(", ") }), "info");
        return;
      }
      if (!proxyRotator.pinByDisplay(id)) {
        ctx.ui.notify(t("proxyPinUnknown", { command: id, ids: ids.map((entry) => entry.id).join(", ") }), "info");
        return;
      }
      ctx.ui.notify(t("proxyPinnedSet", { display: id }), "info");
      return;
    }
    if (verb === "cleanup-dead") {
      // Симметрия с `keys cleanup-dead`: тот же глагол — тот же смысл.
      await cleanupDeadProxies(ctx);
      return;
    }
    if (verb === "check") {
      // Модель не нужна: проба идёт в list-метод (`GET /v1beta/models`), не в
      // генерацию. Достаточно достижимости выхода до Google — генерация тут
      // ничего не добавляет, а квоту тратила бы.
      const pool = proxyPool.refresh();
      proxyRotator.setPool(pool);
      if (pool.length === 0) {
        const errors = proxyPool.parseErrors();
        ctx.ui.notify(
          errors.length > 0
            ? t("proxyPoolIntroParseErrors", { source: proxyPool.describe(), errors: errors.join("; ") })
            : t("proxyPoolNotSet", { file: agentFile(DEFAULT_PROXIES_FILE_NAME) }),
          "info",
        );
        return;
      }
      ensureTransportInstalled();
      const { undici, error } = resolvePiUndici();
      if (!undici) {
        ctx.ui.notify(t("proxyCheckFailed", { error: error ?? "undici" }), "error");
        return;
      }
      ctx.ui.notify(t("proxyCheckStart", { count: pool.length }), "info");
      const startedAt = Date.now();
      // Story 51: Esc во время check останавливает ХВОСТ проб (сводка — по уже
      // полученным). Перехват терминального ввода только на время прогона.
      const abortCtl = new AbortController();
      let offTerminal: (() => void) | undefined;
      const terminalInput = ctx.ui.onTerminalInput as ((handler: (data: string) => { consume?: boolean } | undefined) => () => void) | undefined;
      if (typeof terminalInput === "function") {
        offTerminal = terminalInput.call(ctx.ui, (data: string) => {
          if (data === "\x1b") {
            abortCtl.abort();
            return { consume: true };
          }
          return undefined;
        });
      }
      try {
        const endpoints: ProxyProbeEndpoint[] = pool.map((href) => ({ href, display: maskProxy(href) }));
        // Фаза 1 — достижимость БЕЗ ключа (никакой траты, никакой модели):
        // вопрос пробы «выход живой и авторизация туннеля проходит?».
        const plan = await runProxyProbes(
          endpoints,
          (endpoint) => probeProxyEndpoint(undici, endpoint, undefined),
          { concurrency: PROXY_CHECK_CONCURRENCY, isAborted: () => abortCtl.signal.aborted },
        );
        // Фаза 2 — гео-блок, и ТОЛЬКО если есть ключ: keyless-ответ Google
        // одинаков (403 «Permission denied») с чистого и с заблокированного
        // выхода, поэтому гео виден лишь с ключом. Генерации нет, квота не тратится.
        const probeKey = await resolveProbeKey(ctx);
        const geoChecked = !!probeKey;
        if (probeKey) {
          const liveEndpoints = endpoints.filter((endpoint) =>
            plan.rows.some((row) => row.display === endpoint.display && row.outcome === "ok"),
          );
          if (liveEndpoints.length > 0) {
            const geoPlan = await runProxyProbes(
              liveEndpoints,
              (endpoint) => probeProxyEndpoint(undici, endpoint, probeKey),
              { concurrency: PROXY_CHECK_CONCURRENCY, isAborted: () => abortCtl.signal.aborted },
            );
            const byDisplay = new Map(geoPlan.rows.map((row) => [row.display, row]));
            plan.rows = plan.rows.map((row) => {
              if (row.outcome !== "ok") return row;
              const geoRow = byDisplay.get(row.display);
              // Латентность берём из фазы 1 (чистый туннель), вердикт — из фазы 2.
              return geoRow?.outcome === "geo" ? { ...geoRow, latencyMs: row.latencyMs } : row;
            });
          }
        }
        const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        const counts: Record<ProxyProbeOutcome, number> = { ok: 0, unreachable: 0, geo: 0, unknown: 0 };
        for (const row of plan.rows) counts[row.outcome] += 1;
        const okRows = plan.rows
          .filter((row) => row.outcome === "ok")
          .map((row) => t("proxyCheckOkRow", { display: row.display, ms: row.latencyMs ?? 0 }))
          .join("");
        // Не-ok выходы — с причиной: «не определены: 8» без объяснения, что
        // случилось, бесполезно (407-стена и таймаут лечатся по-разному).
        const badRows = plan.rows
          .filter((row) => row.outcome !== "ok")
          .map((row) => t("proxyCheckBadRow", { display: row.display, reason: describeProbeFailure(row) }))
          .join("");
        // Story 14 + исходы проб в состояние сессии — одной операцией шва
        // (applyProbeResults): ok пишет exit quality и гасит карантин,
        // unreachable карантинит (TTL), самый быстрый ok становится pin.
        const pinnedDisplay = proxyRotator.applyProbeResults(plan.rows);
        const pinNote = pinnedDisplay
          ? t("proxyCheckPinNote", { display: pinnedDisplay })
          : t("proxyCheckNoOk", { pin: pinnedProxyDisplay() });
        const abortedNote = plan.aborted ? t("proxyCheckAborted", { skipped: plan.skipped }) : "";
        ctx.ui.notify(
          t("proxyCheckSummary", {
            seconds,
            ok: counts.ok,
            unreachable: counts.unreachable,
            geo: counts.geo,
            unknown: counts.unknown,
            okRows,
            badRows,
            pinNote,
            abortedNote,
            geoNote: geoChecked ? "" : t("proxyCheckGeoUnchecked"),
          }),
          counts.ok === 0 ? "warning" : "info",
        );
      } catch (e) {
        ctx.ui.notify(t("proxyCheckFailed", { error: redactProxyCredentials(e instanceof Error ? e.message : String(e)) }), "error");
      } finally {
        offTerminal?.();
      }
      return;
    }
    // Пустые аргументы — панель настроек (story 53).
    ctx.ui.notify(proxyPanelText(), "info");
  };

  // ── Чистка мёртвых эндпоинтов пула: `proxy cleanup-dead` ───────────────
  // Симметрично `keys cleanup-dead`: проба достижимости (keyless GET
  // /v1beta/models через каждый выход), вердикт «мёртв» подтверждается повтором,
  // файл переписывается с резервом (права 0600); инлайн-источник окружения
  // не трогает — его нечем переписать. Полная зачистка пула — отказ.
  // Объявление — функцией (хостится выше `cmdProxy`, который её зовёт).
  async function cleanupDeadProxies(ctx: Parameters<Parameters<typeof pi.registerCommand>[1]["handler"]>[1]): Promise<void> {
    const source = proxyPool.winningSource();
    if (!source || (source.kind !== "file" && source.kind !== "defaultFile")) {
      ctx.ui.notify(t("proxyCleanupNoFile", { source: proxyPool.describe() }), "error");
      return;
    }
    const file = source.path;
    const pool = proxyPool.refresh();
    proxyRotator.setPool(pool);
    if (pool.length === 0) {
      const errors = proxyPool.parseErrors();
      ctx.ui.notify(
        errors.length > 0
          ? t("proxyPoolIntroParseErrors", { source: proxyPool.describe(), errors: errors.join("; ") })
          : t("proxyPoolNotSet", { file: agentFile(DEFAULT_PROXIES_FILE_NAME) }),
        "info",
      );
      return;
    }
    ensureTransportInstalled();
    const { undici, error } = resolvePiUndici();
    if (!undici) {
      ctx.ui.notify(t("proxyCheckFailed", { error: error ?? "undici" }), "error");
      return;
    }
    ctx.ui.notify(t("proxyCleanupStart", { count: pool.length }), "info");
    try {
      const endpoints: ProxyProbeEndpoint[] = pool.map((href) => ({ href, display: maskProxy(href) }));
      // Гео-блок для чистки — тоже приговор выходу: он достижим, но бесполезен.
      const probeKey = await resolveProbeKey(ctx);
      const first = await runProxyProbes(
        endpoints,
        (endpoint) => probeProxyEndpoint(undici, endpoint, probeKey),
        { concurrency: PROXY_CHECK_CONCURRENCY },
      );
      // Вердикт «мёртв» требует подтверждения: недоступные в первом прогоне
      // перепроверяются (одиночный CONNECT-сбой — карантин, а не приговор).
      const suspects = first.rows.filter((row) => row.outcome === "unreachable" || row.outcome === "geo");
      let rows = first.rows;
      if (suspects.length > 0) {
        const suspectEndpoints = suspects
          .map((row) => endpoints.find((endpoint) => endpoint.display === row.display))
          .filter((endpoint): endpoint is ProxyProbeEndpoint => endpoint !== undefined);
        const second = await runProxyProbes(
          suspectEndpoints,
          (endpoint) => probeProxyEndpoint(undici, endpoint, probeKey),
          { concurrency: PROXY_CHECK_CONCURRENCY },
        );
        const secondByDisplay = new Map(second.rows.map((row) => [row.display, row]));
        rows = first.rows.map((row) => secondByDisplay.get(row.display) ?? row);
      }
      // Гео-блок тоже приговор: выход достижим, но для Google бесполезен.
      const dead = rows.filter((row) => row.outcome === "unreachable" || row.outcome === "geo");
      // Итоги проб — в состояние сессии (карантин недоступных), как в check.
      proxyRotator.applyProbeResults(rows);
      if (dead.length === 0) {
        ctx.ui.notify(t("proxyCleanupNoneDead"), "info");
        return;
      }
      const raw = readFileSync(file, "utf8");
      const parsed = parseProxiesFileContent(raw);
      if (!parsed.proxies) {
        ctx.ui.notify(t("proxyCheckFailed", { error: parsed.error ?? "?" }), "error");
        return;
      }
      const plan = planProxyCleanup(parsed.proxies, dead.map((row) => row.display), process.env);
      if (plan.refused) {
        ctx.ui.notify(t("proxyCleanupRefusedEmpty", { file }), "error");
        return;
      }
      if (plan.dropped.length === 0) {
        // Недоступные есть, но в файле их записей не оказалось (правка файла
        // между refresh и записью, источник вне файла): удалять нечего.
        ctx.ui.notify(t("proxyCleanupNoneDead"), "info");
        return;
      }
      const backup = `${file}.bak-${Date.now()}`;
      copyFileSync(file, backup);
      chmodSync(backup, 0o600);
      // Прочие верхнеуровневые ключи файла пользователя сохраняются —
      // заменяется только массив `proxies`.
      const rewritten = JSON.parse(raw) as Record<string, unknown>;
      rewritten.proxies = plan.keep;
      writeFileSync(file, `${JSON.stringify(rewritten, null, 2)}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
      // Кольцо сессии — без выбывших (setPool сам снимет их pin/кулдауны).
      const deadDisplays = new Set(dead.map((row) => row.display));
      proxyRotator.setPool(pool.filter((href) => !deadDisplays.has(maskProxy(href))));
      ctx.ui.notify(
        t("proxyCleanupApplied", {
          removed: plan.dropped.length,
          kept: plan.keep.length,
          displays: plan.dropped.map((entry) => entry.display).join(", "),
          backup,
        }),
        plan.keep.length === 0 ? "warning" : "info",
      );
    } catch (e) {
      ctx.ui.notify(t("proxyCheckFailed", { error: redactProxyCredentials(e instanceof Error ? e.message : String(e)) }), "error");
    }
  }

  // ── Живое обнаружение моделей (тикет 12) ───────────────────────────────
  // Триггер — команда, а не старт сессии: обнаружение опционально и не должно
  // добавлять сетевую зависимость к каждой загрузке пи.
  const cmdDiscover = async (_args: string | undefined, ctx: Parameters<Parameters<typeof pi.registerCommand>[1]["handler"]>[1]) => {
      try {
        ensureTransportInstalled();
        const headers: Record<string, string> = {};
        const apiKey = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
        // Форма ключа Google — заголовок; Bearer SDK понимает только в Vertex-режиме.
        if (apiKey) headers["x-goog-api-key"] = apiKey;
        const res = await fetch(`${GOOGLE_ORIGIN}/v1beta/models?pageSize=1000`, {
          headers,
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          ctx.ui.notify(t("discoverHttpError", { status: res.status }), "error");
          return;
        }
        const live = parseModelsResponse(await res.json());
        if (live.length === 0) {
          ctx.ui.notify(t("discoverParseError"), "error");
          return;
        }
        const baseIds = ctx.modelRegistry
          .getAll()
          .filter((m) => m.provider === PROVIDER)
          .map((m) => m.id);
        const summary = classifyDiscovery(live, { baseIds, deadIds: Object.keys(DEAD_MODELS) });
        // Добавляем только известные семейства; прочие новые id — кандидаты.
        const addable = summary.newChat.filter((id) => isAddableFamily(id));
        const candidates = summary.newChat.filter((id) => !isAddableFamily(id));
        writeDiscovered({
          models: addable.map((id) => ({ id })),
          report: {
            discoveredAt: new Date().toISOString(),
            live: summary.live,
            chat: summary.chat,
            nonChat: summary.nonChat,
            missingKnown: summary.missingKnown,
          },
        });
        debug("discovery", `live=${summary.live}`, summary);

        if (addable.length > 0) {
          const result = applyFiles(false);
          if (result.changed) await ctx.modelRegistry.refresh({ allowNetwork: false });
          for (const conflict of result.conflicts) {
            ctx.ui.notify(
              t("discoverConflict", {
                providerId: conflict.providerId,
                modelId: conflict.modelId,
                kind: conflict.kind,
                reason: conflict.reason,
              }),
              "warning",
            );
          }
        }

        const added = addable.length > 0 ? t("discoverAdded", { ids: addable.join(", ") }) : "";
        const candidateNote = candidates.length > 0 ? t("discoverCandidates", { ids: candidates.join(", ") }) : "";
        const missing = summary.missingKnown.length > 0 ? t("discoverMissing", { ids: summary.missingKnown.join(", ") }) : "";
        ctx.ui.notify(
          t("discoverSummary", {
            live: summary.live,
            chat: summary.chat.length,
            nonChat: summary.nonChat.length,
            added,
            candidates: candidateNote,
            missing,
          }),
          "info",
        );
      } catch (e) {
        const cause = (e as { cause?: unknown } | null)?.cause ?? e;
        const pinHref = proxyPoolActive() ? proxyRotator.effectivePin() : undefined;
        const hint =
          pinHref && (isProxyConnectError(e) || isProxyConnectError(cause))
            ? ` — ${describeEndpointFailure(maskProxy(pinHref), cause)}`
            : proxyState.configured && proxyState.url && (isProxyConnectError(e) || isProxyConnectError(cause))
              ? ` — ${describeProxyFailure(maskProxy(proxyState.url), cause)}`
              : "";
        ctx.ui.notify(
          t("discoverFailed", { hint, error: redactProxyCredentials(e instanceof Error ? e.message : String(e)) }),
          "error",
        );
      }
  };

  // ── Одна команда с подкомандами (тикеты 24/27): меню не загромождается ──
  type CmdCtx = Parameters<Parameters<typeof pi.registerCommand>[1]["handler"]>[1];
  const cmdContext = async (args: string | undefined, ctx: Parameters<Parameters<typeof pi.registerCommand>[1]["handler"]>[1]) => {
    const raw = (args ?? "").trim();
    if (raw === "") {
      const current = refreshContextLimit();
      ctx.ui.notify(
        t(current === undefined ? "contextStatusOff" : "contextStatusOn", { limit: formatTokenCount(current ?? 0) }),
        "info",
      );
      return;
    }
    const parsed = parseContextLimit(raw);
    if (parsed.error) {
      ctx.ui.notify(
        t(parsed.error === "syntax" ? "contextInvalidSyntax" : "contextInvalidRange", {
          value: raw,
          min: formatTokenCount(MIN_CONTEXT_LIMIT),
          max: formatTokenCount(MAX_CONTEXT_LIMIT),
        }),
        "warning",
      );
      return;
    }
    try {
      if (parsed.limit === undefined) {
        // Выключение: в файле пусто, а `applyFiles` вычищает прежние записи по
        // леджеру (prune), то есть models.json возвращается к исходному состоянию.
        saveContextLimitState(contextLimitFilePath(), {});
        const applied = await applyContextLimit(ctx);
        refreshContextLimit();
        ctx.ui.notify(
          t("contextDisabled", {
            path: contextLimitFilePath(),
            conflicts: applied.conflicts > 0 ? t("contextConflictsNote", { n: applied.conflicts }) : "",
          }),
          "info",
        );
        return;
      }
      const ids = googleModelIds(ctx.modelRegistry);
      if (ids.length === 0) {
        ctx.ui.notify(t("contextNoModels", { provider: PROVIDER }), "warning");
        return;
      }
      const reserve = reserveTokens();
      // Окно = лимит + резерв: `shouldCompact` pi сравнивает с
      // `contextWindow - reserveTokens`, значит порог выйдет ровно в лимит.
      saveContextLimitState(contextLimitFilePath(), { limit: parsed.limit, reserve, models: ids });
      const applied = await applyContextLimit(ctx);
      refreshContextLimit();
      const window = contextWindowFor(parsed.limit, reserve);
      debug("context-limit", `включён: ${formatTokenCount(parsed.limit)} (окно ${formatTokenCount(window)})`, {
        models: ids.length,
        reserve,
        changed: applied.changed,
        conflicts: applied.conflicts,
      });
      ctx.ui.notify(
        t("contextEnabled", {
          limit: formatTokenCount(parsed.limit),
          window: formatTokenCount(window),
          models: ids.length,
          path: contextLimitFilePath(),
          conflicts: applied.conflicts > 0 ? t("contextConflictsNote", { n: applied.conflicts }) : "",
        }),
        applied.conflicts > 0 ? "warning" : "info",
      );
    } catch (error) {
      ctx.ui.notify(
        t("contextSaveFailed", { error: error instanceof Error ? error.message : String(error) }),
        "error",
      );
    }
  };

  const runners: Record<string, (args: string | undefined, ctx: CmdCtx) => Promise<void>> = {
    apply: cmdApply,
    rollback: cmdRollback,
    status: cmdStatus,
    keys: cmdKeys,
    proxy: cmdProxy,
    context: cmdContext,
    discover: cmdDiscover,
  };

  const runRoot = async (args: string | undefined, ctx: CmdCtx): Promise<void> => {
    const trimmed = (args ?? "").trim();
    const [sub, ...rest] = trimmed.split(/\s+/).filter(Boolean);
    const run = sub ? runners[sub] : undefined;
    if (!run) {
      const list = googleAiPlusCommands().map(formatCommandLine).join("; ");
      ctx.ui.notify(t(sub ? "cmdUnknown" : "cmdUsage", { command: sub ?? "", list }), "info");
      return;
    }
    await run(rest.join(" "), ctx);
  };

  const rootCommand = {
    description: t("cmdRootDesc"),
    getArgumentCompletions: (prefix: string) => completeArgs(prefix, googleAiPlusCommands()),
    handler: runRoot,
  };
  pi.registerCommand("google-ai-plus", rootCommand);
}
