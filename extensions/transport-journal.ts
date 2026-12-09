/**
 * Журнал транспорта (`<agentDir>/google-ai-plus-transport.jsonl`).
 *
 * Зачем: 503 `UNAVAILABLE` «high demand» долетает до пи только после того, как
 * исчерпаны оба бюджета повторов — транспортный (`RetryAgent`, 5 повторов,
 * ~60 с) и ротационный (`OVERLOAD_RETRY_*`). Сколько именно попыток было и на
 * какой стадии слой сдался, после факта восстановить нечем: debug-лог
 * (`PI_GOOGLE_AI_PLUS_DEBUG=1`) по умолчанию выключен, уведомления — тосты,
 * в сессию не попадают. Поэтому транспортные события пишутся всегда: одна
 * JSON-строка на событие, обрезка по размеру, чтение — `/google-ai-plus status`.
 *
 * Пишем мало и по делу: статусы ответов ≠ 200, планирование повтора, стадии
 * ротации, карантин/таймаут выхода. Секретов в журнале нет — только маски
 * ключей (`maskKey`) и `host:port` выходов, как и везде в расширении.
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { agentFile } from "./store.ts";

export const TRANSPORT_JOURNAL_FILE = "google-ai-plus-transport.jsonl";
/** Потолок файла: при превышении остаются последние `MAX_JOURNAL_LINES` строк. */
export const MAX_JOURNAL_BYTES = 512 * 1024;
export const MAX_JOURNAL_LINES = 1500;

export interface TransportEvent {
  /** ISO-время записи. */
  ts: string;
  /** Стадия слоя: `google-response`, `google-retry`, `rotation-overload`, … */
  stage: string;
  /** Человекочитаемая метка события. */
  label: string;
  payload?: unknown;
}

export interface JournalOptions {
  /** Путь журнала (тесты); по умолчанию — `<agentDir>/google-ai-plus-transport.jsonl`. */
  path?: string;
  /** Источник времени (тесты). */
  now?: () => Date;
  /** Потолки обрезки (тесты). */
  maxBytes?: number;
  maxLines?: number;
}

export function transportJournalPath(): string {
  return agentFile(TRANSPORT_JOURNAL_FILE);
}

/** Обрезка: если файл вырос сверх потолка — оставить последние `maxLines` строк. */
function trimJournal(path: string, maxBytes: number, maxLines: number): void {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return;
  }
  if (size <= maxBytes) return;
  let lines: string[];
  try {
    lines = readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0);
  } catch {
    return;
  }
  const kept = lines.slice(Math.max(0, lines.length - maxLines));
  try {
    writeFileSync(path, kept.length > 0 ? `${kept.join("\n")}\n` : "");
  } catch {
    // обрезка не критична: журнал — диагностика, не состояние
  }
}

/**
 * Записать событие. Ошибки записи гасятся: диагностический журнал не имеет
 * права ломать ход, ради которого он пишется.
 */
export function recordTransportEvent(stage: string, label: string, payload?: unknown, options: JournalOptions = {}): void {
  const path = options.path ?? transportJournalPath();
  const now = options.now ?? (() => new Date());
  try {
    mkdirSync(dirname(path), { recursive: true });
    const event: TransportEvent = { ts: now().toISOString(), stage, label };
    if (payload !== undefined) event.payload = payload;
    appendFileSync(path, `${JSON.stringify(event)}\n`);
  } catch {
    return;
  }
  trimJournal(path, options.maxBytes ?? MAX_JOURNAL_BYTES, options.maxLines ?? MAX_JOURNAL_LINES);
}

/** Последние `limit` событий (по порядку записи). Битые строки пропускаются. */
export function readTransportEvents(limit = 5, path: string = transportJournalPath()): TransportEvent[] {
  if (limit <= 0) return [];
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: TransportEvent[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as TransportEvent;
      if (typeof parsed?.stage !== "string") continue;
      out.push(parsed);
    } catch {
      continue;
    }
  }
  return out.slice(Math.max(0, out.length - limit));
}

/** Тело события одной строкой для статуса: `HH:MM 503 Google 503 (…)`. */
export function formatTransportEvent(event: TransportEvent): string {
  let clock = "";
  const at = new Date(event.ts);
  if (!Number.isNaN(at.getTime())) {
    const pad = (n: number): string => String(n).padStart(2, "0");
    clock = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  }
  const status =
    event.payload && typeof event.payload === "object" && "status" in event.payload
      ? String((event.payload as { status?: unknown }).status)
      : undefined;
  const body = [status, event.label].filter((part): part is string => typeof part === "string" && part.length > 0).join(" ");
  return [clock, body].filter((part) => part.length > 0).join(" ").slice(0, 120);
}

/**
 * Хвост журнала для `/google-ai-plus status`: последние события через `; `.
 * `undefined` — журнала нет (не было ни одного транспортного события).
 */
export function formatTransportTail(limit = 2, path: string = transportJournalPath()): string | undefined {
  const events = readTransportEvents(limit, path);
  if (events.length === 0) return undefined;
  return events.map(formatTransportEvent).join("; ");
}
