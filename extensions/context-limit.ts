/**
 * Рычаг «лимит контекста»: расширение сужает `contextWindow` модели google так,
 * чтобы встроенная компакция pi срабатывала раньше её штатного порога.
 *
 * Зачем: у Gemini 4 окно 1M, то есть штатный порог pi
 * (`contextWindow - reserveTokens`) практически не наступает, а цена хода
 * линейна по промпту — у Gemini 4 **нет явного prompt-кэша**, implicit работает
 * best effort, и промах на 300k стоит ~$0.9. Замеры и экономика порога —
 * `research/06-context-limit-2026-11-27.md`.
 *
 * Почему оверрайд, а не `ctx.compact()` из хука: `AgentSession.compact()`
 * начинается с `abort()` текущего прогона, поэтому компакция, запущенная из
 * `turn_end`, убивала tool-loop и ход не продолжался. Штатный путь pi
 * (`_checkCompaction` / `_compactBeforeNextAssistantResponse`) компактит и
 * продолжает работу сам, но считает порог из `model.contextWindow` — значит
 * достаточно сузить окно.
 *
 * Шов чистый: здесь нет ни pi, ни транспорта — разбор значения, арифметика окна
 * и файл настройки. Применение (models.json + refresh) — в `store.ts`.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

/** Ниже этого порога компакция превращается в работу ради работы (замер: 50k → 101 компакция на 30 ходов). */
export const MIN_CONTEXT_LIMIT = 20_000;
/**
 * Потолок настройки. Выше — не наше дело: pi сам компактит на
 * `contextWindow - reserveTokens`, и «лимит» больше миллиона не имеет смысла.
 */
export const MAX_CONTEXT_LIMIT = 1_048_576;
/** `compaction.reserveTokens` pi по умолчанию (`dist/core/settings-defaults.js`). */
export const DEFAULT_RESERVE_TOKENS = 16_384;

/** Разбор пользовательского значения: `200k`, `200000`, `off`. */
export interface ParsedContextLimit {
  /** Лимит в токенах; `undefined` — рычаг выключен. */
  limit?: number;
  /** Причина отказа — текст собирает i18n, шов остаётся языконезависимым. */
  error?: "syntax" | "range";
}

/**
 * `200k` → 200000, `200000` → 200000, `off` / `0` / пусто → выключено.
 * Вне `[MIN_CONTEXT_LIMIT, MAX_CONTEXT_LIMIT]` — ошибка диапазона (тихо
 * урезать значение нельзя: пользователь получил бы не то, что просил).
 */
export function parseContextLimit(raw: string | undefined): ParsedContextLimit {
  if (raw === undefined) return {};
  const text = raw.trim().toLowerCase();
  if (text === "" || text === "off" || text === "none" || text === "disable" || text === "disabled" || text === "0") {
    return {};
  }
  const match = /^(\d+(?:[.,]\d+)?)(k)?$/.exec(text);
  if (!match) return { error: "syntax" };
  const value = Math.round(Number(match[1].replace(",", ".")) * (match[2] ? 1000 : 1));
  if (!Number.isFinite(value) || value < MIN_CONTEXT_LIMIT || value > MAX_CONTEXT_LIMIT) return { error: "range" };
  return { limit: value };
}

/** `213456` → `213k`: компактно для статус-строки и уведомлений. */
export function formatTokenCount(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  const k = tokens / 1000;
  return `${k >= 100 ? Math.round(k) : k.toFixed(0)}k`;
}

/**
 * `contextWindow`, при котором pi компактит ровно на `limit`:
 * `shouldCompact` сравнивает с `contextWindow - reserveTokens`, поэтому окно
 * получает резерв сверху. Резерв берётся из настроек pi на момент применения и
 * сохраняется рядом с лимитом — иначе смена `reserveTokens` сдвигала бы порог
 * незаметно.
 */
export function contextWindowFor(limit: number, reserveTokens: number): number {
  const reserve = Number.isFinite(reserveTokens) && reserveTokens > 0 ? Math.round(reserveTokens) : DEFAULT_RESERVE_TOKENS;
  return limit + reserve;
}

/** Форма `modelOverrides` для `models.json`: ровно то поле, которое читает pi. */
export interface ContextOverrides {
  providers: Record<string, { modelOverrides: Record<string, { contextWindow: number }> }>;
}

/** Патч оверрайдов для перечисленных id моделей (пустой список — пустой патч). */
export function buildContextOverrides(provider: string, modelIds: readonly string[], contextWindow: number): ContextOverrides {
  const modelOverrides: Record<string, { contextWindow: number }> = {};
  for (const id of modelIds) modelOverrides[id] = { contextWindow };
  return { providers: { [provider]: { modelOverrides } } };
}

/**
 * Содержимое файла настройки. Версия 2 добавила `reserve` и `models`: чтобы
 * автоприменение при старте не зависело от каталога моделей (его в этот момент
 * ещё нет) и порог не съезжал при смене настроек pi.
 */
export interface ContextLimitFile {
  version: 2;
  limit?: number;
  reserve?: number;
  models?: string[];
}

export interface ContextLimitState {
  limit?: number;
  reserve: number;
  models: string[];
  /** Файл содержит значение вне диапазона или нечитаемое поле. */
  error?: "syntax" | "range";
}

/**
 * Прочитать настройку. Нет файла / битый JSON — рычаг выключен (молча: файл
 * наш вспомогательный, падать из-за него нельзя). Значение вне диапазона
 * отдаётся как `error`, чтобы команда статуса могла сказать правду.
 */
export function loadContextLimitState(path: string): ContextLimitState {
  const empty: ContextLimitState = { reserve: DEFAULT_RESERVE_TOKENS, models: [] };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  const file = parsed as ContextLimitFile | null;
  const models = Array.isArray(file?.models)
    ? file!.models.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const reserve =
    typeof file?.reserve === "number" && Number.isFinite(file.reserve) && file.reserve > 0
      ? Math.round(file.reserve)
      : DEFAULT_RESERVE_TOKENS;
  if (typeof file?.limit !== "number" || !Number.isFinite(file.limit)) return { reserve, models };
  const parsedLimit = parseContextLimit(String(Math.round(file.limit)));
  if (parsedLimit.error) return { reserve, models, error: parsedLimit.error };
  return { limit: parsedLimit.limit, reserve, models };
}

/** Записать настройку атомарно (`limit: undefined` — выключить). */
export function saveContextLimitState(
  path: string,
  state: { limit?: number; reserve?: number; models?: readonly string[] },
): void {
  const payload: ContextLimitFile =
    state.limit === undefined
      ? { version: 2 }
      : {
          version: 2,
          limit: state.limit,
          reserve: state.reserve ?? DEFAULT_RESERVE_TOKENS,
          models: [...(state.models ?? [])],
        };
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  try {
    renameSync(tmp, path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EEXIST" && code !== "EBUSY") throw err;
    writeFileSync(path, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    rmSync(tmp, { force: true });
  }
}
