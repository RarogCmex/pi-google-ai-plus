# AGENTS.md

Расширение для pi, улучшающее встроенный провайдер `google` **на месте** — без
`registerProvider` и без собственного стриминга. Пул ключей с ротацией,
гео-осведомлённое кольцо прокси, оракул доступа к моделям, транспортная
диагностика. Пользовательская документация и команды — в [README.md](README.md);
свидетельства, на которых стоят решения, — в [research/](research/).

Читай README и research перед изменением каталога, диалекта ошибок или хуков.

## Структура

- `extensions/pi-google-ai-plus.ts` — входная точка: регистрация `/google-ai-plus`,
  хуки, пробы ключей и выходов, установка транспорта.
- `extensions/proxy.ts` — выборочный глобальный диспетчер (только
  `generativelanguage.googleapis.com`), кольцо выходов, карантин, пиннинг,
  SOCKS5, **гео-страж**, ротация ключей и классификация диалекта Google
  (`classifyRotationResponse`), таймауты живого пути.
- `extensions/proxy-pool.ts` — пул выходов и его состояние (карантин, пин,
  обход «модель × выход»), пробник выходов.
- `extensions/proxy-intake.ts` — чистый шов приёмки выходов: форма
  `host:port:user:pass`, канон записи, вердикты серии проб.
- `extensions/keys.ts` — пул ключей (`GOOGLE_KEYS[_FILE]`,
  `<agentDir>/google-keys.json`, интерполяция `$VAR`), ротатор с кулдаунами на
  пару (ключ × модель) и разделяемым между процессами состоянием.
- `extensions/key-check.ts` — чистый шов вердиктов по ключам:
  `classifyKeyProbeStatus` (генерация), `classifyKeyAuthProbe` (list-метод),
  `planKeyCleanup`.
- `extensions/discovery.ts` — разбор `GET /v1beta/models`, фильтр не-чат
  моделей, классификация против каталога pi.
- `extensions/dead-models.ts` — модели без free-tier квоты; данные с датами
  проб. Это справочные данные для `discover`/скриптов, а не предупреждение
  пользователю: на платном тарифе те же id работают (проверено 2026-12-06).
- `extensions/store.ts`, `extensions/merge-models.ts` — идемпотентная запись
  моделей в `<agentDir>/models.json` с леджером владения (только свои `id`).
  `agentDir` = `getAgentDir()` (`$PI_CODING_AGENT_DIR`, иначе `~/.pi/agent`) —
  не зашивать `homedir() + ".pi/agent"`.
- `extensions/context-limit.ts` — лимит контекста для ранней авто-компакции:
  разбор значения, арифметика окна (`лимит + reserveTokens`, потому что порог
  pi — `contextWindow - reserveTokens`) и файл настройки. Применение — через
  `modelOverrides[id].contextWindow` в `models.json` (см. `store.ts`), а не
  через `ctx.compact()`: `AgentSession.compact()` начинается с `abort()`
  прогона, после чего ход не продолжается.
- `extensions/metrics.ts`, `extensions/i18n.ts`, `extensions/commands.ts` —
  счётчики сессии, все пользовательские строки (en/ru), каталог подкоманд.
- `test/` — офлайн-тесты, `scripts/run-tests.mjs` — кроссплатформенный раннер.
- `scripts/keys-audit.mjs` — валидность пула БЕЗ генерации (`GET /v1beta/models?pageSize=1`)
  и чистка мёртвых; по умолчанию идёт через первый выход пула (без прокси в
  блокирующем регионе проверка невозможна), ключи — только масками.
- `scripts/proxy-pool-audit.mjs` — ревизия пула выходов: `audit`, `add`,
  `prune`, `normalize`, `providers` (матрица «выход × провайдер», keyless).
- `scripts/discover-models.mjs` — живой список моделей против каталога pi.
- `research/` — датированные разборы: поверхность pi/pi-ai, диалект ошибок,
  механика прокси, измерения free tier.

## Проверка

```bash
node scripts/link-pi.mjs   # один раз: линкует типы pi из глобальной установки
npm run check              # typecheck + офлайн-тесты — обязательно до зелени
```

`npm run proxies:audit`, `npm run keys:auth-check`, `npm run discover` требуют
сети и потому в `check` не входят.

## Правила

- **Тесты строго офлайн.** Живые запросы тратят free-квоту и упираются в
  рейт-лимиты; E2E — только по явной просьбе пользователя.
- **Ни одного секрета в дереве.** Ключи `AIza*`/`AQ.*`, файлы пулов
  (`~/.pi/agent/google-keys.json`, `google-proxies.json`) и их содержимое не
  попадают ни в код, ни в тесты, ни в фикстуры, ни в сообщения коммитов. В
  уведомлениях, статусе и логах прокси фигурирует только как `host:port`.
- **Каталог — только по свидетельствам.** pi 1.11.0 уже несёт `gemini-4-*` и
  `gemini-helium` с `thinkingLevelMap`, ценами и `compat`, поэтому своих
  карточек в `overrides/models.json` нет вообще
  (`test/overrides-schema.test.ts` краснеет и на затенении, и на любой своей
  карточке). Новые id получаются через `discover`, а не придумываются. Живой
  алиас — второе имя того же эндпоинта (`gemini-4-helium` отвечает
  `modelVersion: gemini-helium`) — карточку не получает, он в `KNOWN_ALIASES`
  (`extensions/discovery.ts`). Если своя карточка всё же понадобится, она
  обязана повторять `compat` встроенной карточки того же эндпоинта: запись
  `models` собирается из своего определения, `compat` встроенной в неё не
  наследуется (research/08).
- **Пейлоад не правится.** Встроенный адаптер сам собирает `thinkingConfig`;
  `test/entry-wire.test.ts` фиксирует отсутствие хука трансформации.
- **Диалект ошибок Google держится в одном месте:** `classifyRotationResponse`
  (транспорт) и `key-check.ts` (пробы). Новый статус добавляй туда, не в
  обработчики.
- **Разделяемое состояние между процессами** (дети `pi-subagents`) — через
  файлы `*-state.json` с TTL-записями, как в `keys.ts`/`proxy-pool.ts`.
