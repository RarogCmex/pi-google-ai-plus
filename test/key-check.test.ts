/**
 * Классификация пробы ключа Google: статус ОДИН не решает ничего — решает
 * пара «статус + тело» (живые пробы 2026-11-26):
 *   429 + `limit: 0`   — у модели нет квоты на free tier (ключ жив);
 *   429 + `limit: N>0` — квота выбрана (ключ жив);
 *   400 «API key not valid» — ключ мёртв (не 401!);
 *   400 «location is not supported» — гео-блок выхода (ключ жив).
 * Запуск: node test/key-check.test.ts
 */
import assert from "node:assert/strict";
import {
  classifyKeyAuthProbe,
  classifyKeyProbeStatus,
  keyCheckSummaryParams,
  keyCheckUnknownSample,
  planKeyCleanup,
  type KeyCleanupEntry,
} from "../extensions/key-check.ts";
import { placeholders, tIn } from "../extensions/i18n.ts";

{
  const gen = (status: number, body: string) => classifyKeyProbeStatus(status, body);

  assert.equal(gen(200, "{}"), "ok");
  assert.equal(gen(400, '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}'), "dead");
  assert.equal(
    gen(400, '{"error":{"code":400,"message":"User location is not supported for the API use.","status":"FAILED_PRECONDITION"}}'),
    "geo",
    "гео-блок ≠ мёртвый ключ: это про выход прокси",
  );
  assert.equal(
    gen(429, '{"error":{"message":"Quota exceeded for metric: generate_content_free_tier_requests, limit: 20, model: gemini-4-hydrogen"}}'),
    "quota",
    "квота есть, на сегодня выбрана",
  );
  assert.equal(
    gen(429, '{"error":{"message":"Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: gemini-4-neon"}}'),
    "noaccess",
    "нулевая квота = у модели нет доступа на free tier",
  );
  assert.equal(gen(401, "{}"), "dead");
  assert.equal(gen(403, '{"error":{"status":"PERMISSION_DENIED","message":"Permission denied"}}'), "dead");
  assert.equal(
    gen(503, '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary."}}'),
    "busy",
    "перегрузка сервера — не «неизвестно»: ключ и квота тут не при чём",
  );
  assert.equal(gen(503, "{}"), "unknown", "503 без текста перегрузки — всё ещё неясно");
  assert.equal(gen(500, "{}"), "unknown");
}

{
  assert.equal(keyCheckUnknownSample([]), undefined);
  assert.equal(keyCheckUnknownSample([{ status: 451 }]), "HTTP 451");
  assert.equal(
    keyCheckUnknownSample([{ error: "Error: connect EHOSTUNREACH 203.0.113.1:8870" }]),
    "Error: connect EHOSTUNREACH 203.0.113.1:8870",
  );
  assert.equal(
    keyCheckUnknownSample([{ error: "boom AIzaSyFAKEsuper-secret-key-zzzz" }])?.includes("AIzaSyFAKEsuper-secret"),
    false,
    "ключ из текста ошибки не должен утекать в сводку",
  );
  assert.equal(
    keyCheckUnknownSample([{ error: "boom AQ.FAKE0000000" }])?.includes("AQ.FAKE0000000"),
    false,
    "новый Auth-ключ AQ. тоже маскируется",
  );
  assert.equal(keyCheckUnknownSample([{ status: 451 }, { error: "later" }]), "HTTP 451", "первый статус важнее");
}


// ── Оракул «жив ли ключ» без генерации: GET /v1beta/models ─────────────────
// list-метод не генерирует и не тратит квоту, но требует валидного ключа.
{
  assert.equal(classifyKeyAuthProbe(200), "alive");
  assert.equal(classifyKeyAuthProbe(429), "alive", "рейт-лимит — ключ жив");
  assert.equal(classifyKeyAuthProbe(401), "dead");
  assert.equal(
    classifyKeyAuthProbe(400, '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key."}}'),
    "dead",
    "мёртвый ключ у Google — это 400, а не 401",
  );
  assert.equal(
    classifyKeyAuthProbe(403, '{"error":{"code":403,"message":"Permission denied","status":"PERMISSION_DENIED"}}'),
    "dead",
  );
  assert.equal(classifyKeyAuthProbe(400, '{"error":{"message":"Request contains an invalid argument."}}'), "unknown");
  assert.equal(classifyKeyAuthProbe(500), "unknown");
  assert.equal(classifyKeyAuthProbe(503), "unknown");
}

// ── План чистки: удаляются только подтверждённые dead ───────────────────────
{
  const entry = (raw: string, outcome?: "alive" | "dead" | "unknown", probeKey?: string): KeyCleanupEntry => ({
    raw,
    probeKey: probeKey ?? (outcome ? `AIzaSyFAKEzzzz${raw.slice(-4)}` : undefined),
    outcome,
  });

  // Обычный случай: dead удаляются, unknown и непробованные остаются,
  // порядок исходных записей сохранён, маски без кредов.
  const plan = planKeyCleanup([
    entry("AIzaSyFAKEaaaa1", "alive"),
    entry("AIzaSyFAKEbbbb2", "dead"),
    entry("$ENV_KEY", undefined, undefined),
    entry("AIzaSyFAKEcccc3", "unknown"),
    entry("AIzaSyFAKEdddd4", "dead"),
  ]);
  assert.deepEqual(plan.keep, ["AIzaSyFAKEaaaa1", "$ENV_KEY", "AIzaSyFAKEcccc3"]);
  assert.equal(plan.droppedCount, 2);
  assert.equal(plan.probedCount, 4);
  assert.equal(plan.refusal, undefined);
  assert.equal(JSON.stringify(plan.dropped).includes("AIzaSyFAKEbbbb2"), false, "в dropped только маски");
  assert.ok(plan.dropped.every((m) => m.startsWith("…")), `маски: ${plan.dropped}`);

  // Гард «слишком много мёртвых» — только на большом пуле (≥ 10 замеров):
  // на маленьком вычищать большинство — норма, а не сломанный оракул.
  const big = planKeyCleanup([
    entry("AIzaSyFAKE0001", "dead"), entry("AIzaSyFAKE0002", "dead"), entry("AIzaSyFAKE0003", "dead"),
    entry("AIzaSyFAKE0004", "dead"), entry("AIzaSyFAKE0005", "dead"), entry("AIzaSyFAKE0006", "dead"),
    entry("AIzaSyFAKE0007", "alive"), entry("AIzaSyFAKE0008", "alive"), entry("AIzaSyFAKE0009", "alive"),
    entry("AIzaSyFAKE0010", "unknown"), entry("AIzaSyFAKE0011", "unknown"),
  ]);
  assert.equal(big.refusal, "too-many-dead");
  assert.equal(big.droppedCount, 6);
  assert.equal(big.probedCount, 11);

  // Маленький пул, три из четырёх мёртвы — чистка легитимна, не отказ.
  const small = planKeyCleanup([
    entry("AIzaSyFAKEaaaa1", "dead"),
    entry("AIzaSyFAKEbbbb2", "alive"),
    entry("AIzaSyFAKEcccc3", "dead"),
    entry("AIzaSyFAKEdddd4", "dead"),
  ]);
  assert.equal(small.refusal, undefined);
  assert.deepEqual(small.keep, ["AIzaSyFAKEbbbb2"]);

  // Большой пул, ровно половина — не отказ (граница > 0.5, не >=).
  const half = planKeyCleanup([
    ...Array.from({ length: 5 }, (_, i) => entry(`AIzaSyFAKEh${i}0`, "dead")),
    ...Array.from({ length: 5 }, (_, i) => entry(`AIzaSyFAKEh${i}1`, "alive")),
  ]);
  assert.equal(half.refusal, undefined);

  // Гвард «пул опустеет»: единственный ключ мёртв — писать нечего.
  const wipe = planKeyCleanup([entry("AIzaSyFAKEeeee5", "dead")]);
  assert.equal(wipe.refusal, "empty-result");
  assert.deepEqual(wipe.keep, []);

  // Пустой вход — не отказ, просто нечего делать.
  const empty = planKeyCleanup([]);
  assert.equal(empty.refusal, undefined);
  assert.deepEqual(empty.keep, []);

  // Все живы — dropped пуст, keep в исходном порядке.
  const clean = planKeyCleanup([entry("AIzaSyFAKEffff6", "alive"), entry("AIzaSyFAKEgggg7", "alive")]);
  assert.deepEqual(clean.keep, ["AIzaSyFAKEffff6", "AIzaSyFAKEgggg7"]);
  assert.equal(clean.droppedCount, 0);
}

// ── Сводка `keys check`: сообщение и код не должны разойтись ────────────────
// Класс ошибки, который ловится только сверкой: первый живой прогон показал
// буквальный «лимитированы: {limited}», потому что сообщение ждало `{limited}`,
// а код передавал `quota`. i18n-тест «en и ru совпадают» этого не видит.
{
  const params = keyCheckSummaryParams({
    modelId: "gemini-4-hydrogen",
    seconds: 124,
    counts: { ok: 33, dead: 1, quota: 8, noaccess: 3, geo: 1, busy: 16, unknown: 1 },
    deadList: "; dead: …BYh0",
    unknownHint: "; unclear sample: HTTP 502",
  });

  for (const required of placeholders("keysCheckSummary")) {
    assert.ok(required in params, `сообщение ждёт {${required}}, а код его не передаёт`);
  }
  assert.equal(params.ok, 33);
  assert.equal(params.noaccess, 3, "нет free-квоты у модели — отдельное число, не «limited»");
  assert.equal(params.busy, 16, "перегрузка сервера — отдельная строка сводки");

  for (const locale of ["en", "ru"] as const) {
    const text = tIn(locale, "keysCheckSummary", params);
    assert.equal(/\{\w+\}/.test(text), false, `${locale}: в тексте остался неподставленный плейсхолдер: ${text}`);
    assert.ok(text.includes("33"), `${locale}: сводка теряет живых: ${text}`);
    assert.ok(text.includes("124"), `${locale}: сводка теряет секунды: ${text}`);
  }
}

console.log("ok");
