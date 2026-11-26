#!/usr/bin/env node
/**
 * Аудит пула ключей Gemini (`~/.pi/agent/google-keys.json`): проверка живости
 * БЕЗ генерации и чистка мёртвых. Ops-скрипт — вне `npm run check` (бьёт живую
 * сеть), но решения вынесены в чистый шов `extensions/key-check.ts`
 * (`classifyKeyAuthProbe`, `planKeyCleanup`) и покрыты офлайн-тестом
 * `test/key-check.test.ts`.
 *
 * Оракул Google: `GET /v1beta/models?pageSize=1` — list-метод. Он требует
 * валидного ключа, но НЕ генерирует и не тратит квоту, поэтому прогон по пулу
 * из десятков ключей бесплатен (живые пробы 2026-11-26):
 *   200 → ключ принят;
 *   400 INVALID_ARGUMENT «API key not valid» → мёртв (это НЕ 401 у Google);
 *   403 PERMISSION_DENIED → мёртв; 429 → жив (рейт-лимит служебного вызова);
 *   5xx/сеть → не определено (ключ не трогаем).
 * Гео-блок сюда не входит: он про выход прокси, а не про ключ, — его ловит
 * `/google-ai-plus proxy check` (там проба с ключом и с телом ответа).
 *
 * `auth-check` (по умолчанию) — только отчёт. `--write` — чистка мёртвых:
 * резерв `.bak-<ts>` рядом, права 0600, env-ссылки `$VAR` не трогаются.
 * Гварды шва: `too-many-dead` (мёртвых больше половины на пуле ≥ 10 — вероятнее
 * сломался оракул; override `--force`) и `empty-result` (чистка опустошила бы
 * пул; не перезаписывается ничем).
 *
 * Секреты: ключи печатаются только масками `…XXXX` (`maskKey`), тела ответов
 * не выводятся и не пишутся в отчёт.
 *
 * Запуск:
 *   npm run keys:auth-check                     # отчёт, файл не трогается
 *   npm run keys:cleanup-dead                    # чистка мёртвых (--write)
 *   node scripts/keys-audit.mjs [--write] [--force] [--concurrency N]
 *       [--keys FILE] [--out FILE] [--proxy URL | --direct]
 *
 * Прокси обязателен там, где прямой выход гео-заблокирован: Google отвечает
 * `400 FAILED_PRECONDITION` «User location is not supported» и проверка ключей
 * без прокси невозможна в принципе. По умолчанию берётся первый выход пула
 * <agentDir>/google-proxies.json; `--proxy` задаёт свой, `--direct` отключает
 * прокси вовсе (осмысленно только вне блокирующего региона).
 */
import { createRequire } from "node:module";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_KEYS_FILE_NAME, interpolateEnvValue, maskKey, parseKeysFileContent } from "../extensions/keys.ts";
import { classifyKeyAuthProbe, planKeyCleanup } from "../extensions/key-check.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const GOOGLE_ORIGIN = "https://generativelanguage.googleapis.com";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const num = (name, fallback) => {
  const value = Number(opt(name, undefined));
  return Number.isFinite(value) ? value : fallback;
};
const WRITE = flag("--write");
const FORCE = flag("--force");
const CONCURRENCY = Math.max(1, Math.min(8, num("--concurrency", 4)));
const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
const KEYS_FILE = (() => {
  const custom = opt("--keys", undefined);
  const base = agentDir;
  if (custom === undefined) return join(base, DEFAULT_KEYS_FILE_NAME);
  return isAbsolute(custom) ? custom : resolve(repoRoot, custom);
})();
const OUT = String(opt("--out", join(repoRoot, "test-results", `keys-audit-${Date.now()}.json`)));

const undici = createRequire(join(realpathSync(join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent")), "index.js"))("undici");

/**
 * Диспетчер пробы. Без прокси Google гео-блокирует запросы, поэтому пул по
 * умолчанию берётся из `google-proxies.json`: проба идёт через первый выход.
 * `--direct` отключает прокси осознанно, `--proxy URL` задаёт свой выход.
 */
function makeDispatcher() {
  if (flag("--direct")) return undefined;
  const explicit = opt("--proxy", undefined);
  const poolFile = process.env.GOOGLE_PROXIES_FILE?.trim() || join(agentDir, "google-proxies.json");
  let href = explicit;
  if (!href && existsSync(poolFile)) {
    try {
      const parsed = JSON.parse(readFileSync(poolFile, "utf8"));
      href = Array.isArray(parsed?.proxies) ? parsed.proxies[0] : undefined;
    } catch {
      // битый файл — пойдём напрямую и скажем об этом
    }
  }
  if (!href) {
    console.log("Прокси: нет (прямой выход; в блокирующем регионе Google ответит гео-блоком)");
    return undefined;
  }
  console.log(`Прокси: ${String(href).replace(/\/\/[^@]*@/, "//***@")}`);
  return new undici.ProxyAgent(href);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DISPATCHER = makeDispatcher();

/**
 * Одна проба ключа: list-метод, без генерации. Тело читаем, чтобы
 * классифицировать диалект (мёртвый ключ у Google — это 400, а не 401),
 * но не возвращаем и не логируем.
 */
async function probeKey(key) {
  try {
    const res = await undici.request(`${GOOGLE_ORIGIN}/v1beta/models?pageSize=1`, {
      method: "GET",
      dispatcher: DISPATCHER,
      headersTimeout: 15_000,
      bodyTimeout: 15_000,
      signal: AbortSignal.timeout(17_000),
      headers: { "x-goog-api-key": key },
    });
    const text = await res.body.text();
    return { status: res.statusCode, body: text };
  } catch (e) {
    return { error: String(e.message ?? e).slice(0, 60) };
  }
}

async function main() {
  if (!existsSync(KEYS_FILE)) {
    console.error(`✗ файл ключей не найден: ${KEYS_FILE}`);
    process.exit(1);
  }
  const parsed = parseKeysFileContent(readFileSync(KEYS_FILE, "utf8"));
  if (!parsed.keys) {
    console.error(`✗ ${KEYS_FILE}: ${parsed.error}`);
    process.exit(1);
  }

  // Резолвим $VAR; нерезолвящиеся записи не пробуем и не удаляем (их слой — окружение).
  const entries = [];
  const envRefs = [];
  for (const raw of parsed.keys) {
    const resolved = raw.startsWith("AIza") ? raw : interpolateEnvValue(raw, process.env);
    if (resolved) entries.push({ raw, probeKey: resolved });
    else envRefs.push(raw);
  }
  const probeKeys = entries.map((e) => e.probeKey);

  console.log(`Файл: ${KEYS_FILE}`);
  console.log(`Ключей: ${probeKeys.length} (env-ссылок не трогаем: ${envRefs.length})`);
  console.log(`Проба: GET /v1beta/models?pageSize=1 — list-метод, генерации нет, квота не тратится`);
  console.log(`Оракул: 400 «API key not valid»/403/401 = мёртв (подтверждается повтором); 200/429 = жив; остальное — не определено`);
  console.log(`Параллельность: ${CONCURRENCY}\n`);

  const verdicts = new Map(); // probeKey → { outcome, status }
  let cursor = 0;
  let done = 0;
  const started = Date.now();
  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= probeKeys.length) return;
      const key = probeKeys[index];
      let probe = await probeKey(key);
      let status = probe.status;
      let outcome = probe.status === undefined ? "unknown" : classifyKeyAuthProbe(probe.status, probe.body ?? "");
      if (outcome === "dead") {
        await sleep(300);
        probe = await probeKey(key);
        status = probe.status;
        outcome = probe.status === undefined ? "unknown" : classifyKeyAuthProbe(probe.status, probe.body ?? "");
      }
      verdicts.set(key, { outcome, status });
      done++;
      if (done % 50 === 0) console.log(`  …${done}/${probeKeys.length}`);
      await sleep(80); // мягкий пейсинг, чтобы не ловить 429 вместо ответа
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, probeKeys.length) }, worker));
  const elapsedSec = Math.round((Date.now() - started) / 1000);

  for (const entry of entries) entry.outcome = verdicts.get(entry.probeKey)?.outcome;
  const byVerdict = { alive: 0, dead: 0, unknown: 0 };
  const byStatus = {};
  for (const v of verdicts.values()) {
    byVerdict[v.outcome] += 1;
    byStatus[String(v.status)] = (byStatus[String(v.status)] ?? 0) + 1;
  }
  console.log(`\nСтатусы: ${Object.entries(byStatus).map(([s, n]) => `${s}×${n}`).join(", ")}`);
  console.log(`Итог: живых ${byVerdict.alive}, мёртвых ${byVerdict.dead}, неопределённых ${byVerdict.unknown} · ${elapsedSec} с`);
  const deads = [...verdicts.entries()].filter(([, v]) => v.outcome === "dead");
  if (deads.length > 0) {
    console.log("\n— мёртвые (подтверждён дважды) —");
    for (const [key] of deads.slice(0, 60)) console.log(`  ✗ ${maskKey(key).padEnd(12)}`);
    if (deads.length > 60) console.log(`  … и ещё ${deads.length - 60}`);
  }

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(
    OUT,
    `${JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        keysFile: KEYS_FILE,
        probe: `${GOOGLE_ORIGIN}/v1beta/models?pageSize=1`,
        byVerdict,
        byStatus,
        elapsedSec,
        // Только маски и статусы: тела ответов не для логов, креды не для отчётов.
        results: Object.fromEntries([...verdicts.entries()].map(([key, v]) => [maskKey(key), v])),
        written: false,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`Отчёт: ${OUT}`);

  if (!WRITE) {
    if (deads.length > 0) console.log("\n(dry-run: пул ключей не изменён; чистка — npm run keys:cleanup-dead)");
    else console.log("\n(мёртвых нет — чистить нечего)");
    process.exit(0);
  }

  const plan = planKeyCleanup(entries);
  if (plan.refusal === "too-many-dead" && FORCE) {
    console.log(`\n! --force: игнорирую отказ «мёртвых слишком много» (${plan.droppedCount}/${plan.probedCount})`);
  } else if (plan.refusal) {
    console.error(
      plan.refusal === "too-many-dead"
        ? `\n✗ мёртвых больше половины (${plan.droppedCount}/${plan.probedCount}) — вероятнее сломался оракул, чем пул. Не пишу (override: --force)`
        : `\n✗ чистка опустошила бы пул — не пишу`,
    );
    process.exit(1);
  }
  if (plan.droppedCount === 0) {
    console.log("\nмёртвых нет — писать нечего");
    process.exit(0);
  }

  const keep = [...plan.keep, ...envRefs];
  const backup = `${KEYS_FILE}.bak-${Date.now()}`;
  copyFileSync(KEYS_FILE, backup);
  chmodSync(backup, 0o600);
  writeFileSync(KEYS_FILE, `${JSON.stringify({ keys: keep }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(KEYS_FILE, 0o600);
  console.log(`\n✓ пул ключей: ${parsed.keys.length} → ${keep.length} (−${plan.droppedCount})`);
  console.log(`  резерв: ${backup}`);
  process.exit(0);
}

main().catch((e) => {
  console.error("fatal:", String(e.message ?? e).slice(0, 200));
  process.exit(1);
});
