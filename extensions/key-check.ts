/**
 * Классификация одной HTTP-пробы ключа Google (`/google-ai-plus keys check` и
 * `keys auth-check`). Транспорт и ротация сюда не входят — только правило
 * «статус + тело → исход».
 *
 * Диалект Google не тот, к которому привыкаешь на OpenAI-совместимых шлюзах:
 *  - мёртвый ключ — это **400 INVALID_ARGUMENT** «API key not valid», а не 401;
 *  - отсутствие доступа у проекта — **429** с `free_tier … limit: 0`, а не 403;
 *  - выбранная квота — тот же 429, но с `limit: N>0`;
 *  - гео-блок выхода — 400/403 с «User location is not supported».
 * Поэтому классификатор принимает тело: по одному статусу «нет доступа»
 * неотличимо от «квота вычерпана», а это разные действия (выкинуть модель из
 * выбора vs подождать сутки/сменить ключ).
 *
 * Ключи в сообщениях — только масками (`maskKey`).
 */
import { maskKey } from "./keys.ts";

export type KeyCheckOutcome = "ok" | "quota" | "noaccess" | "geo" | "busy" | "dead" | "unknown";

/**
 * Вердикт пробы с генерацией (крошечный запрос на конкретную модель):
 *   200                      — ключ жив и модель доступна прямо сейчас;
 *   429 + `limit: 0`         — ключ жив, у модели НЕТ квоты на free tier;
 *   429 + `limit: N>0`       — ключ жив, квота модели на сегодня выбрана;
 *   400 «API key not valid»  — ключ мёртв;
 *   400/403 «location …»     — ключ жив, выход гео-заблокирован (это про прокси);
 *   503 «high demand»        — сервер занят (`busy`): ключ и квота не при чём,
 *     вердикт повторится при следующей проверке.
 */
export function classifyKeyProbeStatus(statusCode: number, bodyText: string): KeyCheckOutcome {
  const low = bodyText.toLowerCase();
  if (statusCode === 200) return "ok";
  if (/location is not supported|not available in your country/.test(low)) return "geo";
  if (statusCode === 400) {
    if (/api key not valid|api_key_invalid|invalid api key/.test(low)) return "dead";
    return "unknown";
  }
  if (statusCode === 401) return "dead";
  if (statusCode === 403) {
    if (/permission_denied|permission denied|api key expired/.test(low)) return "dead";
    return "unknown";
  }
  if (statusCode === 429) return /limit:\s*0\b/.test(low) ? "noaccess" : "quota";
  if (statusCode === 503 && /high demand|temporarily|unavailable|overload/.test(low)) return "busy";
  return "unknown";
}

/** Раскладка исходов пробы пула. */
export type KeyCheckCounts = Record<KeyCheckOutcome, number>;

/**
 * Подстановки сводки `keysCheckSummary` — чистая функция, чтобы тест мог
 * сверить их с плейсхолдерами сообщения (i18n.placeholders). Расхождение
 * «сообщение ждёт {limited}, код передаёт quota» показывается пользователю
 * буквальным `{limited}` — ровно это и случилось на первом живом прогоне.
 */
export function keyCheckSummaryParams(input: {
  modelId: string;
  seconds: number;
  counts: KeyCheckCounts;
  deadList?: string;
  unknownHint?: string;
}): Record<string, string | number> {
  return {
    modelId: input.modelId,
    seconds: input.seconds,
    ok: input.counts.ok,
    busy: input.counts.busy,
    dead: input.counts.dead,
    quota: input.counts.quota,
    noaccess: input.counts.noaccess,
    geo: input.counts.geo,
    unknown: input.counts.unknown,
    deadList: input.deadList ?? "",
    unknownHint: input.unknownHint ?? "",
  };
}

/** Короткий пример для сводки, когда часть проб «не определена». Ключи вычищаются. */
export function keyCheckUnknownSample(entries: Array<{ status?: number; error?: string }>): string | undefined {
  for (const entry of entries) {
    if (typeof entry.status === "number") return `HTTP ${entry.status}`;
    if (entry.error) return redactKeyMaterial(entry.error).slice(0, 100);
  }
  return undefined;
}

function redactKeyMaterial(text: string): string {
  // Оба формата ключей Google: старый Standard `AIza…` и новый Auth `AQ.…`
  // (AI Studio выдаёт только его с 2026-05-28; живые пробы 2026-11-27).
  return text.replace(/(AIza|AQ\.)[0-9A-Za-z_-]{10,}/g, "$1…");
}

/* ------------------------------------------------------------------ */
/* Оракул «жив ли ключ» без генерации                                    */
/* ------------------------------------------------------------------ */

/**
 * `GET /v1beta/models` — самый дешёвый оракул Google: он не генерирует и не
 * тратит квоту, но требует валидного ключа. Ответ говорит ровно то, что нужно:
 *   200            — ключ принят;
 *   400 «API key not valid» / 403 — ключ мёртв;
 *   429            — ключ жив, но рейт-лимит на служебный вызов (редко);
 *   5xx            — сервер, ключ не при чём (unknown).
 * В отличие от `classifyKeyProbeStatus`, здесь 400/403 — почти всегда ключ:
 * у list-метода нет ни модели, ни тела, на которые можно было бы сослаться.
 */
export type KeyAuthOutcome = "alive" | "dead" | "unknown";

export function classifyKeyAuthProbe(statusCode: number, bodyText = ""): KeyAuthOutcome {
  const low = bodyText.toLowerCase();
  if (statusCode === 200) return "alive";
  if (statusCode === 429) return "alive";
  if (statusCode === 401) return "dead";
  if (statusCode === 400 || statusCode === 403) {
    if (/api key not valid|api_key_invalid|invalid api key|permission_denied|permission denied|api key expired/.test(low)) {
      return "dead";
    }
    return "unknown";
  }
  return "unknown";
}

/** Одна запись пул-файла с вердиктом пробы. */
export interface KeyCleanupEntry {
  /** Запись файла как есть — может быть `$VAR`-ссылкой. */
  raw: string;
  /** Резолв для пробы; env-ссылка без резолва не пробуется и не удаляется. */
  probeKey?: string;
  outcome?: KeyAuthOutcome;
}

export type KeyCleanupRefusal = "too-many-dead" | "empty-result";

export interface KeyCleanupPlan {
  /** `raw`-записи, которые остаются, в исходном порядке. */
  keep: string[];
  /** Маски (`…XXXX`) удалённых записей — креды не покидают план. */
  dropped: string[];
  droppedCount: number;
  /** Сколько записей вообще дошли до пробы (у остальных outcome нет). */
  probedCount: number;
  /** Отказ писать: вызывающий обязан проверить это ПЕРВЫМ. */
  refusal?: KeyCleanupRefusal;
}

/**
 * План чистки пула. Удаляются ТОЛЬКО подтверждённые `dead` — `unknown`
 * (5xx, сетевые срывы) и непробованные env-ссылки остаются. Гварды:
 *   too-many-dead — мёртвых больше половины И замеров хотя бы 10: на большом
 *     пуле это значит «сломался оракул», а не «умер полпула»; на маленьком
 *     пуле (несколько ключей) вычищать большинство — норма;
 *   empty-result — чистка опустошила бы пул целиком.
 * Оба отказа не меняют `keep` — план описывает, что БЫЛО БЫ; решение писать
 * остаётся за вызывающим, увидевшим `refusal`.
 */
export function planKeyCleanup(entries: readonly KeyCleanupEntry[]): KeyCleanupPlan {
  const keep: string[] = [];
  const dropped: string[] = [];
  let probedCount = 0;
  for (const entry of entries) {
    if (entry.outcome !== undefined) probedCount++;
    if (entry.outcome === "dead") {
      dropped.push(maskKey(entry.probeKey ?? entry.raw));
      continue;
    }
    keep.push(entry.raw);
  }
  let refusal: KeyCleanupRefusal | undefined;
  if (dropped.length > 0 && probedCount >= 10 && dropped.length / probedCount > 0.5) {
    refusal = "too-many-dead";
  } else if (keep.length === 0 && entries.length > 0) {
    refusal = "empty-result";
  }
  return { keep, dropped, droppedCount: dropped.length, probedCount, refusal };
}
