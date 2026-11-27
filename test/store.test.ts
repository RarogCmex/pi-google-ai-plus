/**
 * Тесты шва C: файловый слой с параметризованными путями (extensions/store.ts).
 * Запуск: node test/store.test.ts
 * Все пробы — во временном каталоге; реальный `~/.pi/agent` не трогается
 * (блок 1b только резолвит пути при подменённом `$PI_CODING_AGENT_DIR`, не пишет).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { MODELS_SCHEMA_URL } from "../extensions/merge-models.ts";
import { saveContextLimitState } from "../extensions/context-limit.ts";
import {
  agentFile,
  applyFiles,
  modelsJsonPath,
  rollbackFiles,
  loadState,
  stateFilePath,
  storePaths,
  type StorePaths,
} from "../extensions/store.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-google-ai-plus-store-"));

function freshDir(label: string): string {
  const d = join(dir, label);
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
  return d;
}

function writeOverrides(overridesFile: string): void {
  writeFileSync(
    overridesFile,
    JSON.stringify({
      providers: {
        google: {
          modelOverrides: {
            "minimaxai/minimax-m3": { reasoning: true, thinkingLevelMap: { off: "disabled" } },
          },
          models: [{ id: "moonshotai/kimi-k3", contextWindow: 1048576, maxTokens: 131072 }],
        },
      },
    }),
    "utf8",
  );
}

function readModels(paths: StorePaths): any {
  return JSON.parse(readFileSync(paths.modelsJson, "utf8"));
}

// 1. Пути строятся от базового каталога; дефолт — каталог конфига пи.
// База произвольная; ожидания собираем через join, а не строковыми
// литералами с "/" — иначе на Windows сравнение упадёт из-за разделителей.
const base = join("tmp", "base");
const paths = storePaths(base);
assert.equal(paths.modelsJson, join(base, "models.json"));
assert.equal(paths.stateFile, join(base, "google-ai-plus-models.json"));
assert.equal(paths.backupFile, join(base, "models.json.bak-pi-google-ai-plus"));

// 1a. Дефолт — `getAgentDir()`, а не зашитый `~/.pi/agent`. Без окружения это
// одно и то же, поэтому прежнее `endsWith(".pi/agent/models.json")` проходило в
// обоих случаях: оно не различало «берёт каталог у пи» и «пишет в домашний».
const defaults = storePaths();
assert.equal(defaults.modelsJson, join(getAgentDir(), "models.json"));
assert.ok(defaults.modelsJson.endsWith(join(".pi", "agent", "models.json")), "дефолт сменился");

// 1b. `$PI_CODING_AGENT_DIR` меняет все дефолты — и пути записи, и пути в
// сообщениях пользователю (иначе команда называет один каталог, а пишет в другой).
// Регресс измерен 2026-09-30: при изолированном конфиге расширение применяло
// оверрайды в настоящий `~/.pi/agent`, который запущенный пи не читал.
{
  const prev = process.env.PI_CODING_AGENT_DIR;
  const custom = freshDir("agent-dir-override");
  try {
    process.env.PI_CODING_AGENT_DIR = custom;
    const p = storePaths();
    assert.equal(p.modelsJson, join(custom, "models.json"));
    assert.equal(p.stateFile, join(custom, "google-ai-plus-models.json"));
    assert.equal(p.discoveredFile, join(custom, "google-ai-plus-discovered.json"));
    assert.equal(modelsJsonPath(), join(custom, "models.json"));
    assert.equal(stateFilePath(), join(custom, "google-ai-plus-models.json"));
    assert.equal(agentFile("google-keys.json"), join(custom, "google-keys.json"));
    assert.equal(agentFile("google-proxies.json"), join(custom, "google-proxies.json"));
    assert.equal(agentFile("google-ai-plus-debug.log"), join(custom, "google-ai-plus-debug.log"));
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
  assert.equal(storePaths().modelsJson, join(getAgentDir(), "models.json"), "окружение не восстановлено");
}

// 2. Применение в чистый каталог создаёт models.json и леджер; повтор — идемпотентен.
{
  const base = freshDir("apply-clean");
  const overridesFile = join(base, "overrides.json");
  writeOverrides(overridesFile);
  const p = storePaths(base, overridesFile);

  const first = applyFiles(false, p);
  assert.ok(first.changed, "первое применение ничего не изменило");
  assert.deepEqual(first.summary.overrideIds, ["google/minimaxai/minimax-m3"]);
  assert.ok(first.summary.modelIds.includes("google/moonshotai/kimi-k3"));
  const models = readModels(p);
  assert.ok(models.providers.google.modelOverrides["minimaxai/minimax-m3"]);
  assert.equal(loadState(p)?.enabled, true, "леджер не активен после применения");

  const second = applyFiles(false, p);
  assert.equal(second.changed, false, "повторное применение меняет файлы");
  assert.equal(second.conflicts.length, 0);
}

// 2a. Применение ставит `$schema` опубликованных схем pi 1.2.0 в созданный
// models.json; чужое значение не перезаписывается; rollback маркер НЕ снимает
// (свойство файла, а не модельная запись — вне леджера владения).
{
  const fresh = freshDir("schema-marker");
  const overridesFile = join(fresh, "overrides.json");
  writeOverrides(overridesFile);
  const p = storePaths(fresh, overridesFile);

  const first = applyFiles(false, p);
  assert.ok(first.changed);
  assert.equal(readModels(p).$schema, MODELS_SCHEMA_URL, "$schema не записан в новый models.json");
  assert.equal(applyFiles(false, p).changed, false, "повторное применение меняет файлы (неидемпотентно)");
  assert.ok(!("$schema" in (loadState(p) ?? {})), "маркер попал в леджер владения");

  // Чужое значение сохраняется.
  const foreign = freshDir("schema-marker-foreign");
  writeOverrides(join(foreign, "overrides.json"));
  const pf = storePaths(foreign, join(foreign, "overrides.json"));
  writeFileSync(pf.modelsJson, JSON.stringify({ $schema: "./custom.schema.json" }), "utf8");
  applyFiles(false, pf);
  assert.equal(readModels(pf).$schema, "./custom.schema.json", "чужое $schema перезаписано");

  // Rollback убирает наши записи провайдера, но файловый маркер оставляет.
  rollbackFiles(p);
  assert.equal(readModels(p).$schema, MODELS_SCHEMA_URL, "rollback снял файловый $schema");
  assert.equal(Object.keys(readModels(p).providers ?? {}).length, 0, "rollback не убрал наши записи");
}

// 2b. Курированное важнее найденного: discovered-запись `{id}` НЕ затирает
// полноценную models-карточку оверрайд-файла (исследование 10, §2 — порядок
// слияния раньше позволял discover сломать карточку 1M дефолтами).
{
  const base = freshDir("apply-discovered-order");
  const overridesFile = join(base, "overrides.json");
  writeOverrides(overridesFile); // models: [{id: moonshotai/kimi-k3, contextWindow: 1048576, …}]
  const p = storePaths(base, overridesFile);
  writeFileSync(
    p.discoveredFile,
    JSON.stringify({ models: [{ id: "moonshotai/kimi-k3" }], report: { at: "2026-10-12T00:00:00Z" } }),
    "utf8",
  );

  const applied = applyFiles(false, p);
  assert.ok(applied.changed);
  const models = readModels(p);
  const kimi = models.providers.google.models.find((m: any) => m.id === "moonshotai/kimi-k3");
  assert.equal(kimi.contextWindow, 1048576, "голая discovered-запись затёрла карточку оверрайд-файла");
  assert.equal(kimi.maxTokens, 131072, "maxTokens карточки потерялся");

  // Идентичность после повторного применения сохраняется (голый id не воскресает).
  const again = applyFiles(false, p);
  assert.equal(again.changed, false);
}

// 3. Пользовательская запись на нашем id — конфликт; без `force` пропускается.
{
  const base = freshDir("apply-conflict");
  const overridesFile = join(base, "overrides.json");
  writeOverrides(overridesFile);
  const p = storePaths(base, overridesFile);
  writeFileSync(
    p.modelsJson,
    JSON.stringify({ providers: { google: { modelOverrides: { "minimaxai/minimax-m3": { reasoning: false } } } } }),
    "utf8",
  );

  const gentle = applyFiles(false, p);
  assert.equal(gentle.conflicts.length, 1, "конфликт не обнаружен");
  assert.equal(readModels(p).providers.google.modelOverrides["minimaxai/minimax-m3"].reasoning, false,
    "мягкое применение затёрло пользовательскую запись");

  const forced = applyFiles(true, p);
  assert.equal(readModels(p).providers.google.modelOverrides["minimaxai/minimax-m3"].reasoning, true,
    "force не перезаписал конфликт");
  assert.ok(forced.changed);
}

// 4. Откат удаляет наши записи, гасит автоприменение и создаёт бэкап рядом с models.json.
{
  const base = freshDir("rollback");
  const overridesFile = join(base, "overrides.json");
  writeOverrides(overridesFile);
  const p = storePaths(base, overridesFile);

  applyFiles(true, p);
  const result = rollbackFiles(p);
  assert.ok(result.changed && result.hadState);
  assert.equal(result.removed.length, 2, "откат не убрал обе записи");
  const models = readModels(p);
  assert.equal(models.providers?.google?.modelOverrides?.["minimaxai/minimax-m3"], undefined);
  assert.ok(!models.providers?.google?.models?.some((m: any) => m.id === "moonshotai/kimi-k3"));
  assert.equal(loadState(p)?.enabled, false, "откат не погасил автоприменение");
  readFileSync(p.backupFile, "utf8"); // бэкап существует и читается

  // повторный откат — нечего делать, но флаг гасится
  const again = rollbackFiles(p);
  assert.equal(again.changed, false);
  assert.ok(again.hadState, "леджер исчез после первого отката");

  // после отката повторное применение снова работает
  const reapply = applyFiles(false, p);
  assert.ok(reapply.changed, "применение после отката не сработало");
}

// 5. Откат без леджера — ничего не делает.
{
  const base = freshDir("rollback-empty");
  const p = storePaths(base, join(base, "overrides.json"));
  const result = rollbackFiles(p);
  assert.equal(result.hadState, false);
  assert.equal(result.changed, false);
}

// 5a. Запись, убраная из оверрайд-файла, удаляется из models.json при следующем применении.
{
  const base = freshDir("prune-stale");
  const overridesFile = join(base, "overrides.json");
  writeOverrides(overridesFile);
  const p = storePaths(base, overridesFile);

  applyFiles(true, p);
  writeFileSync(
    overridesFile,
    JSON.stringify({ providers: { google: { modelOverrides: { "minimaxai/minimax-m3": { reasoning: true } } } } }),
    "utf8",
  );
  const pruned = applyFiles(false, p);
  assert.deepEqual(pruned.pruned, ["google/models/moonshotai/kimi-k3"], "устаревшая запись не названа");
  assert.ok(!readModels(p).providers.google.models?.some((m: any) => m.id === "moonshotai/kimi-k3"),
    "устаревшая модель осталась в models.json");
  assert.ok(loadState(p)?.providers.google.models["moonshotai/kimi-k3"] === undefined,
    "устаревшая запись осталась в леджере");
}

// 6. Оверрайд-файл с чужим провайдером отклоняется.
{
  const base = freshDir("foreign");
  const overridesFile = join(base, "overrides.json");
  writeFileSync(overridesFile, JSON.stringify({ providers: { openai: {} } }), "utf8");
  const p = storePaths(base, overridesFile);
  assert.throws(() => applyFiles(false, p), /foreign providers/);
}

// 6. Живое обнаружение: найденные модели применяются тем же механизмом владения.
{
  const base = freshDir("discovered");
  const overridesFile = join(base, "overrides.json");
  writeOverrides(overridesFile);
  const p = storePaths(base, overridesFile);

  // Записи без id и мусор в файле обнаружения не ломают применение.
  writeFileSync(
    p.discoveredFile,
    JSON.stringify({
      models: [{ id: "writer/palmyra-creative-122b" }, { name: "без id" }, null, { id: "" }],
      report: { discoveredAt: "x", live: 84, chat: ["writer/palmyra-creative-122b"], nonChat: [], missingKnown: [] },
    }),
    "utf8",
  );

  const applied = applyFiles(false, p);
  assert.ok(applied.summary.modelIds.includes("google/writer/palmyra-creative-122b"), "найденная модель не применена");
  assert.ok(
    readModels(p).providers.google.models.some((m: any) => m.id === "writer/palmyra-creative-122b"),
    "найденная модель не в models.json",
  );
  assert.ok(loadState(p)?.providers.google.models["writer/palmyra-creative-122b"], "найденная модель не в леджере");

  // Файл обнаружения исчез — запись чистится как устаревшая, оверрайды пакета не задеты.
  rmSync(p.discoveredFile);
  const after = applyFiles(false, p);
  assert.deepEqual(after.pruned, ["google/models/writer/palmyra-creative-122b"]);
  assert.ok(
    !readModels(p).providers.google.models?.some((m: any) => m.id === "writer/palmyra-creative-122b"),
    "найденная модель не удалена после исчезновения файла обнаружения",
  );
  assert.ok(
    readModels(p).providers.google.models?.some((m: any) => m.id === "moonshotai/kimi-k3"),
    "оверрайды пакета задеты чисткой обнаружения",
  );
}

// 6a. Откат убирает и найденные модели (общий леджер).
{
  const base = freshDir("discovered-rollback");
  const overridesFile = join(base, "overrides.json");
  writeOverrides(overridesFile);
  const p = storePaths(base, overridesFile);
  writeFileSync(p.discoveredFile, JSON.stringify({ models: [{ id: "zyphra/zamba2-7b-instruct" }] }), "utf8");
  applyFiles(false, p);

  const result = rollbackFiles(p);
  assert.ok(result.removed.includes("google/models/zyphra/zamba2-7b-instruct"), "найденная модель не откатилась");
  assert.ok(!readModels(p).providers?.google?.models?.some((m: any) => m.id === "zyphra/zamba2-7b-instruct"));
}

// 7. Лимит контекста — третий слой желаемого состояния (research/06).
// Оверрайд `contextWindow` должен дойти до models.json, а `off` — вычистить его
// по леджеру: именно это отличие делает рычаг обратимым.
{
  const base = freshDir("context-limit");
  const overridesFile = join(base, "overrides.json");
  writeOverrides(overridesFile);
  const p = storePaths(base, overridesFile);

  // 7a. Лимит без списка моделей — ничего не применяет (нечего сужать).
  saveContextLimitState(p.contextFile, { limit: 200_000 });
  applyFiles(false, p);
  assert.equal(
    readModels(p).providers.google.modelOverrides["gemini-4-neon"],
    undefined,
    "пустой список моделей не должен давать оверрайд",
  );

  // 7b. Список есть — окно = лимит + резерв, статические оверрайды целы.
  saveContextLimitState(p.contextFile, { limit: 200_000, reserve: 16_384, models: ["gemini-4-neon", "gemini-4-carbon"] });
  const applied = applyFiles(false, p);
  assert.equal(applied.conflicts.length, 0, "свой оверрайд не должен конфликтовать при первой записи");
  const models = readModels(p);
  assert.deepEqual(models.providers.google.modelOverrides["gemini-4-neon"], { contextWindow: 216_384 });
  assert.deepEqual(models.providers.google.modelOverrides["gemini-4-carbon"], { contextWindow: 216_384 });
  assert.deepEqual(
    models.providers.google.modelOverrides["minimaxai/minimax-m3"],
    { reasoning: true, thinkingLevelMap: { off: "disabled" } },
    "оверрайд пакета затёрт лимитом контекста",
  );

  // 7c. Повтор идемпотентен: второй apply не даёт конфликтов и не меняет файл.
  const again = applyFiles(false, p);
  assert.equal(again.changed, false, "повторное применение должно быть no-op");
  assert.equal(again.conflicts.length, 0);

  // 7d. Смена лимита — новое окно в тех же записях.
  saveContextLimitState(p.contextFile, { limit: 150_000, reserve: 16_384, models: ["gemini-4-neon", "gemini-4-carbon"] });
  applyFiles(false, p);
  assert.deepEqual(readModels(p).providers.google.modelOverrides["gemini-4-neon"], { contextWindow: 166_384 });

  // 7e. `off` — записи вычищены по леджеру, статика осталась.
  saveContextLimitState(p.contextFile, {});
  const cleared = applyFiles(false, p);
  assert.deepEqual(cleared.pruned.sort(), ["google/modelOverrides/gemini-4-carbon", "google/modelOverrides/gemini-4-neon"]);
  const after = readModels(p);
  assert.equal(after.providers.google.modelOverrides["gemini-4-neon"], undefined, "окно модели не восстановлено");
  assert.ok(after.providers.google.modelOverrides["minimaxai/minimax-m3"], "статический оверрайд пострадал от отключения");

  // 7f. Записанное валидно не для нас, а для pi: грузим финальный models.json
  //     ЕЁ загрузчиком. Схема `ModelOverrideSchema` — единственный судья того,
  //     что оверрайд вообще применят.
  saveContextLimitState(p.contextFile, { limit: 200_000, reserve: 16_384, models: ["gemini-4-neon"] });
  applyFiles(false, p);
  const { ModelConfig } = createRequire(join(realpathSync(join("node_modules", "@earendil-works", "pi-coding-agent")), "index.js"))(
    "./dist/core/model-config.js",
  ) as { ModelConfig: { load(path: string): Promise<{ providers: Map<string, any>; error?: unknown }> } };
  const loaded = await ModelConfig.load(p.modelsJson);
  assert.equal(loaded.error, undefined, `pi отклонила итоговый models.json: ${JSON.stringify(loaded.error)}`);
  assert.deepEqual(
    loaded.providers.get("google")?.modelOverrides?.["gemini-4-neon"],
    { contextWindow: 216_384 },
    "pi не увидела наш оверрайд контекста",
  );
}

rmSync(dir, { recursive: true, force: true });
console.log("store: все проверки прошли");
