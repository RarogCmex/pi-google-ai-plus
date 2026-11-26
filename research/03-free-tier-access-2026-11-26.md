# Доступ к моделям Gemini на свободных ключах

Дата: 2026-11-26 (плюс сводка 2026-11-21 из `~/tg-recovery/keys-check/gemini4.json`).

## Метод

`POST /v1beta/models/<id>:generateContent` с `maxOutputTokens: 256` через прокси
вне блокирующего региона; вердикт читается из статуса **и** тела
(`classifyKeyProbeStatus`). Наличие модели в `GET /v1beta/models` не значит
ничего: список отдаётся всем.

## Наблюдения по 8 первым ключам пула

```
gemini-4-hydrogen  …200/ok  429/quota  503/unknown  (смесь по ключам)
gemini-4-neon      …429/noaccess на ВСЕХ восьми
```

* `hydrogen` — free tier есть; отказы двух видов: выбранная дневная квота
  (`limit: 20`) и пиковая перегрузка (`503`). Пик — не про ключ.
* `neon` — нулевая free-квота у каждого проекта: нужен платный tier.
* `gemini-4-carbon`, `gemini-4-argon`, `deep-research-*` — то же (`limit: 0`).

## Пул ключей

Импорт из `~/tg-recovery/keys-check/recheck-ai.csv` (84 записи с
`method=google`), затем `auth-check` через прокси:

```
живых 62, мёртвых 22, неопределённых 0  (11 с, генерации нет)
→ чистка --write: 84 → 62, резерв рядом
```

22 мёртвых отвечали `403 PERMISSION_DENIED` / `400 API key not valid`
дважды подряд — это ключи, а не выходы (при гео-блоке все ключи отвечали бы
одинаковым гео-текстом).

## Гео-блок

Прямой выход в текущем регионе:

```
GET /v1beta/models            → 403 Permission denied            (keyless)
POST …:generateContent (ключ) → 400 User location is not supported
```

Через прокси вне блокирующего региона — `200`. Отсюда: без прокси расширение
бесполезно в этом регионе, а `keys-audit.mjs` по умолчанию идёт через первый
выход пула.
