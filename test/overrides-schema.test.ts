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
 * Своих карточек в файле нет и быть не должно (проверяется ниже): каталог ведёт
 * pi, а наша запись `models` строится из своего определения — у встроенной
 * карточки берутся только `api`/`baseUrl`, поэтому `compat` встроенной в неё не
 * наследуется. Измерено 2026-12-25 на pi 1.11.0: та же карточка без `compat`
 * (так выглядела наша запись `gemini-helium` в `models.json`) даёт
 * `thinkingBudget` вместо `thinkingLevel`, не отправляет `functionCall.id` и
 * выключает strict-схемы инструментов — тихо другое поведение того же
 * эндпоинта (research/08).
 *
 * Запуск: node test/overrides-schema.test.ts
 * Требует `node scripts/link-pi.mjs` (как и весь typecheck).
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const OVERRIDES_PATH = join("overrides", "models.json");
const raw = readFileSync(OVERRIDES_PATH, "utf8");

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

// ── 2. Файл ничего не навязывает встроенному каталогу: его ведёт pi ────────
// `modelOverrides` здесь нечего исправлять (лимит контекста — отдельный,
// третий слой применения), а карточка на id, который pi уже знает, молча
// затеняет встроенную. Helium сюда же: pi 1.11.0 несёт `gemini-helium` сама,
// а `gemini-4-helium` — его живой алиас, то есть второе имя того же эндпоинта,
// а не модель (research/07, research/08). Поэтому своих карточек — ноль.
const shippedCards: Array<Record<string, unknown>> = [];
for (const [providerId, entry] of loaded.providers) {
  assert.equal(providerId, "google", `оверрайд чужого провайдера: ${providerId}`);
  const overrides = entry?.modelOverrides as Record<string, Record<string, unknown>> | undefined;
  assert.equal(Boolean(overrides && Object.keys(overrides).length > 0), false, "modelOverrides быть не должно — встроенные карточки pi правим не мы");
  shippedCards.push(...((entry?.models as Array<Record<string, unknown>> | undefined) ?? []));
}
assert.deepEqual(shippedCards, [], `в ${OVERRIDES_PATH} не должно быть своих карточек: каталог ведёт pi`);

// ── 3. Живой каталог pi: на что мы опираемся, то в нём есть ─────────────────
// Путь к `pi-ai` зависит от установки: локально пакеты симлинкованы внутрь
// `pi-coding-agent`, в CI npm хоистит их в корень `node_modules`. Перебираем
// оба и падаем только если каталога нет нигде — иначе тест «зеленел» бы там,
// где проверить нечего.
{
  const piAiRoot = (() => {
    const candidates = [
      join("node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "@earendil-works", "pi-ai"),
      join("node_modules", "@earendil-works", "pi-ai"),
    ];
    for (const candidate of candidates) {
      if (existsSync(join(candidate, "dist", "providers", "data", "google.json"))) return candidate;
    }
    throw new Error(`каталог pi-ai не найден ни по одному пути: ${candidates.join(", ")}`);
  })();
  const catalog = JSON.parse(readFileSync(join(piAiRoot, "dist", "providers", "data", "google.json"), "utf8")) as Record<
    string,
    Record<string, { id: string; type?: string; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null>; compat?: Record<string, unknown> }>
  >;
  const chat = catalog["google-generative-ai"] ?? {};
  const byId = new Map(Object.values(chat).map((m) => [m.id, m]));
  for (const id of ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"]) {
    assert.ok(byId.has(id), `встроенный каталог pi не знает ${id} — оверрайд стал бы обязательным`);
  }
  assert.ok(byId.get("gemini-4-hydrogen")?.thinkingLevelMap, "thinkingLevelMap у gemini-4-hydrogen ведёт пи, не мы");

  // Helium — единственная модель, которую мы держали своими карточками. Теперь
  // её ведёт пи; здесь фиксируется то, на что опирается README (1M/64K, пять
  // уровней thinking) и провод (флаги `compat`), а не полный слепок карточки:
  // цены и числа — свидетельство с датой в README, а не контракт теста.
  const helium = byId.get("gemini-helium");
  assert.ok(helium, "встроенный каталог pi не знает gemini-helium — оверрайд стал бы обязательным");
  assert.equal(helium.reasoning, true, "helium: reasoning ведёт пи");
  assert.equal(helium.thinkingLevelMap?.minimal, "minimal", "helium: уровень minimal — добавка Helium, его ведёт пи");
  assert.equal(helium.thinkingLevelMap?.xhigh, "xhigh", "helium: уровень xhigh ведёт пи");
  assert.equal(
    helium.compat?.thinkingConfig,
    "level",
    "helium: pi ставит compat.thinkingConfig=level — без него ID-эвристика адаптера уходит в thinkingBudget",
  );

  // ── 4. Провод: встроенная карточка даёт три решения адаптера ──────────────
  // Это то, что терялось у затеняющей записи без `compat` (см. шапку файла):
  // проверяем через сам код адаптера pi, а не через наши представления о нём.
  const googleWire = (await import(pathToFileURL(join(piAiRoot, "dist", "api", "google-shared.js")).href)) as {
    usesGoogleThinkingLevel(model: { id: string; compat?: Record<string, unknown> }): boolean;
    requiresToolCallId(model: { id: string; compat?: Record<string, unknown> }): boolean;
    supportsGoogleStrictToolSampling(model: { id: string; compat?: Record<string, unknown> }): boolean;
  };
  const model = { id: helium.id, compat: helium.compat };
  assert.deepEqual(
    [
      googleWire.usesGoogleThinkingLevel(model),
      googleWire.requiresToolCallId(model),
      googleWire.supportsGoogleStrictToolSampling(model),
    ],
    [true, true, true],
    "helium: thinkingLevel + tool call id + strict-схемы инструментов",
  );
}

rmSync(dir, { recursive: true, force: true });
console.log("overrides-schema: все проверки прошли");
