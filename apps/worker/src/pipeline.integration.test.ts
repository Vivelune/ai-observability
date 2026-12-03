import "reflect-metadata";
import type { ClickHouseClient } from "@clickhouse/client";
import type { INestApplication } from "@nestjs/common";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Observe } from "../../../packages/sdk/src/index";
import { createTestApp } from "../../ingest/src/testing/harness";
import { BatchProcessor } from "./batch-processor";
import { ClickHouseSink, createClickHouseClient } from "./clickhouse-sink";
import { silentLogger } from "./logger";
import { migrate } from "./migrate";
import {
  FakeCommitter,
  FakeDlq,
  evalEvent,
  llmSpanEvent,
  message,
  prices,
  resetOffsets,
  spanEvent,
  uuid,
} from "./testing/builders";
import type { InboundMessage, Sink } from "./types";

// Runs only against a real ClickHouse:
//   TEST_CLICKHOUSE_URL=http://localhost:8123 [TEST_CLICKHOUSE_USER=aiobs TEST_CLICKHOUSE_PASSWORD=aiobs_dev] pnpm test
const url = process.env.TEST_CLICKHOUSE_URL;
const username = process.env.TEST_CLICKHOUSE_USER ?? "default";
const password = process.env.TEST_CLICKHOUSE_PASSWORD ?? "";
const database = `aiobs_it_${Date.now()}`;
const options = { maxEvents: 100_000, maxRetries: 2, retryBaseMs: 5, retryMaxMs: 20 };

describe.skipIf(!url)("SDK -> ingest API -> worker -> real ClickHouse", () => {
  let client: ClickHouseClient;
  let sink: ClickHouseSink;
  const committer = new FakeCommitter();

  const processorFor = (target: Sink = sink, dlq = new FakeDlq()) => ({
    dlq,
    processor: new BatchProcessor(options, {
      sink: target,
      committer,
      dlq,
      prices: prices(),
      logger: silentLogger,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
    }),
  });

  const query = async <T>(sql: string, params: Record<string, unknown> = {}): Promise<T[]> => {
    const result = await client.query({ query: sql, query_params: params, format: "JSONEachRow" });
    return result.json<T>();
  };

  beforeAll(async () => {
    const config = { url: url!, username, password, database: "default" };
    const admin = createClickHouseClient(config);
    await admin.command({ query: `CREATE DATABASE ${database}` });
    await admin.close();
    client = createClickHouseClient({ ...config, database });
    sink = new ClickHouseSink(client);
    await migrate(client, join(process.cwd(), "apps/worker/sql/clickhouse"));
  }, 60_000);

  afterAll(async () => {
    const admin = createClickHouseClient({ url: url!, username, password, database: "default" });
    await admin.command({ query: `DROP DATABASE IF EXISTS ${database}` });
    await admin.close();
    await client.close();
  });

  it("stores what the real SDK sent through the real ingest API, and a trace lookup is fast", async () => {
    const ctx = await createTestApp();
    const app: INestApplication = ctx.app;
    await app.listen(0);
    const port = (app.getHttpServer().address() as AddressInfo).port;

    const obs = new Observe({
      apiKey: ctx.keys.acme,
      endpoint: `http://127.0.0.1:${port}`,
      exitHooks: false,
    });
    let traceId = "";
    await obs.trace(
      "invoice-extract",
      async (t) => {
        traceId = t.traceId;
        await obs.span("retrieve", async () => {}, { type: "retrieval" });
        await obs.span(
          "answer",
          async (s) =>
            s.setLlm({
              model: "gpt-4o-mini-2024-07-18",
              provider: "openai",
              input: [{ role: "user", content: "hi" }],
              output: "hello",
              inputTokens: 1000,
              outputTokens: 500,
            }),
          { type: "llm" },
        );
      },
      { userId: "user-1", tags: ["prod"] },
    );
    await obs.shutdown();
    await app.close();

    // Whatever the API published to Kafka is what the worker now reads.
    resetOffsets();
    const inbound: InboundMessage[] = ctx.producer.sent.map((m, i) => ({
      topic: "events",
      partition: 0,
      offset: String(i),
      key: m.key,
      value: m.value,
    }));
    expect(inbound).toHaveLength(3);
    const { processor, dlq } = processorFor();
    for (const m of inbound) await processor.add(m);
    await processor.flush();
    expect(dlq.letters).toHaveLength(0);

    const started = performance.now();
    const spans = await query<{
      name: string;
      type: string;
      cost_micro_usd: string;
      model: string;
      input_format: string;
    }>(
      `SELECT name, type, cost_micro_usd, model, input_format FROM spans FINAL
        WHERE tenant_id = {tenant:String} AND trace_id = {trace:UUID} ORDER BY start_time`,
      { tenant: "tenant-acme", trace: traceId },
    );
    const lookupMs = performance.now() - started;
    // Two spans can start in the same millisecond, so do not depend on their order.
    expect(spans.map((s) => s.name).sort()).toEqual(["answer", "retrieve"]);
    expect(spans.find((s) => s.name === "answer")).toMatchObject({
      type: "llm",
      model: "gpt-4o-mini-2024-07-18",
      input_format: "messages",
      cost_micro_usd: "450",
    });
    expect(lookupMs).toBeLessThan(500);

    const traces = await query<{ name: string; user_id: string; tags: string[] }>(
      `SELECT name, user_id, tags FROM traces FINAL WHERE tenant_id = 'tenant-acme' AND trace_id = {trace:UUID}`,
      { trace: traceId },
    );
    expect(traces).toEqual([{ name: "invoice-extract", user_id: "user-1", tags: ["prod"] }]);
  }, 60_000);

  it("collapses redelivered batches and span updates, and keeps trace totals exact", async () => {
    const trace = uuid();
    const first = llmSpanEvent(
      trace,
      { input_tokens: 1000, output_tokens: 0 },
      { status: "running", end_time: undefined },
    );
    const done = {
      ...first,
      event_id: uuid(),
      sent_at: "2026-11-20T10:00:09.000Z",
      data: { ...first.data, status: "ok", end_time: "2026-11-20T10:00:03.000Z" },
    };
    const other = llmSpanEvent(trace, { input_tokens: 2000, output_tokens: 0 });
    const messages = [first, done, other, evalEvent(trace)].map((event) =>
      message(event, 0, "tenant-dup"),
    );

    for (let delivery = 0; delivery < 3; delivery++) {
      const { processor } = processorFor();
      for (const m of messages) await processor.add(m); // the same four messages, delivered 3 times
      await processor.flush();
    }

    const raw = await query<{ n: string }>(
      `SELECT count() AS n FROM spans WHERE tenant_id = 'tenant-dup'`,
    );
    expect(Number(raw[0].n)).toBeGreaterThan(2); // duplicates really are on disk
    const exact = await query<{ n: string }>(
      `SELECT count() AS n FROM spans FINAL WHERE tenant_id = 'tenant-dup'`,
    );
    expect(Number(exact[0].n)).toBe(2); // ...but queries see exactly two spans

    const summary = await query<{
      span_count: string;
      input_tokens: string;
      cost_micro_usd: string;
    }>(
      `SELECT span_count, input_tokens, cost_micro_usd FROM trace_summary WHERE tenant_id = 'tenant-dup' AND trace_id = {trace:UUID}`,
      { trace },
    );
    expect(summary[0]).toMatchObject({
      span_count: "2",
      input_tokens: "3000",
      cost_micro_usd: "450",
    }); // 150 + 300, not tripled

    const evals = await query<{ n: string }>(
      `SELECT count() AS n FROM evals FINAL WHERE tenant_id = 'tenant-dup'`,
    );
    expect(Number(evals[0].n)).toBe(1);
  }, 60_000);

  it("dead-letters a row ClickHouse really rejects, and still writes the rest", async () => {
    const trace = uuid();
    const messages = [
      spanEvent(trace),
      spanEvent(trace),
      spanEvent(trace, { name: "poison" }),
      spanEvent(trace),
    ].map((e) => message(e, 0, "tenant-poison"));
    // Something unexpected that passes validation but that the table cannot accept: a malformed id.
    const corrupting: Sink = {
      insert: (table, rows) =>
        sink.insert(
          table,
          rows.map((row) => (row.name === "poison" ? { ...row, span_id: "not-a-uuid" } : row)),
        ),
    };
    const { processor, dlq } = processorFor(corrupting);
    for (const m of messages) await processor.add(m);
    await processor.flush();

    expect(dlq.letters).toHaveLength(1);
    expect(dlq.letters[0]).toMatchObject({ code: "insert_failed" });
    expect(dlq.letters[0].source.value).toContain("poison");
    const stored = await query<{ n: string }>(
      `SELECT count() AS n FROM spans FINAL WHERE tenant_id = 'tenant-poison'`,
    );
    expect(Number(stored[0].n)).toBe(3);
  }, 60_000);

  it("stores a huge token count saturated, not silently wrapped", async () => {
    const trace = uuid();
    const { processor } = processorFor();
    await processor.add(
      message(
        llmSpanEvent(trace, { input_tokens: 5_000_000_000, output_tokens: 1 }),
        0,
        "tenant-huge",
      ),
    );
    await processor.flush();
    const rows = await query<{ input_tokens: number }>(
      `SELECT input_tokens FROM spans FINAL WHERE tenant_id = 'tenant-huge'`,
    );
    expect(rows[0].input_tokens).toBe(4_294_967_295);
  }, 60_000);

  it("does NOT dead-letter when the problem is operational (missing table)", async () => {
    const trace = uuid();
    const brokenSink: Sink = {
      insert: (_table, rows) => sink.insert("no_such_table" as never, rows),
    };
    const { processor, dlq } = processorFor(brokenSink);
    await processor.add(message(spanEvent(trace), 0, "tenant-ops"));
    const flushing = processor.flush();
    await new Promise((resolve) => setTimeout(resolve, 300));
    processor.stop();
    await expect(flushing).rejects.toThrow("stopping");
    expect(dlq.letters).toHaveLength(0); // retried, never dead-lettered, never committed
  }, 60_000);

  it("writes 20,000 spans in one insert and a trace lookup stays fast", async () => {
    const tenant = "tenant-load";
    const traceIds = Array.from({ length: 400 }, () => uuid());
    const { processor } = processorFor();
    for (let i = 0; i < 20_000; i++) {
      await processor.add(
        message(spanEvent(traceIds[i % traceIds.length], { name: `span-${i}` }), i % 6, tenant),
      );
    }
    const writeStarted = performance.now();
    await processor.flush();
    const writeMs = performance.now() - writeStarted;

    const timings: number[] = [];
    let rows = 0;
    for (let i = 0; i < 20; i++) {
      const started = performance.now();
      const result = await query<{ name: string }>(
        `SELECT name FROM spans FINAL WHERE tenant_id = {tenant:String} AND trace_id = {trace:UUID}`,
        { tenant, trace: traceIds[i * 7] },
      );
      timings.push(performance.now() - started);
      rows = result.length;
    }
    timings.sort((a, b) => a - b);
    console.log(
      `20,000 spans written in ${writeMs.toFixed(0)} ms in one insert; trace lookup median ${timings[10].toFixed(1)} ms, max ${timings[19].toFixed(1)} ms (${rows} spans per trace)`,
    );
    expect(rows).toBe(50);
    expect(timings[10]).toBeLessThan(200);
    expect(processor.stats.batches).toBe(1);
  }, 120_000);
});
