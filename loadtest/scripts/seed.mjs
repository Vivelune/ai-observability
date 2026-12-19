// Fills a separate ClickHouse database with realistic spans, generated inside ClickHouse so it is
// fast and uses almost no memory here. 50 spans per trace, 5 tenants, spread over the last ~23 days.
// It is resumable: run it again and it continues from the rows already there.
//
//   pnpm --filter @ai-observability/loadtest seed -- --rows 1000000
//   options: --db aiobs_bench   --chunk 100000   --reset   --optimize   --stop-merges (keeps many small parts)
import { fileURLToPath } from "node:url";
import compiled from "../../apps/worker/dist/migrate.js";
import { args, connect, rows } from "./clickhouse.mjs";

const { migrate } = compiled;
const options = args();
const database = String(options.db || process.env.BENCH_DB || "aiobs_bench");
const total = Number(options.rows || 1_000_000);
const chunk = Number(options.chunk || 100_000);
const SPANS_PER_TRACE = 50;

const admin = connect("default");
if (options.reset) await admin.command({ query: `DROP DATABASE IF EXISTS ${database}` });
await admin.command({ query: `CREATE DATABASE IF NOT EXISTS ${database}` });
await admin.close();

const client = connect(database);
try {
  await migrate(
    client,
    fileURLToPath(new URL("../../apps/worker/sql/clickhouse/", import.meta.url)),
  );
  if (options["stop-merges"]) {
    // Simulates a busy system where inserts arrive faster than background merges can keep up.
    await client.command({ query: "SYSTEM STOP MERGES spans" });
  }
  const [{ n }] = await rows(client, "SELECT count() AS n FROM spans");
  let from = Number(n);
  console.log(`database ${database}: ${from} rows present, target ${total}`);

  const started = performance.now();
  while (from < total) {
    const count = Math.min(chunk, total - from);
    await client.command({
      query: `
        INSERT INTO spans (tenant_id, trace_id, span_id, parent_span_id, type, name, start_time, end_time,
                           duration_ms, status, error_type, error_message, provider, model, input, input_format,
                           output, output_format, io_truncated, input_tokens, output_tokens, cost_micro_usd,
                           pricing_version, parameters, metadata, event_id, sent_at, received_at)
        SELECT
          concat('bench-', toString(trace_idx % 5))                                          AS tenant_id,
          toUUID(concat('00000000-0000-4000-8000-', leftPad(toString(trace_idx), 12, '0')))  AS trace_id,
          generateUUIDv4()                                                                   AS span_id,
          NULL                                                                               AS parent_span_id,
          multiIf(pos = 1, 'llm', pos = 2, 'retrieval', pos = 3, 'tool', 'generic')           AS type,
          concat('step-', toString(pos))                                                     AS name,
          toDateTime64(now(), 3, 'UTC') - toIntervalSecond((trace_idx * 7919) % 2000000) + toIntervalMillisecond(pos * 20) AS start_time,
          start_time + toIntervalMillisecond(15)                                             AS end_time,
          15                                                                                 AS duration_ms,
          'ok'                                                                               AS status,
          '' AS error_type, '' AS error_message,
          if(type = 'llm', 'openai', '')                                                     AS provider,
          if(type = 'llm', 'gpt-4o-mini', '')                                                AS model,
          if(type = 'llm', concat('[{"role":"user","content":"', repeat('question text ', 20), '"}]'), '') AS input,
          if(type = 'llm', 'messages', 'text')                                               AS input_format,
          if(type = 'llm', repeat('answer text ', 25), '')                                   AS output,
          'text'                                                                             AS output_format,
          false                                                                              AS io_truncated,
          if(type = 'llm', toUInt32(200 + n % 300), 0)                                       AS input_tokens,
          if(type = 'llm', toUInt32(100 + n % 150), 0)                                       AS output_tokens,
          intDiv(input_tokens * 150 + output_tokens * 600, 1000000)                          AS cost_micro_usd,
          1                                                                                  AS pricing_version,
          '' AS parameters, '' AS metadata,
          generateUUIDv4()                                                                   AS event_id,
          start_time + toIntervalSecond(5)                                                   AS sent_at,
          start_time + toIntervalSecond(5)                                                   AS received_at
        FROM (SELECT number AS n, intDiv(number, ${SPANS_PER_TRACE}) AS trace_idx, number % ${SPANS_PER_TRACE} AS pos
                FROM numbers(${from}, ${count}))`,
    });
    from += count;
    const seconds = (performance.now() - started) / 1000;
    console.log(`  ${from} / ${total} rows  (${seconds.toFixed(0)} s)`);
  }

  if (options.optimize) {
    console.log("merging parts (OPTIMIZE ... FINAL) ...");
    const t = performance.now();
    await client.command({ query: "OPTIMIZE TABLE spans FINAL" });
    console.log(`  done in ${((performance.now() - t) / 1000).toFixed(0)} s`);
  }
  const [{ parts }] = await rows(
    client,
    "SELECT count() AS parts FROM system.parts WHERE active AND database = currentDatabase() AND table = 'spans'",
  );
  const [{ size }] = await rows(
    client,
    "SELECT formatReadableSize(sum(bytes_on_disk)) AS size FROM system.parts WHERE active AND database = currentDatabase() AND table = 'spans'",
  );
  console.log(`seeded: ${from} rows in ${parts} active parts, ${size} on disk`);
} finally {
  await client.close();
}
