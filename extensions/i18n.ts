/**
 * i18n-слой расширения (тикет 17): все пользовательские тексты в двух
 * языках — английском (по умолчанию) и русском.
 *
 * Локаль выбирается из окружения: `PI_GOOGLE_AI_PLUS_LANG` имеет приоритет и,
 * если задан, решает сам; дальше первый заданный из `LC_ALL` / `LC_MESSAGES`
 * / `LANG` (`C`/`POSIX` считаются незаданными); значение, не начинающееся на
 * `ru`, даёт английский.
 *
 * Модуль — листовой шов без зависимостей: `setLocale` для тестов и живой
 * смены, `tIn` для явной локали. Подстановки `{name}`; наборы подстановок
 * в обеих локалях обязаны совпадать (проверяет `test/i18n.test.ts`).
 *
 * Не переводится: отладочные метки `debug(...)`, машинные строки
 * (`reason` конфликтов из `merge-models.ts`), имена собственные.
 */

export type Locale = "en" | "ru";

/**
 * Имена подстановок в сообщении (объединение обеих локалей). Чистая функция:
 * тест сверяет её с тем, что реально передаёт код. Так ловится класс ошибок,
 * который i18n-тест «наборы совпадают» не видит: сообщение и вызов разошлись
 * (сообщение ждёт `{limited}`, код передаёт `quota` — и пользователь видит
 * буквальный `{limited}`).
 */
export function placeholders(key: MessageKey): string[] {
  const entry = MESSAGES[key] as { en: string; ru: string };
  const found = new Set<string>();
  for (const text of [entry.en, entry.ru]) {
    for (const match of text.matchAll(/\{(\w+)\}/g)) found.add(match[1]);
  }
  return [...found].sort();
}

export const MESSAGES = {
  // ── Описания команд ──────────────────────────────────────────────────
  cmdApplyDesc: {
    en: "Apply discovered google models to models.json (own ids only; 'force' overwrites conflicting entries)",
    ru: "Применить найденные модели google к models.json (только свои id; 'force' перезаписывает конфликтующие записи)",
  },
  cmdRollbackDesc: {
    en: "Remove pi-google-ai-plus entries from models.json (only entries matching the ledger)",
    ru: "Убрать записи pi-google-ai-plus из models.json (только записи по леджеру)",
  },
  cmdStatusDesc: {
    en: "google: current model, key pool, proxy exit and transport diagnostics",
    ru: "google: текущая модель, пул ключей, выход прокси и диагностика транспорта",
  },
  cmdKeysDesc: {
    en: "Gemini key pool; 'check' probes keys with a tiny generation, 'auth-check' validates them for free",
    ru: "Пул ключей Gemini; 'check' проверяет ключи крошечной генерацией, 'auth-check' — бесплатно",
  },
  cmdProxyDesc: {
    en: "Google proxy pool settings; 'check' probes exits; 'pin' locks an exit; 'off'/'on' toggles the ring in the live session",
    ru: "Настройки пула прокси Google; 'check' проверяет выходы; 'pin' запирает выход; 'off'/'on' переключает кольцо в живой сессии",
  },
  cmdProxyCheckDesc: {
    en: "probe every endpoint and pin the fastest reachable",
    ru: "проверить каждый эндпоинт и закрепить самый быстрый достижимый",
  },
  cmdProxyPinDesc: {
    en: "pin an exit by host:port without a full check",
    ru: "закрепить выход по host:port без полной проверки",
  },
  cmdProxyOnDesc: {
    en: "enable automatic proxy ring pick in this session",
    ru: "включить автоматический выбор кольца прокси в этой сессии",
  },
  cmdProxyOffDesc: {
    en: "lock the current pinned exit (no automatic pick) in this session",
    ru: "запереть текущий закреплённый выход (без автовыбора) в этой сессии",
  },
  cmdKeysCheckDesc: {
    en: "probe each pool key with a tiny generation; reports ok / quota / no-access / geo / dead",
    ru: "проверить каждый ключ пула крошечной генерацией: ok / квота / нет доступа / гео / мёртв",
  },
  cmdKeysOnDesc: {
    en: "enable key rotation in this session",
    ru: "включить ротацию ключей в этой сессии",
  },
  cmdKeysAuthCheckDesc: {
    en: "probe every pool key with the zero-generation auth oracle (research 09)",
    ru: "проверить все ключи пула оракулом авторизации без генерации (исследование 09)",
  },
  cmdKeysCleanupDeadDesc: {
    en: "remove keys the auth oracle proved dead (timestamped backup is kept)",
    ru: "удалить ключи, доказанно мёртвые оракулом авторизации (резерв с датой сохраняется)",
  },
  cmdKeysOffDesc: {
    en: "disable key rotation in this session",
    ru: "выключить ротацию ключей в этой сессии",
  },
  cmdApplyForceDesc: {
    en: "overwrite conflicting models.json entries",
    ru: "перезаписать конфликтующие записи models.json",
  },
  cmdDiscoverDesc: {
    en: "Live Google discovery: GET /v1beta/models, add new chat models, mark missing known models",
    ru: "Живое обнаружение Google: GET /v1beta/models, добавляет новые чат-модели, помечает отсутствующие известные",
  },

  // ── Лимит контекста / ранняя авто-компакция (research/06) ──────────────
  cmdContextDesc: {
    en: "Context cap for auto-compaction: 200k, 200000, or off",
    ru: "Лимит контекста для авто-компакции: 200k, 200000 или off",
  },
  cmdContextSetDesc: {
    en: "set the cap in tokens (200k / 200000) — compaction fires when the estimate crosses it",
    ru: "задать лимит в токенах (200k / 200000) — компакция сработает при пересечении порога",
  },
  cmdContextOffDesc: {
    en: "disable the plugin cap (pi's own threshold stays as is)",
    ru: "выключить лимит плагина (собственный порог pi не меняется)",
  },
  contextStatusOff: {
    en: "Context cap: off (enable with /google-ai-plus context 200k)",
    ru: "Лимит контекста: выключен (включить: /google-ai-plus context 200k)",
  },
  contextStatusOn: {
    en: "Context cap: {limit} tokens — pi compacts itself when the context crosses it",
    ru: "Лимит контекста: {limit} токенов — pi сам компактит при пересечении",
  },
  contextNoModels: {
    en: "No chat models found for provider «{provider}» — nothing to cap",
    ru: "Не нашёл чат-моделей провайдера «{provider}» — сужать нечего",
  },
  contextConflictsNote: {
    en: "; {n} entries left untouched (edited by hand — rerun with /google-ai-plus apply force)",
    ru: "; {n} записей не тронуты (правлены руками — повторить: /google-ai-plus apply force)",
  },
  contextInvalidSyntax: {
    en: "Cannot parse «{value}»: use 200k, 200000 or off",
    ru: "Не понял «{value}»: нужно 200k, 200000 или off",
  },
  contextInvalidRange: {
    en: "«{value}» is out of range: {min}..{max} tokens",
    ru: "«{value}» вне диапазона: {min}..{max} токенов",
  },
  contextSaveFailed: {
    en: "Could not apply the context cap: {error}",
    ru: "Не смогла применить лимит контекста: {error}",
  },
  contextEnabled: {
    en: "Context cap: {limit} tokens for {models} models (window {window}, saved to {path}){conflicts}",
    ru: "Лимит контекста: {limit} токенов для {models} моделей (окно {window}, сохранён в {path}){conflicts}",
  },
  contextDisabled: {
    en: "Context cap: off, model windows restored (saved to {path}){conflicts}",
    ru: "Лимит контекста: выключен, окна моделей восстановлены (сохранён в {path}){conflicts}",
  },

  // ── Прокси (тикеты 10/11/16) ─────────────────────────────────────────
  proxyIntro: {
    en: "pi-google-ai-plus: Google requests go through proxy {url}",
    ru: "pi-google-ai-plus: запросы Google идут через прокси {url}",
  },
  proxyNotEnabled: {
    en: "pi-google-ai-plus: proxy not enabled — {error}",
    ru: "pi-google-ai-plus: прокси не включён — {error}",
  },
  transportReinstalled: {
    en: "pi-google-ai-plus: transport was not installed after reload — proxy ring re-attached (Google would otherwise answer 400 «User location is not supported»)",
    ru: "pi-google-ai-plus: после перезагрузки транспорт не стоял — кольцо прокси переустановлено (иначе Google отвечает 400 «User location is not supported»)",
  },

  keysCheckNoModel: {
    en: "pi-google-ai-plus: key check needs a selected google model — the pool is probed against it",
    ru: "pi-google-ai-plus: проверке ключей нужна выбранная google-модель — пул проверяется по ней",
  },
  keysCheckStart: {
    en: "pi-google-ai-plus: probing {count} keys against {modelId} (one request each, no rotation/retries)…",
    ru: "pi-google-ai-plus: проверяю {count} ключей на {modelId} (по одному запросу, без ротации и повторов)…",
  },
  keysCheckSummary: {
    en: "pi-google-ai-plus: key check on {modelId} in {seconds} s — alive: {ok}, quota spent: {quota}, no free quota for this model: {noaccess}, geo-blocked exit: {geo}, server busy: {busy}, dead: {dead}, unclear: {unknown}{deadList}{unknownHint}",
    ru: "pi-google-ai-plus: проверка ключей на {modelId} за {seconds} с — живые: {ok}, квота выбрана: {quota}, нет free-квоты у модели: {noaccess}, выход гео-блокирован: {geo}, сервер занят: {busy}, мёртвые: {dead}, не определены: {unknown}{deadList}{unknownHint}",
  },
  keysCheckDeadList: {
    en: "; dead (removed from rotation for this session): {ids}",
    ru: "; мёртвые (исключены из ротации до конца сессии): {ids}",
  },
  keysCheckUnknownHint: {
    en: "; unclear sample: {sample}",
    ru: "; пример неопределённых: {sample}",
  },
  keysCheckFailed: {
    en: "pi-google-ai-plus: key check failed — {error}",
    ru: "pi-google-ai-plus: проверка ключей не удалась — {error}",
  },
  keysAuthStart: {
    en: "pi-google-ai-plus: auth-checking {count} keys with zero generation (probe model {modelId}, a dead verdict is re-probed once)…",
    ru: "pi-google-ai-plus: проверяю {count} ключей без генерации (модель пробы {modelId}, вердикт «мёртв» подтверждается повтором)…",
  },
  keysAuthNoModel: {
    en: "pi-google-ai-plus: the live Google catalog gave no chat model to probe with — refusing to guess (a wrong probe model makes every key look alive)",
    ru: "pi-google-ai-plus: в живом каталоге Google не нашлось чат-модели для пробы — наугад не проверяю (неверная модель пробы делает все ключи «живыми»)",
  },
  keysAuthSummary: {
    en: "pi-google-ai-plus: keys auth-check in {seconds} s — alive: {alive}, dead: {dead}, unclear: {unknown}{deadList}",
    ru: "pi-google-ai-plus: auth-check ключей за {seconds} с — живые: {alive}, мёртвые: {dead}, не определены: {unknown}{deadList}",
  },
  keysCleanupNoFile: {
    en: "pi-google-ai-plus: keys cleanup needs the keys FILE source; current source: {source}",
    ru: "pi-google-ai-plus: чистке ключей нужен файл-источник; текущий источник: {source}",
  },
  keysCleanupRefusedTooMany: {
    en: "pi-google-ai-plus: refusing cleanup — {dead} of {probed} keys look dead; the oracle is more likely broken than the pool, file untouched",
    ru: "pi-google-ai-plus: отказ чистки — мёртвыми выглядят {dead} из {probed}; вероятнее сломался оракул, чем пул, файл не тронут",
  },
  keysCleanupRefusedEmpty: {
    en: "pi-google-ai-plus: refusing cleanup — it would empty the key pool entirely",
    ru: "pi-google-ai-plus: отказ чистки — она опустошила бы пул ключей целиком",
  },
  keysCleanupNoneDead: {
    en: "pi-google-ai-plus: no dead keys — nothing to remove",
    ru: "pi-google-ai-plus: мёртвых ключей нет — удалять нечего",
  },
  keysCleanupApplied: {
    en: "pi-google-ai-plus: removed {removed} dead keys, {kept} kept; backup: {backup}",
    ru: "pi-google-ai-plus: удалено {removed} мёртвых ключей, осталось {kept}; резерв: {backup}",
  },
  rotationSwitchMore: {
    en: " (and {count} more switches in the last 5 s)",
    ru: " (и ещё {count} переключений за 5 с)",
  },

  cmdRootDesc: {
    en: "pi-google-ai-plus: subcommand — apply|rollback|status|keys|proxy|discover (autocomplete lists them and their args)",
    ru: "pi-google-ai-plus: подкоманда — apply|rollback|status|keys|proxy|discover (автодополнение перечислит их и аргументы)",
  },
  cmdUsage: {
    en: "pi-google-ai-plus subcommands: {list}",
    ru: "подкоманды pi-google-ai-plus: {list}",
  },
  cmdUnknown: {
    en: "pi-google-ai-plus: unknown subcommand “{command}”. Available: {list}",
    ru: "pi-google-ai-plus: неизвестная подкоманда «{command}». Доступны: {list}",
  },
  cmdKeysUnknown: {
    en: "pi-google-ai-plus keys: unknown argument “{command}”. Available: {list} (empty shows pool status)",
    ru: "pi-google-ai-plus keys: неизвестный аргумент «{command}». Доступны: {list} (пустое показывает статус пула)",
  },

  // ── Метрики сессии (тикет 20) ─────────────────────────────────────────
  metricsSummary: {
    en: "session: {total} responses ({statuses}){groups}",
    ru: "сессия: ответов {total} ({statuses}){groups}",
  },
  metricsNoResponses: {
    en: "session: no Google responses observed yet",
    ru: "сессия: ответов Google пока не наблюдалось",
  },
  metricsGroupRetries: {
    en: "retries: {n}",
    ru: "повторов: {n}",
  },
  metricsGroupGeoBlocks: {
    en: "geo-blocked exits: {n}",
    ru: "выходов заблокировано по гео: {n}",
  },
  metricsGroupInBandRetries: {
    en: "overload retries: {n}",
    ru: "повторов из-за перегрузки: {n}",
  },
  metricsGroupKeySwitches: {
    en: "key switches: {n}",
    ru: "переключений ключа: {n}",
  },
  metricsGroupDeadKeys: {
    en: "dead keys: {n}",
    ru: "мёртвых ключей: {n}",
  },
  metricsGroupCooldownWaits: {
    en: "cooldown waits: {n}",
    ru: "ожиданий кулдауна: {n}",
  },
  metricsGroupProxySwitches: {
    en: "proxy pin switches: {n}",
    ru: "смен pin прокси: {n}",
  },
  metricsGroupRouteTimeouts: {
    en: "request timeouts on exit routes: {n}",
    ru: "таймаутов запроса на маршрутах: {n}",
  },
  metricsGroupTruncatedStreams: {
    en: "truncated streams: {n}",
    ru: "оборванных потоков: {n}",
  },
  metricsGroupDegenerateResponses: {
    en: "degenerate responses: {n}",
    ru: "дегенеративных ответов: {n}",
  },
  proxyUndiciNotFound: {
    en: "could not locate pi's undici (bases: {bases})",
    ru: "не удалось найти undici пи (базы: {bases})",
  },
  basesNone: {
    en: "none",
    ru: "нет",
  },
  proxyParseError: {
    en: "could not parse GOOGLE_PROXY: {value}",
    ru: "не удалось разобрать GOOGLE_PROXY: {value}",
  },
  proxyUnreachable: {
    en: "Google proxy {url} unreachable ({detail}) — check GOOGLE_PROXY",
    ru: "прокси Google {url} недоступен ({detail}) — проверьте переменную GOOGLE_PROXY",
  },
  // Адрес прокси в сообщении об ошибке теперь может быть пулом — формулируем
  // нейтрально (display identity), GOOGLE_PROXY упоминаем только для легаси.
  proxyEndpointUnreachable: {
    en: "Google proxy {url} unreachable ({detail})",
    ru: "прокси Google {url} недоступен ({detail})",
  },

  // ── Таймауты живого пути (исследование 10, §3) ──────────────────────
  proxyRouteTimeout: {
    en: "exit {host} did not answer within the request timeout — model {model} bypasses this route for {seconds}s (the next request will use another exit)",
    ru: "выход {host} не уложился в таймаут запроса — модель {model} обходит этот маршрут {seconds} с (следующий запрос пойдёт через другой выход)",
  },
  proxyTimeoutEnvInvalid: {
    en: "{name}={value} is not a valid timeout in milliseconds — using {ms} ms instead",
    ru: "{name}={value} — не таймаут в миллисекундах, использую {ms} мс",
  },

  // ── Пул прокси: разбор эндпоинтов (spec proxy-pool) ──────────────────
  proxyEndpointEmpty: {
    en: "empty proxy endpoint",
    ru: "пустой прокси-эндпоинт",
  },
  proxyEndpointParseError: {
    en: "could not parse proxy URL: {value}",
    ru: "не удалось разобрать URL прокси: {value}",
  },
  proxyEndpointSchemeError: {
    en: "proxy scheme “{scheme}” is not supported (http/https CONNECT and socks5 are): {value}",
    ru: "схема прокси «{scheme}» не поддерживается (доступны http/https CONNECT и socks5): {value}",
  },
  proxyLegacySchemeError: {
    en: "could not parse GOOGLE_PROXY: scheme “{scheme}” is not supported (http/https CONNECT and socks5 are): {value}",
    ru: "не удалось разобрать GOOGLE_PROXY: схема «{scheme}» не поддерживается (доступны http/https CONNECT и socks5): {value}",
  },
  proxySocksUnsupported: {
    en: "SOCKS5 exit {display} needs undici ≥ 8 with Socks5ProxyAgent — pi's undici is older; the exit is quarantined",
    ru: "SOCKS5-выходу {display} нужен undici ≥ 8 с Socks5ProxyAgent — у пи старее; выход в карантине",
  },
  proxiesFileNotJson: {
    en: "proxies file is not JSON: {error}",
    ru: "файл прокси — не JSON: {error}",
  },
  proxiesFileShape: {
    en: 'proxies file: expected object {"proxies": [...]}',
    ru: 'файл прокси: ожидается объект {"proxies": [...]}',
  },
  proxiesFileNoArray: {
    en: 'proxies file: missing "proxies" array',
    ru: 'файл прокси: нет массива "proxies"',
  },
  proxiesFileNotStrings: {
    en: 'proxies file: "proxies" must contain only strings',
    ru: 'файл прокси: в "proxies" только строки',
  },
  proxiesFileEmptyString: {
    en: 'proxies file: empty string in "proxies"',
    ru: 'файл прокси: пустая строка в "proxies"',
  },
  proxiesFileVanished: {
    en: "proxies file {path} vanished — keeping the previous pool ({count} endpoints)",
    ru: "файл прокси {path} пропал — использую прежний пул ({count} эндп.)",
  },
  proxiesFilePerms: {
    en: "proxies file {path} has mode {mode} — 600 recommended (credentials in URLs are still readable, but better restrict)",
    ru: "файл прокси {path} имеет права {mode} — рекомендуется 600 (креденшелы в URL читаются, но лучше ограничить)",
  },
  proxiesFileUnreadable: {
    en: "proxies file {path} is not readable ({error})",
    ru: "файл прокси {path} не читается ({error})",
  },
  proxiesFileParse: {
    en: "proxies file {path}: {error}",
    ru: "файл прокси {path}: {error}",
  },
  proxiesUnresolved: {
    en: "proxy from {source} did not resolve (no variable in {value}) — skipped",
    ru: "прокси из {source} не разрешился (нет переменной в {value}) — пропущен",
  },
  proxyPoolEmptyNoDirect: {
    en: "Google proxy pool is empty — refusing to go direct (set GOOGLE_PROXY_FALLBACK_DIRECT=1 to allow)",
    ru: "пул прокси Google пуст — отказываюсь идти напрямую (задайте GOOGLE_PROXY_FALLBACK_DIRECT=1, чтобы разрешить)",
  },
  proxyPoolEmptyDirect: {
    en: "Google proxy pool is empty — requests go direct (GOOGLE_PROXY_FALLBACK_DIRECT is on)",
    ru: "пул прокси Google пуст — запросы идут напрямую (GOOGLE_PROXY_FALLBACK_DIRECT включён)",
  },

  // ── Пул прокси: панель настроек `/google-ai-plus proxy` ──────────────────
  // {file} — абсолютный путь, построенный `agentFile()` от каталога конфига пи
  // (`getAgentDir()`), поэтому учитывает `$PI_CODING_AGENT_DIR`; не зашит как
  // `~/.pi/agent/…`, чтобы сообщение не звало пользователя в каталог, который
  // запущенный пи не читает.
  proxyPoolNotSet: {
    en: 'pi-google-ai-plus: no proxy pool — set GOOGLE_PROXIES (comma-separated), or GOOGLE_PROXIES_FILE, or create {file} ({"proxies": ["http://…"]}); legacy single GOOGLE_PROXY still works',
    ru: 'pi-google-ai-plus: пул прокси не задан — задайте GOOGLE_PROXIES (через запятую), или GOOGLE_PROXIES_FILE, или создайте {file} ({"proxies": ["http://…"]}); легаси-одиночка GOOGLE_PROXY по-прежнему работает',
  },
  proxyPanelSummary: {
    en: "pi-google-ai-plus: proxy ring {state}; pool {source} ({count}); pin {pin}{pinLatency}; {rows}{edit}{metrics}{parseErrors}",
    ru: "pi-google-ai-plus: кольцо прокси {state}; пул {source} ({count}); pin {pin}{pinLatency}; {rows}{edit}{metrics}{parseErrors}",
  },
  proxyPanelEmptyRows: {
    en: "no endpoints",
    ru: "эндпоинтов нет",
  },
  proxyRowReady: {
    en: "ready",
    ru: "готов",
  },
  proxyRowCooldown: {
    en: "cooldown {seconds}s left",
    ru: "кулдаун ещё {seconds} с",
  },
  proxyRowPinnedMark: {
    en: " (pinned)",
    ru: " (закреплён)",
  },
  proxyRowLatency: {
    en: ", {ms} ms",
    ru: ", {ms} мс",
  },
  proxyPanelEdit: {
    en: ". Edit the pool in {source} — the extension rewrites it only in proxy cleanup-dead",
    ru: ". Пул правится в {source} — расширение переписывает его только в proxy cleanup-dead",
  },
  proxyPanelMetrics: {
    en: "; pin switches: {n}",
    ru: "; смен pin: {n}",
  },
  proxyPanelParseErrors: {
    en: "; parse errors: {errors}",
    ru: "; ошибки разбора: {errors}",
  },
  proxyNonePinned: {
    en: "—",
    ru: "—",
  },
  proxyPoolIntro: {
    en: "pi-google-ai-plus: Google proxy ring {state} — pool {source}: {count}, pin {pin}. Settings: /google-ai-plus proxy",
    ru: "pi-google-ai-plus: кольцо прокси Google {state} — пул {source}: {count}, pin {pin}. Настройки: /google-ai-plus proxy",
  },
  proxyRingStateOn: {
    en: "on",
    ru: "вкл",
  },
  proxyRingStateOff: {
    en: "off — pin locked (enable: /google-ai-plus proxy on)",
    ru: "выкл — pin закреплён (включить: /google-ai-plus proxy on)",
  },
  proxyPoolIntroParseErrors: {
    en: "pi-google-ai-plus: proxy pool {source}: {errors}",
    ru: "pi-google-ai-plus: пул прокси {source}: {errors}",
  },

  // ── Пул прокси: check / pin / on / off ───────────────────────────────
  cmdProxyUnknown: {
    en: "pi-google-ai-plus proxy: unknown argument “{command}”. Available: {list} (empty shows the settings panel)",
    ru: "pi-google-ai-plus proxy: неизвестный аргумент «{command}». Доступны: {list} (пустое показывает панель настроек)",
  },
  proxyPreflightRotated: {
    en: "quarantined, the ring picks another exit",
    ru: "в карантине, кольцо возьмёт другой выход",
  },
  proxyCheckGeoUnchecked: {
    en: "; geo-block was not checked (no key available) — reachability only",
    ru: "; гео-блок не проверялся (нет ключа) — только достижимость",
  },
  proxyCheckNoModel: {
    en: "pi-google-ai-plus: proxy check needs a selected google model — probes go to Google through each exit",
    ru: "pi-google-ai-plus: проверке прокси нужна выбранная google-модель — пробы идут в Google через каждый выход",
  },
  proxyCheckStart: {
    en: "pi-google-ai-plus: probing {count} proxy endpoints (GET /v1beta/models through each, concurrency 2, 10s timeout, Esc cancels the rest)…",
    ru: "pi-google-ai-plus: проверяю {count} прокси-эндпоинтов (GET /v1beta/models через каждый, параллельность 2, таймаут 10 с, Esc отменяет остаток)…",
  },
  proxyCheckSummary: {
    en: "pi-google-ai-plus: proxy check in {seconds} s — ok: {ok}, geo-blocked: {geo}, unreachable: {unreachable}, unknown: {unknown}{okRows}{badRows}{pinNote}{abortedNote}{geoNote}",
    ru: "pi-google-ai-plus: проверка прокси за {seconds} с — ok: {ok}, гео-блок: {geo}, недоступны: {unreachable}, не определены: {unknown}{okRows}{badRows}{pinNote}{abortedNote}{geoNote}",
  },
  proxyCheckBadRow: {
    en: "; {display} — {reason}",
    ru: "; {display} — {reason}",
  },
  proxyCheckReasonGeo: {
    en: "geo-blocked for this API (location is not supported)",
    ru: "гео-блок для этого API (location is not supported)",
  },
  proxyCheckReasonTunnelRejected: {
    en: "proxy refused the tunnel (407 auth wall — the exit cannot reach Google)",
    ru: "прокси отказал в туннеле (407 — стена авторизации, до Google не доходит)",
  },
  proxyCheckReasonConnectFailed: {
    en: "connect failed ({detail}) — the exit is unreachable",
    ru: "соединение не установлено ({detail}) — выход недостижим",
  },
  proxyCheckReasonTimeout: {
    en: "no response within the probe timeout — the exit may be slow, not necessarily dead",
    ru: "нет ответа за таймаут пробы — выход может быть медленным, не обязательно мёртвым",
  },
  proxyCheckReasonUnknown: {
    en: "unclassified failure ({detail})",
    ru: "неклассифицированный сбой ({detail})",
  },
  proxyCheckOkRow: {
    en: "; {display} — {ms} ms",
    ru: "; {display} — {ms} мс",
  },
  proxyCheckPinNote: {
    en: "; pin → {display}",
    ru: "; pin → {display}",
  },
  proxyCheckNoOk: {
    en: "; no reachable endpoint — pin unchanged ({pin})",
    ru: "; ни одного достижимого выхода — pin не изменился ({pin})",
  },
  proxyCheckAborted: {
    en: "; aborted (Esc) — {skipped} probes skipped",
    ru: "; прервано (Esc) — пропущено проб: {skipped}",
  },
  proxyCheckFailed: {
    en: "pi-google-ai-plus: proxy check failed — {error}",
    ru: "pi-google-ai-plus: проверка прокси не удалась — {error}",
  },
  proxyPinnedSet: {
    en: "pi-google-ai-plus: pin set to {display} (session-only; the pool file is not written)",
    ru: "pi-google-ai-plus: pin установлен на {display} (только сессия; файл пула не пишется)",
  },
  proxyPinUsage: {
    en: "pi-google-ai-plus: proxy pin <host:port> — lock an exit for this session. Pool ids: {ids}",
    ru: "pi-google-ai-plus: proxy pin <host:port> — запереть выход на эту сессию. Id пула: {ids}",
  },
  proxyPinUnknown: {
    en: "pi-google-ai-plus: unknown proxy id “{command}”. Pool ids: {ids}",
    ru: "pi-google-ai-plus: неизвестный id прокси «{command}». Id пула: {ids}",
  },
  proxyRotationToggled: {
    en: "pi-google-ai-plus: proxy ring {state} (env: GOOGLE_PROXY_ROTATION)",
    ru: "pi-google-ai-plus: кольцо прокси {state} (среда: GOOGLE_PROXY_ROTATION)",
  },
  proxyRotationToggledOn: {
    en: "enabled",
    ru: "включено",
  },
  proxyRotationToggledOff: {
    en: "disabled — current pin locked",
    ru: "выключено — текущий pin закреплён",
  },
  statusProxyPool: {
    en: "proxy ring: {rotation}, pool {source} ({count}), pin {pin}",
    ru: "кольцо прокси: {rotation}, пул {source} ({count}), pin {pin}",
  },
  statusProxyPoolInstalled: {
    en: "proxy ring: {rotation}, pool {source} ({count}), pin {pin} (installed)",
    ru: "кольцо прокси: {rotation}, пул {source} ({count}), pin {pin} (установлен)",
  },

  // ── Чистка мёртвых эндпоинтов: `proxy cleanup-dead` ───────────────────
  cmdProxyCleanupDeadDesc: {
    en: "remove proxy endpoints the reachability probe proved dead (unreachable twice in a row; timestamped backup is kept)",
    ru: "удалить прокси-эндпоинты, доказанно мёртвые пробой достижимости (недоступны дважды подряд; резерв с датой сохраняется)",
  },
  proxyCleanupNoFile: {
    en: "pi-google-ai-plus: proxy cleanup needs a FILE pool source; current source: {source}",
    ru: "pi-google-ai-plus: чистке прокси нужен файл-источник пула; текущий источник: {source}",
  },
  proxyCleanupStart: {
    en: "pi-google-ai-plus: probing {count} proxy endpoints (GET /v1beta/models through each; a dead verdict must repeat twice)…",
    ru: "pi-google-ai-plus: проверяю {count} прокси-эндпоинтов (GET /v1beta/models через каждый; вердикт «мёртв» подтверждается повтором)…",
  },
  proxyCleanupNoneDead: {
    en: "pi-google-ai-plus: no provably dead endpoints — nothing to remove",
    ru: "pi-google-ai-plus: доказанно мёртвых эндпоинтов нет — удалять нечего",
  },
  proxyCleanupRefusedEmpty: {
    en: "pi-google-ai-plus: refusing cleanup — it would empty the proxy pool entirely; edit {file} by hand",
    ru: "pi-google-ai-plus: отказ чистки — она опустошила бы пул прокси целиком; правьте {file} вручную",
  },
  proxyCleanupApplied: {
    en: "pi-google-ai-plus: removed {removed} dead endpoints ({displays}), {kept} kept; backup: {backup}",
    ru: "pi-google-ai-plus: удалено {removed} мёртвых эндпоинтов ({displays}), осталось {kept}; резерв: {backup}",
  },

  // ── Диагностика 429/5xx (тикет 11) ───────────────────────────────────
  diagRetryIn: {
    en: ", retry in {seconds}s",
    ru: ", повтор через {seconds} с",
  },
  diagRequestId: {
    en: ", request {id}",
    ru: ", запрос {id}",
  },
  diagRateLimit: {
    en: "Google 429: rate limit{retry}{request}",
    ru: "Google 429: ограничение частоты{retry}{request}",
  },
  diagServerError: {
    en: "Google {status}: server error{retry}{request}",
    ru: "Google {status}: ошибка сервера{retry}{request}",
  },

  // ── Прозрачный транспортный повтор (тикет 14) ────────────────────────
  retryScheduled: {
    en: "Google {status}: retrying transparently (attempt {attempt} of {total}, in {seconds}s)",
    ru: "Google {status}: повторяю прозрачно (попытка {attempt} из {total}, через {seconds} с)",
  },
  retryScheduledInBand: {
    en: "Google overloaded (“{reason}”): retrying transparently (attempt {attempt} of {total}, in {seconds}s)",
    ru: "Google перегружен («{reason}»): повторяю прозрачно (попытка {attempt} из {total}, через {seconds} с)",
  },
  retryInBandExhausted: {
    en: "Google overloaded (“{reason}”): {attempts} attempts did not help — returning the error to pi",
    ru: "Google перегружен («{reason}»): {attempts} попыток не помогли — отдаю ошибку пи",
  },
  // Ошибка внутри уже начатого ответа: повторить нельзя без дубля вывода.
  inbandOverloadMidStream: {
    en: "Google sent “high demand” ({bytes} bytes) inside an already started response — cannot retry without duplicating output; the error goes to pi",
    ru: "Google прислал «high demand» ({bytes} байт) внутри уже начатого ответа — повторить без дубля вывода нельзя, ошибка уходит в пи",
  },
  // Failover по выходам кольца: connect-ошибка одного выхода — не ответ.
  connectFailoverRetry: {
    en: "Proxy exit unreachable ({detail}): retrying through another exit (attempt {attempt} of {total})",
    ru: "Выход прокси недоступен ({detail}): повторяю через другой выход (попытка {attempt} из {total})",
  },
  connectFailoverExhausted: {
    en: "All proxy exits failed ({detail}) after {attempts} attempts — returning the error to pi. Pool status: /google-ai-plus proxy",
    ru: "Все выходы прокси недоступны ({detail}) после {attempts} попыток — отдаю ошибку пи. Статус пула: /google-ai-plus proxy",
  },
  // Обрыв потока без finish_reason: pi сам ретраит «ended without …», поэтому
  // уведомление приходит только когда повторы исчерпаны.
  streamTruncated: {
    en: "Google ended the stream without finish_reason (model {modelId}) — pi's retries did not help, the response is truncated. Typical causes: gateway timeout on a long thinking output, flaky proxy exit. Try a lower thinking level, another exit (/google-ai-plus proxy), or simply repeat the request.",
    ru: "Google оборвал поток без finish_reason (модель {modelId}) — повторы пи не помогли, ответ усечён. Типичные причины: таймаут шлюза на длинном выводе мышления, нестабильный выход прокси. Попробуйте снизить уровень мышления, сменить выход (/google-ai-plus proxy) или просто повторить запрос.",
  },
  // Дегенеративный вывод при HTTP 200 (исследование 06, §3–4): поток не оборван,
  // finish_reason есть, но содержимое — брак. Отказ интермиттирующий: повтор
  // обычно помогает, а max_tokens ни при чём — поэтому подсказка «повторите».
  degenerateWhereText: {
    en: "the response",
    ru: "ответе",
  },
  degenerateWhereThinking: {
    en: "the reasoning channel",
    ru: "канале рассуждения",
  },
  degenerateCollapse: {
    en: "Model {modelId} returned degenerate output — a repetition collapse in {where} — with a successful HTTP 200 and finish_reason. The response is unusable; this failure is intermittent, so simply repeat the request. Raising max_tokens will not help.",
    ru: "Модель {modelId} вернула дегенеративный вывод — коллапс повторений в «{where}» — при успешном HTTP 200 и finish_reason. Ответ непригоден; отказ интермиттирующий, поэтому просто повторите запрос. Увеличение max_tokens не поможет.",
  },
  degenerateTokenLeak: {
    en: "Model {modelId} leaked a special token ({token}) into its output — the chat template is broken on the server side. The response is unusable; repeat the request or pick another model.",
    ru: "Модель {modelId} пропустила в вывод special-токен ({token}) — chat-template сломан на стороне сервера. Ответ непригоден; повторите запрос или выберите другую модель.",
  },
  degenerateEmptyStop: {
    en: "Model {modelId} finished with an empty response (finish_reason: stop) — the reasoning channel degenerated, the token budget was NOT exhausted. Repeat the request; raising max_tokens is the wrong fix here.",
    ru: "Модель {modelId} закончила пустым ответом (finish_reason: stop) — дегенерация канала рассуждения, бюджет токенов НЕ исчерпан. Повторите запрос; поднимать max_tokens здесь неверно.",
  },
  degenerateEmptyLength: {
    en: "Model {modelId} produced no visible text: the token budget was consumed by reasoning (finish_reason: length). Raise max_tokens or lower the thinking level.",
    ru: "Модель {modelId} не дала видимого текста: бюджет токенов съеден рассуждением (finish_reason: length). Поднимите max_tokens или снизьте уровень мышления.",
  },
  retryScheduledOverloaded: {
    en: "Google 503 (Service temporarily overloaded): retrying transparently (attempt {attempt} of {total}, in {seconds}s)",
    ru: "Google 503 (Сервис временно перегружен): повторяю прозрачно (попытка {attempt} из {total}, через {seconds} с)",
  },
  retryOverloadedExhausted: {
    en: "Google 503 (Service temporarily overloaded): {attempts} attempts did not help — returning the error to pi",
    ru: "Google 503 (Сервис временно перегружен): {attempts} попыток не помогли — отдаю ошибку пи",
  },
  statusRetryOn: {
    en: "transparent retry (429/5xx + in-band overload): on (up to {count} retries each)",
    ru: "прозрачный повтор (429/5xx + in-band перегрузка): вкл (до {count} повторов каждого)",
  },
  statusRetryOff: {
    en: "transparent retry (429/5xx + in-band overload): off (GOOGLE_TRANSPORT_RETRY)",
    ru: "прозрачный повтор (429/5xx + in-band перегрузка): выкл (GOOGLE_TRANSPORT_RETRY)",
  },
  statusJournalTail: {
    en: "transport journal: {tail}",
    ru: "журнал транспорта: {tail}",
  },

  // ── Ротация ключей (тикет 15) ────────────────────────────────────────
  rotationIntro: {
    en: "pi-google-ai-plus: Google key rotation {state} — pool {source}: {count} keys + pi key first. Status: /google-ai-plus keys",
    ru: "pi-google-ai-plus: ротация ключей Google {state} — пул {source}: {count} кл. + ключ пи первым. Статус: /google-ai-plus keys",
  },
  rotationStateOn: {
    en: "on",
    ru: "вкл",
  },
  rotationStateOff: {
    en: "off (enable: /google-ai-plus keys on)",
    ru: "выкл (включить: /google-ai-plus keys on)",
  },
  rotationSwitch: {
    en: "Google {status}: key {from} exhausted — switching to key {to} (pool rotation)",
    ru: "Google {status}: ключ {from} исчерпан — переключаюсь на ключ {to} (ротация пула)",
  },
  rotationDeadKey: {
    en: "Google {status}: key {key} is dead — excluded from rotation until the end of the session",
    ru: "Google {status}: ключ {key} мёртв — исключён из ротации до конца сессии",
  },
  rotationBillingKey: {
    en: "Google {status}: key {key} ran out of credits — parked for {hours} h (top up the project or wait)",
    ru: "Google {status}: у ключа {key} кончились кредиты — в карантине {hours} ч (пополни проект или подожди)",
  },
  rotationExhausted: {
    en: "Google {status}: key rotation stopped after {attempts} attempts — returning the error to pi. Pool status: /google-ai-plus keys",
    ru: "Google {status}: ротация ключей остановлена после {attempts} попыток — отдаю ошибку пи. Статус пула: /google-ai-plus keys",
  },
  rotationCooldownWait: {
    en: "Google 429: all pool keys are in cooldown — waiting {seconds}s (interrupt with Esc)",
    ru: "Google 429: все ключи пула в кулдауне — жду {seconds} с (прерывается по Esc)",
  },
  rotationOverloadRetry: {
    en: "Google {status} (model is overloaded): retrying the same key in {seconds}s (attempt {attempt} of {total}, interrupt with Esc)",
    ru: "Google {status} (модель перегружена): повторяю тот же ключ через {seconds} с (попытка {attempt} из {total}, прерывается по Esc)",
  },
  rotationToggled: {
    en: "pi-google-ai-plus: key rotation {state} (env: GOOGLE_KEY_ROTATION)",
    ru: "pi-google-ai-plus: ротация ключей {state} (среда: GOOGLE_KEY_ROTATION)",
  },
  rotationToggledOn: {
    en: "enabled",
    ru: "включена",
  },
  rotationToggledOff: {
    en: "disabled",
    ru: "выключена",
  },
  statusRotationOn: {
    en: "key rotation: on (pool {source}, {count} + pi key)",
    ru: "ротация ключей: вкл (пул {source}, {count} + ключ пи)",
  },
  statusRotationOff: {
    en: "key rotation: off (pool {source}, {count} + pi key)",
    ru: "ротация ключей: выкл (пул {source}, {count} + ключ пи)",
  },
  statusRotationNoPool: {
    en: "key rotation: no pool configured",
    ru: "ротация ключей: пул не задан",
  },

  // ── Пул ключей: файл и предупреждения (тикет 15) ─────────────────────
  keysFileNotJson: {
    en: "keys file is not JSON: {error}",
    ru: "файл ключей — не JSON: {error}",
  },
  keysFileShape: {
    en: 'keys file: expected object {"keys": [...]}',
    ru: 'файл ключей: ожидается объект {"keys": [...]}',
  },
  keysFileNoArray: {
    en: 'keys file: missing "keys" array',
    ru: 'файл ключей: нет массива "keys"',
  },
  keysFileNotStrings: {
    en: 'keys file: "keys" must contain only strings',
    ru: 'файл ключей: в "keys" только строки',
  },
  keysFileEmptyString: {
    en: 'keys file: empty string in "keys"',
    ru: 'файл ключей: пустая строка в "keys"',
  },
  keysFileVanished: {
    en: "keys file {path} vanished — keeping the previous pool ({count} keys)",
    ru: "файл ключей {path} пропал — использую прежний пул ({count} кл.)",
  },
  keysFilePerms: {
    en: "keys file {path} has mode {mode} — 600 recommended (keys are still readable, but better restrict)",
    ru: "файл ключей {path} имеет права {mode} — рекомендуется 600 (ключи читаются, но лучше ограничить)",
  },
  keysFileUnreadable: {
    en: "keys file {path} is not readable ({error})",
    ru: "файл ключей {path} не читается ({error})",
  },
  keysFileParse: {
    en: "keys file {path}: {error}",
    ru: "файл ключей {path}: {error}",
  },
  keysUnresolved: {
    en: "key from {source} did not resolve (no variable in {key}) — skipped",
    ru: "ключ из {source} не разрешился (нет переменной в {key}) — пропущен",
  },
  // {file} — абсолютный путь из `agentFile()` (см. комментарий у proxyPoolNotSet).
  keysPoolNotSet: {
    en: 'pi-google-ai-plus: no key pool — create {file} ({"keys": ["AIza…", "AQ.…", …]}) or set GOOGLE_KEYS[_FILE]; rotation is inactive',
    ru: 'pi-google-ai-plus: пул ключей не задан — создайте {file} ({"keys": ["AIza…", "AQ.…", …]}) или задайте GOOGLE_KEYS[_FILE]; ротация не активна',
  },
  keysPiKeyMark: {
    en: " (pi key)",
    ru: " (ключ пи)",
  },
  keysStateDead: {
    en: "dead (401/403)",
    ru: "мёртв (401/403)",
  },
  keysStateCooldown: {
    en: "cooldown {seconds}s left",
    ru: "кулдаун ещё {seconds} с",
  },
  keysStateActive: {
    en: "active",
    ru: "активен",
  },
  keysStateReady: {
    en: "ready",
    ru: "готов",
  },
  keysStatusSummary: {
    en: "pi-google-ai-plus: rotation {state}; pool {source} ({count} + pi key); {rows}. Each pi process rotates independently{hint}",
    ru: "pi-google-ai-plus: ротация {state}; пул {source} ({count} + ключ пи); {rows}. Каждый процесс пи ротирует независимо{hint}",
  },
  keysInstalledWithoutRotation: {
    en: "; wrapper installed without rotation — /reload or restart will pick up the pool",
    ru: "; обёртка установлена без ротации — /reload или перезапуск подхватит пул",
  },

  // ── Ответы провайдера (наблюдатель и хук) ────────────────────────────
  respRateLimit: {
    en: "Google 429 (rate limit) on {modelId}{retryAfter}{ref}",
    ru: "Google 429 (рейт-лимит) на {modelId}{retryAfter}{ref}",
  },
  respRateLimitRetryAfter: {
    en: " · retry after {value}",
    ru: " · повтор через {value}",
  },
  respRateLimitNoHeader: {
    en: " · no retry-after header",
    ru: " · нет заголовка retry-after",
  },
  respError: {
    en: "Google {status} on {modelId} · retry or pick another model{ref}",
    ru: "Google {status} на {modelId} · повторите или выберите другую модель{ref}",
  },
  respErrorPlain: {
    en: "Google {status} on {modelId}{ref}",
    ru: "Google {status} на {modelId}{ref}",
  },
  respRef: {
    en: " · request {id}",
    ru: " · запрос {id}",
  },

  // ── Применение/откат оверрайдов (тикеты 05/06) ───────────────────────
  applyAutoApplied: {
    en: "pi-google-ai-plus: auto-applied {overrides} modelOverrides + {models} models (ledger: google-ai-plus-models.json)",
    ru: "pi-google-ai-plus: автоприменены {overrides} modelOverrides + {models} models (леджер: google-ai-plus-models.json)",
  },
  applyConflictSkipped: {
    en: 'pi-google-ai-plus: skipped {providerId}/{modelId} ({kind}) — {reason}; run "/google-ai-plus apply force" to overwrite',
    ru: 'pi-google-ai-plus: пропущено {providerId}/{modelId} ({kind}) — {reason}; выполните "/google-ai-plus apply force" для перезаписи',
  },
  applyAutoFailed: {
    en: "pi-google-ai-plus: auto-apply failed — {error}",
    ru: "pi-google-ai-plus: автоприменение не удалось — {error}",
  },
  applyConflictHead: {
    en: "pi-google-ai-plus conflict: {providerId}/{modelId} ({kind}) — {reason}",
    ru: "конфликт pi-google-ai-plus: {providerId}/{modelId} ({kind}) — {reason}",
  },
  applyConflictOverwritten: {
    en: "; overwritten",
    ru: "; перезаписано",
  },
  applyConflictPending: {
    en: '; skipped, rerun with "force" to overwrite',
    ru: '; пропущено, повторите с "force" для перезаписи',
  },
  applyApplied: {
    en: "pi-google-ai-plus: applied {overrides} modelOverrides + {models} models to {path} (ledger: {ledger}). Reopen /model to reload.",
    ru: "pi-google-ai-plus: применено {overrides} modelOverrides + {models} models в {path} (леджер: {ledger}). Переоткройте /model для перезагрузки.",
  },
  applyNothingConflicts: {
    en: 'pi-google-ai-plus: nothing applied — all pending entries conflict (use "force" to overwrite).',
    ru: 'pi-google-ai-plus: ничего не применено — все записи конфликтуют (используйте "force" для перезаписи).',
  },
  applyUpToDate: {
    en: "pi-google-ai-plus: models.json already up to date.",
    ru: "pi-google-ai-plus: models.json уже актуален.",
  },
  applyFailed: {
    en: "pi-google-ai-plus: apply failed — {error}",
    ru: "pi-google-ai-plus: применение не удалось — {error}",
  },
  rollbackNothing: {
    en: "pi-google-ai-plus: nothing to roll back (no ledger file).",
    ru: "pi-google-ai-plus: откатывать нечего (нет файла леджера).",
  },
  rollbackKept: {
    en: "pi-google-ai-plus: kept {providerId}/{modelId} ({kind}) — edited since last apply; remove it manually if needed",
    ru: "pi-google-ai-plus: сохранено {providerId}/{modelId} ({kind}) — правилось после последнего применения; удалите вручную, если нужно",
  },
  rollbackRemoved: {
    en: "pi-google-ai-plus: removed {count} entries from models.json; auto-apply disabled until next apply. Reopen /model to reload.",
    ru: "pi-google-ai-plus: удалено записей из models.json: {count}; автоприменение выключено до следующего применения. Переоткройте /model для перезагрузки.",
  },
  rollbackClean: {
    en: "pi-google-ai-plus: models.json already clean; auto-apply disabled.",
    ru: "pi-google-ai-plus: models.json уже чист; автоприменение выключено.",
  },
  rollbackFailed: {
    en: "pi-google-ai-plus: rollback failed — {error}",
    ru: "pi-google-ai-plus: откат не удался — {error}",
  },

  // ── Команда статуса ────────────────────────────────────────────────────
  statusAutoOn: {
    en: "auto-apply on",
    ru: "автоприменение вкл",
  },
  statusAutoOff: {
    en: "auto-apply disabled",
    ru: "автоприменение выкл",
  },
  statusProxyNotConfigured: {
    en: "proxy: not configured (GOOGLE_PROXY)",
    ru: "прокси: не настроен (GOOGLE_PROXY)",
  },
  statusProxyInstallError: {
    en: "proxy {url}: not enabled ({error})",
    ru: "прокси {url}: не включён ({error})",
  },
  statusProxyPreflightError: {
    en: "proxy {url}: installed, but {error}",
    ru: "прокси {url}: установлен, но {error}",
  },
  statusProxyInstalled: {
    en: "proxy {url} (installed)",
    ru: "прокси {url} (установлен)",
  },
  statusProxyPlain: {
    en: "proxy {url}",
    ru: "прокси {url}",
  },
  geoBlocked: {
    en: "pi-google-ai-plus: exit {exit} is geo-blocked for this API — quarantined, the ring picks another one",
    ru: "pi-google-ai-plus: выход {exit} заблокирован по гео для этого API — в карантине, кольцо возьмёт другой",
  },
  statusKeysPiOnly: {
    en: "pi key only",
    ru: "только ключ пи",
  },
  statusKeysShort: {
    en: "keys {keys}",
    ru: "ключей {keys}",
  },
  statusExitDirect: {
    en: "direct exit",
    ru: "прямой выход",
  },
  statusModel: {
    en: "model {modelId} (thinking {level}), exit {exit}, pool keys {keys}",
    ru: "модель {modelId} (thinking {level}), выход {exit}, ключей в пуле {keys}",
  },
  statusNotNvidia: {
    en: "current model is not google ({model})",
    ru: "текущая модель не google ({model})",
  },
  statusThinking: {
    en: "{modelId} · thinking {level}{plan}",
    ru: "{modelId} · thinking {level}{plan}",
  },
  statusNoInjection: {
    en: " · no injection for this family",
    ru: " · нет инжекта для этого семейства",
  },
  statusInjectsPlan: {
    en: " → injects {plan}",
    ru: " → инжектит {plan}",
  },
  // Оговорки к плану инжекта. Ключи выдаёт `thinkingPlanCaveat` (transform.ts);
  // текст живёт здесь, а не там, чтобы план не приезжал в UI на одном языке.
  planCaveatGemma4Hangs: {
    en: " (thinking is force-disabled: this model hangs in thinking mode — no response within the 120 s header timeout at any level, and answers in ~2 s with enable_thinking=false)",
    ru: " (мышление выключено принудительно: в режиме мышления модель виснет — ответ не приходит за 120 с при любом уровне, а с enable_thinking=false отвечает за ~2 с)",
  },
  // GLM-5.3-flash / Muse Glimmer: `off` — не выключатель. Без этого текста
  // пользователь видит «thinking off · reasoning_effort="low"» и не понимает,
  // почему модель всё равно думает.
  planCaveatReasoningAlwaysOn: {
    en: " (reasoning cannot be turned off on this model — `off` is the smallest budget it accepts, not a switch)",
    ru: " (у этой модели reasoning не выключается — off это минимальный бюджет, который она принимает, а не выключатель)",
  },
  // DiffusionGemma (пробы 2026-10-30): без enable_thinking=true модель отдаёт
  // пустой content (1 токен, в pi — мусорный тег), поэтому мышление включено
  // принудительно, как у gemma-4 — только оно там выключено.
  planCaveatDiffusionGemmaEmpty: {
    en: " (thinking is force-enabled at every level: with enable_thinking=false this model answers with an empty thought tag instead of content)",
    ru: " (мышление включено принудительно на любом уровне: с enable_thinking=false модель отдаёт пустой thought-тег вместо ответа)",
  },

  // ── Живое обнаружение (тикет 12) ─────────────────────────────────────
  discoverHttpError: {
    en: "pi-google-ai-plus: Google /v1beta/models returned HTTP {status}",
    ru: "pi-google-ai-plus: Google /v1beta/models вернул HTTP {status}",
  },
  discoverParseError: {
    en: "pi-google-ai-plus: could not parse the Google /v1beta/models response",
    ru: "pi-google-ai-plus: не удалось разобрать ответ Google /v1beta/models",
  },
  discoverConflict: {
    en: "pi-google-ai-plus: {providerId}/{modelId} ({kind}) — {reason}",
    ru: "pi-google-ai-plus: {providerId}/{modelId} ({kind}) — {reason}",
  },
  discoverCandidates: {
    en: "; not auto-added (unknown family — needs a hand-written card): {ids}",
    ru: "; не добавлены автоматически (неизвестное семейство — нужна ручная карточка): {ids}",
  },
  discoverSummary: {
    en: "pi-google-ai-plus: discovery — {live} live (chat: {chat}, non-chat filtered: {nonChat}){added}{candidates}{missing}",
    ru: "pi-google-ai-plus: обнаружение — живых {live} (чат: {chat}, не-чат отсеяно: {nonChat}){added}{candidates}{missing}",
  },
  discoverAdded: {
    en: "; added new: {ids}",
    ru: "; добавлено новых: {ids}",
  },
  discoverMissing: {
    en: "; missing (suspected dead): {ids}",
    ru: "; отсутствуют (подозрение на смерть): {ids}",
  },
  discoverFailed: {
    en: "pi-google-ai-plus: discovery failed{hint} ({error})",
    ru: "pi-google-ai-plus: обнаружение не удалось{hint} ({error})",
  },
} satisfies Record<string, { en: string; ru: string }>;

export type MessageKey = keyof typeof MESSAGES;

/** Явная локаль (переопределяет окружение); `undefined` — автоопределение. */
let override: Locale | undefined;

export function setLocale(locale: Locale | undefined): void {
  override = locale;
}

/**
 * Выбор локали из окружения: `PI_GOOGLE_AI_PLUS_LANG` (приоритет), дальше первый
 * заданный из `LC_ALL` / `LC_MESSAGES` / `LANG` (`C`/`POSIX` пропускаются);
 * не-`ru` — английский.
 */
export function detectLocale(env: Record<string, string | undefined> = process.env): Locale {
  const explicit = env.PI_GOOGLE_AI_PLUS_LANG?.trim();
  // Явная переменная решает сама (тикет 17: «всё, что не начинается на `ru`,
  // — английский»): провал в окружение был бы молчаливым нарушением приоритета.
  if (explicit) return explicit.toLowerCase().startsWith("ru") ? "ru" : "en";
  for (const name of ["LC_ALL", "LC_MESSAGES", "LANG"]) {
    const value = env[name]?.trim();
    if (!value || value === "C" || value.toUpperCase() === "POSIX") continue;
    return value.toLowerCase().startsWith("ru") ? "ru" : "en";
  }
  return "en";
}

export function getLocale(): Locale {
  return override ?? detectLocale();
}

/** Сообщение в явной локали (для тестов и предпросмотра). */
export function tIn(locale: Locale, key: MessageKey, params?: Record<string, string | number>): string {
  const template = MESSAGES[key][locale];
  if (!params) return template;
  return template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (token, name: string) => {
    const value = params[name];
    return value === undefined ? token : String(value);
  });
}

/** Сообщение в текущей локали. */
export function t(key: MessageKey, params?: Record<string, string | number>): string {
  return tIn(getLocale(), key, params);
}