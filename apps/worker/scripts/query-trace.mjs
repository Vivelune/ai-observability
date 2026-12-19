// Shows a trace and how long the lookup took.
//   pnpm --filter @ai-observability/worker query-trace <tenant_id> <trace_id>
//   add --final to compare with the old FINAL-based lookup
//
// Duplicates are removed at read time with LIMIT 1 BY (latest sent_at per span). That reads the same
// rows as a plain query and stays fast even when ClickHouse has many unmerged parts, where FINAL
// gets slow. See docs/decisions/0010-single-trace-reads-avoid-final.md for the measurements.
import { createClient } from "@clickhouse/client";

const positional = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const [tenantId, traceId] = positional;
const useFinal = process.argv.includes("--final");
if (!tenantId || !traceId) {
  console.error(
    "Usage: pnpm --filter @ai-observability/worker query-trace <tenant_id> <trace_id> [--final]",
  );
  process.exit(1);
}

const client = createClient({
  url: process.env.CLICKHOUSE_URL || "http://localhost:8123",
  username: process.env.CLICKHOUSE_USER || "aiobs",
  password: process.env.CLICKHOUSE_PASSWORD ?? "aiobs_dev",
  database: process.env.CLICKHOUSE_DB || "aiobs",
});

const columns =
  "span_id, parent_span_id, type, name, status, model, input_tokens, output_tokens, cost_micro_usd, duration_ms, start_time";
const query = useFinal
  ? `SELECT ${columns}
       FROM spans FINAL
      WHERE tenant_id = {tenant:String} AND trace_id = {trace:UUID}
      ORDER BY start_time`
  : `SELECT ${columns}
       FROM (SELECT * FROM spans
              WHERE tenant_id = {tenant:String} AND trace_id = {trace:UUID}
              ORDER BY span_id, sent_at DESC
              LIMIT 1 BY span_id)
      ORDER BY start_time`;

const run = async () => {
  const result = await client.query({
    query,
    query_params: { tenant: tenantId, trace: traceId },
    format: "JSONEachRow",
  });
  return result.json();
};

try {
  await run(); // warm-up: the first request pays for connecting and is not what a real lookup costs
  const started = performance.now();
  const rows = await run();
  const elapsed = performance.now() - started;
  console.table(rows);
  console.log(
    `${rows.length} span(s) in ${elapsed.toFixed(1)} ms (${useFinal ? "FINAL" : "LIMIT 1 BY"}, after one warm-up request)`,
  );
} finally {
  await client.close();
}
