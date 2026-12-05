/**
 * Интеграция `pi-google-ai-plus` с `DispatcherHub` v1 (`@rarogcmex/pi-egress-core`):
 *  - регистрация `https://generativelanguage.googleapis.com` на приоритете 100
 *    (`HUB_PRIORITIES.SPECIALIZED_PROVIDER`) с `meta` для `/egress status`;
 *  - сосуществование с wildcard/другими маршрутами (приоритет 10 / 50) и loopback;
 *  - `/reload` (смена глобального диспетчера + повторная загрузка модуля): глубина = 1,
 *    `hub.getFallback()` обновляется на новый диспетчер pi;
 *  - доступ к bare pin-агенту (`getGoogleDirectDispatcher` / `getProxyEndpointAgent`)
 *    для `keys:auth-check` и `discover`.
 *
 * Строго офлайн: локальный HTTP-сервер + локальный CONNECT-прокси.
 * Запуск: node test/dispatcher-hub.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HUB_PRIORITIES,
  getOrCreateDispatcherHub,
  resetHubForTests,
} from "@rarogcmex/pi-egress-core";

const home = mkdtempSync(join(tmpdir(), "pi-google-hub-"));
const agentDir = join(home, ".pi", "agent");
const undici = createRequire(
  join(realpathSync(join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent")), "index.js"),
)("undici");

function startConnectProxy(): Promise<{ href: string; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(405).end();
  });
  server.on("connect", (req, clientSocket, head) => {
    hits.push(req.url ?? "");
    const [host, portStr] = (req.url ?? "").split(":");
    const port = Number(portStr) || 80;
    const targetSocket = net.connect(port, host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) targetSocket.write(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });
    targetSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => targetSocket.destroy());
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        href: `http://127.0.0.1:${addr.port}/`,
        hits,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function makeFakePi() {
  const handlers: Record<string, Array<(e: unknown, c: unknown) => unknown>> = {};
  const commands: Record<string, { handler: (args: string, ctx: never) => Promise<void> }> = {};
  return {
    handlers,
    commands,
    pi: {
      on(event: string, h: (e: unknown, c: unknown) => unknown) {
        (handlers[event] ??= []).push(h);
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

function makeCtx(notified: string[]) {
  return {
    hasUI: true,
    model: { provider: "google", id: "gemini-4-hydrogen" },
    ui: {
      notify: (msg: string) => notified.push(msg),
      setStatus: () => {},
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

function dispatcherDepth(d: unknown): number {
  let depth = 0;
  let cur = d as { fallback?: unknown; __wrappedFallback?: unknown } | undefined;
  while (cur && typeof cur === "object") {
    depth += 1;
    cur = (cur.fallback ?? cur.__wrappedFallback) as typeof cur;
    if (depth > 20) break;
  }
  return depth;
}

const proxy = await startConnectProxy();
const prevHome = process.env.HOME;
const prevUserProfile = process.env.USERPROFILE;
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

try {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_GOOGLE_AI_PLUS_LANG = "en";
  delete process.env.GOOGLE_PROXIES;
  delete process.env.GOOGLE_PROXIES_FILE;
  delete process.env.GOOGLE_PROXY;
  delete process.env.GOOGLE_KEYS;
  delete process.env.GOOGLE_KEYS_FILE;

  // Задаём google-proxies.json перед импортом
  const { mkdirSync } = await import("node:fs");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "google-proxies.json"), JSON.stringify({ proxies: [proxy.href] }), "utf8");

  const baseFallback = new undici.Agent();
  resetHubForTests({ undici, fallback: baseFallback });
  undici.setGlobalDispatcher(baseFallback);

  const hub = getOrCreateDispatcherHub();
  const wildcardHits: string[] = [];
  const subagentHits: string[] = [];
  hub.register({
    id: "egress-wildcard",
    origin: "*",
    priority: HUB_PRIORITIES.EGRESS_ROUTE,
    target: {
      dispatch(opts: Record<string, unknown>, handler: Record<string, (...a: unknown[]) => void>) {
        wildcardHits.push(String(opts.origin ?? ""));
        handler.onResponseError?.(null, Object.assign(new Error("wildcard"), { code: "EWILD" }));
        return true;
      },
    },
    meta: { owner: "pi-egress", route: "*" },
  });
  hub.register({
    id: "subagent-obs",
    origin: "https://other.example.com",
    priority: HUB_PRIORITIES.TRANSPORT_WRAPPER,
    target: {
      dispatch(opts: Record<string, unknown>, handler: Record<string, (...a: unknown[]) => void>) {
        subagentHits.push(String(opts.origin ?? ""));
        handler.onResponseError?.(null, Object.assign(new Error("subagent"), { code: "ESUB" }));
        return true;
      },
    },
    meta: { owner: "pi-subagents" },
  });
  hub.ensureInstalled(undici);

  const extMod = await import("../extensions/pi-google-ai-plus.ts");
  const proxyMod = await import("../extensions/proxy.ts");
  const { handlers, pi } = makeFakePi();
  const notified: string[] = [];
  extMod.default(pi as never);
  for (const h of handlers.session_start ?? []) {
    await h({}, makeCtx(notified));
  }

  /* ── 1. Регистрация на DispatcherHub v1 ──────────────────────────────── */
  const routes = hub.listRoutes();
  const googleRoute = routes.find((r) => r.id === "pi-google-ai-plus");
  assert.ok(googleRoute, "маршрут pi-google-ai-plus зарегистрирован на хабе");
  assert.equal(googleRoute.origin, "https://generativelanguage.googleapis.com");
  assert.equal(googleRoute.priority, HUB_PRIORITIES.SPECIALIZED_PROVIDER);
  assert.equal(googleRoute.priority, 100);
  assert.equal(googleRoute.meta?.owner, "pi-google-ai-plus");
  assert.equal(googleRoute.meta?.provider, "google");
  assert.equal(googleRoute.meta?.poolCount, 1);
  assert.equal(typeof googleRoute.meta?.getStatus, "function");
  const snap = (googleRoute.meta!.getStatus as () => Record<string, unknown>)();
  assert.equal(snap.provider, "google");
  assert.equal(snap.poolCount, 1);

  /* ── 2. Bare pin/endpoint агенты доступны для keys:auth-check и discover ── */
  const directPin = proxyMod.getGoogleDirectDispatcher();
  assert.ok(directPin, "getGoogleDirectDispatcher возвращает агент pin");
  assert.strictEqual(proxyMod.getProxyEndpointAgent(proxy.href), directPin, "тот же bare-агент для endpoint");

  /* ── 3. Сосуществование приоритетов (100 vs 50 vs 10) + loopback ───────── */
  // Чужой origin с маршрутом 50 уходит на 50, не в Google и не в wildcard
  await assert.rejects(
    undici.fetch("https://other.example.com/v1"),
    (err: unknown) => (err as { cause?: { code?: string } })?.cause?.code === "ESUB",
  );
  assert.deepEqual(subagentHits, ["https://other.example.com"]);

  // Прочий origin без маршрута 100/50 уходит в wildcard (приоритет 10)
  await assert.rejects(
    undici.fetch("https://api.example.org/v1"),
    (err: unknown) => (err as { cause?: { code?: string } })?.cause?.code === "EWILD",
  );
  assert.deepEqual(wildcardHits, ["https://api.example.org"]);

  // Loopback обходит все маршруты и идёт напрямую в fallback
  const localSrv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" }).end("local-ok");
  });
  await new Promise<void>((resolve) => localSrv.listen(0, "127.0.0.1", () => resolve()));
  const localPort = (localSrv.address() as net.AddressInfo).port;
  const localRes = await undici.fetch(`http://127.0.0.1:${localPort}/health`);
  assert.equal(await localRes.text(), "local-ok");
  await new Promise<void>((resolve) => localSrv.close(() => resolve()));

  /* ── 4. /reload: смена диспетчера pi + перезагрузка модуля ────────────── */
  const piDispatcher2 = new undici.Agent();
  undici.setGlobalDispatcher(piDispatcher2);
  const reloaded = await import(`../extensions/pi-google-ai-plus.ts?reload=${Date.now()}`);
  const fake2 = makeFakePi();
  reloaded.default(fake2.pi as never);
  for (const h of fake2.handlers.session_start ?? []) {
    await h({}, makeCtx([]));
  }
  assert.strictEqual(hub.getFallback(), piDispatcher2, "/reload обновил fallback хаба на новый диспетчер pi");
  assert.equal(dispatcherDepth(undici.getGlobalDispatcher()), 1, "глубина диспетчера после /reload строго 1");
  assert.equal(
    hub.listRoutes().filter((r) => r.id === "pi-google-ai-plus").length,
    1,
    "маршрут pi-google-ai-plus не дублируется при /reload",
  );

  await baseFallback.close();
  await piDispatcher2.close();
  console.log("dispatcher-hub: все проверки прошли");
} finally {
  resetHubForTests({ undici });
  await proxy.close();
  process.env.HOME = prevHome;
  process.env.USERPROFILE = prevUserProfile;
  process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(home, { recursive: true, force: true });
}
