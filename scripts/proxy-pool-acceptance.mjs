#!/usr/bin/env node
/**
 * Тонкая обёртка над `runProxyPoolAcceptanceCli` из `@rarogcmex/pi-egress-core`
 * с дефолтами провайдера `google`.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runProxyPoolAcceptanceCli } from "@rarogcmex/pi-egress-core";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const code = await runProxyPoolAcceptanceCli(process.argv.slice(2), {
  provider: "google",
  envPrefix: "GOOGLE",
  cwd: repoRoot,
});
process.exit(code);
