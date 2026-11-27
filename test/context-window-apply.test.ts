/**
 * Сквозная проверка рычага «лимит контекста» — на коде самой pi, без сети.
 *
 * Почему отдельным тестом. Единичные тесты шва (`context-limit.test.ts`)
 * проверяют арифметику и форму данных, но не доказывают, что pi эти данные
 * применит: между ними лежит `ModelConfig.load` (схема `ModelOverrideSchema`) и
 * `composeModelProvider` (слой `modelOverrides` — «topmost user-config layer»).
 * Здесь весь путь целиком: файл настройки → `models.json` → загрузчик pi →
 * собранный провайдер → `model.contextWindow`. Это ровно то, из чего pi считает
 * порог компакции (`contextWindow - reserveTokens`), поэтому проверяем и
 * итоговый порог, а не только окно.
 *
 * Запуск: node test/context-window-apply.test.ts
 * Требует `node scripts/link-pi.mjs` (как и весь typecheck).
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RESERVE_TOKENS, saveContextLimitState } from "../extensions/context-limit.ts";
import { applyFiles, storePaths } from "../extensions/store.ts";

const piRoot = realpathSync(join("node_modules", "@earendil-works", "pi-coding-agent"));
const piRequire = createRequire(join(piRoot, "index.js"));
const { composeModelProvider } = piRequire("./dist/core/provider-composer.js") as {
  composeModelProvider: (
    providerId: string,
    base: unknown,
    modelConfig: unknown,
    extension: unknown,
  ) => { getModels(): Array<Record<string, unknown>> };
};
const { ModelConfig } = piRequire("./dist/core/model-config.js") as {
  ModelConfig: { load(path: string): Promise<{ providers: Map<string, any>; error?: unknown }> };
};

// Каталог моделей берём из данных pi-ai — фикстуру в репозитории не держим:
// она разъедется с каталогом pi и тест начнёт врать.
const dataPath = join(piRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data", "google.json");
const googleData = JSON.parse(readFileSync(dataPath, "utf8"))["google-generative-ai"] as Record<string, any>;
const baseModels = Object.values(googleData).filter((entry: any) => entry && typeof entry === "object" && entry.id);
const neonBase = baseModels.find((m: any) => m.id === "gemini-4-neon")!;
assert.ok(neonBase, "каталог pi больше не несёт gemini-4-neon — тест устарел");

const LIMIT = 200_000;
const WINDOW = LIMIT + DEFAULT_RESERVE_TOKENS;

/** Провайдер-основа: настоящие карточки pi-ai плюс минимум того, что ждёт composer. */
const base = {
  id: "google",
  name: "Google",
  api: "google-generative-ai",
  auth: { apiKey: "test-key" },
  getModels: () => baseModels,
  getAllModels: () => baseModels,
  stream: () => {
    throw new Error("no network in tests");
  },
  streamSimple: () => {
    throw new Error("no network in tests");
  },
};

async function windowFor(modelsJson: string): Promise<number> {
  const config = await ModelConfig.load(modelsJson);
  assert.equal(config.error, undefined, `pi отклонила models.json: ${JSON.stringify(config.error)}`);
  const provider = composeModelProvider("google", base, config, undefined);
  const model = provider.getModels().find((m) => m.id === "gemini-4-neon") as any;
  assert.ok(model, "собранный провайдер потерял gemini-4-neon");
  return model.contextWindow;
}

const dir = mkdtempSync(join(tmpdir(), "pi-google-ai-plus-window-"));
try {
  const overridesFile = join(dir, "overrides.json");
  writeFileSync(overridesFile, JSON.stringify({ providers: {} }));
  const paths = storePaths(dir, overridesFile);

  // 1. Базовая линия: без лимита модель сохраняет окно каталога.
  applyFiles(false, paths);
  assert.equal(await windowFor(paths.modelsJson), neonBase.contextWindow, "исходное окно уже не то");

  // 2. Лимит включён: окно из models.json доезжает до собранной модели.
  saveContextLimitState(paths.contextFile, { limit: LIMIT, reserve: DEFAULT_RESERVE_TOKENS, models: ["gemini-4-neon"] });
  applyFiles(false, paths);
  const capped = await windowFor(paths.modelsJson);
  assert.equal(capped, WINDOW, "pi не увидела наш оверрайд окна");
  assert.equal(capped - DEFAULT_RESERVE_TOKENS, LIMIT, "порог компакции pi не равен заданному лимиту");

  // 3. Лимит снят: окно возвращается, записей в файле не остаётся.
  saveContextLimitState(paths.contextFile, {});
  applyFiles(false, paths);
  assert.equal(await windowFor(paths.modelsJson), neonBase.contextWindow, "окно не восстановилось после off");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("context-window-apply: pi видит лимит как порог компакции");
