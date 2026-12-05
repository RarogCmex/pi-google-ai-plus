/**
 * Регрессия утечки креденшелов в легаси-пути `GOOGLE_PROXY`:
 * `GOOGLE_PROXY=http://alice:supersecret@127.0.0.1:8080` не должен светить
 * `alice` или `supersecret` ни в `ui.notify` (интро, preflight, status, discover),
 * ни в статус-строке, ни в метаданных `DispatcherHub`, ни в `describeProxyFailure`.
 *
 * Строго офлайн.
 * Запуск: node test/entry-proxy-legacy.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getOrCreateDispatcherHub, resetHubForTests } from "@rarogcmex/pi-egress-core";

const undici = createRequire(
  join(realpathSync(join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent")), "index.js"),
)("undici");

async function getClosedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function makeFakePi() {
  const handlers: Record<string, Array<(e: unknown, c: unknown) => unknown>> = {};
  const commands: Record<string, { handler: (args: string, ctx: never) => Promise<void> }> = {};
  return {
    handlers,
    commands,
    pi: {
      on(event: string, handler: (e: unknown, ctx: unknown) => unknown) {
        (handlers[event] ??= []).push(handler);
      },
      registerCommand(name: string, spec: { handler: (args: string, ctx: never) => Promise<void> }) {
        commands[name] = spec;
      },
      getSettings() {
        return {};
      },
      async setModel() {},
    },
  };
}

function makeCtx(
  notified: Array<{ msg: string; level?: string }>,
  statuses: Array<string | undefined>,
  model: { provider: string; id: string } | undefined,
) {
  return {
    hasUI: true,
    model,
    thinkingLevel: "medium",
    ui: {
      notify: (msg: string, level?: string) => notified.push({ msg, level }),
      setStatus: (_key: string, value: string | undefined) => statuses.push(value),
      addAutocompleteProvider: () => {},
    },
    modelRegistry: {
      getApiKeyForProvider: async () => undefined,
      getAll: () => [],
      refresh: async () => {},
      find: () => undefined,
      getModelsOfType: () => [],
    },
  };
}

function assertNoSecrets(text: string, where: string): void {
  assert.ok(!text.includes("alice"), `${where}: утекло имя пользователя: ${text}`);
  assert.ok(!text.includes("supersecret"), `${where}: утёк пароль: ${text}`);
}

const home = mkdtempSync(join(tmpdir(), "pi-google-legacy-redact-"));
const prevHome = process.env.HOME;
const prevUserProfile = process.env.USERPROFILE;
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevLang = process.env.PI_GOOGLE_AI_PLUS_LANG;
const prevProxy = process.env.GOOGLE_PROXY;
const prevProxies = process.env.GOOGLE_PROXIES;
const prevProxiesFile = process.env.GOOGLE_PROXIES_FILE;
const prevKeys = process.env.GOOGLE_KEYS;
const prevKeysFile = process.env.GOOGLE_KEYS_FILE;

try {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
  process.env.PI_GOOGLE_AI_PLUS_LANG = "en";
  delete process.env.GOOGLE_PROXIES;
  delete process.env.GOOGLE_PROXIES_FILE;
  delete process.env.GOOGLE_KEYS;
  delete process.env.GOOGLE_KEYS_FILE;

  const googleModel = { provider: "google", id: "gemini-4-hydrogen" };
  const otherModel = { provider: "anthropic", id: "claude-x" };

  /* ── 1. GOOGLE_PROXY=http://alice:supersecret@127.0.0.1:8080 ──────────── */
  process.env.GOOGLE_PROXY = "http://alice:supersecret@127.0.0.1:8080";
  const baseFallback = new undici.Agent();
  resetHubForTests({ undici, fallback: baseFallback });
  undici.setGlobalDispatcher(baseFallback);

  const proxyMod = await import("../extensions/proxy.ts");
  const secretUrl = "http://alice:supersecret@127.0.0.1:8080";
  const errWithUrl = new Error(`connect ECONNREFUSED ${secretUrl}`);
  const described1 = proxyMod.describeProxyFailure(secretUrl, errWithUrl);
  assert.ok(described1.includes("127.0.0.1:8080"), described1);
  assertNoSecrets(described1, "describeProxyFailure(no code)");

  const errWithCode = Object.assign(new Error(`connect ECONNREFUSED ${secretUrl}`), { code: "ECONNREFUSED" });
  const described2 = proxyMod.describeProxyFailure(`${secretUrl}/`, errWithCode);
  assert.ok(described2.includes("127.0.0.1:8080"), described2);
  assert.ok(described2.includes("ECONNREFUSED"), described2);
  assertNoSecrets(described2, "describeProxyFailure(with code)");

  const extMod = await import(`../extensions/pi-google-ai-plus.ts?legacy8080=${Date.now()}`);
  const fake = makeFakePi();
  const notified: Array<{ msg: string; level?: string }> = [];
  const statuses: Array<string | undefined> = [];
  extMod.default(fake.pi as never);

  // model_select: проверяем статус-строку и proxyIntro
  for (const h of fake.handlers.model_select ?? []) {
    await h({ model: googleModel }, makeCtx(notified, statuses, googleModel));
  }
  const intro = notified.find((n) => n.msg.includes("through proxy"));
  assert.ok(intro, `proxyIntro показан: ${JSON.stringify(notified)}`);
  assert.ok(intro.msg.includes("127.0.0.1:8080"), intro.msg);
  assertNoSecrets(intro.msg, "proxyIntro");

  const statusBar = statuses[statuses.length - 1] ?? "";
  assert.ok(statusBar.includes("127.0.0.1:8080"), statusBar);
  assertNoSecrets(statusBar, "statusLine");

  // /google-ai-plus status (на google-модели и на чужой модели)
  notified.length = 0;
  await fake.commands["google-ai-plus"].handler("status", makeCtx(notified, statuses, googleModel) as never);
  assert.equal(notified.length, 1);
  assert.ok(notified[0].msg.includes("127.0.0.1:8080"), notified[0].msg);
  assertNoSecrets(notified[0].msg, "status (google)");

  notified.length = 0;
  await fake.commands["google-ai-plus"].handler("status", makeCtx(notified, statuses, otherModel) as never);
  assert.equal(notified.length, 1);
  assert.ok(notified[0].msg.includes("127.0.0.1:8080"), notified[0].msg);
  assertNoSecrets(notified[0].msg, "status (other)");

  // DispatcherHub meta не светит креденшелы
  const hub = getOrCreateDispatcherHub();
  const route = hub.listRoutes().find((r) => r.id === "pi-google-ai-plus");
  assert.ok(route);
  assert.equal(route.meta?.pin, "127.0.0.1:8080");
  const snap = (route.meta?.getStatus as () => Record<string, unknown>)();
  assert.equal(snap.pin, "127.0.0.1:8080");
  assertNoSecrets(JSON.stringify(snap), "hub getStatus");

  /* ── 2. Закрытый порт: preflight + discover не светят креденшелы в ошибках ─ */
  const closedPort = await getClosedPort();
  process.env.GOOGLE_PROXY = `http://alice:supersecret@127.0.0.1:${closedPort}`;
  resetHubForTests({ undici, fallback: baseFallback });
  undici.setGlobalDispatcher(baseFallback);

  const extMod2 = await import(`../extensions/pi-google-ai-plus.ts?legacyClosed=${Date.now()}`);
  const fake2 = makeFakePi();
  const notified2: Array<{ msg: string; level?: string }> = [];
  const statuses2: Array<string | undefined> = [];
  extMod2.default(fake2.pi as never);

  for (const h of fake2.handlers.session_start ?? []) {
    await h({}, makeCtx(notified2, statuses2, googleModel));
  }
  // Даём фоновому preflightProxy завершиться с ECONNREFUSED
  await new Promise((r) => setTimeout(r, 250));
  const preflightErr = notified2.find((n) => n.msg.includes("unreachable"));
  assert.ok(preflightErr, `preflight ошибка показана: ${JSON.stringify(notified2)}`);
  assert.ok(preflightErr.msg.includes(`127.0.0.1:${closedPort}`), preflightErr.msg);

  // /google-ai-plus status после preflightError
  await fake2.commands["google-ai-plus"].handler("status", makeCtx(notified2, statuses2, googleModel) as never);

  // /google-ai-plus discover при недоступном прокси
  await fake2.commands["google-ai-plus"].handler("discover", makeCtx(notified2, statuses2, googleModel) as never);
  const discoverErr = notified2.find((n) => n.msg.includes("discovery failed"));
  assert.ok(discoverErr, `discover ошибка показана: ${JSON.stringify(notified2)}`);

  for (const item of notified2) {
    assertNoSecrets(item.msg, "ui.notify (closed port)");
  }
  for (const s of statuses2) {
    if (s) assertNoSecrets(s, "setStatus (closed port)");
  }

  await baseFallback.close();
  console.log("entry-proxy-legacy: все проверки прошли");
} finally {
  resetHubForTests({ undici });
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevLang === undefined) delete process.env.PI_GOOGLE_AI_PLUS_LANG;
  else process.env.PI_GOOGLE_AI_PLUS_LANG = prevLang;
  if (prevProxy === undefined) delete process.env.GOOGLE_PROXY;
  else process.env.GOOGLE_PROXY = prevProxy;
  if (prevProxies === undefined) delete process.env.GOOGLE_PROXIES;
  else process.env.GOOGLE_PROXIES = prevProxies;
  if (prevProxiesFile === undefined) delete process.env.GOOGLE_PROXIES_FILE;
  else process.env.GOOGLE_PROXIES_FILE = prevProxiesFile;
  if (prevKeys === undefined) delete process.env.GOOGLE_KEYS;
  else process.env.GOOGLE_KEYS = prevKeys;
  if (prevKeysFile === undefined) delete process.env.GOOGLE_KEYS_FILE;
  else process.env.GOOGLE_KEYS_FILE = prevKeysFile;
  rmSync(home, { recursive: true, force: true });
}
