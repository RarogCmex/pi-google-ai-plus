/**
 * Журнал транспорта: зачем он есть и что гарантирует.
 *
 * Проверки: событие пишется с временем и payload; битые строки не ломают
 * чтение; файл обрезается по потолку строк; хвост для статуса собирается
 * из последних событий; путь по умолчанию лежит в каталоге конфига пи
 * (не в репозитории и не в `~/.pi` жёстко).
 * Запуск: node test/transport-journal.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TRANSPORT_JOURNAL_FILE,
  formatTransportEvent,
  formatTransportTail,
  readTransportEvents,
  recordTransportEvent,
  transportJournalPath,
} from "../extensions/transport-journal.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-google-journal-"));
const path = join(dir, "journal.jsonl");

let tick = 0;
const now = (): Date => new Date(Date.UTC(2026, 11, 9, 4, 40, tick++));

try {
  /* ── 1. Запись и чтение ─────────────────────────────────────────────── */
  recordTransportEvent("rotation-overload", "503 «high demand»: повтор 1/5 через 5 с", { status: 503, attempt: 1 }, { path, now });
  recordTransportEvent("google-retry", "повтор 503 через 2 с", { status: 503, attempt: 1 }, { path, now });

  const events = readTransportEvents(10, path);
  assert.equal(events.length, 2, "два события записаны");
  assert.equal(events[0].stage, "rotation-overload");
  assert.equal((events[0].payload as { status?: number }).status, 503);
  assert.match(events[0].ts, /^2026-12-09T04:40:0\d/, "время берётся из источника, а не из Date.now");

  // Порядок — от старых к новым, лимит отрезает с головы.
  const lastOne = readTransportEvents(1, path);
  assert.equal(lastOne.length, 1);
  assert.equal(lastOne[0].stage, "google-retry", "лимит оставляет последнее событие");

  /* ── 2. Битые строки не ломают чтение ───────────────────────────────── */
  writeFileSync(path, `${readFileSync(path, "utf8")}{"не json"}\n\n{"stage":123}\n`);
  const survived = readTransportEvents(10, path);
  assert.equal(survived.length, 2, "шумные строки пропущены, события целы");

  /* ── 3. Обрезка по потолку ──────────────────────────────────────────── */
  rmSync(path, { force: true });
  for (let i = 0; i < 12; i++) {
    recordTransportEvent("google-response", `ответ ${400 + i}`, { status: 400 + i }, { path, now, maxBytes: 1, maxLines: 4 });
  }
  const trimmed = readTransportEvents(100, path);
  assert.equal(trimmed.length, 4, "после обрезки остаются последние строки");
  assert.deepEqual(
    trimmed.map((e) => (e.payload as { status?: number }).status),
    [408, 409, 410, 411],
    "обрезаются самые старые события",
  );

  /* ── 4. Хвост для статуса и формат события ──────────────────────────── */
  const tail = formatTransportTail(2, path);
  assert.ok(tail && tail.includes("410") && tail.includes("411"), `хвост содержит последние статусы: ${tail}`);
  assert.equal(tail.split("; ").length, 2, "по одному событию на элемент хвоста");
  assert.equal(formatTransportEvent({ ts: "2026-12-09T04:41:26.056Z", stage: "google-response", label: "ответ 503", payload: { status: 503 } }).endsWith("503 ответ 503"), true);
  assert.equal(formatTransportTail(2, join(dir, "нет-такого.jsonl")), undefined, "нет журнала — нет хвоста");
  assert.deepEqual(readTransportEvents(5, join(dir, "нет-такого.jsonl")), [], "нет файла — пустой список");

  /* ── 5. Путь по умолчанию — в каталоге конфига пи ────────────────────── */
  const defaultPath = transportJournalPath();
  assert.equal(defaultPath.endsWith(TRANSPORT_JOURNAL_FILE), true, defaultPath);
  assert.equal(defaultPath.includes("pi-google-ai-plus/test/"), false, "журнал не пишется в дерево репозитория");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("✓ transport-journal");
