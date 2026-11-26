# Поверхность pi 1.6.1 для провайдера `google`

Дата: 2026-11-26. Источник: чтение установленного `@earendil-works/pi-ai/dist`
и `@google/genai/dist`, не документация вендора.

## Провайдер уже есть

`pi-ai/dist/providers/google.js`:

```js
createProvider({
  id: "google",
  name: "Google",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  auth: { apiKey: envApiKeyAuth("Gemini API key", ["GEMINI_API_KEY"]) },
  models: Object.values(GOOGLE_MODELS),
  api: googleGenerativeAIApi(),
});
```

Следствия для расширения:

* `registerProvider` не нужен — это hook-only апгрейд (как `pi-nvidia-plus`).
* Каталог `google.json` (24 чат-модели) уже содержит `gemini-4-hydrogen`,
  `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon` с `thinkingLevelMap` и
  ценами ⇒ оверрайды каталога не нужны и вредны (карточка затеняет встроенную).
* `google-vertex` — отдельный провайдер; он не трогается.

## Ключ уходит заголовком

`@google/genai` ставит `x-goog-api-key` (`setHeader(headers, 'x-goog-api-key', apiKey)`).
Значит ротация обязана переписывать именно этот заголовок; `Authorization: Bearer`
читается как резервная форма.

## fetch и глобальный диспетчер

`pi-ai/dist/api/google-generative-ai.js`:

```js
// Always pass fetch: without one, @google/genai adds a per-request dispatcher …
const httpOptions = { fetch: fetch ?? globalThis.fetch };
```

pi всегда передаёт fetch, а при отсутствии своего — `globalThis.fetch`. Значит
обёртка глобального диспетчера undici (`setGlobalDispatcher`) видит все запросы
провайдера `google` и может маршрутизировать их через прокси, подменять ключ и
наблюдать ответы.

## Thinking уже реализован

`pi-ai/dist/api/google-shared.js` собирает `thinkingConfig` из
`model.thinkingLevelMap` (дискретный `thinkingLevel` или `thinkingBudget`, для
`off` — `thinkingBudget: 0`). Расширению нечего добавлять: любой хук
трансформации перетирал бы то, что pi собрал правильно. Отсутствие хука
зафиксировано тестом `test/entry-wire.test.ts`.

## Коллизия пространства имён (найдено живьём)

`pi-nvidia-plus` и `pi-google-ai-plus` могут быть загружены в одном процессе. Маркер
диспетчера обязан быть уникальным: с общим
`__piNvidiaPlusSelectiveDispatcher` google-расширение видело чужой диспетчер
«своим» и молча не ставило кольцо/ротацию (симптом: 429 от первого ключа вместо
переключения). Маркер переименован в `__piGoogleAiPlusSelectiveDispatcher`.
