/**
 * Failover по выходам кольца при connect-ошибках.
 *
 * Живой замер (сессии 2026-12-05…09): ошибки хода вида
 * `fetch failed: Connect Timeout Error (attempted address: 103.133.69.139:1080,
 * timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)`. Кольцо карантинит выход, но
 * запрос не повторяет — ход падает, хотя в пуле есть живые выходы. Слой
 * `withConnectFailover` стоит НАД кольцом: повтор = новый dispatch, и ring
 * берёт следующего соседа.
 *
 * Проверки: connect-ошибка → повтор через другой выход; не-connect ошибка
 * отдаётся сразу; после начала ответа повтор невозможен; исчерпание бюджета
 * отдаёт ошибку пи; проводка через `ensureDispatcherInstalled` действительно
 * меняет выход.
 * Запуск: node test/connect-failover.test.ts
 */
import assert from "node:assert/strict";
import { getOrCreateDispatcherHub, resetHubForTests } from "@rarogcmex/pi-egress-core";
import {
  ensureDispatcherInstalled,
  isAbortLikeError,
  isExitTransportError,
  withConnectFailover,
  GOOGLE_ORIGIN,
  type ConnectFailoverConfig,
} from "../extensions/proxy.ts";
import { ProxyRotator } from "../extensions/proxy-pool.ts";

/* ── Фейки протокола ундичи ─────────────────────────────────────────────── */

function connectError(code = "UND_ERR_CONNECT_TIMEOUT"): Error {
  const err = new Error(`Connect Timeout Error (attempted address: 103.133.69.139:1080, timeout: 10000ms) (${code})`);
  (err as NodeJS.ErrnoException).code = code;
  return err;
}

/** Точный диалект пи: `fetch failed: Headers timeout after 60000 ms (CODE)`. */
function headersTimeoutError(): Error {
  const cause = Object.assign(new Error("Headers timeout after 60000 ms (PI_GOOGLE_AI_PLUS_HEADERS_TIMEOUT)"), {
    code: "PI_GOOGLE_AI_PLUS_HEADERS_TIMEOUT",
    timeoutKind: "headers",
    timeoutMs: 60_000,
  });
  const err = Object.assign(new TypeError(`fetch failed: ${cause.message}`), { cause });
  return err;
}

function makeReceiver() {
  const rec = {
    status: undefined as number | undefined,
    chunks: [] as Uint8Array[],
    ended: false,
    error: undefined as unknown,
    startedSeen: 0,
    startCalls: 0,
    onResponseStarted() {
      rec.startedSeen += 1;
    },
    onResponseStart(_controller: unknown, status: number) {
      rec.startCalls += 1;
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

interface Step {
  /** Успешный ответ с телом. */
  body?: string;
  /** Ошибка соединения. */
  error?: unknown;
  /** Успешный старт ответа, затем ошибка в стриме. */
  bodyThenError?: { body: string; error: unknown };
}

function makeTarget(steps: Step[]) {
  const target = {
    attempts: [] as number[],
    dispatch(_opts: unknown, handler: unknown): boolean {
      const index = Math.min(target.attempts.length, steps.length - 1);
      target.attempts.push(index);
      const step = steps[index];
      const h = handler as Record<string, (...args: unknown[]) => void>;
      const controller = { aborted: false, abort() {} };
      setTimeout(() => {
        h.onRequestStart?.(controller, {});
        if (step.error !== undefined) {
          h.onResponseError?.(controller, step.error);
          return;
        }
        h.onResponseStarted?.();
        h.onResponseStart?.(controller, 200, { "content-type": "text/event-stream" }, "");
        if (step.body !== undefined) h.onResponseData?.(controller, Buffer.from(step.body));
        if (step.bodyThenError) {
          h.onResponseData?.(controller, Buffer.from(step.bodyThenError.body));
          h.onResponseError?.(controller, step.bodyThenError.error);
          return;
        }
        h.onResponseEnd?.(controller, {});
      }, 1);
      return true;
    },
  };
  return target;
}

function makeConfig(overrides: Partial<ConnectFailoverConfig> = {}) {
  const events: Array<{ stage: string; label: string }> = [];
  const retries: Array<{ attempt: number; total: number; detail: string }> = [];
  const exhausted: Array<{ attempts: number; detail: string }> = [];
  const config: ConnectFailoverConfig = {
    maxAttempts: 3,
    baseMs: 1,
    maxMs: 2,
    onRetry: (info) => retries.push({ attempt: info.attempt, total: info.total, detail: info.detail }),
    onExhausted: (info) => exhausted.push(info),
    log: (stage, label) => events.push({ stage, label }),
    ...overrides,
  };
  return { config, events, retries, exhausted };
}

const until = async (predicate: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("условие не выполнено за отведённое время");
    await new Promise((r) => setTimeout(r, 5));
  }
};

const OPTS = { origin: GOOGLE_ORIGIN, path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", method: "POST", body: new Uint8Array([123, 125]) };

/* ── 1. Connect-ошибка → повтор → успех ─────────────────────────────────── */

{
  const target = makeTarget([{ error: connectError() }, { body: 'data: {"candidates":[]}\n' }]);
  const { config, retries } = makeConfig();
  const layer = withConnectFailover(target, config);
  const rec = makeReceiver();

  layer.dispatch(OPTS, rec);
  await until(() => rec.ended);

  assert.equal(target.attempts.length, 2, "первый выход упал — второй отработал");
  assert.equal(rec.status, 200, "пи видит только успех");
  assert.equal(rec.error, undefined, "ошибка выхода не долетела до пи");
  assert.deepEqual(retries.map((r) => r.attempt), [1]);
  assert.equal(retries[0].total, 2, "total — число повторов, не попыток");
  assert.equal(retries[0].detail, "UND_ERR_CONNECT_TIMEOUT", "в журнал/уведомление уходит код, без кредов");
}

/* ── 2. Не-connect ошибка — сразу пи, бюджет не тратится ────────────────── */

{
  const other = Object.assign(new Error("socket hang up"), { code: "UND_ERR_SOCKET_WEIRD" });
  const target = makeTarget([{ error: other }]);
  const { config, retries } = makeConfig();
  const layer = withConnectFailover(target, config);
  const rec = makeReceiver();

  layer.dispatch(OPTS, rec);
  await until(() => rec.error !== undefined);

  assert.equal(target.attempts.length, 1, "не наша ошибка — не повторяем");
  assert.equal(retries.length, 0);
  assert.strictEqual(rec.error, other, "пи получает исходную ошибку");
}

/* ── 3. Повторяем и ECONNRESET/EHOSTUNREACH (класс connect) ─────────────── */

{
  for (const code of ["ECONNRESET", "EHOSTUNREACH", "EAI_AGAIN", "UND_ERR_SOCKS5_HANDSHAKE"]) {
    const target = makeTarget([{ error: connectError(code) }, { body: "ok" }]);
    const { config } = makeConfig();
    const layer = withConnectFailover(target, config);
    const rec = makeReceiver();
    layer.dispatch(OPTS, rec);
    await until(() => rec.ended);
    assert.equal(target.attempts.length, 2, `${code} — повод сменить выход`);
    assert.equal(rec.text(), "ok");
  }
}

/* ── 4. Ответ уже начался — повтор запрещён (часть вывода у пи) ─────────── */

{
  const target = makeTarget([
    { bodyThenError: { body: "data: 1\n", error: connectError() } },
    { body: "data: 2\n" },
  ]);
  const { config } = makeConfig();
  const layer = withConnectFailover(target, config);
  const rec = makeReceiver();

  layer.dispatch(OPTS, rec);
  await until(() => rec.error !== undefined);

  assert.equal(target.attempts.length, 1, "после старта ответа повтора нет");
  assert.equal(rec.text(), "data: 1\n", "частичный вывод остался у пи");
  assert.equal(rec.startCalls, 1, "второй onResponseStart не приходит");
}

/* ── 5. Бюджет исчерпан — ошибка пи, одно уведомление ───────────────────── */

{
  const target = makeTarget([{ error: connectError() }]);
  const { config, exhausted, events } = makeConfig({ maxAttempts: 3 });
  const layer = withConnectFailover(target, config);
  const rec = makeReceiver();

  layer.dispatch(OPTS, rec);
  await until(() => rec.error !== undefined);

  assert.equal(target.attempts.length, 3, "1 попытка + 2 повтора");
  assert.equal(exhausted.length, 1);
  assert.equal(exhausted[0].attempts, 3);
  assert.ok(events.some((e) => e.stage === "connect-failover-exhausted"));
  assert.ok(rec.error instanceof Error);
}

/* ── 5b. Пул из одного выхода: переключаться некуда — без повторов ──────── */

{
  const target = makeTarget([{ error: connectError() }]);
  const { config, retries, exhausted, events } = makeConfig({ maxAttempts: 3, hasAlternatives: () => false });
  const layer = withConnectFailover(target, config);
  const rec = makeReceiver();

  layer.dispatch(OPTS, rec);
  await until(() => rec.error !== undefined);

  assert.equal(target.attempts.length, 1, "единственный выход — повтор бессмыслен");
  assert.equal(retries.length, 0);
  assert.equal(exhausted.length, 0, "это не «все выходы упали», а «другого нет»");
  assert.ok(events.some((e) => e.stage === "connect-failover-single"));
}

/* ── 5b2. Аборт пи — не повод менять выход ─────────────────────────────── */

{
  const aborted = Object.assign(new Error("The operation was aborted"), { code: "UND_ERR_ABORTED", name: "AbortError" });
  assert.equal(isAbortLikeError(aborted), true);
  assert.equal(isAbortLikeError({ cause: aborted }), true, "аборт внутри cause тоже распознаётся");
  assert.equal(isAbortLikeError(connectError()), false);

  const target = makeTarget([{ error: aborted }]);
  const { config, retries } = makeConfig();
  const layer = withConnectFailover(target, config);
  const rec = makeReceiver();

  layer.dispatch(OPTS, rec);
  await until(() => rec.error !== undefined);

  assert.equal(target.attempts.length, 1, "отменённый запрос не повторяем по другим выходам");
  assert.equal(retries.length, 0);
  assert.strictEqual(rec.error, aborted);
}

/* ── 5c. Headers timeout — тот же повод сменить выход, что и TCP-отказ ──── */

{
  const timeout = headersTimeoutError();
  assert.equal(isExitTransportError(timeout), true, "headers timeout — транспортная ошибка выхода");
  const target = makeTarget([{ error: timeout }, { body: "data: ok\n" }]);
  const { config, retries } = makeConfig();
  const layer = withConnectFailover(target, config);
  const rec = makeReceiver();

  layer.dispatch(OPTS, rec);
  await until(() => rec.ended);

  assert.equal(target.attempts.length, 2, "60 с тишины на одном выходе — пробуем соседа");
  assert.equal(rec.status, 200, "пи видит ответ, а не таймаут");
  assert.equal(retries.length, 1);
  assert.equal(retries[0].detail, "PI_GOOGLE_AI_PLUS_HEADERS_TIMEOUT", "в журнал/уведомление — код, без кредов");
}

/* ── 5d. Бюджет времени: не ждать три раза по 60 с ────────────────────── */

{
  const target = makeTarget([{ error: headersTimeoutError() }]);
  const { config, events, retries } = makeConfig({ maxAttempts: 3, budgetMs: 0 });
  const layer = withConnectFailover(target, config);
  const rec = makeReceiver();

  layer.dispatch(OPTS, rec);
  await until(() => rec.error !== undefined);

  assert.equal(target.attempts.length, 1, "бюджет исчерпан — второй минуты ожидания не будет");
  assert.equal(retries.length, 0);
  assert.ok(events.some((e) => e.stage === "connect-failover-budget"));
}

/* ── 6. Проводка: слой над кольцом реально меняет выход ─────────────────── */

{
  resetHubForTests();
  const hub = getOrCreateDispatcherHub();
  const hrefs = ["http://10.0.0.1:1080", "http://10.0.0.2:1080", "http://10.0.0.3:1080", "http://10.0.0.4:1080", "http://10.0.0.5:1080"];
  const rotator = new ProxyRotator();
  rotator.setPool(hrefs);
  let globalDispatcher: unknown = { dispatch: () => true };

  // Все выходы падают на TCP: после каждой попытки виновный уходит в карантин,
  // значит следующий dispatch обязан взять другого соседа.
  const hits: string[] = [];
  const createProxyAgent = (url: URL): { dispatch(opts: unknown, handler: unknown): boolean } => {
    const href = url.toString().replace(/\/$/, "");
    hits.push(href);
    const fake = makeTarget([{ error: connectError() }]);
    return { dispatch: (opts, handler) => fake.dispatch(opts, handler) };
  };

  const installed = ensureDispatcherInstalled(
    {
      getGlobalDispatcher: () => globalDispatcher,
      setGlobalDispatcher: (d) => {
        globalDispatcher = d;
      },
      createProxyAgent: createProxyAgent as never,
      Dispatcher: class {} as never,
    },
    {
      // Ротация выходов включена (дефолт расширения): pick исключает
      // карантинный выход — иначе pin залочен на pool[0].
      proxyPool: { rotator, getPoolHrefs: () => hrefs, rotationEnabled: () => true } as never,
      hub,
      connectFailover: { maxAttempts: 3, baseMs: 1, maxMs: 2 },
    },
  );
  assert.equal(installed.installed, true);

  const hubDispatcher = globalDispatcher as { dispatch(opts: unknown, handler: unknown): boolean };
  const rec = makeReceiver();
  hubDispatcher.dispatch(OPTS, rec);
  await until(() => rec.error !== undefined);

  assert.equal(hits.length, 3, "1 попытка + 2 повтора failover");
  assert.equal(new Set(hits).size, 3, `каждый повтор шёл через новый выход: ${hits.join(" → ")}`);
  assert.ok(rec.error instanceof Error, "после исчерпания ошибка уходит в пи");
  resetHubForTests();
}

console.log("✓ connect-failover");
