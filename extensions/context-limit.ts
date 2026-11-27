/**
 * Рычаг «лимит контекста»: расширение включает встроенную компакцию pi раньше
 * её штатного порога (`contextWindow - reserveTokens`; у Gemini 4 окно 1M, то
 * есть штатно компакция почти никогда не срабатывает).
 *
 * Зачем: у Gemini 4 **нет явного prompt-кэша** — только implicit, и он best
 * effort. Цена хода линейна по размеру промпта (`gemini-4-neon`: input $3/M,
 * cacheRead $0.15/M), а каждый промах на промпте 300k стоит ~$0.9. Замеры и
 * экономика порога — `research/06-context-limit-2026-11-27.md`.
 *
 * Шов чистый: решение не знает ни про pi, ни про транспорт. Файл настройки
 * (<agentDir>/google-ai-plus-context.json) читается функциями ниже — путь
 * параметром, чтобы тесты жили во временном каталоге.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

/** Ниже этого порога компакция превращается в работу ради работы (замер: 50k → 101 компакция на 30 ходов). */
export const MIN_CONTEXT_LIMIT = 20_000;
/**
 * Потолок настройки. Выше — не наше дело: pi сам компактит на
 * `contextWindow - reserveTokens`, и «лимит» больше миллиона не имеет смысла.
 */
export const MAX_CONTEXT_LIMIT = 1_048_576;
/**
 * Насколько должен вырасти контекст после неудачной компакции, прежде чем
 * пробовать снова. Без этого сбой («generation hit the token cap») превращался
 * бы в компакцию на каждом ходе.
 */
export const REARM_DELTA_TOKENS = 20_000;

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

export interface ContextGateInput {
  /** Оценка контекста из `ctx.getContextUsage()`; `null` — сразу после компакции. */
  tokens: number | null;
  /** Лимит плагина; `undefined` — рычаг выключен. */
  limit: number | undefined;
  /** Встроенная компакция pi (`settings.compaction.enabled`); выключена — не вмешиваемся. */
  compactionEnabled: boolean;
}

/**
 * Состояние рычага между ходами: срабатывание по **пересечению** порога (а не
 * «пока выше порога»), защита от двойного запуска, отложенный повтор после
 * сбоя и сброс при смене лимита.
 */
export class ContextLimitGate {
  private lastTokens: number | null = null;
  private lastLimit: number | undefined;
  private pending = false;
  private suppressedUntilTokens: number | null = null;

  /**
   * Пора компактить? `true` — и гейт защёлкивается: повторный `turn_end` до
   * ответа компакции не запустит вторую (снимается через `onCompacted` /
   * `onFailed`).
   */
  shouldCompact(input: ContextGateInput): boolean {
    if (input.limit !== this.lastLimit) {
      // Лимит включили/сменили в живой сессии: прошлый замер относится к другой
      // настройке. Например, включение на контексте 300k обязано сработать
      // сразу, а не ждать, пока контекст «пересечёт» порог.
      this.lastLimit = input.limit;
      this.lastTokens = null;
      this.suppressedUntilTokens = null;
    }
    if (input.limit === undefined || !input.compactionEnabled) {
      this.lastTokens = input.tokens;
      return false;
    }
    if (this.pending) return false;
    const tokens = input.tokens;
    if (tokens === null) return false; // оценка недоступна (сразу после компакции)
    if (this.suppressedUntilTokens !== null) {
      if (tokens < this.suppressedUntilTokens) {
        this.lastTokens = tokens;
        return false;
      }
      // Карантин снят ростом контекста: решение — по факту «выше порога».
      // Без сброса `lastTokens` пересечение осталось бы в прошлом (контекст
      // вырос мимо порога, пока мы ждали), и рычаг замолчал бы навсегда.
      this.suppressedUntilTokens = null;
      this.lastTokens = null;
    }
    // Первый замер для текущего лимита (старт сессии, включение в живой
    // сессии) — решение по факту «выше порога», а не «пересекли»: истории нет.
    // Дальше — только по пересечению.
    const crossed =
      this.lastTokens === null
        ? tokens > input.limit
        : this.lastTokens <= input.limit && tokens > input.limit;
    this.lastTokens = tokens;
    if (!crossed) return false;
    this.pending = true;
    return true;
  }

  /** Компакция завершилась: следующее решение — по новой оценке контекста. */
  onCompacted(): void {
    this.pending = false;
    this.lastTokens = null;
    this.suppressedUntilTokens = null;
  }

  /** Компакция сорвалась: повтор не раньше `REARM_DELTA_TOKENS` роста. */
  onFailed(tokens: number | null): void {
    this.pending = false;
    this.suppressedUntilTokens = tokens === null ? null : tokens + REARM_DELTA_TOKENS;
  }
}

/** Содержимое файла настройки. Версия — чтобы старый файл не читался как новый. */
export interface ContextLimitFile {
  version: 1;
  limit?: number;
}

/**
 * Прочитать настройку. Нет файла / битый / мусор в поле — рычаг выключен
 * (молча: файл наш вспомогательный, падать из-за него нельзя).
 */
export function loadContextLimitFile(path: string): ParsedContextLimit {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  const value = (parsed as ContextLimitFile | null)?.limit;
  if (typeof value !== "number" || !Number.isFinite(value)) return {};
  return parseContextLimit(String(Math.round(value)));
}

/** Записать настройку атомарно (`undefined` — выключить). */
export function saveContextLimitFile(path: string, limit: number | undefined): void {
  const payload: ContextLimitFile = limit === undefined ? { version: 1 } : { version: 1, limit };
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
