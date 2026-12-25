#!/usr/bin/env node
/**
 * Standalone-обнаружение моделей для pi-google-ai-plus: `GET /v1beta/models`
 * Generative Language API, классификация против встроенного каталога pi и
 * запись только НОВЫХ чат-моделей.
 *
 * Классификация ИМПОРТИРУЕТСЯ из `extensions/discovery.ts` (Node ≥ 22.19
 * исполняет TypeScript напрямую) — копия разошлась бы с живым кодом.
 *
 * Usage:
 *   node scripts/discover-models.mjs [--write] [--json]
 *
 *   --write   записать найденные новые чат-модели в оверрайды
 *             (по умолчанию — только отчёт)
 *   --json    машинный вывод
 *
 * Ключ берётся как у расширения: GOOGLE_KEYS (первый), GOOGLE_KEYS_FILE,
 * <agentDir>/google-keys.json, иначе GEMINI_API_KEY. Без ключа list-метод
 * отвечает 403 «Permission denied» — тогда скрипт говорит об этом прямо и
 * выходит с кодом 1: keyless-обнаружения у Google не существует (живые пробы
 * 2026-11-26: прямой выход и прокси отвечают одинаково).
 *
 * Output: строки `id  displayName [thinking]` — только для человека.
 */
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseModelsResponse, isAddableFamily, classifyDiscovery } from "../extensions/discovery.ts";

const GOOGLE_ORIGIN = "https://generativelanguage.googleapis.com";
const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const WRITE = flag("--write");
const JSON_OUT = flag("--json");

function readPoolKeys() {
  const inline = (process.env.GOOGLE_KEYS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (inline.length > 0) return inline;
  const file = process.env.GOOGLE_KEYS_FILE?.trim() || join(agentDir, "google-keys.json");
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(parsed?.keys)) return parsed.keys.map((k) => String(k).trim()).filter(Boolean);
    } catch {
      // битый файл — идём к env
    }
  }
  const envKey = process.env.GEMINI_API_KEY?.trim();
  return envKey ? [envKey] : [];
}

/**
 * Известные id: каталог установленной pi (то, что расширение не должно
 * дублировать). Путь тот же, что у typecheck: `link-pi.mjs` линкует пакет pi в
 * `<repo>/node_modules`, а `pi-ai` лежит внутри него.
 */
function builtInGoogleIds() {
  const candidates = [
    process.env.PI_AI_CATALOG,
    // Локально пакеты симлинкованы внутрь pi-coding-agent, в CI npm хоистит их.
    join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data", "google.json"),
    join(process.cwd(), "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data", "google.json"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const catalog = JSON.parse(readFileSync(candidate, "utf8"))["google-generative-ai"] ?? {};
      return Object.values(catalog).map((m) => m.id).filter(Boolean);
    } catch {
      // пробуем следующий путь
    }
  }
  return [];
}

/**
 * Модели, которые уже есть у нас: своя часть каталога (`overrides/models.json`
 * в пакете) и то, что уже лежит в `<agentDir>/models.json`. Без этого «known»
 * у скрипта уже, чем у команды `/google-ai-plus discover` (та смотрит в живой
 * реестр пи), и `--write` предлагал бы голые `{id}` для моделей, которые
 * пользователь уже добавил. Голая запись заменяет полноценную карточку
 * дефолтами пи (`128k`/`16384`, без `thinkingLevelMap`, без `compat` —
 * research/08), то есть обнаружение тихо ухудшало бы каталог.
 */
function agentKnownIds() {
  const files = [join(process.cwd(), "overrides", "models.json"), join(agentDir, "models.json")];
  const ids = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      const models = JSON.parse(readFileSync(file, "utf8"))?.providers?.google?.models;
      if (Array.isArray(models)) ids.push(...models.map((m) => m?.id).filter((id) => typeof id === "string" && id.length > 0));
    } catch {
      // битый файл — это забота применения оверрайдов, не обнаружения
    }
  }
  return ids;
}

/**
 * Диспетчер: без прокси в блокирующем регионе Google отвечает
 * `400 User location is not supported`, и обнаружение невозможно. Берём первый
 * выход пула (как `keys-audit`), `--direct` отключает прокси осознанно.
 */
function makeDispatcher() {
  if (argv.includes("--direct")) return undefined;
  const i = argv.indexOf("--proxy");
  const explicit = i >= 0 ? argv[i + 1] : undefined;
  const poolFile = process.env.GOOGLE_PROXIES_FILE?.trim() || join(agentDir, "google-proxies.json");
  let href = explicit;
  if (!href && existsSync(poolFile)) {
    try {
      const parsed = JSON.parse(readFileSync(poolFile, "utf8"));
      href = Array.isArray(parsed?.proxies) ? parsed.proxies[0] : undefined;
    } catch {
      // битый файл — пойдём напрямую, ошибка гео-блока скажет об этом прямо
    }
  }
  if (!href) return undefined;
  const undici = createRequire(join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "index.js"))("undici");
  console.log(`Прокси: ${String(href).replace(/\/\/[^@]*@/, "//***@")}`);
  return new undici.ProxyAgent(href);
}

const DISPATCHER = makeDispatcher();
const keys = readPoolKeys();
if (keys.length === 0) {
  console.error("✗ нет ключа: задайте GOOGLE_KEYS/GOOGLE_KEYS_FILE или GEMINI_API_KEY (keyless-discovery у Google не работает)");
  process.exit(1);
}

const undiciFetch = createRequire(join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "index.js"))("undici").fetch;
const res = await undiciFetch(`${GOOGLE_ORIGIN}/v1beta/models?pageSize=1000`, {
  headers: { "x-goog-api-key": keys[0] },
  dispatcher: DISPATCHER,
  signal: AbortSignal.timeout(30_000),
});
const body = await res.text();
if (res.status !== 200) {
  console.error(`✗ /v1beta/models вернул HTTP ${res.status}: ${body.slice(0, 200).replace(/\s+/g, " ")}`);
  process.exit(1);
}

const live = parseModelsResponse(JSON.parse(body));
const known = [...new Set([...builtInGoogleIds(), ...agentKnownIds()])];
const summary = classifyDiscovery(
  live.map((m) => ({ ...m })),
  { baseIds: known, deadIds: [] },
);

if (JSON_OUT) {
  console.log(JSON.stringify({ live: live.length, known: known.length, ...summary }, null, 2));
  process.exit(0);
}

console.log(`Живых моделей: ${live.length}, известных (каталог пи + наши записи): ${known.length}`);
console.log(`Чат-моделей: ${summary.chat.length}, не-чат отсеяно: ${summary.nonChat.length}`);
const addable = summary.newChat.filter(isAddableFamily);
const candidates = summary.newChat.filter((id) => !isAddableFamily(id));
console.log(`\n— новые чат-модели (${summary.newChat.length}; добавляются автоматически: ${addable.length}) —`);
for (const id of summary.newChat) {
  const model = live.find((m) => m.id === id);
  const flags = [model?.displayName, model?.thinking ? "thinking" : "", model?.inputTokenLimit ? `ctx ${model.inputTokenLimit}` : ""]
    .filter(Boolean)
    .join(", ");
  const mark = isAddableFamily(id) ? "+" : "?";
  console.log(`  ${mark} ${id}${flags ? `  (${flags})` : ""}`);
}
console.log(`\n— известные, но отсутствующие в живом списке (${summary.missingKnown.length}) —`);
for (const id of summary.missingKnown) console.log(`  ? ${id}`);

if (WRITE && addable.length > 0) {
  const target = join(agentDir, "google-ai-plus-discovered.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify({ discoveredAt: new Date().toISOString(), models: addable, candidates }, null, 2)}\n`);
  console.log(`\nзаписано: ${target} (применяется командой /google-ai-plus apply)`);
}
