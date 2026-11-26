/**
 * Гео-страж: Google отвечает 400 FAILED_PRECONDITION с «User location is not
 * supported» на запрос с заблокированного IP. Кольцо прокси считает ЛЮБОЙ
 * HTTP-ответ доказательством достижимости выхода и продолжило бы пинить
 * заблокированный выход, убивая каждый следующий запрос. Страж обязан:
 *   1) заметить маркер в теле ошибки;
 *   2) сообщить наружу адрес именно своего выхода (карантин кольца);
 *   3) отдать ответ пи БАЙТ-В-БАЙТ — подмена скрыла бы настоящую причину;
 *   4) не трогать успешный SSE-поток (задержка первого токена не растёт).
 *
 * Запуск: node test/geo-guard.test.ts
 */
import assert from "node:assert/strict";
import { isGeoBlockedBody, isGuardCandidate, GUARD_SNIFF_MAX_BYTES, withGeoGuard } from "../extensions/proxy.ts";

/* ── Фейки протокола ундичи ─────────────────────────────────────────────── */

function makeReceiver() {
  const rec = {
    status: undefined as number | undefined,
    headers: undefined as Record<string, string> | undefined,
    chunks: [] as Uint8Array[],
    ended: false,
    error: undefined as unknown,
    startedSeen: 0,
    controller: null as unknown,
    onResponseStarted() {
      rec.startedSeen += 1;
    },
    onResponseStart(controller: unknown, status: number, headers: Record<string, string>) {
      rec.controller = controller;
      rec.status = status;
      rec.headers = headers;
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
  };
  return rec;
}

/** Цель-диспетчер: отвечает один раз заданным статусом/телом. */
function makeTarget(response: { status: number; headers?: Record<string, string>; body?: string }) {
  return {
    attempts: 0,
    dispatch(_opts: unknown, handler: unknown): boolean {
      this.attempts += 1;
      const h = handler as Record<string, (...args: unknown[]) => void>;
      const controller = { aborted: false, abort() {} };
      setTimeout(() => {
        h.onRequestStart?.(controller, {});
        h.onResponseStarted?.();
        const headers = response.headers ?? { "content-type": "application/json" };
        h.onResponseStart?.(controller, response.status, headers, "");
        if (response.body !== undefined) h.onResponseData?.(controller, Buffer.from(response.body));
        h.onResponseEnd?.(controller, {});
      }, 1);
      return true;
    },
  };
}

const GEO_BODY =
  '{"error":{"code":400,"message":"User location is not supported for the API use.","status":"FAILED_PRECONDITION"}}';

/* ── 1. Чистые предикаты ────────────────────────────────────────────────── */
{
  assert.equal(isGuardCandidate(400, "application/json"), true);
  assert.equal(isGuardCandidate(403, undefined), true);
  assert.equal(isGuardCandidate(200, "text/event-stream"), false, "SSE-поток не буферизуется");
  assert.equal(isGuardCandidate(429, "text/event-stream"), false);
  assert.equal(isGuardCandidate(200, "application/json"), false, "успешные ответы не читаем");

  assert.equal(isGeoBlockedBody(GEO_BODY), true);
  assert.equal(isGeoBlockedBody('{"error":{"message":"This model is currently experiencing high demand."}}'), false);
  assert.equal(isGeoBlockedBody("not available in your country"), true);
  assert.equal(GUARD_SNIFF_MAX_BYTES >= 4096, true, "кап должен вмещать тело ошибки Google");
}

/* ── 2. Гео-блок: карантин + ответ пи целиком ───────────────────────────── */
{
  const blocked: Array<{ href: string; display: string; detail: string }> = [];
  const guard = withGeoGuard(makeTarget({ status: 400, body: GEO_BODY }) as never, {
    href: "http://user:secret@gw.example:8080/",
    onBlocked: (info) => blocked.push(info),
  });
  const rec = makeReceiver();
  guard.dispatch({ path: "/v1beta/models/gemini-4-hydrogen:generateContent" }, rec);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(blocked.length, 1, "гео-блок замечен");
  assert.equal(blocked[0].href, "http://user:secret@gw.example:8080/", "карантинится именно свой выход");
  assert.equal(blocked[0].display.includes("secret"), false, "креды креды не утекают в display");
  assert.equal(rec.status, 400, "статус отдан как есть");
  assert.equal(Buffer.concat(rec.chunks).toString(), GEO_BODY, "тело отдано байт-в-байт");
  assert.equal(rec.ended, true, "ответ завершён");
}

/* ── 3. Обычная ошибка: ответ проходит, карантина нет ───────────────────── */
{
  const blocked: unknown[] = [];
  const body = '{"error":{"code":503,"message":"This model is currently experiencing high demand."}}';
  const guard = withGeoGuard(makeTarget({ status: 503, body }) as never, {
    href: "http://a:1/",
    onBlocked: (info) => blocked.push(info),
  });
  const rec = makeReceiver();
  guard.dispatch({ path: "/v1beta/models/gemini-4-hydrogen:generateContent" }, rec);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(blocked, [], "503 — не гео-блок");
  assert.equal(rec.status, 503);
  assert.equal(Buffer.concat(rec.chunks).toString(), body);
}

/* ── 4. SSE-2xx идёт сквозь без задержки и без чтения тела ──────────────── */
{
  const blocked: unknown[] = [];
  const guard = withGeoGuard(
    makeTarget({ status: 200, headers: { "content-type": "text/event-stream" }, body: 'data: {"ok":1}\n\n' }) as never,
    { href: "http://a:1/", onBlocked: (info) => blocked.push(info) },
  );
  const rec = makeReceiver();
  guard.dispatch({ path: "/v1beta/models/gemini-4-hydrogen:streamGenerateContent" }, rec);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(blocked, []);
  assert.equal(rec.status, 200);
  assert.equal(Buffer.concat(rec.chunks).toString(), 'data: {"ok":1}\n\n');
  assert.equal(rec.startedSeen, 1, "порядок событий хендлера сохранён");
}

console.log("geo-guard: все проверки прошли");
