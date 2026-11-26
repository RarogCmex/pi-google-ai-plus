/**
 * Интеграция входной точки на фейковом pi: расширение НЕ правит пейлоад и
 * показывает в статус-строке только то, чем реально управляет (модель, пул
 * ключей, выход прокси).
 *
 * Почему это проверяется явно. У встроенного провайдера `google` пи сам ведёт
 * thinking (`thinkingLevelMap` каталога → `thinkingConfig` на проводе), поэтому
 * любой хук трансформации здесь был бы не улучшением, а регрессией: он
 * перетирал бы поля, которые пи уже собрал правильно. Живой замер 2026-11-26
 * (payload capture по всему каталогу × все уровни) показал, что Google принимает
 * каждую форму, которую производит адаптер пи, — значит правильный результат
 * здесь «хука нет», и он должен быть зафиксирован тестом, а не памятью автора.
 *
 * Модуль расширения — синглтон: HOME подменён до импорта; прокси/ключи не заданы.
 * Запуск: node test/entry-wire.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "pi-google-ai-plus-wire-"));
process.env.HOME = home;
process.env.USERPROFILE = home; // Windows
process.env.PI_GOOGLE_AI_PLUS_LANG = "en";
delete process.env.GOOGLE_PROXIES;
delete process.env.GOOGLE_PROXIES_FILE;
delete process.env.GOOGLE_PROXY;
delete process.env.GOOGLE_KEYS;
delete process.env.GOOGLE_KEYS_FILE;

const ext = (await import("../extensions/pi-google-ai-plus.ts")).default;

type Handler = (event: unknown, ctx: unknown) => unknown;
const handlers: Record<string, Handler[]> = {};
interface RegisteredCommand {
  description: string;
  getArgumentCompletions?: (prefix: string) => unknown;
  handler: (args: string, ctx: never) => Promise<void>;
}
const commands: Record<string, RegisteredCommand> = {};
const fakePi = {
  on(event: string, handler: Handler) {
    (handlers[event] ??= []).push(handler);
  },
  registerCommand(name: string, options: RegisteredCommand) {
    commands[name] = options;
  },
};

const statuses: Array<string | undefined> = [];
const notified: string[] = [];

const hydrogen = {
  provider: "google",
  id: "gemini-4-hydrogen",
  reasoning: true,
  thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
};

function makeCtx(model: unknown, thinkingLevel: string | undefined) {
  return {
    hasUI: true,
    model,
    thinkingLevel,
    ui: {
      notify: (message: string) => notified.push(message),
      setStatus: (_key: string, value: string | undefined) => statuses.push(value),
      addAutocompleteProvider: () => {},
    },
    modelRegistry: {
      getApiKeyForProvider: async () => undefined,
      getAll: () => [],
      refresh: async () => {},
    },
  };
}

async function fire(event: string, payload: unknown, ctx: unknown): Promise<unknown> {
  let last: unknown;
  for (const handler of handlers[event] ?? []) last = await handler(payload, ctx);
  return last;
}

ext(fakePi as never);
assert.ok(handlers["before_provider_request"]?.length, "before_provider_request подписан");
assert.ok(handlers["model_select"]?.length, "model_select подписан");

/* ── 1. Пейлоад не правится: хук возвращает undefined на любой модели ────── */
{
  const payload = {
    model: "gemini-4-hydrogen",
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    config: { maxOutputTokens: 1024 },
  };
  for (const level of [undefined, "off", "low", "medium", "high", "xhigh"]) {
    const result = await fire("before_provider_request", { payload }, makeCtx(hydrogen, level));
    assert.equal(result, undefined, `уровень ${level ?? "—"}: хук не возвращает изменённый пейлоад`);
  }
}

/* ── 2. Чужой провайдер не трогается вовсе ──────────────────────────────── */
{
  const other = { provider: "anthropic", id: "claude-sonnet", reasoning: true };
  const before = statuses.length;
  await fire("before_provider_request", { payload: { model: "x" } }, makeCtx(other, "high"));
  assert.equal(statuses.length, before, "статус-строка не пишется для чужих провайдеров");
}

/* ── 3. Статус-строка: модель, ключи, выход ─────────────────────────────── */
{
  statuses.length = 0;
  await fire("model_select", { model: hydrogen }, makeCtx(hydrogen, "low"));
  const line = statuses[statuses.length - 1];
  assert.ok(line, "статус-строка установлена");
  assert.ok(line!.includes("gemini-4-hydrogen"), `модель в строке: ${line}`);
  assert.ok(line!.includes("pi key only"), `пул не задан — сказано честно: ${line}`);
  assert.ok(line!.includes("direct exit"), `выхода пула нет — сказано честно: ${line}`);
}

/* ── 4. `/google-ai-plus status` не врёт про thinking ──────────────────────── */
{
  notified.length = 0;
  await commands["google-ai-plus"].handler("status", makeCtx(hydrogen, "high") as never);
  const text = notified.join("\n");
  assert.ok(text.includes("gemini-4-hydrogen"), `status называет модель: ${text}`);
  assert.ok(!text.includes("inject"), `status не обещает инжект пейлоада: ${text}`);
}

rmSync(home, { recursive: true, force: true });
console.log("entry-wire: все проверки прошли");
