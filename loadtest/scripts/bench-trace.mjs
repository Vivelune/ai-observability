// Benchmarks "trace by id" (and a few other reads) on the seeded database.
//
//   pnpm --filter @ai-observability/loadtest bench-trace -- --name trace-bench-1
//   options: --db aiobs_bench   --samples 300   --label "unmerged parts"   --optimize (merge parts first)
// Writes loadtest/results/<name>/bench-trace.json and prints a markdown table.
import { writeFileSync } from "node:fs";
import { args, connect, percentile, resultsDir, rows } from "./clickhouse.mjs";

const options = args();
const database = String(options.db || process.env.BENCH_DB || "aiobs_bench");
const name = String(options.name || "trace-bench");
const samples = Number(options.samples || 300);
const listSamples = Math.max(5, Math.round(samples / 20));
const label = String(options.label || "");

const client = connect(database);
const ms = (n) => Number(n.toFixed(1));

async function timed(query, params) {
  const started = performance.now();
  const result = await client.query({ query, query_params: params, format: "JSONEachRow" });
  const data = await result.json();
  return { ms: performance.now() - started, rows: data.length };
}

const traceId = (index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

try {
  if (options.optimize) {
    await client.command({ query: "SYSTEM START MERGES spans" });
    console.log("merging parts first (OPTIMIZE ... FINAL) ...");
    await client.command({ query: "OPTIMIZE TABLE spans FINAL" });
  }
  const [{ n, traces }] = await rows(
    client,
    "SELECT count() AS n, uniqExact(trace_id) AS traces FROM spans",
  );
  const [{ parts }] = await rows(
    client,
    "SELECT count() AS parts FROM system.parts WHERE active AND database = currentDatabase() AND table = 'spans'",
  );
  const traceCount = Number(traces);
  console.log(
    `database ${database}: ${n} spans, ${traces} traces, ${parts} active parts ${label ? `(${label})` : ""}`,
  );

  const cases = [
    {
      key: "trace_by_id",
      title: "Trace by id (all columns, FINAL)",
      n: samples,
      query:
        "SELECT * FROM spans FINAL WHERE tenant_id = {t:String} AND trace_id = {id:UUID} ORDER BY start_time",
      params: (i) => ({ t: `bench-${i % 5}`, id: traceId(i) }),
    },
    {
      key: "trace_by_id_no_final",
      title: "Trace by id (all columns, no FINAL)",
      n: samples,
      query:
        "SELECT * FROM spans WHERE tenant_id = {t:String} AND trace_id = {id:UUID} ORDER BY start_time",
      params: (i) => ({ t: `bench-${i % 5}`, id: traceId(i) }),
    },
    {
      key: "trace_by_id_limit1by",
      title: "Trace by id (all columns, LIMIT 1 BY dedupe)",
      n: samples,
      query:
        "SELECT * FROM (SELECT * FROM spans WHERE tenant_id = {t:String} AND trace_id = {id:UUID} ORDER BY span_id, sent_at DESC LIMIT 1 BY span_id) ORDER BY start_time",
      params: (i) => ({ t: `bench-${i % 5}`, id: traceId(i) }),
    },
    {
      key: "trace_totals",
      title: "Totals for one trace (trace_summary view)",
      n: samples,
      query: "SELECT * FROM trace_summary WHERE tenant_id = {t:String} AND trace_id = {id:UUID}",
      params: (i) => ({ t: `bench-${i % 5}`, id: traceId(i) }),
    },
    {
      key: "recent_traces",
      title: "20 most recent traces of a tenant (trace_summary view)",
      n: listSamples,
      query:
        "SELECT trace_id, start_time, span_count, error_count, cost_micro_usd FROM trace_summary WHERE tenant_id = {t:String} ORDER BY start_time DESC LIMIT 20",
      params: (i) => ({ t: `bench-${i % 5}` }),
    },
  ];

  // Pick random traces with a fixed seed so every run asks for the same ones.
  let seed = 12345;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;

  const results = [];
  for (const c of cases) {
    await timed(c.query, c.params(1)); // warm-up, not counted
    const times = [];
    let returned = 0;
    for (let i = 0; i < c.n; i++) {
      const index = Math.floor(random() * traceCount);
      const r = await timed(c.query, c.params(index));
      times.push(r.ms);
      returned = r.rows;
    }
    times.sort((a, b) => a - b);
    results.push({
      key: c.key,
      title: c.title,
      samples: c.n,
      rows_returned: returned,
      p50_ms: ms(percentile(times, 50)),
      p95_ms: ms(percentile(times, 95)),
      p99_ms: ms(percentile(times, 99)),
      max_ms: ms(times[times.length - 1]),
    });
  }

  const explain = await rows(
    client,
    `EXPLAIN indexes = 1 SELECT * FROM spans FINAL WHERE tenant_id = 'bench-1' AND trace_id = '${traceId(1)}'`,
  );
  const plan = explain.map((row) => row.explain).join("\n");

  const summary = {
    database,
    spans: Number(n),
    traces: traceCount,
    active_parts: Number(parts),
    label,
    results,
    plan,
  };
  writeFileSync(`${resultsDir(name)}bench-trace.json`, JSON.stringify(summary, null, 2));

  console.log(
    "\n| Query | Samples | Rows | p50 ms | p95 ms | p99 ms | max ms |\n| --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const r of results) {
    console.log(
      `| ${r.title} | ${r.samples} | ${r.rows_returned} | ${r.p50_ms} | ${r.p95_ms} | ${r.p99_ms} | ${r.max_ms} |`,
    );
  }
  console.log("\nIndex use for trace by id:\n" + plan);
} finally {
  await client.close();
}
