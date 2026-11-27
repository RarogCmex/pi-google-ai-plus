# Prompt-кэш Gemini и биллинг проекта — почему pi пишет «Cache miss: N tokens re-billed»

2026-11-27. Разбор жалобы «с платным ключом постоянно пишет
`Cache miss: 300k tokens re-billed (~$0.86)`». Числа — из живых сессий в
`~/.pi/agent/sessions`, доки — официальные (ai.google.dev / docs.cloud.google.com),
форумный отчёт — публичный, со ссылкой.

## 1. Что вообще значит это сообщение

Нотификацию печатает **pi**, не расширение: `dist/core/cache-stats.js`
сравнивает `usage.input + cacheRead + cacheWrite` текущего ответа с предыдущим
и, если `cacheRead` меньше предыдущего промпта больше чем на 1024 токена,
считает разницу «переоплаченной» и рисует `Cache miss` (порог показа —
20 000 токенов или $0.10, `interactive-mode.js: addCacheMissNotice`).

`pi-ai` для Google кладёт в `cacheRead` ровно `usageMetadata.cachedContentTokenCount`
(`api/google-generative-ai.js`). То есть **сообщение честное**: сервер вернул
«кэш не попал», `cacheRead = 0`, весь промпт оплачен по ставке input.

Проверять надо не «кто виноват в нотификации», а почему Google не отдал кэш.

## 2. Как работает кэш Gemini (факты из доков)

| Факт | Источник |
|---|---|
| Implicit caching включён по умолчанию для Gemini 2.5+ и Gemini 4; ничего настраивать не нужно | ai.google.dev: Context caching |
| Минимум для Gemini 4 (Neon/Carbon/Argon/Hydrogen) — **4096 токенов**; 2.5 — 2048 | там же |
| Скидка на cached tokens — 90 % от input | docs.cloud.google.com: context-cache overview |
| «Gemini caches the full previous request only if the new request adds at least 2 050 tokens. For smaller additions, Gemini re-processes the last 2 050 tokens» | ai.google.dev: Context caching (раздел про agent loops) |
| Два тира: in-memory (эвиктится по нагрузке) и durable; префикс живёт не дольше 24 ч, «most entries are evicted earlier» | docs.cloud.google.com |
| Явный кэш (`cachedContents`, `cache_control`) **не поддерживается для Gemini 4** и в Interactions API | ai.google.dev: Context caching |
| Рекомендация: «send requests with similar prefix in a short amount of time» | оба дока |

Форумный замер по `gemini-4-carbon` (discuss.ai.google.dev, тред 201474,
2026-11-13…16): при **байт-идентичном** префиксе и паузах < 5 минут —
**39 из 253 запросов (15 %) вернули `cachedContentTokenCount = 0`**, и миссы
кластеризуются при росте нагрузки. Там же: `gemini-3.8-flash` с явным кэшем
попадает всегда. Вывод: у Gemini 4 implicit-кэш — **best effort**, полный мисс
возможен без всякой вины клиента.

## 3. Наши замеры (сессия `01a21dce…`, 2026-11-27, `gemini-4-neon`)

Ходы по `tps`-записям сессии (`cacheRead` — из ответа Google):

```
16:47:25  gap=172s  in=2993    cr=233396   HIT
16:47:41  gap=16s   in=237369  cr=0        MISS
16:56:45  gap=302s  in=2201    cr=246944   HIT     (5 минут простоя — ещё попадание)
16:59:12  gap=148s  in=251873  cr=0        MISS
17:01:23  gap=104s  in=2265    cr=267296   HIT
17:03:08  gap=32s   in=10003   cr=283401   HIT
17:03:09…17:03:54   — 18 запросов подряд 402 «prepayment credits are depleted»
17:04:10  gap=63s   in=298154  cr=0        MISS   ← ответ пришёл с ДРУГОГО ключа
17:08:11  gap=241s  in=299119  cr=0        MISS   ← простой 4 мин
17:08:18  gap=7s    in=2939    cr=297070   HIT
17:11:06  gap=168s  in=300510  cr=0        MISS
17:11:43  gap=37s   in=3475    cr=298461   HIT
```

Сводно по всем google-сессиям за месяц: **113 полных миссов на 1697 ходов
(6,7 %), $37.19 «переоплачено»**; худшая сессия — $6.37 (9 миссов из 73).

Из картины видны три разных причины, и они требуют разных лекарств:

1. **Смена ключа = смена проекта.** В 17:03:09–17:03:54 один и тот же проект
   без баланса получил 18 запросов подряд (по ~2,9 с — это ретраи `pi-retry`),
   пока наконец не выбрался ключ с оплаченным проектом. Ответ 17:04:10 пришёл
   уже из другого проекта → кэш предыдущего проекта недоступен → полный
   ре-билл. Это наша зона ответственности.
2. **Простой.** Миссы 17:08:11 и 17:11:06 стоят сразу после tool-пауз 140–226 с;
   durable-тир «most entries are evicted earlier», чем 24 ч, и рекомендация
   доков — «similar prefix in a short amount of time». Лечится только
   операционно (см. §5).
3. **Best effort у Gemini 4.** Мисс 16:47:41 случился через 16 с после
   попадания, без паузы, без смены ключа, без ошибок. Это ровно тот профиль,
   что в форумном замере (15 %). Клиентом не лечится.

## 4. Что исправлено в расширении

* `ROTATABLE_STATUSES` получил `402`. Раньше 402 не буферизовался, уходил в пи
  как «доставлено», ключ без баланса оставался липким, и пи ретраил его вручную.
* `classifyRotationResponse`: `402` и тексты `prepayment credits are depleted` /
  `insufficient credits` / `billing account is disabled` → вердикт
  `rotate/billing`. `retryDelay` из тела (2 с) не применяется: он про
  рейт-лимит.
* `KeyRotator.markBillingExhausted`: глобальный карантин ключа на 6 ч
  (`BILLING_COOLDOWN_MS`), активная липкость с него снимается. Без капа
  `MAX_ROTATION_COOLDOWN_MS` — иначе 5 минут, и те же 18 попыток по кругу.
* Липкий ключ (`active`) теперь лежит в разделяемом файле состояния: рестарт pi
  и дочерние процессы продолжают тот же проект, а не «случайный из кольца».

Проверки: `test/rotation.test.ts` (кейс 402: один переход на живой ключ, второй
запрос не пробует биллинговый), `test/keys.test.ts` (26.6 карантин, 26.7
перенос липкости), `npm run check` — зелено.

## 5. Что остаётся за пользователем (и не лечится кодом)

* **Явный кэш для Gemini 4 недоступен** — ни `cachedContents`, ни
  `cache_control`. Передавать `cachedContent` в теле бессмысленно, а правка
  пейлоада в этом расширении запрещена (`test/entry-wire.test.ts`).
* **`cacheWarming` в pi для Google не работает**: механизм требует
  `model.promptCache` (TTL тира) в карточке модели, у `gemini-4-*` его нет.
  Свои карточки проект не держит (AGENTS.md, `test/overrides-schema.test.ts`).
* **Стоимость длинной сессии** — это в первую очередь размер промпта:
  113 миссов × ~300 k токенов. Компакция до 40–60 k делает мисс в 5–7 раз
  дешевле; `/compact` перед паузами (обед, созвон) окупается сразу.
* **Если цена важнее модели**: `gemini-3.8-flash` с явным кэшем (тред
  201474) держит попадание стабильно, но явный кэш требует клиента, который
  его умеет, — pi таким для Google не является.

## 6. Как перемерить

```bash
# по сессиям: сколько полных миссов и сколько денег
node -e '…'   # см. scripts/keys-audit.mjs как шаблон чтения сессий
```

Быстрая проверка одного хода: в `~/.pi/agent/sessions/<cwd>/<session>.jsonl`
у `assistant`-сообщения смотреть `usage.cacheRead` и
`usage.input + cacheRead`; `cacheRead = 0` при промпте > 20 k — это мисс.
