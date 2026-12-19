// Тесты шва живого обнаружения: разбор ответа `GET /v1beta/models`
// Generative Language API, фильтр не-чат моделей, классификация против
// известного каталога. Фикстуры — форма ответа Google (проба 2026-11-26).
import assert from "node:assert";
import { parseModelsResponse, isChatModel, isAddableFamily, classifyDiscovery, type LiveModel } from "../extensions/discovery.ts";

// 1. parseModelsResponse: форма Google, префикс `models/`, мусор, дубликаты.
{
  const googleShape = {
    models: [
      {
        name: "models/gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
        inputTokenLimit: 1048576,
        outputTokenLimit: 65536,
        supportedGenerationMethods: ["generateContent", "countTokens"],
        thinking: true,
      },
      {
        name: "models/text-embedding-005",
        displayName: "Text Embedding 005",
        inputTokenLimit: 2048,
        outputTokenLimit: 1,
        supportedGenerationMethods: ["embedContent", "countTokens"],
      },
    ],
  };
  assert.deepEqual(parseModelsResponse(googleShape), [
    {
      id: "gemini-4-hydrogen",
      displayName: "Gemini 4 Hydrogen",
      inputTokenLimit: 1048576,
      outputTokenLimit: 65536,
      thinking: true,
      methods: ["generateContent", "countTokens"],
    },
    {
      id: "text-embedding-005",
      displayName: "Text Embedding 005",
      inputTokenLimit: 2048,
      outputTokenLimit: 1,
      thinking: false,
      methods: ["embedContent", "countTokens"],
    },
  ]);

  // Мусор → пустой список, без исключений
  assert.deepEqual(parseModelsResponse(null), []);
  assert.deepEqual(parseModelsResponse("не объект"), []);
  assert.deepEqual(parseModelsResponse({}), []);
  assert.deepEqual(parseModelsResponse({ models: 42 }), []);

  // Записи без name пропускаются; дубликаты схлопываются
  const messy = { models: [{ name: "models/a" }, { displayName: "нет имени" }, { name: "models/a" }, { name: "" }] };
  assert.deepEqual(parseModelsResponse(messy), [
    { id: "a", displayName: undefined, inputTokenLimit: undefined, outputTokenLimit: undefined, thinking: false, methods: [] },
  ]);
}

// 2. isChatModel: методы и лексика.
{
  const nonChat: Array<[string, string[]]> = [
    ["text-embedding-005", ["embedContent", "countTokens"]],
    ["gemini-embedding-001", ["embedContent"]],
    ["imagen-4.0-generate-001", ["predict"]],
    ["veo-3.1-generate-preview", ["predictLongRunning"]],
    ["gemini-2.5-flash-preview-tts", ["generateContent"]],
    ["gemini-2.5-flash-native-audio-preview", ["generateContent"]],
    ["gemini-live-2.5-flash", ["bidiGenerateContent"]],
    ["deep-research-preview-04-2026", ["generateContent"]],
    ["gemma-4-31b-it-aqa", ["generateAnswer"]],
    ["gemini-2.5-flash-image", ["generateContent"]],
    ["gemini-3-pro-image-preview", ["generateContent"]],
  ];
  for (const [id, methods] of nonChat) assert.equal(isChatModel(id, methods), false, `должен быть отсеян: ${id}`);

  const chat: Array<[string, string[]]> = [
    ["gemini-4-hydrogen", ["generateContent", "countTokens"]],
    ["gemini-3.5-flash-lite", ["generateContent"]],
    ["gemma-4-31b-it", ["generateContent"]],
    ["gemini-4-neon", ["generateContent"]],
    // без списка методов — решает только лексика
    ["gemini-flash-latest", []],
  ];
  for (const [id, methods] of chat) assert.equal(isChatModel(id, methods), true, `должен остаться: ${id}`);
}

// 2b. isAddableFamily: карточку пишем только известным семействам.
{
  const addable = ["gemini-3.1-flash-lite-preview", "gemini-4-hydrogen", "gemini-omni-1.2-flash", "gemini-flash-latest", "gemma-4-31b-it", "gemini-helium", "gemini-4-helium"];
  for (const id of addable) assert.equal(isAddableFamily(id), true, `должно добавляться: ${id}`);
  // Живые и чат-подобные, но карточку вслепую писать нельзя.
  const candidates = ["antigravity-preview-latest", "gemini-decision-1", "custom-agent-preview"];
  for (const id of candidates) assert.equal(isAddableFamily(id), false, `не должно добавляться само: ${id}`);
}

// 3. classifyDiscovery: новые чат-модели и пропавшие известные.
{
  const live: LiveModel[] = [
    { id: "gemini-4-hydrogen", methods: [] }, // известен (база) — не новый
    { id: "gemini-4-titan", methods: [] }, // живой чат, не в базе → новый
    { id: "text-embedding-005", methods: ["embedContent"] }, // не-чат → отсеян
    { id: "gemini-4-uranium", methods: [] }, // новый чат
  ];
  const summary = classifyDiscovery(live, {
    baseIds: ["gemini-4-hydrogen", "gemini-4-neon"],
    deadIds: ["gemini-4-carbon"],
  });
  assert.equal(summary.live, 4);
  assert.deepEqual([...summary.chat].sort(), ["gemini-4-hydrogen", "gemini-4-titan", "gemini-4-uranium"]);
  assert.deepEqual(summary.nonChat, ["text-embedding-005"]);
  assert.deepEqual([...summary.newChat].sort(), ["gemini-4-titan", "gemini-4-uranium"]);
  // neon в базе, но не пришёл в живом списке и не помечен мёртвым → подозреваемый
  assert.deepEqual(summary.missingKnown, ["gemini-4-neon"]);
}

// 4. Известно-мёртвые не попадают в подозреваемые; мёртвые в живых не помечаются новыми.
{
  const live: LiveModel[] = [{ id: "gemini-4-carbon", methods: [] }];
  const summary = classifyDiscovery(live, {
    baseIds: ["gemini-4-carbon"],
    deadIds: ["gemini-4-carbon"],
  });
  assert.deepEqual(summary.newChat, []);
  assert.deepEqual(summary.missingKnown, []);
}

console.log("discovery: все проверки прошли");
