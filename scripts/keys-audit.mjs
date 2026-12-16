#!/usr/bin/env node
/**
 * Аудит пула ключей Gemini (`~/.pi/agent/google-keys.json`): проверка живости
 * БЕЗ генерации через `GET /v1beta/models?pageSize=1` и чистка мёртвых.
 * Движок аудита и чистки — `@rarogcmex/pi-keys-core`.
 *
 * Запуск:
 *   npm run keys:auth-check                     # отчёт, файл не трогается
 *   npm run keys:cleanup-dead                   # чистка мёртвых (--write)
 *   node scripts/keys-audit.mjs [--write] [--force] [--concurrency N]
 *       [--keys FILE] [--out FILE] [--proxy URL | --direct]
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runKeysAuditCli } from "@rarogcmex/pi-keys-core";
import { DEFAULT_KEYS_FILE_NAME } from "../extensions/keys.ts";
import { GOOGLE_KEY_PREFIXES, classifyKeyAuthProbe } from "../extensions/key-check.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GOOGLE_ORIGIN = "https://generativelanguage.googleapis.com";

const undici = createRequire(
  join(realpathSync(join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent")), "index.js"),
)("undici");

function makeDispatcher(ctx) {
  if (ctx.flag("--direct")) return undefined;
  const explicit = ctx.opt("--proxy", undefined);
  const poolFile = process.env.GOOGLE_PROXIES_FILE?.trim() || join(ctx.agentDir, "google-proxies.json");
  let href = explicit;
  if (!href && existsSync(poolFile)) {
    try {
      const parsed = JSON.parse(readFileSync(poolFile, "utf8"));
      href = Array.isArray(parsed?.proxies) ? parsed.proxies[0] : undefined;
    } catch {
      // Fall back to direct connection below.
    }
  }
  if (!href) {
    console.log("Прокси: нет (прямой выход; в блокирующем регионе Google ответит гео-блоком)");
    return undefined;
  }
  console.log(`Прокси: ${String(href).replace(/\/\/[^@]*@/, "//***@")}`);
  return new undici.ProxyAgent(href);
}

const exitCode = await runKeysAuditCli(process.argv.slice(2), {
  defaultKeysFileName: DEFAULT_KEYS_FILE_NAME,
  repoRoot,
  literalPrefixes: GOOGLE_KEY_PREFIXES,
  redactPrefixes: GOOGLE_KEY_PREFIXES,
  setup(ctx) {
    const dispatcher = makeDispatcher(ctx);
    return {
      probeDescription: "GET /v1beta/models?pageSize=1 — list-метод, генерации нет, квота не тратится",
      oracleDescription:
        "400 «API key not valid»/403/401 = мёртв (подтверждается повтором); 200/429 = жив; остальное — не определено",
      reportMeta: { probe: `${GOOGLE_ORIGIN}/v1beta/models?pageSize=1` },
      async probeKey(key) {
        try {
          const res = await undici.request(`${GOOGLE_ORIGIN}/v1beta/models?pageSize=1`, {
            method: "GET",
            dispatcher,
            headersTimeout: 15_000,
            bodyTimeout: 15_000,
            signal: AbortSignal.timeout(17_000),
            headers: { "x-goog-api-key": key },
          });
          const text = await res.body.text();
          return { status: res.statusCode, body: text };
        } catch (e) {
          return { error: String(e?.message ?? e).slice(0, 60) };
        }
      },
      classify: classifyKeyAuthProbe,
      close: () => dispatcher?.close?.(),
    };
  },
});

process.exit(exitCode);
