import { PriceBook, type PriceRow } from "../pricing";
import { silentLogger } from "../logger";
import type { DeadLetter, InboundMessage, Offset, Row, Sink, TableName } from "../types";

let counter = 0;
export const uuid = (): string => `0192f3a4-0000-7000-8000-${String(++counter).padStart(12, "0")}`;
const START = "2026-11-20T10:00:00.000Z";
const END = "2026-11-20T10:00:01.000Z";

const envelope = (event_type: string, sentAt = "2026-11-20T10:00:02.000Z") => ({
  schema_version: "0.1",
  event_id: uuid(),
  event_type,
  sent_at: sentAt,
});

export const spanEvent = (
  traceId: string,
  data: Record<string, unknown> = {},
  sentAt?: string,
) => ({
  ...envelope("span", sentAt),
  data: {
    span_id: uuid(),
    trace_id: traceId,
    type: "generic",
    name: "step",
    start_time: START,
    end_time: END,
    status: "ok",
    ...data,
  },
});

export const llmSpanEvent = (
  traceId: string,
  llm: Record<string, unknown>,
  data: Record<string, unknown> = {},
) =>
  spanEvent(traceId, {
    type: "llm",
    llm: { model: "gpt-4o-mini", provider: "openai", ...llm },
    ...data,
  });

export const traceEvent = (traceId: string, data: Record<string, unknown> = {}) => ({
  ...envelope("trace"),
  data: { trace_id: traceId, name: "demo", start_time: START, end_time: END, ...data },
});

export const evalEvent = (traceId: string) => ({
  ...envelope("eval_result"),
  data: { eval_id: uuid(), trace_id: traceId, name: "relevance", score: 0.9 },
});

/** The message value exactly as the ingest API publishes it. */
export const stored = (event: object, tenantId = "tenant-acme") =>
  JSON.stringify({ ...event, tenant_id: tenantId, received_at: "2026-11-20T10:00:03.000Z" });

let offsets: Record<number, number> = {};
export const resetOffsets = () => {
  offsets = {};
};
export function message(
  event: object | string,
  partition = 0,
  tenantId = "tenant-acme",
): InboundMessage {
  const offset = offsets[partition] ?? 0;
  offsets[partition] = offset + 1;
  const traceId =
    typeof event === "object"
      ? (event as { data?: { trace_id?: string } }).data?.trace_id
      : undefined;
  return {
    topic: "events",
    partition,
    offset: String(offset),
    key: traceId ?? null,
    value: typeof event === "string" ? event : stored(event, tenantId),
  };
}

export const defaultPrices = (): PriceRow[] => [
  {
    id: 1,
    provider: "openai",
    modelPrefix: "gpt-4o-mini",
    inputMicrosPerMillion: 150_000,
    outputMicrosPerMillion: 600_000,
    effectiveFrom: new Date("2024-01-01T00:00:00Z"),
  },
  {
    id: 2,
    provider: "openai",
    modelPrefix: "gpt-4o",
    inputMicrosPerMillion: 2_500_000,
    outputMicrosPerMillion: 10_000_000,
    effectiveFrom: new Date("2024-01-01T00:00:00Z"),
  },
];

export const prices = (rows: PriceRow[] = defaultPrices()) => {
  const book = new PriceBook(undefined, silentLogger);
  book.setRows(rows);
  return book;
};

/** In-memory stand-in for ClickHouse that behaves like ReplacingMergeTree(sent_at). */
export class FakeWarehouse implements Sink {
  readonly raw: Record<TableName, Row[]> = { spans: [], traces: [], evals: [] };
  readonly calls: Array<{ table: TableName; rows: number }> = [];
  inserting = 0;
  maxConcurrent = 0;
  delayMs = 0;
  /** Return an error to make this insert fail. */
  failure?: (table: TableName, rows: Row[], callNumber: number) => Error | undefined;

  async insert(table: TableName, rows: Row[]): Promise<void> {
    this.inserting++;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.inserting);
    try {
      if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      const error = this.failure?.(table, rows, this.calls.length + 1);
      this.calls.push({ table, rows: rows.length });
      if (error) throw error;
      this.raw[table].push(...rows);
    } finally {
      this.inserting--;
    }
  }

  /** What a query with FINAL would return: one row per key, the highest sent_at wins. */
  collapsed(table: TableName): Row[] {
    const keyOf = (row: Row) =>
      table === "spans"
        ? `${row.tenant_id}|${row.trace_id}|${row.span_id}`
        : table === "traces"
          ? `${row.tenant_id}|${row.trace_id}`
          : `${row.tenant_id}|${row.trace_id}|${row.eval_id}`;
    const winners = new Map<string, Row>();
    for (const row of this.raw[table]) {
      const current = winners.get(keyOf(row));
      if (!current || Date.parse(String(row.sent_at)) >= Date.parse(String(current.sent_at))) {
        winners.set(keyOf(row), row);
      }
    }
    return [...winners.values()];
  }
}

export class FakeCommitter {
  readonly commits: Offset[][] = [];
  fail = false;
  constructor(private readonly log?: string[]) {}
  async commit(offsets: Offset[]): Promise<void> {
    this.log?.push("commit");
    if (this.fail) throw new Error("commit failed");
    this.commits.push(offsets);
  }
}

export class FakeDlq {
  readonly letters: DeadLetter[] = [];
  failuresLeft = 0;
  async send(letters: DeadLetter[]): Promise<void> {
    if (this.failuresLeft > 0) {
      this.failuresLeft--;
      throw new Error("dlq unavailable");
    }
    this.letters.push(...letters);
  }
}

export const clickhouseError = (code: string, message = "ClickHouse error"): Error =>
  Object.assign(new Error(message), { code });
export const networkError = (): Error =>
  Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
