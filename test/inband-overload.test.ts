/**
 * 503 внутри 200-стрима («in-band» перегрузка).
 *
 * Google может отдать перегрузку не статусом, а чанком успешного SSE-ответа:
 * `200` → `data: {"error":{"code":503,…,"status":"UNAVAILABLE"}}`. SDK
 * `@google/genai` бросает это как `ApiError` (`got status: UNAVAILABLE. …`),
 * и ни `RetryAgent` (видит 200), ни ротация (статус уже доставлен) не
 * вмешиваются. Живой замер 2026-12-09, сессия 01a243cc: `rotation-delivered`
 * 04:51:44 → ошибка в пи 04:51:52.
 *
 * Проверки: ошибка до контента повторяется; контент проходит без задержки и
 * без буферизации хвоста; ошибка после начала контента не повторяется (дубль
 * вывода), но попадает в колбэк; после исчерпания бюджета пи получает поток
 * как есть, а не тишину.
 * Запуск: node test/inband-overload.test.ts
 */
import assert from "node:assert/strict";
import { getOrCreateDispatcherHub, resetHubForTests } from "@rarogcmex/pi-egress-core";
import {
  classifySseLine,
  createSseSniffer,
  ensureDispatcherInstalled,
  inBandErrorMessage,
  inBandErrorRetryable,
  withInBandOverloadRetry,
  GOOGLE_ORIGIN,
  type InBandOverloadConfig,
} from "../extensions/proxy.ts";

/* ── Фейки протокола ундичи ─────────────────────────────────────────────── */

function makeReceiver() {
  const rec = {
    status: undefined as number | undefined,
    chunks: [] as Uint8Array[],
    ended: false,
    error: undefined as unknown,
    startedSeen: 0,
    onResponseStarted() {
      rec.startedSeen += 1;
    },
    onResponseStart(_controller: unknown, status: number) {
      rec.status = status;
    },
    onResponseData(_controller: unknown, chunk: Uint8Array) {
      rec.chunks.push(chunk);
    },
    onResponseEnd() {
      rec.ended = true;
    },
    onResponseError(_controller: unknown, err: unknown) {
      rec.error = err;
    },
    text(): string {
      return Buffer.concat(rec.chunks.map((c) => Buffer.from(c))).toString("utf8");
    },
  };
  return rec;
}

const SSE_HEADERS = { "content-type": "text/event-stream" };
const ERROR_CHUNK = `data: {"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}\n\n`;
const CONTENT_CHUNK = `data: {"candidates":[{"content":{"parts":[{"text":"ок"}]}}]}\n\n`;

/** Цель: на i-ю попытку отдаёт свой сценарий (по умолчанию — последний). */
function makeTarget(scripts: Array<{ status?: number; headers?: Record<string, string>; chunks: string[] }>) {
  const target = {
    attempts: 0,
    dispatch(_opts: unknown, handler: unknown): boolean {
      const index = Math.min(target.attempts, scripts.length - 1);
      target.attempts += 1;
      const script = scripts[index];
      const h = handler as Record<string, (...args: unknown[]) => void>;
      const controller = { aborted: false, abort() {} };
      setTimeout(() => {
        h.onRequestStart?.(controller, {});
        h.onResponseStarted?.();
        h.onResponseStart?.(controller, script.status ?? 200, script.headers ?? SSE_HEADERS, "");
        for (const chunk of script.chunks) h.onResponseData?.(controller, Buffer.from(chunk));
        h.onResponseEnd?.(controller, {});
      }, 1);
      return true;
    },
  };
  return target;
}

function makeConfig(overrides: Partial<InBandOverloadConfig> = {}) {
  const events: Array<{ stage: string; label: string }> = [];
  const config: InBandOverloadConfig & { events: typeof events } = {
    maxRetries: 3,
    baseMs: 1,
    maxMs: 2,
    log: (stage, label) => events.push({ stage, label }),
    events,
    ...overrides,
  };
  return config;
}

const until = async (predicate: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("условие не выполнено за отведённое время");
    await new Promise((r) => setTimeout(r, 5));
  }
};

/* ── 1. Разбор строк SSE ────────────────────────────────────────────────── */

{
  assert.equal(classifySseLine(""), "unknown");
  assert.equal(classifySseLine(": keepalive"), "unknown");
  assert.equal(classifySseLine("event: message"), "unknown");
  assert.equal(classifySseLine("data: [DONE]"), "content");
  assert.equal(classifySseLine(ERROR_CHUNK.trim()), "error", "503 в чанке — ошибка");
  assert.equal(classifySseLine(`data: {"error":{"code":429,"message":"quota"}}`), "error", "любой error-чанк — не контент");
  assert.equal(classifySseLine(CONTENT_CHUNK.trim()), "content");
  assert.equal(classifySseLine(`data: {"usageMetadata":{"totalTokenCount":1}}`), "content");
  assert.equal(classifySseLine(`data: {"promptFeedback":{"blockReason":"SAFETY"}}`), "content");
  assert.equal(
    classifySseLine(`data: {"candidates":[{"content":{"parts":[{"text":"текст про error и {\\"error\\":1} внутри строки"}]}}]}`),
    "content",
    "текст модели с словом error — не ошибка: смотрим только top-level",
  );
  // Пустая заготовка — ещё не ответ: именно после такой Google присылает 503
  // (живой замер: буфер 383 байта в момент ошибки, 22 случая).
  assert.equal(classifySseLine(`data: {"candidates":[{"content":{"parts":[{"text":""}]}}]}`), "unknown", "пустой текст — не контент");
  assert.equal(classifySseLine(`data: {"candidates":[{"content":{"parts":[]}}]}`), "unknown", "без частей — не контент");
  assert.equal(classifySseLine(`data: {"candidates":[{"content":{"parts":[{"text":"   "}]}}]}`), "unknown", "одни пробелы — не контент");
  assert.equal(
    classifySseLine(`data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read","args":{}}}]}}]}`),
    "content",
    "вызов инструмента — настоящий вывод",
  );
  assert.equal(classifySseLine(`data: {"candidates":[{"finishReason":"STOP"}]}`), "content", "финал без текста — тоже ответ");
  assert.equal(classifySseLine("data: {\"candidates\":[{\"cont"), "unknown", "недописанный JSON — ждём продолжения");
}

/* ── 2. Классификация ретраебельности (порт тикета 29 pi-nvidia-plus) ────── */
{
  const highDemand = inBandErrorMessage([Buffer.from(ERROR_CHUNK)]);
  assert.match(highDemand ?? "", /high demand/i, "текст ошибки извлекается из SSE-чанка");
  assert.equal(inBandErrorRetryable(highDemand), true, "перегрузка — повторяем");
  assert.equal(inBandErrorRetryable("Service temporarily overloaded"), true);
  assert.equal(inBandErrorRetryable("upstream request timeout"), true);
  assert.equal(inBandErrorRetryable("Content filter triggered for this prompt"), false, "фильтр повтором не лечится");
  assert.equal(inBandErrorRetryable("Request contains an invalid argument"), false);
  assert.equal(inBandErrorRetryable("context window exceeded"), false);
  assert.equal(inBandErrorRetryable(undefined), true, "без текста — считаем перегрузкой");
  assert.equal(inBandErrorMessage([Buffer.from(CONTENT_CHUNK)]), undefined, "контент — не ошибка");
}

/* ── 3. Детерминированный отказ в стриме — без повторов ──────────────────── */
{
  const FILTER_CHUNK = `data: {"error":{"code":400,"message":"Content filter triggered","status":"INVALID_ARGUMENT"}}\n\n`;
  const target = makeTarget([{ chunks: [FILTER_CHUNK] }]);
  const config = makeConfig();
  const layer = withInBandOverloadRetry(target, config);
  const rec = makeReceiver();

  layer.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/x:streamGenerateContent" }, rec);
  await until(() => rec.ended);

  assert.equal(target.attempts, 1, "non-retryable — бюджет повторов не жжём");
  assert.equal(rec.text(), FILTER_CHUNK, "пи видит исходную ошибку сразу");
  assert.ok(config.events.some((e) => e.stage === "inband-nonretryable"));
}

/* ── 4. Сниффер склеивает разорванные чанки ─────────────────────────────── */

{
  const sniffer = createSseSniffer();
  assert.equal(sniffer.feed(Buffer.from('data: {"cand')), "unknown");
  assert.equal(sniffer.feed(Buffer.from(`idates":[{"content":{"parts":[{"text":"a"}]}}]}\n`)), "content");
  assert.equal(sniffer.bytes() > 0, true);

  const cut = "\n" + ERROR_CHUNK;
  const half = Math.floor(cut.length / 2);
  const second = createSseSniffer();
  assert.equal(second.feed(Buffer.from(cut.slice(0, half))), "unknown");
  assert.equal(second.feed(Buffer.from(cut.slice(half))), "error", "ошибка видна после склейки");
}

/* ── 4b. Пустая заготовка, затем 503 → всё равно повтор ─────────────────── */

{
  const EMPTY_CHUNK = `data: {"candidates":[{"content":{"parts":[{"text":""}]}}]}\n\n`;
  const target = makeTarget([{ chunks: [EMPTY_CHUNK, ERROR_CHUNK] }, { chunks: [CONTENT_CHUNK] }]);
  const config = makeConfig();
  const layer = withInBandOverloadRetry(target, config);
  const rec = makeReceiver();

  layer.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/x:streamGenerateContent" }, rec);
  await until(() => rec.ended);

  assert.equal(target.attempts, 2, "пустой чанк не считается началом ответа — повтор возможен");
  assert.equal(rec.text(), CONTENT_CHUNK, "пи получил только настоящий ответ");
}

/* ── 5. Ошибка до контента → повтор → успешный стрим ─────────────────────── */

{
  const target = makeTarget([{ chunks: [ERROR_CHUNK] }, { chunks: [CONTENT_CHUNK] }]);
  const retries: Array<{ attempt: number; total: number }> = [];
  const config = makeConfig({ onRetry: (info) => retries.push({ attempt: info.attempt, total: info.total }) });
  const layer = withInBandOverloadRetry(target, config);
  const rec = makeReceiver();

  layer.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent" }, rec);
  await until(() => rec.ended);

  assert.equal(target.attempts, 2, "перегрузка в чанке — одна попытка съедена повтором");
  assert.deepEqual(retries, [{ attempt: 1, total: 3 }]);
  assert.equal(rec.status, 200);
  assert.equal(rec.text(), CONTENT_CHUNK, "пи получил только настоящий ответ");
  assert.equal(rec.chunks.length, 1, "ошибка не утекла в пи");
  assert.ok(
    config.events.some((e) => e.stage === "inband-overload"),
    "событие повтора попало в журнал",
  );
}

/* ── 6. Нормальный стрим проходит без повторов ──────────────────────────── */

{
  const target = makeTarget([{ chunks: [CONTENT_CHUNK, CONTENT_CHUNK] }]);
  const config = makeConfig();
  const layer = withInBandOverloadRetry(target, config);
  const rec = makeReceiver();

  layer.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/x:streamGenerateContent" }, rec);
  await until(() => rec.ended);

  assert.equal(target.attempts, 1, "без перегрузки — один запрос");
  assert.equal(rec.text(), CONTENT_CHUNK + CONTENT_CHUNK);
  assert.equal(config.events.length, 0, "ничего не логируется зря");
}

/* ── 7. Ошибка ПОСЛЕ начала контента: без повтора, но в журнале ──────────── */

{
  const target = makeTarget([{ chunks: [CONTENT_CHUNK, ERROR_CHUNK] }]);
  const mid: number[] = [];
  const config = makeConfig({ onMidStream: (info) => mid.push(info.bytes) });
  const layer = withInBandOverloadRetry(target, config);
  const rec = makeReceiver();

  layer.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/x:streamGenerateContent" }, rec);
  await until(() => rec.ended);

  assert.equal(target.attempts, 1, "после начала контента повторять нельзя — будет дубль");
  assert.equal(rec.text(), CONTENT_CHUNK + ERROR_CHUNK, "пи видит поток как есть");
  assert.equal(mid.length, 1, "событие midstream сообщено");
  assert.ok(config.events.some((e) => e.stage === "inband-overload-midstream"));
}

/* ── 8. Бюджет исчерпан: пи получает поток, а не тишину ─────────────────── */

{
  const target = makeTarget([{ chunks: [ERROR_CHUNK] }]);
  const exhausted: number[] = [];
  const config = makeConfig({ maxRetries: 2, onExhausted: (info) => exhausted.push(info.attempts) });
  const layer = withInBandOverloadRetry(target, config);
  const rec = makeReceiver();

  layer.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/x:streamGenerateContent" }, rec);
  await until(() => rec.ended);

  assert.equal(target.attempts, 3, "1 попытка + 2 повтора");
  assert.deepEqual(exhausted, [2]);
  assert.equal(rec.status, 200, "отдан исходный 200-поток");
  assert.equal(rec.text(), ERROR_CHUNK, "ошибка доходит до пи — иначе он повиснет");
  assert.ok(config.events.some((e) => e.stage === "inband-overload-exhausted"));
}

/* ── 9. Не-SSE и не-200 не трогаем ──────────────────────────────────────── */

{
  const target = makeTarget([
    { status: 429, headers: { "content-type": "application/json" }, chunks: ['{"error":{"code":429}}'] },
  ]);
  const config = makeConfig();
  const layer = withInBandOverloadRetry(target, config);
  const rec = makeReceiver();

  layer.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/x:generateContent" }, rec);
  await until(() => rec.ended);

  assert.equal(target.attempts, 1, "HTTP 429 — забота транспортного слоя и ротации, не этого");
  assert.equal(rec.status, 429);
  assert.equal(config.events.length, 0);
}

/* ── 10. Слой встаёт в стек хаба (проводка, не только сам слой) ───────────── */
{
  resetHubForTests();
  let globalDispatcher: unknown = { dispatch: () => true };
  const bare = makeTarget([{ chunks: [ERROR_CHUNK] }, { chunks: [CONTENT_CHUNK] }]);
  const hub = getOrCreateDispatcherHub();
  const installed = ensureDispatcherInstalled(
    {
      getGlobalDispatcher: () => globalDispatcher,
      setGlobalDispatcher: (d) => {
        globalDispatcher = d;
      },
      createProxyAgent: () => bare,
      Dispatcher: class {} as never,
    },
    {
      proxyUrl: new URL("http://127.0.0.1:9"),
      hub,
      inBandOverload: { maxRetries: 2, baseMs: 1, maxMs: 2 },
    },
  );
  assert.equal(installed.installed, true, "маршрут google зарегистрирован");

  // Проходим через маршрут хаба: origin публичный, поэтому фильтр loopback не мешает.
  const hubDispatcher = globalDispatcher as { dispatch(opts: unknown, handler: unknown): boolean };
  assert.equal(typeof hubDispatcher.dispatch, "function", "хаб подменил глобальный диспетчер");
  const rec = makeReceiver();
  hubDispatcher.dispatch({ origin: GOOGLE_ORIGIN, path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", method: "POST" }, rec);
  await until(() => rec.ended);

  assert.equal(bare.attempts, 2, "in-band 503 из-под хаба тоже повторяется");
  assert.equal(rec.text(), CONTENT_CHUNK, "пи получил только настоящий ответ");
  resetHubForTests();
}

console.log("✓ inband-overload");