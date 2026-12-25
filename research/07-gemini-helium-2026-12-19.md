# Gemini Helium (`gemini-helium` / `gemini-4-helium`) — 2026-12-19

Разбор под добавление модели в каталог расширения. Все числа — из документов
Google и живых проб 2026-12-19; ничего не выведено «по аналогии».

## Что это

GA 2026-12-18. Преемник `gemini-4-hydrogen`: тот же уровень интеллекта на
дефолтном thinking при >40 % меньшем расходе выходных токенов, скорость под
high-volume/сабагентов. Канонический id — **`gemini-helium`** (без номера
версии); в живом списке API есть и **`gemini-4-helium`**, который отвечает
`modelVersion: "gemini-helium"` — это алиас того же эндпоинта.

| Свойство | Значение | Источник |
|---|---|---|
| Контекст | 1 048 576 (единое окно вход+выход) | док модели Helium |
| Max output | 65 536 на запрос, до 1 048 576 через long decodes | док модели Helium |
| Thinking | `minimal`, `low`, `medium`, `high` (дефолт), `xhigh` | док модели Helium |
| Цены paid | $1.50 вход / $7.50 выход / $0.075 cache read | pricing |
| Free tier | вход и выход **free of charge** | pricing, «Choosing a model» |
| Grounding (Search/Maps) | на free tier **недоступен** | pricing |
| Кэш | только implicit (4 096-токен минимум, 95 % скидка); explicit не поддерживается | Cloud guide |

«Choosing a model» говорит прямо: «Helium and Flash-Lite are available on the
free and paid API tiers … Neon and Carbon require the paid API tier.» То есть
Helium — в одном классе доступа с `gemini-3.5-flash-lite`, а не с
`gemini-4-neon/carbon`. В `dead-models.ts` его поэтому нет и быть не должно.

## Живые пробы 2026-12-19

1. `GET /v1beta/models?pageSize=1000` (прокси из `egress.json`, ключ из
   `google-keys.json`): 75 моделей, 30 чат-моделей; в списке **обе** формы —
   `gemini-helium` («Gemini Helium», thinking, ctx 1048576) и `gemini-4-helium`
   («Gemini 4 Helium», thinking, ctx 1048576). Из 24 id встроенного каталога
   pi 1.6.1 ни один не пропал; helium в нём отсутствует — отсюда нужда в своих
   карточках.
2. `generateContent` (`maxOutputTokens: 16`, «ping»), первый ключ пула:
   - `gemini-helium` → `200`, `modelVersion: "gemini-helium"`,
     `thoughtsTokenCount: 16`, `serviceTier: "standard"`;
   - `gemini-4-helium` → `200`, `modelVersion: "gemini-helium"`, те же цифры.

   По диалекту из `02-google-error-dialect-2026-11-26.md` отказ без free-квоты
   выглядел бы как `429 … limit: 0`; `200` = доступ на free tier есть.
   (Это не «доказательство навсегда»: квоты Google меняются, `keys check`
   покажет факт на своём ключе.)
3. Живой `pi -p --no-session --no-tools --model gemini-helium` → `PONG`.

## Что легло в код

- `overrides/models.json` — две карточки (`gemini-helium`, `gemini-4-helium`):
  `reasoning: true`, `input: [text, image]`, `contextWindow: 1048576`,
  `maxTokens: 65536`, `thinkingLevelMap` с `minimal` и `xhigh` (у hydrogen
  `minimal` скрыт — это и есть добавка Helium), `cost 1.5/7.5/0.075/0`.
  `api`/`baseUrl`/`provider` в карточке не пишутся: `modelFromJson` берёт их из
  дефолтов провайдера `google` (проверено композицией: `api
  google-generative-ai`, `baseUrl …/v1beta`, всего 26 моделей google).
- `extensions/discovery.ts` — `ADDABLE_FAMILY` знает `helium` и элементные
  имена без номера версии (`gemini-helium`), иначе `discover` показывал бы их
  как «кандидатов», а не как добавляемое семейство.
- `test/overrides-schema.test.ts` — прежняя формулировка «своих карточек быть
  не должно» ослаблена до точной: **затенять встроенный каталог pi нельзя**
  (id своих карточек ≠ id встроенных), `modelOverrides` по-прежнему пусты, а
  карточки helium обязаны нести окно, выход, карту thinking-уровней и цены.

## Почему не карточка в `models` у `agentDir` через discovery

`discover` пишет голый `{id}`, а дефолты pi для новой записи — `contextWindow
128000`, `maxTokens 16384`, `reasoning: false`, без `thinkingLevelMap`. На
1M-окне и пяти уровнях thinking это молча ломает и компакцию, и `thinkingConfig`
адаптера. Полная карточка живёт в пакете (`overrides/models.json`), а в
`<agentDir>/models.json` попадает тем же механизмом владения, что и раньше
(`/google-ai-plus apply` / автоприменение на старте сессии, откат —
`/google-ai-plus rollback`).

## Обновление 2026-12-25: pi догнала, своих карточек не осталось

Вывод «helium в каталоге pi отсутствует» верен только для pi 1.6.1. В **1.11.0**
встроенная карточка `gemini-helium` есть (те же 1M/64K/пять уровней/цены плюс
`compat`), поэтому карточка на канонический id удалена — она стала затенением
и теряла `compat` встроенной. Карточка алиаса `gemini-4-helium` тоже убрана:
это второе имя того же эндпоинта, а не модель; вместо неё в
`extensions/discovery.ts` появился `KNOWN_ALIASES`, иначе `discover` записал бы
голую `{id}`. `overrides/models.json` теперь пуст. Разбор и измерения —
`08-pi-native-helium-2026-12-25.md`.

