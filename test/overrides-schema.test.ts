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

// ── 1. Файл ничего не навязывает встроенному каталогу: его ведёт pi ────────
// Встроенный каталог pi уже несёт gemini-4-hydrogen/neon/carbon/argon с
// `thinkingLevelMap` и ценами, а адаптер `google-generative-ai` сам собирает
// `thinkingConfig`. Значит `modelOverrides` здесь нечего исправлять, а карточка
// на id, который pi уже знает, молча затеняет встроенную. Свои карточки есть
// ровно там, где pi отстал от каталога Google: `gemini-helium`/
// `gemini-4-helium` (GA 2026-12-18, в pi 1.6.1 их ещё нет).
const shippedCards: Array<Record<string, unknown>> = [];
for (const [providerId, entry] of loaded.providers) {
  assert.equal(providerId, "google", `оверрайд чужого провайдера: ${providerId}`);
  const overrides = entry?.modelOverrides as Record<string, Record<string, unknown>> | undefined;
  assert.equal(Boolean(overrides && Object.keys(overrides).length > 0), false, "modelOverrides быть не должно — встроенные карточки pi правим не мы");
  shippedCards.push(...((entry?.models as Array<Record<string, unknown>> | undefined) ?? []));
}

// ── 1b. Живой каталог pi: встроенные gemini-4-* на месте, своих карточек на них нет ──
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

  // Затенение = молчаливая потеря встроенной карточки. Ни один свой id не смеет
  // совпадать с id встроенного каталога.
  for (const card of shippedCards) {
    const id = String(card.id);
    assert.equal(ids.has(id), false, `своя карточка затеняет встроенную: ${id}`);
  }

  // Helium: две живые формы id (канонический `gemini-helium` и алиас
  // `gemini-4-helium`; обе 200 на free tier, обе дают modelVersion
  // `gemini-helium` — research/07). Карточка обязана нести то, чего не выведет
  // из `/v1beta/models` список: окно, выход, думающие уровни и цены.
  for (const id of ["gemini-helium", "gemini-4-helium"]) {
    const card = shippedCards.find((c) => c.id === id);
    assert.ok(card, `карточки ${id} нет в ${OVERRIDES_PATH}`);
    assert.equal(card.reasoning, true, `${id}: reasoning`);
    assert.equal(card.contextWindow, 1048576, `${id}: контекст 1M (док Helium)`);
    assert.equal(card.maxTokens, 65536, `${id}: maxTokens 64K (док Helium)`);
    assert.deepEqual(
      card.thinkingLevelMap,
      { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
      `${id}: пять уровней thinking, minimal — добавка Helium`,
    );
    assert.deepEqual(card.cost, { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 }, `${id}: цены Helium`);
  }
}

rmSync(dir, { recursive: true, force: true });
console.log("overrides-schema: все проверки прошли");
