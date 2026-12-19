// Draws the benchmark charts used in docs/load-test-report.md from the saved results.
//   pnpm --filter @ai-observability/loadtest charts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { COLORS, renderBars } from "./lib/chart.mjs";

const results = (name, file) => {
  const path = fileURLToPath(new URL(`../results/${name}/${file}`, import.meta.url));
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
};
const outDir = fileURLToPath(new URL("../../docs/load-test/", import.meta.url));
mkdirSync(outDir, { recursive: true });
const write = (file, svg) => {
  writeFileSync(`${outDir}${file}`, svg);
  console.log(`wrote docs/load-test/${file}`);
};

// 1. Trace by id: latency against the number of parts, FINAL against LIMIT 1 BY
const states = [
  ["trace-bench-3-merged", "1 part (merged)"],
  ["trace-bench-1-10-parts", "10 parts"],
  ["trace-bench-2-fragmented", "350 parts (merges behind)"],
];
const groups = [];
for (const [name, label] of states) {
  const data = results(name, "bench-trace.json");
  if (!data) continue;
  const get = (key) => data.results.find((r) => r.key === key);
  const final = get("trace_by_id");
  const limit = get("trace_by_id_limit1by");
  if (!final || !limit) continue;
  groups.push({
    label,
    bars: [
      { name: "FINAL p50", color: "#f59e0b", value: final.p50_ms },
      { name: "FINAL p95", color: "#dc2626", value: final.p95_ms },
      { name: "LIMIT 1 BY p50", color: "#34d399", value: limit.p50_ms },
      { name: "LIMIT 1 BY p95", color: "#16a34a", value: limit.p95_ms },
    ],
  });
}
if (groups.length) {
  write(
    "trace-by-id.svg",
    renderBars({
      title: "Trace by id on 1,000,000 spans: latency depends on the number of parts",
      subtitle:
        "One trace (50 spans), all columns. Lower is better. Single shared core, so absolute numbers are only indicative.",
      yLabel: "milliseconds",
      groups,
      target: { value: 100, label: "100 ms target" },
    }),
  );
}

// 2. The API alone, at increasing request rates
const runs = [
  ["run-01-api-only-1000", "1,000 events/s"],
  ["run-02-api-only-2500", "2,500 events/s"],
  ["run-03-api-only-5000", "5,000 events/s"],
  ["run-04-api-only-8000", "8,000 events/s"],
];
const apiGroups = [];
for (const [name, label] of runs) {
  const data = results(name, "summary.json");
  if (!data) continue;
  apiGroups.push({
    label,
    bars: [
      { name: "p50", color: COLORS.green, value: data.api.p50_ms },
      { name: "p95", color: COLORS.orange, value: data.api.p95_ms },
      { name: "p99", color: COLORS.red, value: data.api.p99_ms },
    ],
  });
}
if (apiGroups.length) {
  write(
    "api-latency.svg",
    renderBars({
      title: "Ingest API alone (dry run): latency at increasing load",
      subtitle:
        "Authentication, rate limit and validation, without Redpanda. k6, the API and Postgres share one core.",
      yLabel: "milliseconds",
      groups: apiGroups,
      target: { value: 500, label: "500 ms p95 threshold" },
    }),
  );
}

// 3. Worker plus ClickHouse throughput, with and without request compression
const gzip = results("worker-bench-1-gzip", "bench-worker.json");
const plain = results("worker-bench-2-no-compression", "bench-worker.json");
if (gzip && plain) {
  write(
    "worker-throughput.svg",
    renderBars({
      title: "Worker to ClickHouse: events per second by batch size",
      subtitle:
        "Synthetic events through the real BatchProcessor into a real ClickHouse, one shared core. Higher is better.",
      yLabel: "events per second",
      groups: gzip.results.map((r, i) => ({
        label: `batch ${r.batch_size}`,
        bars: [
          { name: "gzip on (default)", color: "#f59e0b", value: r.events_per_second },
          { name: "compression off", color: "#2563eb", value: plain.results[i].events_per_second },
        ],
      })),
      target: { value: 1000, label: "1,000 events/s target" },
    }),
  );
}
