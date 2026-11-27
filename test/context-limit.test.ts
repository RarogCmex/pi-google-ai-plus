/**
 * Тесты шва «лимит контекста» (research/06): разбор значения, арифметика окна,
 * патч `modelOverrides`, файл настройки во временном каталоге.
 *
 * Рычаг работает через `contextWindow` модели, а не через `ctx.compact()`:
 * компакцию делает сам pi, поэтому проверяем именно те числа и форму данных,
 * которые pi потом прочитает из `models.json`. Ошибка здесь молча даёт не тот
 * порог (например, забытый `reserveTokens` — компакцию на 16k раньше).
 * Запуск: node test/context-limit.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RESERVE_TOKENS,
  MAX_CONTEXT_LIMIT,
  MIN_CONTEXT_LIMIT,
  buildContextOverrides,
  contextWindowFor,
  formatTokenCount,
  loadContextLimitState,
  parseContextLimit,
  saveContextLimitState,
} from "../extensions/context-limit.ts";

function freshDir(tag: string): string {
  return mkdtempSync(join(tmpdir(), `pi-google-ai-plus-context-${tag}-`));
}

/* ── 1. Разбор значения ─────────────────────────────────────────────────── */

// 1.1 `k`-суффикс, запятая как десятичный разделитель, чистое число.
{
  assert.deepEqual(parseContextLimit("200k"), { limit: 200_000 });
  assert.deepEqual(parseContextLimit("200K"), { limit: 200_000 });
  assert.deepEqual(parseContextLimit(" 150k "), { limit: 150_000 });
  assert.deepEqual(parseContextLimit("200,5k"), { limit: 200_500 });
  assert.deepEqual(parseContextLimit("200000"), { limit: 200_000 });
}

// 1.2 Выключение: off/none/disable/0/пусто и отсутствие значения.
{
  for (const raw of ["off", "OFF", "none", "disable", "disabled", "0", "", "   ", undefined]) {
    assert.deepEqual(parseContextLimit(raw), {}, `«${String(raw)}» — выключено`);
  }
}

// 1.3 Мусор и диапазон: тихо урезать нельзя — пользователь получил бы не то, что просил.
{
  assert.deepEqual(parseContextLimit("200kk"), { error: "syntax" });
  assert.deepEqual(parseContextLimit("две сотни"), { error: "syntax" });
  assert.deepEqual(parseContextLimit("-200k"), { error: "syntax" });
  assert.deepEqual(parseContextLimit("1e6"), { error: "syntax" });
  assert.deepEqual(parseContextLimit("2m"), { error: "syntax" }, "суффикс только k");
  assert.deepEqual(parseContextLimit("10k"), { error: "range" }, "ниже пола — работа ради работы");
  assert.deepEqual(parseContextLimit(String(MAX_CONTEXT_LIMIT + 1)), { error: "range" });
  assert.deepEqual(parseContextLimit(String(MIN_CONTEXT_LIMIT)), { limit: MIN_CONTEXT_LIMIT }, "границы включаются");
  assert.deepEqual(parseContextLimit(String(MAX_CONTEXT_LIMIT)), { limit: MAX_CONTEXT_LIMIT });
}

// 1.4 Форматирование для статуса: 300000 → 300k, 150500 → 151k, 900 → 900.
{
  assert.equal(formatTokenCount(300_000), "300k");
  assert.equal(formatTokenCount(150_500), "151k");
  assert.equal(formatTokenCount(200_000), "200k");
  assert.equal(formatTokenCount(900), "900");
}

/* ── 2. Окно: порог pi должен выйти ровно в лимит ──────────────────────── */

// 2.1 `shouldCompact` pi сравнивает с `contextWindow - reserveTokens`, значит
//     окно = лимит + резерв. Проверяем арифметику и вырожденные резервы.
{
  assert.equal(contextWindowFor(200_000, 16_384), 216_384);
  assert.equal(contextWindowFor(200_000, 32_000), 232_000);
  assert.equal(contextWindowFor(200_000, 0), 200_000 + DEFAULT_RESERVE_TOKENS, "нулевой резерв — дефолт pi");
  assert.equal(contextWindowFor(200_000, -5), 200_000 + DEFAULT_RESERVE_TOKENS, "отрицательный — дефолт");
  assert.equal(contextWindowFor(200_000, Number.NaN), 200_000 + DEFAULT_RESERVE_TOKENS, "NaN — дефолт");
  assert.equal(contextWindowFor(200_000, 16_384.7), 216_385, "дробный резерв округляется");
}

// 2.2 Патч оверрайдов — ровно то поле, которое читает pi (`modelOverrides[id].contextWindow`).
{
  const patch = buildContextOverrides("google", ["gemini-4-neon", "gemini-4-hydrogen"], 216_384);
  assert.deepEqual(patch, {
    providers: {
      google: {
        modelOverrides: {
          "gemini-4-neon": { contextWindow: 216_384 },
          "gemini-4-hydrogen": { contextWindow: 216_384 },
        },
      },
    },
  });
}

// 2.3 Пустой список моделей — пустой патч (а не «окно для всех»).
{
  assert.deepEqual(buildContextOverrides("google", [], 216_384), { providers: { google: { modelOverrides: {} } } });
}

/* ── 3. Файл настройки ──────────────────────────────────────────────────── */

// 3.1 Запись/чтение полного состояния, отсутствие файла, выключение.
{
  const dir = freshDir("file");
  const path = join(dir, "google-ai-plus-context.json");
  assert.deepEqual(loadContextLimitState(path), { reserve: DEFAULT_RESERVE_TOKENS, models: [] }, "файла нет");

  saveContextLimitState(path, { limit: 200_000, reserve: 16_384, models: ["gemini-4-neon"] });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    version: 2,
    limit: 200_000,
    reserve: 16_384,
    models: ["gemini-4-neon"],
  });
  assert.deepEqual(loadContextLimitState(path), { limit: 200_000, reserve: 16_384, models: ["gemini-4-neon"] });

  saveContextLimitState(path, {});
  assert.deepEqual(loadContextLimitState(path), { reserve: DEFAULT_RESERVE_TOKENS, models: [] }, "off стирает всё");
  rmSync(dir, { recursive: true, force: true });
}

// 3.2 Терпимость к чужому содержимому: битый JSON, старая версия, мусор в полях.
{
  const dir = freshDir("tolerant");
  const path = join(dir, "google-ai-plus-context.json");

  writeFileSync(path, "{ битый");
  assert.deepEqual(loadContextLimitState(path), { reserve: DEFAULT_RESERVE_TOKENS, models: [] }, "битый файл не роняет");

  // v1: только limit — миграцию делает session_start, чтение обязано работать.
  writeFileSync(path, JSON.stringify({ version: 1, limit: 200_000 }));
  assert.deepEqual(loadContextLimitState(path), { limit: 200_000, reserve: DEFAULT_RESERVE_TOKENS, models: [] });

  writeFileSync(path, JSON.stringify({ version: 2, limit: 200_000, reserve: "много", models: [1, "gemini-4-neon", null] }));
  assert.deepEqual(
    loadContextLimitState(path),
    { limit: 200_000, reserve: DEFAULT_RESERVE_TOKENS, models: ["gemini-4-neon"] },
    "мусор в reserve/models отбрасывается по одному",
  );

  writeFileSync(path, JSON.stringify({ version: 2, limit: 10, models: ["gemini-4-neon"] }));
  assert.deepEqual(
    loadContextLimitState(path),
    { reserve: DEFAULT_RESERVE_TOKENS, models: ["gemini-4-neon"], error: "range" },
    "вне диапазона — лимит выключен, причина видна вызывающему",
  );
  rmSync(dir, { recursive: true, force: true });
}

console.log("context-limit: все проверки прошли");
