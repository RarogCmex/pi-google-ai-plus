#!/usr/bin/env node
/**
 * Тонкая обёртка над `runProxyPoolAuditCli` из `@rarogcmex/pi-egress-core`
 * с дефолтами провайдера `google`.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runProxyPoolAuditCli } from "@rarogcmex/pi-egress-core";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const code = await runProxyPoolAuditCli(process.argv.slice(2), {
  defaultProvider: "google",
  defaultProviders: ["google"],
  defaultRequire: "google",
  reportDir: join(repoRoot, "test-results"),
  cwd: repoRoot,
});
process.exit(code);
