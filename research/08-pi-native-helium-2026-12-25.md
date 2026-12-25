# pi встроила Gemini Helium сама — 2026-12-25

Продолжение `07-gemini-helium-2026-12-19.md`: там `gemini-helium` пришлось
заводить своими карточками, потому что pi 1.6.1 его не знала. В pi **1.11.0**
карточка появилась. Этот разбор — что именно изменилось, что от этого ломалось у
нас и чем всё кончилось (своих карточек в каталоге больше нет).

Ничего живого 2026-12-25 не пробовалось: free-квота, и повода нет — здесь
измеряется поверхность pi, а не Google. Живые статусы Helium — из `research/07`
(2026-12-19), они не перемерялись.

## Что теперь во встроенном каталоге pi 1.11.0

`pi-ai/dist/providers/data/google.json`, провайдер `google-generative-ai`
(25 чат-моделей): `chat:gemini-helium` присутствует и несёт

| Поле | Значение |
|---|---|
| `id` / `name` | `gemini-helium` / «Gemini Helium» |
| `reasoning` | `true` |
| `contextWindow` / `maxTokens` | `1048576` / `65536` |
| `thinkingLevelMap` | `off: null, minimal: "minimal", low, medium, high, xhigh, max: null` |
| `cost` | `1.5 / 7.5 / 0.075 / 0` (input/output/cacheRead/cacheWrite) |
| `compat` | `thinkingConfig: "level"`, `requiresToolCallId: true`, `supportsStrictMode: true` |

Числа совпадают с нашими до последнего знака — карточка, которую мы держали,
стала ровно дублем встроенной. Алиаса **`gemini-4-helium` в каталоге pi нет**:
`grep -c gemini-4-helium` по `google.json` даёт `0`, в `google-ai-ultra.json`
(провайдер `google-interactions`) тоже только `gemini-helium`.

## Почему дубль — не «просто лишний файл»

Затеняющая запись `models` собирается пи из **своего** определения
(`provider-composer.js`, `modelFromJson`):

```js
compat: mergeCompat(providerConfig.compat, definition.compat)
```

Встроенная карточка в этом выражении не участвует — у неё берутся только
`api` и `baseUrl` (`findModelDefaults`). Значит запись `{id: "gemini-helium"}`
без `compat` теряет три флага встроенной и уезжает на ID-эвристику адаптера
(`pi-ai/dist/api/google-shared.js`):

| Модель | `usesGoogleThinkingLevel` | `requiresToolCallId` | `supportsGoogleStrictToolSampling` |
|---|---|---|---|
| `{id: "gemini-helium"}` без `compat` (наша прежняя запись) | `false` → `thinkingBudget` | `false` → нет `functionCall.id` | `false` → strict-схемы выключены |
| `{id: "gemini-helium"}` с `compat` встроенной | `true` | `true` | `true` |
| `{id: "gemini-4-helium"}` без `compat` | `true` | `true` | `true` |

Первая строка — не гипотеза: это вызов трёх функций адаптера на объекте с тем
`id` и без `compat` (прогон 2026-12-25, pi 1.11.0). То есть дубль молча менял
поведение того же эндпоинта: дискретные уровни thinking превращались в
`thinkingBudget` в токенах, вызовы инструментов шли без id, strict-схемы
отключались. Ровно этот класс ошибки pi починила у себя в 1.11.0 — запись в её
CHANGELOG: «Fixed Gemini Helium (`gemini-helium`) … getting a token budget
instead of a thinking level, no tool call IDs and no strict tools».

## Решение: своих карточек — ноль, алиас — тоже

Первым шагом карточка канонического id была удалена, а карточка алиаса
осталась. Вторым — убрана и она, и это финальное состояние.

Мотив для алиаса был не технический: `gemini-4-helium` — инерция именования
(`gemini-4-hydrogen/neon/carbon/argon` — вся семья с номером версии), а Google
для Helium номер из имени убрал. Технически же:

- алиас не модель, а второе имя: оба id отдают `modelVersion: gemini-helium`
  (`research/07`), то есть карточка заводила второй id того же эндпоинта;
- второй id ничего не покупал: пи выбирает модель по id, а `gemini-helium`
  теперь есть в каталоге пи сама;
- своя карточка — обязательство синхронизации (окно, выход, карта thinking,
  цены, `compat`), а единственный способ удержать паритет — тест, сверяющий
  карточку со встроенной. Тест — компенсация, а не отсутствие проблемы;
- карточка алиаса ещё и **гасила** авто-добавление от `discover` (id известен
  реестру → не «новый»). Убрав карточку, это надо было закрыть явно — см. ниже.

Цена решения: `--model gemini-4-helium` перестаёт резолвиться (пи скажет, что
модели нет). Если Google когда-нибудь уберёт алиас сам, никто не заметит — а
при обратном раскладе (алиас в каталоге пи) наша карточка стала бы затенением,
и тест `overrides-schema` потребовал бы её убрать.

## Что пришлось закрыть в коде

Убрать карточку было недостаточно: `discover` смотрит на живой список Google,
а алиас там есть и выглядит как обычная модель семейства
(`/^gemini-\d+-(…|helium)/` в `ADDABLE_FAMILY`). Без карточки он попадал в
`newChat`, а дальше `applyFiles` записал бы **голую** `{id}` — и она заменила бы
полноценную карточку дефолтами пи (`contextWindow 128000`, `maxTokens 16384`,
`reasoning: false`, без `thinkingLevelMap`, без `compat`). Это ровно тот сценарий,
о котором предупреждал `research/07` (§ «Почему не карточка через discovery»).

- `extensions/discovery.ts` — `KNOWN_ALIASES = ["gemini-4-helium"]`;
  `classifyDiscovery` считает такие id известными независимо от `baseIds`
  (команда передаёт живой реестр, скрипт — файлы). В `chat` алиас остаётся:
  список отражает ответ Google, а не нашу политику.
- `test/discovery.test.ts` — алиас не попадает в `newChat` даже при пустом
  `baseIds`, а `isAddableFamily` по-прежнему лексически пропускает его в
  семейство (это проверка шаблонов, не политики).
- `scripts/discover-models.mjs` — «известные» id теперь = каталог пи +
  `overrides/models.json` + `<agentDir>/models.json`. Раньше скрипт смотрел
  только в файл каталога, то есть был уже, чем команда через живой реестр, и
  предлагал голые `{id}` для моделей, которые пользователь уже добавил.
- `test/overrides-schema.test.ts` — стережёт пустоту: ноль своих карточек, ноль
  `modelOverrides`; на что мы опираемся (встроенная `gemini-helium` с
  `compat.thinkingConfig: "level"`, `minimal`/`xhigh`) проверяется через сам код
  адаптера пи, а не через наше представление о нём.

## Живые файлы: что вычистилось и почему само не ушло

`applyFiles` (то же, что делает автоприменение на `session_start`) удаляет наши
записи, которых больше нет в оверрайд-файле, — по леджеру владения
(`finalizeOwnedState` в `merge-models.ts`). Прогон 2026-12-25:

```
pruned: google/modelOverrides/gemini-4-helium, google/models/gemini-4-helium
```

Запись `models` ушла сама. С `modelOverrides` иначе: список моделей лимита
контекста в `google-ai-plus-context.json` — **объединение** с реестром (он только
растёт, чтобы рычаг не терял новые модели), поэтому id алиаса жил бы там вечно и
продолжал бы писать `modelOverrides["gemini-4-helium"]` — патч несуществующей
модели. Список пересобран по каталогу пи (26 → 25 id), после чего prune снял и
`modelOverrides`.

Итог живого `~/.pi/agent/models.json`: `models` — только `gemini-4-argon`
(запись пользователя, не наша), `modelOverrides` — 25 моделей каталога пи с
`contextWindow: 216384` (`200000` + резерв `16384`), включая `gemini-helium`.

## Чего этот разбор не утверждает

- Не перемерял доступность `gemini-helium` и `gemini-4-helium` на free tier
  2026-12-25: цифры в README — из 2026-12-19.
- Не проверял, останется ли `gemini-4-helium` живым: нам это больше не важно,
  но `discover` покажет его как известный (алиас), а не как новую модель.
- Не трогал `dead-models.ts`: helium в нём нет и не должно быть (free tier,
  `research/07`).
