// How fast can the worker turn events into ClickHouse rows, without Kafka in the way?
// It pushes synthetic messages through the real BatchProcessor into a real ClickHouse and reports
// throughput and insert time for different batch sizes.
//
//   pnpm build && pnpm --filter @ai-observability/loadtest bench-worker -- --name worker-bench-1
//   options: --events 60000   --sizes 500,2000,5000,20000   --no-compression   --db aiobs_wbench
import { createClient } from "@clickhouse/client";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import processorModule from "../../apps/worker/dist/batch-processor.js";
import sinkModule from "../../apps/worker/dist/clickhouse-sink.js";
import loggerModule from "../../apps/worker/dist/logger.js";
import migrateModule from "../../apps/worker/dist/migrate.js";
import pricingModule from "../../apps/worker/dist/pricing.js";
import transformModule from "../../apps/worker/dist/transform.js";
import { args, connect, percentile, resultsDir } from "./clickhouse.mjs";

const { BatchProcessor } = processorModule;
const { ClickHouseSink } = sinkModule;
const { silentLogger } = loggerModule;
const { migrate } = migrateModule;
const { PriceBook } = pricingModule;
const { transformMessage } = transformModule;

const options = args();
const database = String(options.db || "aiobs_wbench");
const name = String(options.name || "worker-bench");
const totalEvents = Number(options.events || 60_000);
const sizes = String(options.sizes || "500,2000,5000,20000")
  .split(",")
  .map(Number);
const compression = !options["no-compression"];

const prices = new PriceBook(undefined, silentLogger);
prices.setRows([
  {
    id: 1,
    provider: "openai",
    modelPrefix: "gpt-4o-mini",
    inputMicrosPerMillion: 150000,
    outputMicrosPerMillion: 600000,
    effectiveFrom: new Date("2024-01-01T00:00:00Z"),
  },
]);

function traceMessages(partition, offsets) {
  const traceId = randomUUID();
  const now = Date.now();
  const iso = (t) => new Date(t).toISOString();
  const base = { schema_version: "0.1", sent_at: iso(now) };
  const stamp = (event) =>
    JSON.stringify({ ...event, tenant_id: "tenant-wb", received_at: iso(now) });
  const span = (type, extra) => ({
    ...base,
    event_id: randomUUID(),
    event_type: "span",
    data: {
      span_id: randomUUID(),
      trace_id: traceId,
      type,
      name: type,
      start_time: iso(now - 1500),
      end_time: iso(now - 200),
      status: "ok",
      ...extra,
    },
  });
  const events = [
    span("retrieval", {}),
    span("llm", {
      llm: {
        model: "gpt-4o-mini",
        provider: "openai",
        input: [{ role: "user", content: "How do I reset my password? ".repeat(8) }],
        output: "Open Settings, then Security. ".repeat(8),
        input_tokens: 300,
        output_tokens: 150,
      },
    }),
    span("tool", {}),
    span("generic", {}),
    {
      ...base,
      event_id: randomUUID(),
      event_type: "trace",
      data: {
        trace_id: traceId,
        name: "support-chat",
        start_time: iso(now - 1500),
        end_time: iso(now - 200),
        tags: ["bench"],
      },
    },
  ];
  return events.map((event) => ({
    topic: "events",
    partition,
    offset: String(offsets[partition]++),
    key: traceId,
    value: stamp(event),
  }));
}

function generate(count) {
  const offsets = [0, 0, 0, 0, 0, 0];
  const messages = [];
  let i = 0;
  while (messages.length < count) messages.push(...traceMessages(i++ % 6, offsets));
  return messages.slice(0, count);
}

const admin = connect("default");
await admin.command({ query: `DROP DATABASE IF EXISTS ${database}` });
await admin.command({ query: `CREATE DATABASE ${database}` });
await admin.close();

const client = createClient({
  url: process.env.CLICKHOUSE_URL || "http://localhost:8123",
  username: process.env.CLICKHOUSE_USER || "aiobs",
  password: process.env.CLICKHOUSE_PASSWORD ?? "aiobs_dev",
  database,
  request_timeout: 120_000,
  compression: { request: compression },
  clickhouse_settings: { date_time_input_format: "best_effort" },
});
await migrate(client, fileURLToPath(new URL("../../apps/worker/sql/clickhouse/", import.meta.url)));
const realSink = new ClickHouseSink(client);

const messages = generate(totalEvents);

// 1. How much CPU does turning a message into a row cost, on its own?
let started = performance.now();
for (const m of messages) transformMessage(m.value, prices);
const transformMs = performance.now() - started;
const transformPer1k = (transformMs / totalEvents) * 1000;
console.log(
  `transform alone: ${transformPer1k.toFixed(1)} ms per 1,000 events (${Math.round(totalEvents / (transformMs / 1000))} events/s on one core)`,
);

const results = [];
for (const size of sizes) {
  await client.command({ query: "TRUNCATE TABLE spans" });
  await client.command({ query: "TRUNCATE TABLE traces" });
  const insertTimes = [];
  const sink = {
    insert: async (table, rows) => {
      const t = performance.now();
      await realSink.insert(table, rows);
      insertTimes.push({ table, ms: performance.now() - t, rows: rows.length });
    },
  };
  const processor = new BatchProcessor(
    { maxEvents: size, maxRetries: 3, retryBaseMs: 100, retryMaxMs: 1000 },
    {
      sink,
      committer: { commit: async () => {} },
      dlq: { send: async () => {} },
      prices,
      logger: silentLogger,
    },
  );
  started = performance.now();
  for (const m of messages) await processor.add(m);
  await processor.flush();
  const wallMs = performance.now() - started;
  const times = insertTimes.map((i) => i.ms).sort((a, b) => a - b);
  const insertTotal = times.reduce((a, b) => a + b, 0);
  const spanInserts = insertTimes.filter((i) => i.table === "spans");
  const result = {
    batch_size: size,
    events: totalEvents,
    wall_seconds: Number((wallMs / 1000).toFixed(2)),
    events_per_second: Math.round(totalEvents / (wallMs / 1000)),
    inserts: insertTimes.length,
    avg_rows_per_span_insert: spanInserts.length
      ? Math.round(spanInserts.reduce((a, b) => a + b.rows, 0) / spanInserts.length)
      : 0,
    insert_p50_ms: Number(percentile(times, 50).toFixed(1)),
    insert_p95_ms: Number(percentile(times, 95).toFixed(1)),
    insert_share_of_wall_pct: Math.round((100 * insertTotal) / wallMs),
    other_ms_per_1k_events: Number((((wallMs - insertTotal) / totalEvents) * 1000).toFixed(1)),
  };
  results.push(result);
  console.log(JSON.stringify(result));
}

const summary = {
  compression,
  transform_ms_per_1k_events: Number(transformPer1k.toFixed(1)),
  results,
};
writeFileSync(`${resultsDir(name)}bench-worker.json`, JSON.stringify(summary, null, 2));

console.log(`\ncompression: ${compression ? "gzip on" : "off"}`);
console.log(
  "| Batch size | Events/s | Inserts | Rows per span insert | Insert p50 ms | Insert p95 ms | Time in inserts |\n| --- | --- | --- | --- | --- | --- | --- |",
);
for (const r of results) {
  console.log(
    `| ${r.batch_size} | ${r.events_per_second} | ${r.inserts} | ${r.avg_rows_per_span_insert} | ${r.insert_p50_ms} | ${r.insert_p95_ms} | ${r.insert_share_of_wall_pct}% |`,
  );
}
await client.close();
