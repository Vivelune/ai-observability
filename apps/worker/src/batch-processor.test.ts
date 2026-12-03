import { beforeEach, describe, expect, it } from "vitest";
import { BatchProcessor, type ProcessorOptions } from "./batch-processor";
import { silentLogger } from "./logger";
import {
  FakeCommitter,
  FakeDlq,
  FakeWarehouse,
  clickhouseError,
  evalEvent,
  llmSpanEvent,
  message,
  networkError,
  prices,
  resetOffsets,
  spanEvent,
  traceEvent,
  uuid,
} from "./testing/builders";

const options: ProcessorOptions = {
  maxEvents: 1000,
  maxRetries: 3,
  retryBaseMs: 100,
  retryMaxMs: 1000,
};

function setup(overrides: Partial<ProcessorOptions> = {}) {
  const log: string[] = [];
  const warehouse = new FakeWarehouse();
  const committer = new FakeCommitter(log);
  const dlq = new FakeDlq();
  const sleeps: number[] = [];
  const original = warehouse.insert.bind(warehouse);
  warehouse.insert = async (table, rows) => {
    log.push(`insert:${table}`);
    return original(table, rows);
  };
  const processor = new BatchProcessor(
    { ...options, ...overrides },
    {
      sink: warehouse,
      committer,
      dlq,
      prices: prices(),
      logger: silentLogger,
      // Records the delay but still yields to the event loop, so an endless outage cannot starve a test.
      sleep: (ms) => {
        sleeps.push(ms);
        return new Promise<void>((resolve) => setImmediate(resolve));
      },
      random: () => 1,
    },
  );
  return { processor, warehouse, committer, dlq, sleeps, log };
}

beforeEach(() => resetOffsets());

describe("batching", () => {
  it("writes thousands of rows in ONE insert, then commits", async () => {
    const { processor, warehouse, committer } = setup({ maxEvents: 3000 });
    const trace = uuid();
    for (let i = 0; i < 3000; i++) await processor.add(message(spanEvent(trace)));
    expect(warehouse.calls).toEqual([{ table: "spans", rows: 3000 }]);
    expect(committer.commits).toHaveLength(1);
    expect(processor.stats).toMatchObject({ consumed: 3000, spans: 3000, batches: 1 });
  });

  it("does not flush before the buffer is full, and flushes a partial batch on demand", async () => {
    const { processor, warehouse } = setup({ maxEvents: 10 });
    for (let i = 0; i < 3; i++) await processor.add(message(spanEvent(uuid())));
    expect(warehouse.calls).toHaveLength(0);
    expect(processor.buffered).toBe(3);
    await processor.flush();
    expect(warehouse.calls).toEqual([{ table: "spans", rows: 3 }]);
    expect(processor.buffered).toBe(0);
  });

  it("sends each event type to its own table", async () => {
    const { processor, warehouse } = setup();
    const trace = uuid();
    for (const event of [spanEvent(trace), traceEvent(trace), evalEvent(trace), spanEvent(trace)]) {
      await processor.add(message(event));
    }
    await processor.flush();
    expect(warehouse.calls).toEqual([
      { table: "spans", rows: 2 },
      { table: "traces", rows: 1 },
      { table: "evals", rows: 1 },
    ]);
  });

  it("never runs two flushes at the same time", async () => {
    const { processor, warehouse } = setup();
    warehouse.delayMs = 10;
    await processor.add(message(spanEvent(uuid())));
    const first = processor.flush();
    await processor.add(message(spanEvent(uuid())));
    const second = processor.flush();
    await Promise.all([first, second]);
    expect(warehouse.maxConcurrent).toBe(1);
    expect(warehouse.raw.spans).toHaveLength(2);
  });

  it("computes cost while writing", async () => {
    const { processor, warehouse } = setup();
    await processor.add(message(llmSpanEvent(uuid(), { input_tokens: 1000, output_tokens: 500 })));
    await processor.flush();
    expect(warehouse.raw.spans[0]).toMatchObject({ cost_micro_usd: 450, pricing_version: 1 });
  });
});

describe("offsets are committed only after the insert", () => {
  it("commits the next offset per partition, after every insert", async () => {
    const { processor, committer, log } = setup();
    const trace = uuid();
    await processor.add(message(spanEvent(trace), 0));
    await processor.add(message(spanEvent(trace), 0));
    await processor.add(message(traceEvent(trace), 0));
    await processor.add(message(spanEvent(uuid()), 1));
    await processor.flush();

    expect(committer.commits[0]).toEqual([
      { topic: "events", partition: 0, offset: "3" },
      { topic: "events", partition: 1, offset: "1" },
    ]);
    expect(log).toEqual(["insert:spans", "insert:traces", "commit"]);
  });

  it("does not commit while ClickHouse is down, and retries with growing delays", async () => {
    const { processor, warehouse, committer, dlq, sleeps } = setup({ maxRetries: 2 });
    warehouse.failure = (_t, _r, n) => (n <= 6 ? networkError() : undefined);
    await processor.add(message(spanEvent(uuid())));
    await processor.flush();

    // 6 failures is more than maxRetries (2), yet nothing was dead-lettered: an outage is not bad data.
    expect(warehouse.raw.spans).toHaveLength(1);
    expect(dlq.letters).toHaveLength(0);
    expect(committer.commits).toHaveLength(1);
    expect(processor.stats.insertRetries).toBe(6);
    expect(sleeps).toEqual([100, 200, 400, 800, 1000, 1000]); // exponential, capped at retryMaxMs
  });

  it("keeps the batch (uncommitted) if the worker is stopped during an outage", async () => {
    const { processor, warehouse, committer } = setup();
    warehouse.failure = () => networkError();
    await processor.add(message(spanEvent(uuid())));
    const flushing = processor.flush();
    await new Promise((resolve) => setTimeout(resolve, 5));
    processor.stop();
    await expect(flushing).rejects.toThrow("stopping");
    expect(committer.commits).toHaveLength(0);
    expect(processor.buffered).toBe(1); // still held, never lost
  });

  it("survives a failed commit: Kafka redelivers and duplicates collapse", async () => {
    const { processor, warehouse, committer } = setup();
    committer.fail = true;
    await processor.add(message(spanEvent(uuid())));
    await expect(processor.flush()).resolves.toBeUndefined();
    expect(warehouse.raw.spans).toHaveLength(1);
  });
});

describe("what happens if the consumer dies mid-batch", () => {
  it("re-reads the uncommitted batch and the duplicates collapse", async () => {
    const warehouse = new FakeWarehouse();
    const trace = uuid();
    const messages = [
      message(spanEvent(trace)),
      message(spanEvent(trace)),
      message(traceEvent(trace)),
    ];

    // Consumer A inserts the spans, then the process is killed while inserting the traces,
    // before any offset was committed.
    const crashing: BatchProcessor = new BatchProcessor(options, {
      sink: {
        insert: async (table, rows) => {
          if (table === "traces") {
            crashing.stop(); // the process is gone: nothing more is written or committed
            throw new Error("process killed");
          }
          return warehouse.insert(table, rows);
        },
      },
      committer: new FakeCommitter(),
      dlq: new FakeDlq(),
      prices: prices(),
      logger: silentLogger,
      sleep: async () => undefined,
    });
    for (const m of messages) await crashing.add(m);
    await expect(crashing.flush()).rejects.toThrow("stopping");
    expect(warehouse.raw.spans).toHaveLength(2);

    // Consumer B takes over the partition. Kafka starts it at the last committed offset, which
    // is the beginning, so it receives the very same messages again.
    const committer = new FakeCommitter();
    const recovered = new BatchProcessor(options, {
      sink: warehouse,
      committer,
      dlq: new FakeDlq(),
      prices: prices(),
      logger: silentLogger,
    });
    for (const m of messages) await recovered.add(m);
    await recovered.flush();

    expect(warehouse.raw.spans).toHaveLength(4); // the same two spans now exist twice on disk
    expect(warehouse.collapsed("spans")).toHaveLength(2); // ...and ClickHouse collapses them to two
    expect(warehouse.collapsed("traces")).toHaveLength(1);
    expect(committer.commits).toHaveLength(1);
  });

  it("keeps the newest version of a span when an old update is redelivered late", async () => {
    const warehouse = new FakeWarehouse();
    const trace = uuid();
    const span = spanEvent(
      trace,
      { status: "running", end_time: undefined },
      "2026-11-20T10:00:01.000Z",
    );
    const finished = {
      ...span,
      event_id: uuid(),
      sent_at: "2026-11-20T10:00:05.000Z",
      data: { ...span.data, status: "ok", end_time: "2026-11-20T10:00:04.000Z" },
    };
    const processor = new BatchProcessor(options, {
      sink: warehouse,
      committer: new FakeCommitter(),
      dlq: new FakeDlq(),
      prices: prices(),
      logger: silentLogger,
    });
    for (const event of [span, finished, span]) await processor.add(message(event));
    await processor.flush();
    expect(warehouse.collapsed("spans")).toHaveLength(1);
    expect(warehouse.collapsed("spans")[0]).toMatchObject({ status: "ok", duration_ms: 4000 });
  });
});

describe("dead letters", () => {
  it("sends a message that is not an event to the dead-letter topic without inserting it", async () => {
    const { processor, warehouse, dlq, committer } = setup();
    await processor.add(message(spanEvent(uuid())));
    await processor.add(message("this is not json"));
    await processor.flush();
    expect(warehouse.raw.spans).toHaveLength(1);
    expect(dlq.letters).toHaveLength(1);
    expect(dlq.letters[0]).toMatchObject({
      code: "invalid_message",
      source: { value: "this is not json" },
    });
    expect(committer.commits[0][0].offset).toBe("2"); // the bad message is committed too, so it is not re-read
  });

  it("isolates a poisoned row by splitting the batch, and inserts the rest", async () => {
    const { processor, warehouse, dlq, committer } = setup({ maxRetries: 3 });
    warehouse.failure = (_t, rows) =>
      rows.some((row) => row.name === "POISON")
        ? clickhouseError("27", "Cannot parse input")
        : undefined;
    const trace = uuid();
    for (let i = 0; i < 7; i++) await processor.add(message(spanEvent(trace)));
    await processor.add(message(spanEvent(trace, { name: "POISON" })));
    for (let i = 0; i < 8; i++) await processor.add(message(spanEvent(trace)));
    await processor.flush();

    expect(warehouse.raw.spans).toHaveLength(15);
    expect(dlq.letters).toHaveLength(1);
    expect(dlq.letters[0]).toMatchObject({ code: "insert_failed", reason: "Cannot parse input" });
    expect(dlq.letters[0].source.offset).toBe("7");
    expect(committer.commits[0]).toEqual([{ topic: "events", partition: 0, offset: "16" }]);
    // 3 whole-batch attempts, then a handful of single attempts while splitting: nowhere near 16 x retries.
    expect(warehouse.calls.length).toBeLessThan(15);
  });

  it("keeps retrying the dead-letter topic until it accepts, before committing", async () => {
    const { processor, dlq, committer, sleeps } = setup();
    dlq.failuresLeft = 2;
    await processor.add(message("garbage"));
    await processor.flush();
    expect(dlq.letters).toHaveLength(1);
    expect(sleeps).toHaveLength(2);
    expect(committer.commits).toHaveLength(1);
  });
});
