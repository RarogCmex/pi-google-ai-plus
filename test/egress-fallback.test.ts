/**
 * 5-уровневый фолбэк `ProxyPool` для Google (`egress.json`), режим `"direct"`,
 * разделение стейт-файлов (`google-proxies-state.json` vs `egress-state.json`)
 * и защита `proxy cleanup-dead` от перезаписи `egress.json`.
 *
 * Строго офлайн.
 * Запуск: node test/egress-fallback.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { DEFAULT_PROXIES_FILE_NAME, ProxyPool, ProxyRotator } from "../extensions/proxy-pool.ts";
import { GOOGLE_ORIGIN } from "../extensions/proxy.ts";

const undici = createRequire(
  join(realpathSync(join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent")), "index.js"),
)("undici");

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

function makeCtx(notified: Array<{ msg: string; level?: string }>) {
  return {
    hasUI: true,
    model: { provider: "google", id: "gemini-4-hydrogen" },
    ui: {
      notify: (msg: string, level?: string) => notified.push({ msg, level }),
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

/* ── 1. 5-уровневая лестница ProxyPool + sharedStateTarget ─────────────── */
{
  const dir = mkdtempSync(join(tmpdir(), "pi-google-egress-tier-"));
  try {
    const egressPath = join(dir, "egress.json");
    const defaultPath = join(dir, DEFAULT_PROXIES_FILE_NAME);
    writeFileSync(
      egressPath,
      JSON.stringify({
        version: 1,
        compatiblePluginDefault: "main",
        pools: {
          main: ["http://127.0.0.1:8111/"],
          alt: ["http://127.0.0.1:8222/"],
        },
        routes: {},
      }),
      "utf8",
    );

    // Tier 5a: compatiblePluginDefault ("main")
    const poolDefault = new ProxyPool({ agentDir: dir, defaultPath, env: {} });
    assert.equal(poolDefault.winningSource()?.kind, "egress");
    assert.deepEqual(poolDefault.refresh(), ["http://127.0.0.1:8111/"]);
    const targetEgress = poolDefault.sharedStateTarget();
    assert.ok(targetEgress);
    assert.equal(targetEgress.mode, "egress");
    assert.equal(targetEgress.origin, GOOGLE_ORIGIN);
    assert.ok(targetEgress.path.endsWith("egress-state.json"));

    // Tier 5b: явный routes.google выигрывает у compatiblePluginDefault
    writeFileSync(
      egressPath,
      JSON.stringify({
        version: 1,
        compatiblePluginDefault: "main",
        pools: {
          main: ["http://127.0.0.1:8111/"],
          alt: ["http://127.0.0.1:8222/"],
        },
        routes: { google: "alt" },
      }),
      "utf8",
    );
    const poolRoute = new ProxyPool({ agentDir: dir, defaultPath, env: {} });
    assert.deepEqual(poolRoute.refresh(), ["http://127.0.0.1:8222/"]);

    // Tier 3: google-proxies.json выигрывает у egress.json и пишет в google-proxies-state.json
    writeFileSync(defaultPath, JSON.stringify({ proxies: ["http://127.0.0.1:8333/"] }), "utf8");
    const poolFile = new ProxyPool({ agentDir: dir, defaultPath, env: {} });
    assert.equal(poolFile.winningSource()?.kind, "defaultFile");
    assert.deepEqual(poolFile.refresh(), ["http://127.0.0.1:8333/"]);
    const targetLegacy = poolFile.sharedStateTarget();
    assert.ok(targetLegacy);
    assert.equal(targetLegacy.mode, "legacy");
    assert.ok(targetLegacy.path.endsWith("google-proxies-state.json"));

    // Tier 1: GOOGLE_PROXIES выигрывает у всего
    const poolInline = new ProxyPool({
      agentDir: dir,
      defaultPath,
      env: { GOOGLE_PROXIES: "http://127.0.0.1:8444/" },
    });
    assert.equal(poolInline.winningSource()?.kind, "inline");
    assert.deepEqual(poolInline.refresh(), ["http://127.0.0.1:8444/"]);

    // Пер-ориджин изоляция в egress-state.json: карантин google не трогает openai
    const statePath = join(dir, "egress-state.json");
    const rGoogle = new ProxyRotator({ random: () => 0 });
    rGoogle.attachSharedState(statePath, { mode: "egress", origin: GOOGLE_ORIGIN });
    rGoogle.setPool(["http://127.0.0.1:8111/"]);
    rGoogle.markConnectFailed("http://127.0.0.1:8111/");

    const rOpenai = new ProxyRotator({ random: () => 0 });
    rOpenai.attachSharedState(statePath, { mode: "egress", origin: "https://api.openai.com" });
    rOpenai.setPool(["http://127.0.0.1:8111/"]);
    assert.equal(rOpenai.statusFor(Date.now())[0].state, "ready", "карантин google не затрагивает openai в egress-state.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ── 2. routes.google: "direct" + cleanup-dead не переписывает egress.json ── */
{
  const home = mkdtempSync(join(tmpdir(), "pi-google-egress-direct-"));
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const egressPath = join(agentDir, "egress.json");
  const egressContent = JSON.stringify(
    {
      version: 1,
      compatiblePluginDefault: "main",
      pools: { main: ["http://127.0.0.1:8111/"] },
      routes: { google: "direct" },
    },
    null,
    2,
  );
  writeFileSync(egressPath, egressContent, "utf8");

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

    const fallbackHits: string[] = [];
    const fakeFallback = {
      dispatch(opts: Record<string, unknown>, handler: Record<string, (...a: unknown[]) => void>) {
        fallbackHits.push(String(opts.origin ?? ""));
        const ctrl = { pause() {}, resume() {}, abort() {} };
        handler.onRequestStart?.(ctrl, {});
        handler.onResponseStart?.(ctrl, 200, { "content-type": "application/json" }, "OK");
        handler.onResponseData?.(ctrl, Buffer.from("{}"));
        handler.onResponseEnd?.({});
        return true;
      },
      async close() {},
      async destroy() {},
    };
    resetHubForTests({ undici, fallback: fakeFallback });
    const hub = getOrCreateDispatcherHub();
    const wildcardHits: string[] = [];
    hub.register({
      id: "egress-wildcard",
      origin: "*",
      priority: HUB_PRIORITIES.EGRESS_ROUTE,
      target: {
        dispatch(opts: Record<string, unknown>, handler: Record<string, (...a: unknown[]) => void>) {
          wildcardHits.push(String(opts.origin ?? ""));
          handler.onResponseError?.(null, new Error("should not hit wildcard"));
          return true;
        },
      },
    });
    hub.ensureInstalled(undici);

    const mod = await import(`../extensions/pi-google-ai-plus.ts?direct=${Date.now()}`);
    const { handlers, commands, pi } = makeFakePi();
    const notified: Array<{ msg: string; level?: string }> = [];
    mod.default(pi as never);
    for (const h of handlers.session_start ?? []) {
      await h({}, makeCtx(notified));
    }

    // Приоритет 100 зарегистрирован как direct — не падает с ENOPROXY и не идёт в wildcard
    const route = hub.listRoutes().find((r) => r.id === "pi-google-ai-plus");
    assert.ok(route, "direct route зарегистрирован на хабе");
    assert.equal(route.priority, HUB_PRIORITIES.SPECIALIZED_PROVIDER);

    const res = await undici.fetch(`${GOOGLE_ORIGIN}/v1beta/models`);
    assert.equal(res.status, 200);
    assert.deepEqual(fallbackHits, [GOOGLE_ORIGIN], "direct пошёл в fallback в обход wildcard");
    assert.deepEqual(wildcardHits, [], "wildcard не перехватил direct-маршрут");

    // cleanup-dead отказывается переписывать egress.json
    notified.length = 0;
    await commands["google-ai-plus"].handler("proxy cleanup-dead", makeCtx(notified) as never);
    assert.ok(
      notified.some((n) => n.level === "error"),
      `cleanup-dead должен вернуть ошибку для egress.json: ${JSON.stringify(notified)}`,
    );
    assert.equal(readFileSync(egressPath, "utf8"), egressContent, "egress.json не тронут");

    // status честно показывает direct exit и отсутствие google-proxies-state.json
    notified.length = 0;
    await commands["google-ai-plus"].handler("status", makeCtx(notified) as never);
    assert.ok(notified.some((n) => n.msg.includes("direct exit")), `status: ${JSON.stringify(notified)}`);
    assert.equal(existsSync(join(agentDir, "google-proxies-state.json")), false);

    /* ── 3. Горячая перезагрузка egress.json: direct -> main -> direct ────── */
    const connectHits: string[] = [];
    const connectSrv = http.createServer((_req, res) => res.writeHead(405).end());
    connectSrv.on("connect", (req, clientSocket) => {
      connectHits.push(req.url ?? "");
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      clientSocket.destroy();
    });
    await new Promise<void>((resolve) => connectSrv.listen(0, "127.0.0.1", () => resolve()));
    const proxyPort = (connectSrv.address() as net.AddressInfo).port;
    const proxyHref = `http://127.0.0.1:${proxyPort}/`;

    try {
      // Переключаем egress.json с "direct" на пул "main"
      writeFileSync(
        egressPath,
        JSON.stringify(
          {
            version: 1,
            compatiblePluginDefault: "main",
            pools: { main: [proxyHref] },
            routes: { google: "main" },
          },
          null,
          2,
        ),
        "utf8",
      );

      // before_provider_request переустанавливает маршрут на хабе
      for (const h of handlers.before_provider_request ?? []) {
        await h({ payload: {} }, makeCtx(notified));
      }
      const routeMain = hub.listRoutes().find((r) => r.id === "pi-google-ai-plus");
      assert.ok(routeMain, "маршрут pi-google-ai-plus зарегистрирован после direct -> main");
      assert.equal(routeMain.meta?.source, "egress.json (main)");
      assert.equal(routeMain.meta?.poolCount, 1);

      const fallbackBefore = fallbackHits.length;
      await assert.rejects(undici.fetch(`${GOOGLE_ORIGIN}/v1beta/models`));
      assert.equal(connectHits.length, 1, "после direct -> main запрос ушёл в пул main, а не в stale fallbackDelegate");
      assert.equal(fallbackHits.length, fallbackBefore, "direct fallback не вызывался при маршруте main");

      // Переключаем egress.json обратно с "main" на "direct"
      writeFileSync(
        egressPath,
        JSON.stringify(
          {
            version: 1,
            compatiblePluginDefault: "main",
            pools: { main: [proxyHref] },
            routes: { google: "direct" },
          },
          null,
          2,
        ),
        "utf8",
      );

      for (const h of handlers.before_provider_request ?? []) {
        await h({ payload: {} }, makeCtx(notified));
      }
      const routeDirect2 = hub.listRoutes().find((r) => r.id === "pi-google-ai-plus");
      assert.ok(routeDirect2, "маршрут pi-google-ai-plus зарегистрирован после main -> direct");
      assert.equal(routeDirect2.meta?.source, "egress.json (direct)");
      assert.equal(routeDirect2.meta?.poolCount, 0);

      const resDirect2 = await undici.fetch(`${GOOGLE_ORIGIN}/v1beta/models`);
      assert.equal(resDirect2.status, 200, "после main -> direct нет ENOPROXY и запрос идёт в fallback");
      assert.equal(fallbackHits.length, fallbackBefore + 1, "direct fallback сработал после main -> direct");
      assert.equal(connectHits.length, 1, "прокси больше не вызывается");

      // status после main -> direct не падает и показывает direct exit
      notified.length = 0;
      await commands["google-ai-plus"].handler("status", makeCtx(notified) as never);
      assert.ok(notified.some((n) => n.msg.includes("direct exit")), `status после main -> direct: ${JSON.stringify(notified)}`);
    } finally {
      await new Promise<void>((resolve) => {
        connectSrv.closeAllConnections?.();
        connectSrv.close(() => resolve());
      });
    }

    console.log("egress-fallback: все проверки прошли");
  } finally {
    resetHubForTests({ undici });
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevUserProfile;
    process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(home, { recursive: true, force: true });
  }
}
