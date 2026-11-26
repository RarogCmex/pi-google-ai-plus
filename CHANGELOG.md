# Changelog

## 0.1.0 — 2026-11-26

Первый релиз: hook-only апгрейд встроенного провайдера `google`.

- **Пул ключей с ротацией.** `GOOGLE_KEYS` / `GOOGLE_KEYS_FILE` /
  `<agentDir>/google-keys.json`, интерполяция `$VAR`, разделяемое между
  процессами состояние. Ротация по диалекту Google: `429 limit: N>0` → кулдаун
  пары (ключ × модель) и смена ключа; `429 limit: 0` → без ротации (нет квоты у
  модели на free tier); `400 «API key not valid»` → ключ мёртв.
- **Гео-осведомлённое кольцо прокси.** Маршрутизация только
  `generativelanguage.googleapis.com`; гео-страж читает тело ошибки и
  карантинит заблокированный выход; `proxy check` пробует выходы **с ключом**
  (list-метод, без генерации), поэтому гео-блок виден, а не маскируется
  одинаковым 403.
- **Оракул доступа к моделям.** `keys check` различает `ok` / `quota` /
  `noaccess` / `geo` / `dead`; `keys auth-check` проверяет ключи бесплатно.
- **Диагностика.** `/google-ai-plus status|keys|proxy|discover|apply|rollback`,
  счётчики сессии, `PI_GOOGLE_AI_PLUS_DEBUG=1`, `PI_GOOGLE_AI_PLUS_LANG=ru|en`.
- **Никаких оверрайдов каталога.** pi 1.6.1 уже несёт `gemini-4-*` с
  `thinkingLevelMap`; `overrides/models.json` пуст и проверяется тестом.
- **Никакой правки пейлоада.** Ожидание зафиксировано тестом
  (`test/entry-wire.test.ts`).
- **Гео-таблица бесплатного доступа** (`extensions/dead-models.ts`): `gemini-4-neon`,
  `gemini-4-carbon`, `gemini-4-argon`, `deep-research-*` — платный tier.
