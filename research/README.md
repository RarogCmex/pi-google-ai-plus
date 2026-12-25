# research — свидетельства, на которых стоят решения

Датированные разборы. Числа и статусы в коде и в README ссылаются сюда; если
файл противоречит коду — прав код, а файл устарел и его нужно перемерить.

| Файл | О чём |
|---|---|
| `01-pi-google-surface-2026-11-26.md` | поверхность pi 1.6.1: как устроен встроенный провайдер `google`, где ключ, что уже умеет адаптер |
| `02-google-error-dialect-2026-11-26.md` | диалект ошибок Google: 429/400/403/503 и как их различать по телу |
| `03-free-tier-access-2026-11-26.md` | матрица доступа к моделям на свободных ключах, гео-блок, поведение прокси |
| `04-free-tier-limits-and-aq-keys-2026-11-27.md` | лимиты free tier и ключи формата `AQ.` (Auth keys) |
| `05-prompt-cache-and-billing-2026-11-27.md` | prompt-кэш Gemini: почему pi пишет «Cache miss: N tokens re-billed», правило 2050 токенов, 402 «prepayment credits are depleted» и смена ключа как потеря кэша |
| `06-context-limit-2026-11-27.md` | лимит контекста для авто-компакции: пороги Anthropic/Gaia/наши замеры, экономика 150k–200k, оверрайд `contextWindow` вместо `ctx.compact()` и цена этого решения |
| `07-gemini-helium-2026-12-19.md` | Gemini Helium (`gemini-helium`, алиас `gemini-4-helium`): free tier, 1M/64K, пять уровней thinking, цены; почему карточки лежали в `overrides/models.json` и как это проверено |
| `08-pi-native-helium-2026-12-25.md` | pi 1.11.0 встроила `gemini-helium`: что в её карточке, почему дубль в `models.json` терял `compat` (budget вместо level, без tool call id, без strict), почему своих карточек теперь ноль, а `gemini-4-helium` живёт в `KNOWN_ALIASES` |
