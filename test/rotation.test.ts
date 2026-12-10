/**
 * Тесты транспортного шва ротации ключей (тикет 15): переписывание
 * Authorization, переключение на 429 после исчерпания, мёртвые 401/403,
 * два круга → настоящий 429 пи, аборт в паузе, прозрачность для 5xx и
 * регрессия (выключено/нет пула — как сегодня).
 * Запуск: node test/rotation.test.ts
 * Цели и хендлеры — фейки (без ундичи): протокол новый (он в ундичи 8 обязателен).
 */
import assert from "node:assert/strict";
import {
  retryDelayFromBody,
  extractApiKey,
  withApiKey,
  resolveCooldownMs,
  withKeyRotation,
  classifyRotationResponse,
  DEFAULT_ROTATION_COOLDOWN_MS,
  MAX_ROTATION_COOLDOWN_MS,
  MAX_OVERLOAD_RETRIES,
  OVERLOAD_RETRY_BASE_MS,
  OVERLOAD_RETRY_MAX_MS,
} from "../extensions/proxy.ts";
import { KeyRotator, maskKey, BILLING_COOLDOWN_MS, DEFAULT_MAX_ROTATION_ATTEMPTS } from "../extensions/keys.ts";

/* ── Фейки протокола ундичи ─────────────────────────────────────────────── */

function makeController() {
  return {
    aborted: false,
    reason: null as unknown,
    paused: false,
    rawHeaders: null as unknown,
    pause() {
      this.paused = true;
    },
    resume() {
      this.paused = false;
    },
    abort(reason: unknown) {
      this.aborted = true;
      this.reason = reason;
    },
  };
}

/** Хендлер-приёмник: записывает, что реально дошло до пи. */
function makeReceiver() {
  const rec = {
    requestStarts: 0,
    controller: undefined as ReturnType<typeof makeController> | undefined,
    status: undefined as number | undefined,
    headers: undefined as Record<string, string> | undefined,
    statusMessage: undefined as unknown,
    chunks: [] as Uint8Array[],
    ended: false,
    trailers: undefined as unknown,
    error: undefined as unknown,
  };
  const handler = {
    rec,
    onRequestStart(controller: unknown) {
      rec.requestStarts += 1;
      rec.controller = controller as never;
    },
    onResponseStart(_controller: unknown, status: number, headers: Record<string, string>, statusMessage: unknown) {
      rec.status = status;
      rec.headers = headers;
      rec.statusMessage = statusMessage;
    },
    onResponseData(_controller: unknown, chunk: Uint8Array) {
      rec.chunks.push(chunk);
    },
    onResponseEnd(_controller: unknown, trailers: unknown) {
      rec.ended = true;
      rec.trailers = trailers;
    },
    onResponseError(_controller: unknown, err: unknown) {
      rec.error = err;
    },
  };
  return handler;
}

type Responder = (key: string | undefined, opts: Record<string, unknown>, attempt: number) =>
  | { status: number; headers?: Record<string, string>; body?: string; statusMessage?: string }
  | { error: unknown };

/** Цель-диспетчер: отвечает по скрипту в зависимости от ключа в Authorization. */
function makeTarget(respond: Responder) {
  const target = {
    attempts: [] as Array<{ key: string | undefined; opts: Record<string, unknown> }>,
    dispatch(opts: unknown, handler: unknown): boolean {
      const record = { key: extractApiKey((opts as { headers?: unknown }).headers), opts: opts as Record<string, unknown> };
      target.attempts.push(record);
      const h = handler as Record<string, (...args: unknown[]) => void>;
      const controller = makeController();
      setTimeout(() => {
        h.onRequestStart?.(controller);
        const response = respond(record.key, record.opts, target.attempts.length);
        if ("error" in response) {
          h.onResponseError?.(controller, response.error);
          return;
        }
        h.onResponseStart?.(controller, response.status, response.headers ?? {}, response.statusMessage ?? "");
        if (response.body !== undefined) h.onResponseData?.(controller, Buffer.from(response.body));
        h.onResponseEnd?.(controller, {});
      }, 1);
      return true;
    },
  };
  return target;
}

function flush(ms = 30): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function makeRotation(opts: {
  poolKeys?: string[];
  enabled?: boolean;
  respond: Responder;
  now?: () => number;
  maxAttempts?: number;
  cooldown?: { defaultCooldownMs?: number; maxCooldownMs?: number; minCooldownMs?: number };
  onSwitch?: (info: { from: string; to: string; status: number }) => void;
  onDeadKey?: (key: string, status: number) => void;
  onBillingKey?: (key: string, status: number) => void;
  onExhausted?: (info: { attempts: number; status: number }) => void;
  onCooldownWait?: (ms: number) => void;
  onNoRotate?: (info: { status: number; reason: string }) => void;
  onOverloadRetry?: (info: { status: number; delayMs: number; attempt: number; total: number }) => void;
  overloadRetryBaseMs?: number;
  overloadRetryMaxMs?: number;
  maxOverloadRetries?: number;
}) {
  const rotator = new KeyRotator();
  const target = makeTarget(opts.respond);
  const rotation = withKeyRotation(target, {
    rotator,
    getPoolKeys: () => opts.poolKeys ?? [],
    enabled: () => opts.enabled ?? true,
    now: opts.now,
    maxAttempts: opts.maxAttempts,
    ...opts.cooldown,
    onSwitch: opts.onSwitch,
    onDeadKey: opts.onDeadKey,
    onBillingKey: opts.onBillingKey,
    onExhausted: opts.onExhausted,
    onCooldownWait: opts.onCooldownWait,
    onNoRotate: opts.onNoRotate,
    onOverloadRetry: opts.onOverloadRetry,
    overloadRetryBaseMs: opts.overloadRetryBaseMs,
    overloadRetryMaxMs: opts.overloadRetryMaxMs,
    maxOverloadRetries: opts.maxOverloadRetries,
  });
  return { rotator, target, rotation };
}

/* ── 1. Вспомогательные швы ─────────────────────────────────────────────── */

// 1.1 Извлечение ключа: x-goog-api-key — основная форма, Bearer — резервная.
{
  assert.equal(extractApiKey({ "x-goog-api-key": "AIzaSyFAKEsecret" }), "AIzaSyFAKEsecret");
  assert.equal(extractApiKey({ "X-Goog-Api-Key": "AIzaSyFAKEx" }), "AIzaSyFAKEx");
  assert.equal(extractApiKey(["x-goog-api-key", "AIzaSyFAKEy"]), "AIzaSyFAKEy");
  assert.equal(extractApiKey({ authorization: "Bearer AIzaSyFAKEbearer" }), "AIzaSyFAKEbearer");
  assert.equal(extractApiKey({ authorization: "Basic abc" }), undefined);
  assert.equal(extractApiKey({}), undefined);
  assert.equal(extractApiKey(undefined), undefined);
}

// 1.2 Переписывание ключа: x-goog-api-key ставится, authorization снимается.
{
  const obj = withApiKey({ Authorization: "Bearer old", "content-type": "application/json" }, "AIzaSyFAKEnew");
  assert.deepEqual(obj, { "x-goog-api-key": "AIzaSyFAKEnew", "content-type": "application/json" });
  assert.deepEqual(withApiKey({ "x-a": "1" }, "k"), { "x-a": "1", "x-goog-api-key": "k" });
  const arr = withApiKey(["authorization", "Bearer old", "X-B", "2"], "AIzaSyFAKEnew");
  assert.deepEqual(arr, ["x-goog-api-key", "AIzaSyFAKEnew", "X-B", "2"]);
  const arrPlain = withApiKey(["X-B", "2"], "k");
  assert.deepEqual(arrPlain, ["X-B", "2", "x-goog-api-key", "k"]);
  assert.deepEqual(withApiKey(undefined, "k"), { "x-goog-api-key": "k" });
}

// 1.3 Кулдаун: дефолт без заголовка, пол 2 с, кап сверху.
{
  assert.equal(resolveCooldownMs({ "retry-after-ms": "1200" }), 2000, "короткий заголовок — пол 2 с");
  assert.equal(resolveCooldownMs({ "retry-after": "7" }), 7000);
  assert.equal(resolveCooldownMs({}), DEFAULT_ROTATION_COOLDOWN_MS, "нет заголовка — дефолт");
  assert.equal(resolveCooldownMs({ "retry-after": "99999" }), MAX_ROTATION_COOLDOWN_MS, "кап");
  assert.equal(
    resolveCooldownMs({ "retry-after-ms": "500" }, { defaultCooldownMs: 100, maxCooldownMs: 400, minCooldownMs: 0 }),
    400,
    "настройки переопределяются",
  );
}

// 1.4 Подсказка паузы из тела 429 (Google: `details[].retryDelay`).
{
  assert.equal(
    retryDelayFromBody('{"error":{"details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"7s"}]}}'),
    7000,
  );
  assert.equal(retryDelayFromBody('{"error":{"details":[{"retryDelay":"2.5s"}]}}'), 2500);
  assert.equal(retryDelayFromBody('{"error":{"message":"no hint"}}'), undefined);
  assert.equal(retryDelayFromBody('{"retryDelay":"999999s"}'), DEFAULT_ROTATION_COOLDOWN_MS * 10, "кап на абсурдную подсказку");
}

/* ── 2. Прозрачность: выключено/нет пула — байт-в-байт как сегодня ───────── */

// 2.1 Ротация выключена — запрос проходит в цель как есть (тот же opts и handler).
{
  const { target, rotation } = makeRotation({ enabled: false, poolKeys: ["AIzaSyFAKEb"], respond: () => ({ status: 200 }) });
  const handler = makeReceiver();
  const opts = { origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" };
  assert.equal(rotation.dispatch(opts, handler), true);
  await flush();
  assert.equal(target.attempts.length, 1);
  assert.strictEqual(target.attempts[0].opts, opts, "opts не подменяется");
  assert.equal(handler.rec.status, 200);
}

// 2.2 Пул пуст — как сегодня.
{
  const { target, rotation } = makeRotation({ poolKeys: [], respond: () => ({ status: 200 }) });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, handler);
  await flush();
  assert.equal(target.attempts.length, 1);
  assert.equal(target.attempts[0].key, "AIzaSyFAKEpi", "ключ не тронут");
  assert.equal(handler.rec.status, 200);
}

// 2.3 Пул — только дубликат ключа пи: ротация no-op.
{
  const { target, rotation } = makeRotation({ poolKeys: ["AIzaSyFAKEpi"], respond: () => ({ status: 200 }) });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, handler);
  await flush();
  assert.equal(target.attempts.length, 1);
  assert.equal(handler.rec.status, 200);
}

/* ── 3. Успех: стриминг без буферизации, липкий ключ ────────────────────── */

{
  const { rotator, target, rotation } = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: (key) => ({ status: 200, headers: { "content-type": "text/event-stream" }, body: "данные" }),
  });
  const handler = makeReceiver();
  rotation.dispatch(
    { origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", method: "POST", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: '{"m":1}' },
    handler,
  );
  await flush();
  assert.equal(target.attempts.length, 1);
  assert.equal(target.attempts[0].key, "AIzaSyFAKEpi", "первый в пуле — ключ пи");
  assert.equal(handler.rec.status, 200);
  assert.equal(handler.rec.headers?.["content-type"], "text/event-stream");
  assert.equal(Buffer.concat(handler.rec.chunks as Buffer[]).toString(), "данные");
  assert.equal(handler.rec.ended, true);
  assert.equal(handler.rec.requestStarts, 1, "onRequestStart один на запрос");
  assert.equal(rotator.activeKey(), "AIzaSyFAKEpi", "успех делает ключ липким");
}

/* ── 4. 429 → кулдаун → переключение на следующий ключ → 200 ────────────── */

{
  const switches: Array<{ from: string; to: string; status: number }> = [];
  const { rotator, target, rotation } = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: (key) =>
      key === "AIzaSyFAKEpi"
        ? { status: 429, headers: { "retry-after-ms": "1500" }, body: '{"error":{"code":429,"message":"Quota exceeded for metric: generate_content_free_tier_requests, limit: 20, model: gemini-4-hydrogen"}}' }
        : { status: 200, body: "ок" },
    onSwitch: (info) => switches.push(info),
  });
  const handler = makeReceiver();
  rotation.dispatch(
    { origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", method: "POST", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: '{"x":1}' },
    handler,
  );
  await flush();
  assert.equal(target.attempts.length, 2, "две попытки: ключ пи и следующий");
  assert.equal(target.attempts[0].key, "AIzaSyFAKEpi");
  assert.equal(target.attempts[1].key, "AIzaSyFAKEb");
  // тело запроса на обеих попытках цело
  for (const attempt of target.attempts) {
    assert.equal(attempt.opts.body, '{"x":1}', "тело не искажается");
  }
  // переписанный заголовок у второй попытки
  assert.equal((target.attempts[1].opts.headers as Record<string, string>)["x-goog-api-key"], "AIzaSyFAKEb");
  assert.equal(handler.rec.status, 200, "пи видит 200 — ротация прозрачна");
  assert.equal(Buffer.concat(handler.rec.chunks as Buffer[]).toString(), "ок");
  assert.deepEqual(switches, [{ from: "AIzaSyFAKEpi", to: "AIzaSyFAKEb", status: 429 }]);
  assert.equal(rotator.activeKey(), "AIzaSyFAKEb");
  // 429-ответ ключа пи не дошёл до приёмника (промежуточный)
  assert.notEqual(handler.rec.status, 429);
}

/* ── 5. 401 → ключ мёртв до конца сессии ────────────────────────────────── */
// Google отдаёт «мёртвый ключ» как 400 INVALID_ARGUMENT с «API key not valid»;
// этот случай проверяется отдельным блоком 5b ниже.

{
  const dead: Array<{ key: string; status: number }> = [];
  const { rotator, target, rotation } = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: (key) => (key === "AIzaSyFAKEpi" ? { status: 401, body: "нет" } : { status: 200, body: "ок" }),
    onDeadKey: (key, status) => dead.push({ key, status }),
  });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, handler);
  await flush();
  assert.equal(handler.rec.status, 200);
  assert.equal(rotator.isDead("AIzaSyFAKEpi"), true, "ключ пи мёртв");
  assert.deepEqual(dead, [{ key: "AIzaSyFAKEpi", status: 401 }]);

  // следующий запрос: мёртвый ключ не пробуется вовсе
  const handler2 = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, handler2);
  await flush();
  assert.equal(target.attempts.length, 3, "только одна новая попытка — сразу живой ключ");
  assert.equal(target.attempts[2].key, "AIzaSyFAKEb");
  assert.equal(handler2.rec.status, 200);
}

/* ── 5b. 400 «API key not valid» → ключ мёртв, ротация идёт ─────────────── */
{
  const dead: Array<{ key: string; status: number }> = [];
  const { rotator, target, rotation } = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: (key) =>
      key === "AIzaSyFAKEpi"
        ? { status: 400, body: '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}' }
        : { status: 200, body: "ок" },
    onDeadKey: (key, status) => dead.push({ key, status }),
  });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { "x-goog-api-key": "AIzaSyFAKEpi" }, body: "{}" }, handler);
  await flush();
  assert.equal(target.attempts.length, 2, "400 с мёртвым ключом ротируется");
  assert.equal(rotator.isDead("AIzaSyFAKEpi"), true);
  assert.deepEqual(dead, [{ key: "AIzaSyFAKEpi", status: 400 }]);
  assert.equal(handler.rec.status, 200);
}

/* ── 5c. 429 «limit: 0» → нет квоты у модели, ключ НЕ меняется ──────────── */
{
  const stops: Array<{ status: number; reason: string }> = [];
  const { rotator, target, rotation } = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: () => ({
      status: 429,
      body: '{"error":{"code":429,"message":"Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-4-neon"}}',
    }),
    onNoRotate: (info) => stops.push(info),
  });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-neon:streamGenerateContent", headers: { "x-goog-api-key": "AIzaSyFAKEpi" }, body: "{}" }, handler);
  await flush();
  assert.equal(target.attempts.length, 1, "пул не крутится: квоты нет у всех free-tier ключей");
  assert.equal(handler.rec.status, 429, "пи видит настоящий 429");
  assert.deepEqual(stops, [{ status: 429, reason: "entitlement" }]);
  assert.equal(rotator.isDead("AIzaSyFAKEpi"), false, "ключ жив — это про модель, не про ключ");
}

/* ── 5d-2. 402 «prepayment credits are depleted» → ключ в карантин, ротация ── */
{
  const billing: Array<{ key: string; status: number }> = [];
  let clock = 1_000_000;
  const { rotator, target, rotation } = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: (key) =>
      key === "AIzaSyFAKEpi"
        ? {
            status: 402,
            body: '{"error":{"code":402,"message":"Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing. Learn more at https://ai.google.dev/gemini-api/docs/billing#prepay. ","status":"RESOURCE_EXHAUSTED"}}',
          }
        : { status: 200, body: "ок" },
    now: () => clock,
    onBillingKey: (key, status) => billing.push({ key, status }),
  });

  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-neon:streamGenerateContent", headers: { "x-goog-api-key": "AIzaSyFAKEpi" }, body: "{}" }, handler);
  await flush();
  assert.equal(target.attempts.length, 2, "проект без кредитов — один переход на живой ключ");
  assert.equal(target.attempts[1].key, "AIzaSyFAKEb");
  assert.equal(handler.rec.status, 200);
  assert.deepEqual(billing, [{ key: "AIzaSyFAKEpi", status: 402 }], "входная точка узнала про карантин");
  assert.equal(
    rotator.cooldownLeft("AIzaSyFAKEpi", clock),
    BILLING_COOLDOWN_MS,
    "карантин на часы, а не на retryDelay из тела",
  );
  assert.equal(rotator.activeKey(), "AIzaSyFAKEb", "липкость на оплаченном ключе");

  // Второй запрос: биллинговый ключ не пробуется вовсе — ни секунды ожидания.
  const handler2 = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-neon:streamGenerateContent", headers: { "x-goog-api-key": "AIzaSyFAKEpi" }, body: "{}" }, handler2);
  await flush();
  assert.equal(target.attempts.length, 3, "ровно одна новая попытка — сразу оплаченный ключ");
  assert.equal(target.attempts[2].key, "AIzaSyFAKEb");
  assert.equal(handler2.rec.status, 200);
}

/* ── 5d. 400 гео-блок → без ротации, ответ как есть ─────────────────────── */
{
  const stops: Array<{ status: number; reason: string }> = [];
  const { target, rotation } = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: () => ({ status: 400, body: '{"error":{"code":400,"message":"User location is not supported for the API use.","status":"FAILED_PRECONDITION"}}' }),
    onNoRotate: (info) => stops.push(info),
  });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { "x-goog-api-key": "AIzaSyFAKEpi" }, body: "{}" }, handler);
  await flush();
  assert.equal(target.attempts.length, 1, "гео-блок не лечится ключом");
  assert.equal(handler.rec.status, 400);
  assert.deepEqual(stops, [{ status: 400, reason: "geo" }]);
}

/* ── 6. Устойчивый 429 на всех ключах → пи получает настоящий 429 после 2 кругов ─ */

{
  const exhausted: Array<{ attempts: number; status: number }> = [];
  const waits: number[] = [];
  let clock = 0;
  const { target, rotation } = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: () => ({ status: 429, headers: { "retry-after-ms": "10" }, body: '{"error":{"code":429,"message":"Quota exceeded for metric: generate_content_free_tier_requests, limit: 20"}}' }),
    now: () => clock,
    cooldown: { minCooldownMs: 0 }, // пол кулдауна проверен отдельно (тест 1.3) — тут чистые круги на коротком кулдауне
    onExhausted: (info) => exhausted.push(info),
    onCooldownWait: (ms) => waits.push(ms),
  });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, handler);
  // два круга по два ключа с паузами на кулдауны
  for (let i = 0; i < 12 && !handler.rec.ended && handler.rec.error === undefined; i++) {
    await flush(20);
    clock += 50; // время идёт — кулдауны откачиваются
  }
  assert.equal(target.attempts.length, 4, "2 круга × 2 ключа");
  assert.deepEqual(target.attempts.map((a) => a.key), ["AIzaSyFAKEpi", "AIzaSyFAKEb", "AIzaSyFAKEpi", "AIzaSyFAKEb"]);
  assert.equal(handler.rec.status, 429, "пи получает настоящий 429");
  assert.match(Buffer.concat(handler.rec.chunks as Buffer[]).toString(), /limit: 20/, "тело настоящего 429 дошло до пи");
  assert.equal(handler.rec.ended, true);
  assert.deepEqual(exhausted, [{ attempts: 4, status: 429 }]);
  assert.ok(waits.length >= 1, "были ожидания кулдаунов");
}

// 6b. Потолок попыток: массовый 429 на большом пуле не крутит все ключи.
// Квоты Google считаются на проект, а не на ключ, поэтому обход десятков
// ключей подряд почти не помогает, но стоит минуты (до 4 транспортных
// повторов на попытку + ожидание кулдауна). Замер 2026-11-27: 86 ключей → 174
// попытки; теперь — не больше MAX попыток на запрос.
{
  const exhausted: Array<{ attempts: number; status: number }> = [];
  // 41 ключ: потолок 32 не замыкает круг, поэтому не нужны ожидания кулдауна.
  const pool = Array.from({ length: 40 }, (_, i) => `AIzaSyFAKEpool${i}`);
  const { target, rotation } = makeRotation({
    poolKeys: pool,
    respond: () => ({ status: 429, headers: { "retry-after-ms": "5" }, body: '{"error":{"code":429,"message":"Quota exceeded for metric: generate_content_free_tier_requests, limit: 20"}}' }),
    onExhausted: (info) => exhausted.push(info),
  });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, handler);
  for (let i = 0; i < 60 && exhausted.length === 0; i++) await flush(20);
  assert.equal(target.attempts.length, DEFAULT_MAX_ROTATION_ATTEMPTS, "попыток — ровно потолок, а не обход всего пула");
  assert.deepEqual(exhausted, [{ attempts: DEFAULT_MAX_ROTATION_ATTEMPTS, status: 429 }]);
  assert.equal(handler.rec.status, 429, "пи получает настоящий 429");

  // Явный потолок через опцию слоя.
  const limited = makeRotation({
    poolKeys: pool,
    maxAttempts: 3,
    respond: () => ({ status: 429, headers: { "retry-after-ms": "5" }, body: "{}" }),
  });
  const h2 = makeReceiver();
  limited.rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, h2);
  await flush(40);
  assert.equal(limited.target.attempts.length, 3);
}

/* ── 7. 5xx и прочие статусы ──────────────────────────────────────────────
 * 503 «шлюз» (без текста перегрузки) — как раньше: не ротируется.
 * 503 «high demand» — новый диалект: повтор ТЕМ ЖЕ ключом с экспоненциальной
 * паузой; ключ и квота не при чём, кулдауна нет. */

// 7.1 Классификатор различает перегрузку и шлюзовый 503 по телу.
{
  const busyBody = '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}';
  assert.deepEqual(classifyRotationResponse(503, busyBody), { kind: "retry", reason: "overloaded" });
  assert.deepEqual(classifyRotationResponse(503, '{"error":{"message":"Service temporarily unavailable"}}'), { kind: "retry", reason: "overloaded" });
  assert.deepEqual(classifyRotationResponse(503, "шлюз"), { kind: "stop", reason: "other" }, "503 без текста перегрузки — не повод долбить ключ");
}

{
  const { rotator, target, rotation } = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: () => ({ status: 503, body: "шлюз" }),
  });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, handler);
  await flush();
  assert.equal(target.attempts.length, 1, "503-шлюз не ротируется");
  assert.equal(handler.rec.status, 503);
  assert.equal(rotator.activeKey(), "AIzaSyFAKEpi", "ключ остаётся активным");

  // 503 «high demand»: три повтора тем же ключом, паузы 1/2/4 мс (в проде — 5/10/20 с).
  const overload: Array<{ status: number; delayMs: number; attempt: number; total: number }> = [];
  const stopped: Array<{ status: number; reason: string }> = [];
  const busy = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: () => ({
      status: 503,
      body: '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}',
    }),
    onOverloadRetry: (info) => overload.push(info),
    onNoRotate: (info) => stopped.push(info),
    overloadRetryBaseMs: 1,
    overloadRetryMaxMs: 4,
    maxOverloadRetries: 3,
  });
  const hBusy = makeReceiver();
  busy.rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, hBusy);
  await flush(40);
  assert.equal(busy.target.attempts.length, 4, "1 первая попытка + 3 повтора");
  assert.ok(busy.target.attempts.every((a) => a.key === "AIzaSyFAKEpi"), "повторы идут тем же ключом");
  assert.equal(hBusy.rec.status, 503, "после исчерпания пи получает настоящий 503");
  assert.deepEqual(overload.map((i) => i.delayMs), [1, 2, 4], "экспоненциальные паузы");
  assert.deepEqual(overload.map((i) => i.attempt), [1, 2, 3]);
  assert.equal(overload[0].total, 3);
  assert.deepEqual(stopped, [{ status: 503, reason: "overloaded" }], "исчерпание — через onNoRotate");
  assert.equal(busy.rotator.activeKey(), "AIzaSyFAKEpi", "ключ остаётся активным");
  assert.equal(busy.rotator.cooldownLeft("AIzaSyFAKEpi", Date.now(), "gemini-4-hydrogen"), 0, "ключа в кулдауне нет");

  // 7.2 Боевой бюджет перегрузки: пик «high demand» держится дольше 30 с
  // (живой замер 2026-12-06), поэтому повторов не три, а пять.
  assert.equal(MAX_OVERLOAD_RETRIES, 5);
  const prodDelays = Array.from({ length: MAX_OVERLOAD_RETRIES }, (_, i) =>
    Math.min(OVERLOAD_RETRY_MAX_MS, OVERLOAD_RETRY_BASE_MS * 2 ** i),
  );
  assert.deepEqual(prodDelays, [5_000, 10_000, 20_000, 30_000, 30_000], "паузы 5/10/20/30/30 с");
  assert.equal(prodDelays.reduce((a, b) => a + b, 0), 95_000, "суммарное ожидание перегрузки ≈95 с");

  // 404 тоже не ротируется (мёртвая модель — не повод менять ключ)
  const t404 = makeRotation({ poolKeys: ["AIzaSyFAKEb"], respond: () => ({ status: 404, body: "нет модели" }) });
  const h404 = makeReceiver();
  t404.rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, h404);
  await flush();
  assert.equal(t404.target.attempts.length, 1);
  assert.equal(h404.rec.status, 404);
}

/* ── 8. Транспортная ошибка — не ротируется, доходит до пи ──────────────── */

{
  const conn = new Error("connect ECONNREFUSED") as NodeJS.ErrnoException;
  conn.code = "ECONNREFUSED";
  const { target, rotation } = makeRotation({ poolKeys: ["AIzaSyFAKEb"], respond: () => ({ error: conn }) });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, handler);
  await flush();
  assert.equal(target.attempts.length, 1);
  assert.strictEqual(handler.rec.error, conn);
}

/* ── 9. Аборт прерывает ротационное ожидание ────────────────────────────── */

{
  const { target, rotation } = makeRotation({
    poolKeys: ["AIzaSyFAKEb"],
    respond: () => ({ status: 429, headers: { "retry-after": "9999" }, body: "{}" }), // кулдаун под капом 300 с
  });
  const handler = makeReceiver();
  rotation.dispatch({ origin: "https://generativelanguage.googleapis.com", path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", headers: { authorization: "Bearer AIzaSyFAKEpi" }, body: "{}" }, handler);
  // обе попытки 429 → очередь в ожидание кулдауна
  await flush(20);
  assert.equal(target.attempts.length, 2, "до ожидания дошло");
  assert.equal(handler.rec.status, undefined, "ничего ещё не отдано пи");
  // пользователь жмёт Esc: феррь через контроллер вызывает аборт
  assert.ok(handler.rec.controller, "контроллер проброшен в хендлер");
  const reason = new Error("The operation was aborted.");
  reason.name = "AbortError";
  handler.rec.controller!.abort(reason);
  await flush(30);
  assert.equal(target.attempts.length, 2, "после аборта новых попыток нет");
  assert.equal(handler.rec.status, undefined, "ответ не отдаётся — феррь уже отклонён");
  assert.equal(handler.rec.error, undefined, "и синтетической ошибки нет — пи сам знает про аборт");
}

/* ── 10. Отчёт ротатора в уведомлениях — только маскированные суффиксы ──── */

{
  // проверяем, что маскировка доступна и не выдаёт ключ целиком
  const masked = maskKey("AIzaSyFAKEsecret-ABCD1234");
  assert.equal(masked, "…1234");
  assert.ok(!masked.includes("secret"));
}

console.log("rotation: все проверки прошли");
