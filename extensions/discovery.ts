/**
 * Живое обнаружение моделей NIM (тикет 12): чистый разбор `GET /v1beta/models`,
 * фильтр не-чат моделей и классификация против известного каталога.
 * Сетевые запросы и запись оверрайдов — во входной точке и файловом слое.
 */

export interface LiveModel {
  /** Голый id без префикса `models/` (так его ждёт пи). */
  id: string;
  /** Человеческое имя из ответа (`displayName`) — попадает в карточку. */
  displayName?: string;
  /** Предел входа в токенах из ответа. */
  inputTokenLimit?: number;
  /** Предел выхода в токенах из ответа. */
  outputTokenLimit?: number;
  /** `thinking` из ответа: модель умеет reasoning. */
  thinking?: boolean;
  /** Методы, которые Google разрешает этой модели. */
  methods: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Разбор ответа `GET /v1beta/models` Generative Language API:
 * `{models: [{name: "models/gemini-4-hydrogen", displayName, inputTokenLimit,
 * outputTokenLimit, supportedGenerationMethods: ["generateContent", …],
 * thinking: true}]}`.
 *
 * Имена приходят с префиксом `models/` — пи ждёт голый id, поэтому префикс
 * срезается здесь. Записи без `name` пропускаются, дубликаты схлопываются,
 * любой мусор даёт пустой список без исключений.
 */
export function parseModelsResponse(payload: unknown): LiveModel[] {
  const items = isRecord(payload) && Array.isArray(payload.models) ? payload.models : Array.isArray(payload) ? payload : [];
  const seen = new Set<string>();
  const out: LiveModel[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const rawName = item.name;
    if (typeof rawName !== "string") continue;
    const id = rawName.replace(/^models\//, "").trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      displayName: typeof item.displayName === "string" ? item.displayName : undefined,
      inputTokenLimit: typeof item.inputTokenLimit === "number" ? item.inputTokenLimit : undefined,
      outputTokenLimit: typeof item.outputTokenLimit === "number" ? item.outputTokenLimit : undefined,
      thinking: item.thinking === true,
      methods: Array.isArray(item.supportedGenerationMethods)
        ? item.supportedGenerationMethods.filter((m): m is string => typeof m === "string")
        : [],
    });
  }
  return out;
}

/**
 * Чат-модель = Google разрешает ей `generateContent`, и это не заведомо
 * не-чат семейство. Два независимых фильтра, потому что каждый по
 * отдельности врёт: `supportedGenerationMethods` — истина сервера (embedding/
 * aqa/imagen её не имеют), а лексика ловит модели, у которых метод есть, но
 * как чат-ассистент они бесполезны.
 */
const NON_CHAT_PATTERNS: RegExp[] = [
  /embed/i,
  /^text-embedding/,
  /^gemini-embedding/,
  /-aqa$/,
  /imagen/i,
  // Картиночные модели Gemini отвечают на generateContent, но чат из них не
  // получается (в ответе картинка, не текст): `gemini-2.5-flash-image`
  // («Nano Banana»), `gemini-3-pro-image-preview`.
  /-image(-|$)/i,
  /lyria/i,
  /transcribe/i,
  /-live(-|$)/i,
  /\bgenie\b/i,
  /\baqa\b/i,
  /decision/i,
  /nano.?banana/i,
  /veo/i,
  /tts/i,
  /native-audio/i,
  /live-/i,
  /robotics/i,
  /computer-use/i,
  /deep-research/i,
];

export function isChatModel(id: string, methods?: string[]): boolean {
  if (methods && methods.length > 0 && !methods.includes("generateContent")) return false;
  return !NON_CHAT_PATTERNS.some((pattern) => pattern.test(id));
}

/**
 * Семейства, которые расширение готово добавить в каталог само. Остальные
 * «новые чат-модели» (agent-эндпоинты вроде `antigravity-*`, классификаторы,
 * музыка/речь, world-модели) живые и отвечают на `generateContent`, но
 * карточку им писать вслепую нельзя: цены, контекст и модальности у них не
 * выводятся из одного списка. Такие id показываются как кандидаты, а не
 * добавляются — «три состояния» вместо догадки.
 */
const ADDABLE_FAMILY = [
  /^gemini-\d+(\.\d+)?-(flash|pro|lite|omni|hydrogen|neon|carbon|argon|helium)/i,
  /^gemini-(flash|pro|lite|omni)-/i,
  // Элементные кодовые имена без номера версии: так пишет Google с helium.
  /^gemini-(helium|hydrogen|neon|carbon|argon)$/i,
  /^gemma-/i,
];

/**
 * Живые алиасы известных моделей: тот же эндпоинт под другим именем. Карточку
 * им не пишем и добавлять не даём. `gemini-4-helium` отвечает
 * `modelVersion: gemini-helium` (research/07) — это не модель, а второе имя;
 * собственная карточка на него жила в пакете до 2026-12-25 и стала вторым id
 * того же эндпоинта, а голая `{id}` из обнаружения заменила бы полноценную
 * карточку дефолтами пи (`128k`/`16384`, без `thinkingLevelMap`, без `compat` —
 * research/08). Поэтому такие id считаются известными: не «новые» и не
 * «кандидаты». Google уберёт алиас — запись просто перестанет встречаться в
 * живом списке, ничего не сломается.
 */
const KNOWN_ALIASES = ["gemini-4-helium"];

export function isAddableFamily(id: string): boolean {
  return ADDABLE_FAMILY.some((pattern) => pattern.test(id));
}

export interface DiscoverySummary {
  /** Всего моделей в живом списке. */
  live: number;
  /** Живые чат-модели. */
  chat: string[];
  /** Живые не-чат модели (отсеяны). */
  nonChat: string[];
  /** Живые чат-модели, которых нет в известном каталоге и в списке мёртвых. */
  newChat: string[];
  /** Известные (базовые) модели, отсутствующие в живом списке и не помеченные мёртвыми. */
  missingKnown: string[];
}

export interface KnownCatalog {
  /** Модели, уже известные пи (база + добавленные оверрайдами). */
  baseIds: Iterable<string>;
  /** Помеченные мёртвыми (статический список и прежние обнаружения). */
  deadIds: Iterable<string>;
}

/** Классификация живого списка против известного каталога. */
export function classifyDiscovery(live: LiveModel[], known: KnownCatalog): DiscoverySummary {
  const base = new Set(known.baseIds);
  const dead = new Set(known.deadIds);
  // Алиасы известны независимо от `baseIds`: вызывающие смотрят в разные
  // каталоги (команда — в живой реестр, скрипт — в файл пи), а правило одно.
  const aliases = new Set(KNOWN_ALIASES);

  const chat: string[] = [];
  const nonChat: string[] = [];
  const newChat: string[] = [];
  const liveIds = new Set<string>();

  for (const model of live) {
    liveIds.add(model.id);
    if (!isChatModel(model.id)) {
      nonChat.push(model.id);
      continue;
    }
    chat.push(model.id);
    if (!base.has(model.id) && !dead.has(model.id) && !aliases.has(model.id)) newChat.push(model.id);
  }

  const missingKnown: string[] = [];
  for (const id of base) {
    if (!liveIds.has(id) && !dead.has(id)) missingKnown.push(id);
  }

  return { live: live.length, chat, nonChat, newChat, missingKnown };
}
