/**
 * Модели каталога, которые free-tier ключ получить не может — модуль данных.
 *
 * Источник: живые пробы 63 восстановленных ключей, 2026-11-21 (`gemini4.json` в
 * ~/tg-recovery/keys-check) и контрольный прогон 2026-11-26. Проверялся не
 * список моделей (`/v1beta/models` отдаёт их всем), а `generateContent`:
 * `/models` — это «модель существует», а не «у проекта есть квота».
 *
 * Диалект отказа различает два разных состояния, и это единственный способ их
 * различить:
 *   429 + `free_tier_requests … limit: 0` — у модели НУЛЕВАЯ квота на free tier:
 *     доступа нет ни одному free-tier проекту, нужен платный;
 *   429 + `limit: N>0` — квота есть, на сегодня выбрана (сменится по UTC).
 *
 * Таблица покрывает первое состояние. Второе — не «мёртвая модель», а
 * вычерпанная квота конкретного ключа, поэтому в таблицу не попадает.
 *
 * ЗНАЧЕНИЯ ВИДНЫ ПОЛЬЗОВАТЕЛЮ: они подставляются в `{reason}` уведомлений
 * (i18n.ts: deadOnSelect, deadObservedMarked, respDeadNote). Никаких внутренних
 * идентификаторов и дневниковых подробностей — только причина и дата пробы.
 */
export const DEAD_MODELS: Record<string, string> = {
  // Paid tier only на free tier: limit: 0 на всех 63 ключах.
  "gemini-4-neon": "paid tier only (free tier limit: 0, probed 2026-11-21)",
  "gemini-4-carbon": "paid tier only (free tier limit: 0, probed 2026-11-21)",
  "gemini-4-argon": "paid tier only (free tier limit: 0, probed 2026-11-21)",
  // Deep Research — платная ветка: на free tier нулевая квота у того же метрического семейства.
  "deep-research-preview-04-2026": "paid tier only (free tier limit: 0, probed 2026-11-26)",
  "deep-research-max-preview-04-2026": "paid tier only (free tier limit: 0, probed 2026-11-26)",
};
