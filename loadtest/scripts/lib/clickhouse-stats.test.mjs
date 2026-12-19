import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BatchProcessor } from "../../../apps/worker/src/batch-processor";
import { ClickHouseSink, createClickHouseClient } from "../../../apps/worker/src/clickhouse-sink";
import { silentLogger } from "../../../apps/worker/src/logger";
import { migrate } from "../../../apps/worker/src/migrate";
import {
  FakeCommitter,
  FakeDlq,
  message,
  prices,
  resetOffsets,
  spanEvent,
  traceEvent,
  uuid,
} from "../../../apps/worker/src/testing/builders";
import { finalStats, liveCounters, lookupBench } from "./clickhouse-stats.mjs";

// Runs only against a real ClickHouse (it creates and deletes its own temporary database):
//   TEST_CLICKHOUSE_URL=http://localhost:8123 [TEST_CLICKHOUSE_USER=aiobs TEST_CLICKHOUSE_PASSWORD=aiobs_dev] pnpm test
const url = process.env.TEST_CLICKHOUSE_URL;
const username = process.env.TEST_CLICKHOUSE_USER ?? "default";
const password = process.env.TEST_CLICKHOUSE_PASSWORD ?? "";
const database = `aiobs_stats_${Date.now()}`;

describe.skipIf(!url)("load test statistics on a real ClickHouse", () => {
  let client;
  const sinceIso = "2026-01-01T00:00:00.000Z";

  beforeAll(async () => {
    const config = { url, username, password, database: "default" };
    const admin = createClickHouseClient(config);
    await admin.command({ query: `CREATE DATABASE ${database}` });
    await admin.close();
    client = createClickHouseClient({ ...config, database });
    await migrate(client, join(process.cwd(), "apps/worker/sql/clickhouse"));

    resetOffsets();
    const trace = uuid();
    const events = [spanEvent(trace), spanEvent(trace), traceEvent(trace)];
    // the same three events delivered twice, so duplicates exist before any merge
    for (let delivery = 0; delivery < 2; delivery++) {
      const processor = new BatchProcessor(
        { maxEvents: 100, maxRetries: 2, retryBaseMs: 5, retryMaxMs: 10 },
        {
          sink: new ClickHouseSink(client),
          committer: new FakeCommitter(),
          dlq: new FakeDlq(),
          prices: prices(),
          logger: silentLogger,
        },
      );
      for (const event of events) await processor.add(message(event, 0, "t-stats"));
      await processor.flush();
    }
  }, 60_000);

  afterAll(async () => {
    const admin = createClickHouseClient({ url, username, password, database: "default" });
    await admin.command({ query: `DROP DATABASE IF EXISTS ${database}` });
    await admin.close();
    await client.close();
  });

  it("counts rows and parts for the live sampler", async () => {
    const counters = await liveCounters(client, ["t-stats"], sinceIso);
    expect(counters.written).toBe(6);
    expect(counters.parts).toBeGreaterThanOrEqual(1);
  });

  it("counts distinct events, duplicates and insert times", async () => {
    const stats = await finalStats(client, {
      database,
      tenants: ["t-stats"],
      sinceIso,
      sinceUnix: Math.floor(Date.now() / 1000) - 300,
    });
    expect(stats.distinct_events).toBe(3);
    expect(stats.raw_rows).toBe(6);
    expect(stats.duplicate_rows).toBe(3);
    expect(stats.span_inserts.count).toBeGreaterThanOrEqual(2);
    expect(stats.span_inserts.total_rows).toBeGreaterThanOrEqual(4);
    expect(stats.span_inserts.p95_ms).toBeGreaterThan(0);
  }, 60_000);

  it("times trace lookups with and without FINAL", async () => {
    const bench = await lookupBench(client, { tenants: ["t-stats"], sinceIso, count: 5 });
    expect(bench.traces_sampled).toBe(1);
    expect(bench.final.p50_ms).toBeGreaterThan(0);
    expect(bench.limit_1_by.p95_ms).toBeGreaterThan(0);
  }, 60_000);
});
