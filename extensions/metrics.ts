/**
 * Шов: сессионные метрики транспортного слоя (тикет 20) — чистый счётчик,
 * без пи и сети. Питается из коллбэков диспетчера (наблюдатель ответов,
 * прозрачные повторы, ротация ключей) и форматирует компактную сводку.
 */

export interface MetricsSnapshot {
  /** Ответы NIM по HTTP-статусам (наблюдатель диспетчера). */
  responses: Map<number, number>;
  /** Прозрачные транспортные повторы (тикет 14). */
  retries: number;
  /** Прозрачные повторы in-band ошибки перегрузки (тикет 29). */
  geoBlocks: number;
  /** Переключения ключей пула (тикет 15). */
  keySwitches: number;
  /** Ключи, исключённые до конца сессии (401/403). */
  deadKeys: number;
  /** Ожидания отката кулдауна (все ключи в кулдауне). */
  cooldownWaits: number;
  /** Смены pin прокси между последовательными nvidia-dispatch (spec proxy-pool). */
  proxySwitches: number;
  /** Таймауты запроса на маршруте «модель × выход» — поставлены на обход (исследование 10, §3). */
  routeTimeouts: number;
  /** Оборванные потоки: NIM закончил SSE без finish_reason после исчерпания повторов пи. */
  truncatedStreams: number;
  /** Дегенеративные ответы при HTTP 200: коллапс, утечка токена, пустой ответ (исследование 06). */
  degenerateResponses: number;
  /** Компакции, запущенные лимитом плагина (research/06). */
  contextCompactions: number;
}

export class SessionMetrics {
  private responses = new Map<number, number>();
  retries = 0;
  geoBlocks = 0;
  keySwitches = 0;
  deadKeys = 0;
  cooldownWaits = 0;
  proxySwitches = 0;
  routeTimeouts = 0;
  truncatedStreams = 0;
  degenerateResponses = 0;
  contextCompactions = 0;

  noteResponse(status: number): void {
    this.responses.set(status, (this.responses.get(status) ?? 0) + 1);
  }

  snapshot(): MetricsSnapshot {
    return {
      responses: new Map(this.responses),
      retries: this.retries,
      geoBlocks: this.geoBlocks,
      keySwitches: this.keySwitches,
      deadKeys: this.deadKeys,
      cooldownWaits: this.cooldownWaits,
      proxySwitches: this.proxySwitches,
      routeTimeouts: this.routeTimeouts,
      truncatedStreams: this.truncatedStreams,
      degenerateResponses: this.degenerateResponses,
      contextCompactions: this.contextCompactions,
    };
  }

  /** Всего наблюденных ответов. */
  totalResponses(): number {
    let total = 0;
    for (const n of this.responses.values()) total += n;
    return total;
  }

  /**
   * Компактная строка: "78 ответа (200×74, 429×3, 404×1); повторы 3;
   * переключений ключей 2; мёртвых ключей 1". Нулевые группы опускаются.
   * Заголовок и подписи групп отдаёт вызывающий код (i18n) — здесь только данные.
   */
  formatParts(): { responses: string[]; groups: Array<{ kind: string; value: number }> } {
    const statuses = [...this.responses.entries()].sort((a, b) => a[0] - b[0]);
    const responses = statuses.map(([status, n]) => `${status}×${n}`);
    const groups: Array<{ kind: string; value: number }> = [];
    if (this.retries > 0) groups.push({ kind: "retries", value: this.retries });
    if (this.geoBlocks > 0) groups.push({ kind: "geoBlocks", value: this.geoBlocks });
    if (this.keySwitches > 0) groups.push({ kind: "keySwitches", value: this.keySwitches });
    if (this.deadKeys > 0) groups.push({ kind: "deadKeys", value: this.deadKeys });
    if (this.cooldownWaits > 0) groups.push({ kind: "cooldownWaits", value: this.cooldownWaits });
    if (this.proxySwitches > 0) groups.push({ kind: "proxySwitches", value: this.proxySwitches });
    if (this.routeTimeouts > 0) groups.push({ kind: "routeTimeouts", value: this.routeTimeouts });
    if (this.truncatedStreams > 0) groups.push({ kind: "truncatedStreams", value: this.truncatedStreams });
    if (this.degenerateResponses > 0) groups.push({ kind: "degenerateResponses", value: this.degenerateResponses });
    if (this.contextCompactions > 0) groups.push({ kind: "contextCompactions", value: this.contextCompactions });
    return { responses, groups };
  }
}
