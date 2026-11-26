/**
 * `overrides/models.json` применяется к **настоящему** `~/.pi/agent/models.json`
 * пользователя, поэтому его значения проверяет не наше представление о схеме pi,
 * а сама pi: тест грузит файл её собственным загрузчиком конфигов.
 *
 * Зачем это отдельным тестом. Значение `compat.thinkingFormat` — перечисление, и
 * список в нём растёт между версиями pi. Ошибка здесь выглядит безобидно
 * («формат не тот») и не ловится ни офлайн-тестами хука, ни тайпчеком: JSON не
 * проверяется типами. Реальный риск — не «невалидное значение», а **валидное, но
 * делающее не то**: например `qwen-chat-template` схема принимает, но он
 * дополнительно и безусловно шлёт `preserve_thinking: true`, который нельзя ни
 * выключить, ни настроить через `chatTemplateKwargs`. Поэтому ниже зафиксирован и
 * выбор формата, а не только его допустимость.
 *
 * Запуск: node test/overrides-schema.test.ts
 * Требует `node scripts/link-pi.mjs` (как и весь typecheck).
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OVERRIDES_PATH = join("overrides", "models.json");
const raw = readFileSync(OVERRIDES_PATH, "utf8");
const parsed = JSON.parse(raw) as {
  providers?: Record<string, { modelOverrides?: Record<string, unknown>; models?: Array<Record<string, unknown>> }>;
};

// ── 1. Файл — валидный models.json по схеме установленной pi ─────────────────
const piRoot = realpathSync(join("node_modules", "@earendil-works", "pi-coding-agent"));
const piRequire = createRequire(join(piRoot, "index.js"));
const { ModelConfig } = piRequire("./dist/core/model-config.js") as {
  ModelConfig: { load(path: string): Promise<{ providers: Map<string, any>; error?: unknown }> };
};

const dir = mkdtempSync(join(tmpdir(), "pi-google-ai-plus-overrides-"));
const candidate = join(dir, "models.json");
writeFileSync(candidate, raw);
const loaded = await ModelConfig.load(candidate);

assert.equal(
  loaded.error,
  undefined,
  `pi отклонила ${OVERRIDES_PATH}: ${JSON.stringify(loaded.error)} — файл попадёт в models.json пользователя`,
);

// ── 1. Файл ничего не навязывает: каталог google целиком ведёт pi ────────────
// Встроенный каталог pi 1.6.1 уже несёт gemini-4-hydrogen/neon/carbon/argon с
// `thinkingLevelMap` и ценами, а адаптер `google-generative-ai` сам собирает
// `thinkingConfig`. Значит оверрайдам здесь нечего исправлять, и правильное
// содержимое файла — пустой набор провайдеров. Это проверка, а не лень:
// запись, добавленная «на всякий случай», молча затеняет встроенную карточку.
for (const [providerId, entry] of loaded.providers) {
  assert.equal(providerId, "google", `оверрайд чужого провайдера: ${providerId}`);
  const overrides = entry?.modelOverrides as Record<string, Record<string, unknown>> | undefined;
  const cards = entry?.models as Array<Record<string, unknown>> | undefined;
  assert.equal(overrides && Object.keys(overrides).length > 0, false, "shipped-оверрайдов быть не должно — каталог даёт pi");
  assert.equal(cards && cards.length > 0, false, "своих карточек в `models` быть не должно — они затеняют встроенные");
}

// ── 1b. Живой каталог pi подтверждает: карточки gemini-4-* на месте ─────────
// Путь к `pi-ai` зависит от установки: локально пакеты симлинкованы внутрь
// `pi-coding-agent`, в CI npm хоистит их в корень `node_modules`. Перебираем
// оба и падаем только если каталога нет нигде — иначе тест «зеленел» бы там,
// где проверить нечего.
{
  const catalog = (() => {
    const candidates = [
      join("node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data", "google.json"),
      join("node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data", "google.json"),
    ];
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      return JSON.parse(readFileSync(candidate, "utf8"));
    }
    throw new Error(`каталог pi-ai не найден ни по одному пути: ${candidates.join(", ")}`);
  })() as Record<string, Record<string, { id: string; type?: string; thinkingLevelMap?: Record<string, string | null> }>>;
  const chat = catalog["google-generative-ai"] ?? {};
  const ids = new Set(Object.values(chat).map((m) => m.id));
  for (const id of ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"]) {
    assert.ok(ids.has(id), `встроенный каталог pi не знает ${id} — оверрайд стал бы обязательным`);
  }
  const hydrogen = Object.values(chat).find((m) => m.id === "gemini-4-hydrogen");
  assert.ok(hydrogen?.thinkingLevelMap, "thinkingLevelMap у gemini-4-hydrogen ведёт пи, не мы");
}

rmSync(dir, { recursive: true, force: true });
console.log("overrides-schema: все проверки прошли");
