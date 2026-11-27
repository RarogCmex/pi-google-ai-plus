/**
 * Тесты шва «лимит контекста» (research/06): разбор настройки, файл настройки
 * во временном каталоге, гейт срабатывания между ходами.
 *
 * Решение гейта — данные, а не pi: проверяем ровно те случаи, которые в живом
 * прогоне ломаются молча (включение на уже большом контексте, сбой компакции,
 * двойной `turn_end`, выключенная компакция в pi).
 * Запуск: node test/context-limit.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ContextLimitGate,
  MAX_CONTEXT_LIMIT,
  MIN_CONTEXT_LIMIT,
  REARM_DELTA_TOKENS,
  formatTokenCount,
  loadContextLimitFile,
  parseContextLimit,
  saveContextLimitFile,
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
  assert.deepEqual(parseContextLimit("200,5k"), { limit: 200_500 }, "дробная доля k через запятую");
  assert.deepEqual(parseContextLimit("200000"), { limit: 200_000 });
  assert.deepEqual(parseContextLimit("200k"), parseContextLimit("200K"), "регистр не важен");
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
  assert.deepEqual(parseContextLimit("10k"), { error: "range" }, "ниже пола — работа ради работы");
  assert.deepEqual(parseContextLimit("2m"), { error: "syntax" }, "суффикс только k");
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

/* ── 2. Файл настройки ──────────────────────────────────────────────────── */

// 2.1 Запись/чтение, выключение, отсутствие файла, битый JSON, мусор в поле.
{
  const dir = freshDir("file");
  const path = join(dir, "google-ai-plus-context.json");
  assert.deepEqual(loadContextLimitFile(path), {}, "файла нет — выключено");

  saveContextLimitFile(path, 200_000);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, limit: 200_000 });
  assert.deepEqual(loadContextLimitFile(path), { limit: 200_000 });

  saveContextLimitFile(path, undefined);
  assert.deepEqual(loadContextLimitFile(path), {}, "off стирает значение");

  writeFileSync(path, "{ битый");
  assert.deepEqual(loadContextLimitFile(path), {}, "битый файл не роняет");

  writeFileSync(path, JSON.stringify({ version: 1, limit: "двести" }));
  assert.deepEqual(loadContextLimitFile(path), {}, "строка в limit — выключено");

  writeFileSync(path, JSON.stringify({ version: 1, limit: 10 }));
  assert.deepEqual(loadContextLimitFile(path), { error: "range" }, "вне диапазона — лимит выключен, причина видна вызывающему");
  rmSync(dir, { recursive: true, force: true });
}

/* ── 3. Гейт: когда компактить ──────────────────────────────────────────── */

const enabled = { compactionEnabled: true };

// 3.1 Выключенный лимит и выключенная в pi компакция — никогда.
{
  const gate = new ContextLimitGate();
  assert.equal(gate.shouldCompact({ tokens: 900_000, limit: undefined, compactionEnabled: true }), false);
  assert.equal(gate.shouldCompact({ tokens: 900_000, limit: 200_000, compactionEnabled: false }), false);
  assert.equal(gate.shouldCompact({ tokens: null, limit: 200_000, ...enabled }), false, "оценки нет");
}

// 3.2 Срабатывание по пересечению, а не «пока выше порога».
{
  const gate = new ContextLimitGate();
  assert.equal(gate.shouldCompact({ tokens: 150_000, limit: 200_000, ...enabled }), false, "ниже порога");
  assert.equal(gate.shouldCompact({ tokens: 190_000, limit: 200_000, ...enabled }), false, "ещё ниже");
  assert.equal(gate.shouldCompact({ tokens: 205_000, limit: 200_000, ...enabled }), true, "пересекли — пора");
  gate.onCompacted();
  assert.equal(gate.shouldCompact({ tokens: 30_000, limit: 200_000, ...enabled }), false, "после компакции тихо");
  assert.equal(gate.shouldCompact({ tokens: 210_000, limit: 200_000, ...enabled }), true, "следующий цикл");
}

// 3.3 Двойной `turn_end` до ответа компакции не запускает вторую.
{
  const gate = new ContextLimitGate();
  assert.equal(gate.shouldCompact({ tokens: 205_000, limit: 200_000, ...enabled }), true);
  assert.equal(gate.shouldCompact({ tokens: 206_000, limit: 200_000, ...enabled }), false, "уже в работе");
}

// 3.4 Включение лимита на уже большом контексте срабатывает сразу (иначе ждать
//     «пересечения» пришлось бы вечно).
{
  const gate = new ContextLimitGate();
  assert.equal(gate.shouldCompact({ tokens: 350_000, limit: undefined, compactionEnabled: true }), false);
  assert.equal(gate.shouldCompact({ tokens: 350_000, limit: 200_000, ...enabled }), true, "смена лимита — пересчёт");
}

// 3.5 Смена лимита в другую сторону тоже пересчитывается.
{
  const gate = new ContextLimitGate();
  assert.equal(gate.shouldCompact({ tokens: 150_000, limit: 200_000, ...enabled }), false);
  assert.equal(gate.shouldCompact({ tokens: 150_000, limit: 120_000, ...enabled }), true, "порог опустили — уже выше");
}

// 3.6 Сбой компакции: повтор не раньше REARM_DELTA_TOKENS роста.
{
  const gate = new ContextLimitGate();
  assert.equal(gate.shouldCompact({ tokens: 205_000, limit: 200_000, ...enabled }), true);
  gate.onFailed(205_000);
  assert.equal(gate.shouldCompact({ tokens: 210_000, limit: 200_000, ...enabled }), false, "сразу — нет");
  assert.equal(
    gate.shouldCompact({ tokens: 205_000 + REARM_DELTA_TOKENS - 1, limit: 200_000, ...enabled }),
    false,
    "чуть выросло — ещё нет",
  );
  assert.equal(
    gate.shouldCompact({ tokens: 205_000 + REARM_DELTA_TOKENS, limit: 200_000, ...enabled }),
    true,
    "выросло на REARM — пробуем снова",
  );
}

// 3.7 `null` сразу после компакции не сбрасывает историю замеров.
{
  const gate = new ContextLimitGate();
  assert.equal(gate.shouldCompact({ tokens: 190_000, limit: 200_000, ...enabled }), false);
  assert.equal(gate.shouldCompact({ tokens: null, limit: 200_000, ...enabled }), false);
  assert.equal(gate.shouldCompact({ tokens: 205_000, limit: 200_000, ...enabled }), true, "пересечение всё равно видно");
}

console.log("context-limit: все проверки прошли");
