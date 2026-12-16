/**
 * Классификация HTTP-проб ключа Google (`/google-ai-plus keys check` и
 * `keys auth-check`). Движок планирования чистки (`planKeyCleanup`,
 * `keyCheckUnknownSample`) живёт в `@rarogcmex/pi-keys-core`; здесь остаются
 * провайдеро-специфичные оракулы диалекта Gemini.
 */
import {
  CLEANUP_GUARD_MAX_DEAD_RATIO,
  CLEANUP_GUARD_MIN_PROBED,
  keyCheckUnknownSample as coreKeyCheckUnknownSample,
  planKeyCleanup,
  type KeyAuthOutcome,
  type KeyCleanupEntry,
  type KeyCleanupPlan,
  type KeyCleanupRefusal,
} from "@rarogcmex/pi-keys-core";

export {
  CLEANUP_GUARD_MAX_DEAD_RATIO,
  CLEANUP_GUARD_MIN_PROBED,
  planKeyCleanup,
  type KeyAuthOutcome,
  type KeyCleanupEntry,
  type KeyCleanupPlan,
  type KeyCleanupRefusal,
};

export const GOOGLE_KEY_PREFIXES = ["AIza", "AQ."] as const;

export type KeyCheckOutcome = "ok" | "quota" | "noaccess" | "geo" | "busy" | "dead" | "unknown";

export function classifyKeyProbeStatus(statusCode: number, bodyText: string): KeyCheckOutcome {
  const low = bodyText.toLowerCase();
  if (statusCode === 200) return "ok";
  if (/location is not supported|not available in your country/.test(low)) return "geo";
  if (statusCode === 400) {
    if (/api key not valid|api_key_invalid|invalid api key/.test(low)) return "dead";
    return "unknown";
  }
  if (statusCode === 401) return "dead";
  if (statusCode === 403) {
    if (/permission_denied|permission denied|api key expired/.test(low)) return "dead";
    return "unknown";
  }
  if (statusCode === 429) return /limit:\s*0\b/.test(low) ? "noaccess" : "quota";
  if (statusCode === 503 && /high demand|temporarily|unavailable|overload/.test(low)) return "busy";
  return "unknown";
}

export type KeyCheckCounts = Record<KeyCheckOutcome, number>;

export function keyCheckSummaryParams(input: {
  modelId: string;
  seconds: number;
  counts: KeyCheckCounts;
  deadList?: string;
  unknownHint?: string;
}): Record<string, string | number> {
  return {
    modelId: input.modelId,
    seconds: input.seconds,
    ok: input.counts.ok,
    busy: input.counts.busy,
    dead: input.counts.dead,
    quota: input.counts.quota,
    noaccess: input.counts.noaccess,
    geo: input.counts.geo,
    unknown: input.counts.unknown,
    deadList: input.deadList ?? "",
    unknownHint: input.unknownHint ?? "",
  };
}

export function keyCheckUnknownSample(
  entries: readonly { status?: number; error?: string }[],
): string | undefined {
  return coreKeyCheckUnknownSample(entries, { redactPrefixes: GOOGLE_KEY_PREFIXES });
}

export function classifyKeyAuthProbe(statusCode: number, bodyText = ""): KeyAuthOutcome {
  const low = bodyText.toLowerCase();
  if (statusCode === 200) return "alive";
  if (statusCode === 429) return "alive";
  if (statusCode === 401) return "dead";
  if (statusCode === 400 || statusCode === 403) {
    if (
      /api key not valid|api_key_invalid|invalid api key|permission_denied|permission denied|api key expired/.test(
        low,
      )
    ) {
      return "dead";
    }
    return "unknown";
  }
  return "unknown";
}
