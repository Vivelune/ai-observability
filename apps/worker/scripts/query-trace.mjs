// Shows a trace and how long the lookup took.
//   pnpm --filter @ai-observability/worker query-trace <tenant_id> <trace_id>
import { createClient } from "@clickhouse/client";

const [tenantId, traceId] = process.argv.slice(2);
if (!tenantId || !traceId) {
  console.error("Usage: pnpm --filter @ai-observability/worker query-trace <tenant_id> <trace_id>");
  process.exit(1);
}

const client = createClient({
  url: process.env.CLICKHOUSE_URL || "http://localhost:8123",
  username: process.env.CLICKHOUSE_USER || "aiobs",
  password: process.env.CLICKHOUSE_PASSWORD ?? "aiobs_dev",
  database: process.env.CLICKHOUSE_DB || "aiobs",
});

try {
  const started = performance.now();
  const result = await client.query({
    // FINAL returns exactly one row per span even before background merges have run.
    query: `SELECT span_id, parent_span_id, type, name, status, model, input_tokens, output_tokens,
                   cost_micro_usd, duration_ms, start_time
              FROM spans FINAL
             WHERE tenant_id = {tenant:String} AND trace_id = {trace:UUID}
             ORDER BY start_time`,
    query_params: { tenant: tenantId, trace: traceId },
    format: "JSONEachRow",
  });
  const rows = await result.json();
  const elapsed = performance.now() - started;
  console.table(rows);
  console.log(`${rows.length} span(s) in ${elapsed.toFixed(1)} ms`);
} finally {
  await client.close();
}
