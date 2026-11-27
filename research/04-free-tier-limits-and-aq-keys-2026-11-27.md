# Free-tier лимиты Google и ключи формата `AQ.`

Дата: 2026-11-27. Разбор запрошен после двух наблюдений владельца: пул
`<agentDir>/google-keys.json` пополнился ключами нового формата `AQ.…`
(24 ключа против 62 `AIza…`), и в живой сессии ротация начала вести себя
«почти бесконечно» на 429.

## 1. Официальные факты (ai.google.dev, aistudio.google.com)

Источник: [Rate limits — Gemini API](https://ai.google.dev/gemini-api/docs/rate-limits)
и его зеркало [aistudio.google.com/docs/rate-limits](https://aistudio.google.com/docs/rate-limits),
прочитаны 2026-11-27.

* Лимиты измеряются в трёх измерениях: **RPM** (запросов в минуту),
  **TPM** (входных токенов в минуту), **RPD** (запросов в сутки).
* **«Rate limits are applied per project, not per API key.»** — квота общая на
  проект; второй ключ внутри того же проекта квоту не поднимает. Это ключевой
  факт для ротации: ключи помогают, только когда они из **разных проектов**.
* RPD сбрасывается в полночь по Pacific time.
* Free tier: «Active project or free trial; some projects need verification».
  Модели `gemini-4-carbon`, `gemini-4-argon`, `gemini-4-neon` и
  `gemini-3.1-pro` на free tier недоступны (тот же вывод уже зафиксирован в
  `extensions/dead-models.ts` живыми пробами 2026-11-26).
* Численной таблицы «модель × tier» в документации нет: «Rate limits depend on a
  variety of factors … can be viewed in Google AI Studio», «Specified rate
  limits are not guaranteed». Поэтому точные цифры ниже — **неофициальные**, а из
  панелей и замеров.

## 2. Численные лимиты free tier (неофициальные источники)

Сводное: [scriptbyai](https://www.scriptbyai.com/gemini-api-rate-limits/)
(обновлено 2026-11-18), [gem-back FREE_TIER_LIMITS](https://github.com/Laeyoung/gem-back)
(считано с панели AI Studio 2026-11-11), [freeinference.dev](https://freeinference.dev/free-gemini-api/)
(проверено 2026-11-26). Цифры расходятся между источниками и аккаунтами — это
карта, а не контракт.

| Модель | RPM | TPM (вход) | RPD |
|---|---|---|---|
| `gemini-4-hydrogen` | 5 | 250K | 20 |
| `gemini-3.8-flash` | 5 | 250K | 20 |
| `gemini-3.6-flash` | 5 | 250K | 20 |
| `gemini-3.5-flash-lite` | 10–15 | 250K | 500 |
| `gemini-3.1-flash-lite` | 10–15 | 250K | 500 |

Практический вывод: у `gemini-4-hydrogen` **5 RPM на проект**. Одна сессия
пи с thinking, tool calling и сабагентами тратит эти 5 запросов за секунды,
поэтому 429 — штатная ситуация, а не авария. Пока в пуле есть ключи других
проектов, ротация спасает; когда все ключи из одного проекта (или квота
проекта выбрана по RPD), 429 приходит от каждого ключа подряд.

## 3. Ключи `AQ.`: что известно

* С 2026-05-28 AI Studio выдаёт **Auth keys** (`AQ.Ab…`, 53 символа) вместо
  Standard Traffic keys (`AIzaSy…`). Таймлайн отключения старых ключей — из
  вторичных источников ([raplsworks](https://raplsworks.hashnode.dev/your-new-gemini-api-key-starts-with-aq-not-aiza),
  [trufflehog #5437](https://github.com/trufflesecurity/trufflehog/issues/5437)):
  безограниченные Standard отклоняются с 2026-06-19, все Standard — с
  сентября 2026.
* `AQ.` работает с Gemini API **через `x-goog-api-key`** напрямую, без IAM и
  allowlist. Подтверждено сотрудниками Google на форуме
  ([ветка 1](https://discuss.ai.google.dev/t/gemini-api-returns-401-access-token-type-unsupported-for-aq-format-ai-studio-keys/199804),
  [ветка 2](https://discuss.ai.google.dev/t/gemini-api-returns-access-token-type-unsupported-for-newly-generated-aq-api-key/203207)).
* `Authorization: Bearer <AQ.>` на нативном эндпоинте даёт
  `401 API_KEY_SERVICE_BLOCKED` — Bearer только для OpenAI-совместимого
  эндпоинта. Расширение шлёт ключ только в `x-goog-api-key` и снимает
  `authorization`, так что здесь всё корректно.
* Известный дефект: переименованный в AI Studio `AQ.`-ключ может начать
  отвечать `401 ACCESS_TOKEN_TYPE_UNSUPPORTED` «API key not valid»
  ([ветка](https://discuss.ai.google.dev/t/aq-auth-key-returns-401-access-token-type-unsupported-after-the-key-is-renamed/201979)).
  Для пула это значит: часть `AQ.`-ключей может быть «мёртвой» по этой причине,
  и `keys auth-check` честно их пометит.

## 4. Следствия для расширения (что изменено)

1. **Потолок попыток ротации.** Квоты считаются на проект, поэтому при
   массовом 429 обход большого пула почти не помогает, но стоит дорого:
   каждая попытка — до четырёх запросов транспортного повтора, а между
   кругами — ожидание кулдауна. Живой замер 2026-11-27 на пуле из 86 ключей:
   **174 попытки и ~30 с только на ожидании** (с повторами — десятки минут).
   Введён потолок `DEFAULT_MAX_ROTATION_ATTEMPTS = 8` на один запрос,
   ручка `GOOGLE_ROTATION_MAX_ATTEMPTS=1..64`. Замер после правки: 8 попыток,
   ~50 мс, ни одного ожидания.
2. **`AQ.` поддержан во всех швах.** `maskKey`/редактура сообщений прячут
   суффикс `AQ.`-ключа; `scripts/discover-models.mjs` больше не фильтрует
   пул по префиксу `AIza` (иначе прогон на пуле из одних `AQ.` говорил
   «нет ключа»).
3. **Ничего не меняли в авторизации:** `withApiKey` уже кладёт ключ в
   `x-goog-api-key` и снимает `Authorization` — единственно правильная форма
   для `AQ.`.

## 5. Живые проверки 2026-11-27

* `pi --model gemini-4-hydrogen -p 'Reply with exactly: PONG'` → `PONG`,
  ключ пи отработал с первой попытки, ротация не понадобилась.
* Офлайн-симуляция ротации на 86 ключах (см. §4.1): до правки 174 попытки /
  30.5 с, после — 8 попыток / 0.05 с.
* Утечек ключей в дерево и историю git нет (проверено сравнением с живым
  пулом и всеми коммитами); тестовый `AQ.`-ключ, первоначально взятый из
  живого пула, заменён на синтетический `AQ.FAKE0000000`.
