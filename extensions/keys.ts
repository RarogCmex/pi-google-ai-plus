/**
 * Google Gemini key pool and rotation facade over `@rarogcmex/pi-keys-core`.
 *
 * Preserves `google-keys.json` / `google-keys-state.json` paths, `GOOGLE_KEYS`
 * and `GOOGLE_KEYS_FILE` env precedence, `DEFAULT_MAX_ROTATION_ATTEMPTS = 32`,
 * cross-process sticky `active` persistence (`persistActive: true`), and
 * `BILLING_COOLDOWN_MS` (6h) project-wide billing quarantine.
 */
import {
  BILLING_COOLDOWN_MS,
  DEFAULT_ATTEMPTS_PER_KEY,
  DEFAULT_MAX_ROTATION_ATTEMPTS,
  KeyPool as CoreKeyPool,
  KeyRotator as CoreKeyRotator,
  MAX_ROTATION_ATTEMPTS_LIMIT,
  RotationRequest,
  interpolateEnvValue,
  isSharedKeyStateEnabled,
  maskKey,
  parseInlineKeys,
  parseKeysFileContent as coreParseKeysFileContent,
  parseMaxRotationAttempts,
  renamePortable,
  resolveRawKeyEntries,
  type KeyPoolWarning,
  type KeyRotatorOptions,
  type KeysFileParseErrorCode,
  type RotationKeyStatus,
  type RotationPick,
} from "@rarogcmex/pi-keys-core";
import { t } from "./i18n.ts";

export const DEFAULT_KEYS_FILE_NAME = "google-keys.json";
export const DEFAULT_KEYS_STATE_FILE_NAME = "google-keys-state.json";

export {
  BILLING_COOLDOWN_MS,
  DEFAULT_ATTEMPTS_PER_KEY,
  DEFAULT_MAX_ROTATION_ATTEMPTS,
  MAX_ROTATION_ATTEMPTS_LIMIT,
  RotationRequest,
  interpolateEnvValue,
  isSharedKeyStateEnabled,
  maskKey,
  parseInlineKeys,
  parseMaxRotationAttempts,
  renamePortable,
  resolveRawKeyEntries,
  type KeyRotatorOptions,
  type RotationKeyStatus,
  type RotationPick,
};

export interface KeysFileContent {
  keys?: string[];
  error?: string;
}

function formatParseError(code: KeysFileParseErrorCode | undefined, detail?: string): string {
  switch (code) {
    case "not-json":
      return t("keysFileNotJson", { error: detail ?? "?" });
    case "missing-array":
      return t("keysFileNoArray");
    case "non-string-entry":
      return t("keysFileNotStrings");
    case "empty-entry":
      return t("keysFileEmptyString");
    case "invalid-shape":
    default:
      return t("keysFileShape");
  }
}

export function parseKeysFileContent(raw: string): KeysFileContent {
  const parsed = coreParseKeysFileContent(raw);
  if (parsed.keys) return { keys: parsed.keys };
  return { error: formatParseError(parsed.errorCode, parsed.errorDetail) };
}

export interface KeyPoolOptions {
  defaultPath: string;
  env: Record<string, string | undefined>;
  onWarn?: (message: string) => void;
}

function formatPoolWarning(warning: KeyPoolWarning): string {
  switch (warning.kind) {
    case "vanished":
      return `pi-google-ai-plus: ${t("keysFileVanished", { path: warning.path, count: warning.count })}`;
    case "perms":
      return `pi-google-ai-plus: ${t("keysFilePerms", { path: warning.path, mode: warning.mode })}`;
    case "unreadable":
      return `pi-google-ai-plus: ${t("keysFileUnreadable", { path: warning.path, error: warning.error })}`;
    case "parse":
      return `pi-google-ai-plus: ${t("keysFileParse", {
        path: warning.path,
        error: formatParseError(warning.errorCode, warning.errorDetail),
      })}`;
    case "unresolved":
      return `pi-google-ai-plus: ${t("keysUnresolved", { source: warning.source, key: warning.key })}`;
  }
}

export class KeyPool extends CoreKeyPool {
  constructor(opts: KeyPoolOptions) {
    super({
      defaultPath: opts.defaultPath,
      defaultFileName: DEFAULT_KEYS_FILE_NAME,
      envNames: {
        inline: "GOOGLE_KEYS",
        file: "GOOGLE_KEYS_FILE",
      },
      env: opts.env,
      onWarn: opts.onWarn ? (w) => opts.onWarn?.(formatPoolWarning(w)) : undefined,
    });
  }
}

export class KeyRotator extends CoreKeyRotator {
  constructor(opts?: KeyRotatorOptions) {
    super({
      defaultMaxAttempts: DEFAULT_MAX_ROTATION_ATTEMPTS,
      maxAttemptsLimit: MAX_ROTATION_ATTEMPTS_LIMIT,
      persistActive: true,
      ...opts,
    });
  }
}
