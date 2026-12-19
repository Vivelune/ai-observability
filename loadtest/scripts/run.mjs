// One command for a full load test: starts k6, watches Redpanda lag and ClickHouse while it runs,
// waits for the pipeline to drain, then counts what arrived and writes the results.
//
//   pnpm --filter @ai-observability/loadtest run -- --name run-01 --keys aiobs_xxx --tenants <tenant id>
//
// Needs k6 on the PATH, plus the ingest API and the worker running (full mode).
// Options:
//   --name         required, the folder name under loadtest/results/
//   --keys         API key(s), comma separated. Use a NEW tenant for every run so counts are exact.
//   --tenants      tenant id(s) of those keys (printed by db:create-key)
//   --mode         full (default) or api-only (just k6 against the API, for example with INGEST_DRY_RUN=1)
//   --peak 1000    events per second to reach and hold      --per-request 20   events per POST
//   --warmup 20s   --ramp 60s   --hold 3m
//   --ingest-url http://localhost:3001     --drain-timeout 300     --keep-raw
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import kafkajs from "kafkajs";
import { args, connect, resultsDir } from "./clickhouse.mjs";
import { COLORS, renderChart } from "./lib/chart.mjs";
import { finalStats, liveCounters, lookupBench } from "./lib/clickhouse-stats.mjs";
import { endOffset, sampleKafka } from "./lib/kafka-lag.mjs";
import { buildSummary, toMarkdown } from "./lib/report.mjs";
import { bucketK6Points, ratesFromCounter } from "./lib/series.mjs";

const { Kafka, logLevel } = kafkajs;
const options = args();
const name = options.name;
if (!name || name === true) {
  console.error("Missing --name. Example: --name run-01 --keys aiobs_xxx --tenants <tenant id>");
  process.exit(1);
}
const mode = String(options.mode || "full");
const keys = String(options.keys || process.env.API_KEYS || "");
const tenants = String(options.tenants || "")
  .split(",")
  .filter(Boolean);
if (!keys) {
  console.error("Missing --keys (the API key from db:create-key).");
  process.exit(1);
}
if (mode === "full" && tenants.length === 0) {
  console.error(
    "Full mode needs --tenants <tenant id> (printed by db:create-key) so rows can be counted.",
  );
  process.exit(1);
}

const config = {
  peak_events_per_second: Number(options.peak || 1000),
  events_per_request: Number(options["per-request"] || 20),
  warmup: String(options.warmup || "20s"),
  ramp: String(options.ramp || "60s"),
  hold: String(options.hold || "3m"),
  mode,
};
const ingestUrl = String(options["ingest-url"] || "http://localhost:3001");
const database = String(options.database || process.env.CLICKHOUSE_DB || "aiobs");
const topic = String(options.topic || process.env.KAFKA_EVENTS_TOPIC || "events");
const dlqTopic = String(options["dlq-topic"] || process.env.KAFKA_DLQ_TOPIC || "events.dlq");
const groupId = String(options.group || process.env.KAFKA_GROUP_ID || "ai-observability-worker");
const brokers = String(process.env.KAFKA_BROKERS || "localhost:19092").split(",");
const drainTimeout = Number(options["drain-timeout"] || 300);
const intervalMs = Number(options["sample-interval"] || 2) * 1000;

const dir = resultsDir(name);
const rawPath = `${dir}k6-points.json`;
const log = (message) => console.log(`[run ${name}] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- connections (each is optional, a missing one is reported and skipped) ---------- */
let ch;
if (mode === "full") {
  ch = connect(database, 120_000);
  try {
    await ch.query({ query: "SELECT 1" });
  } catch (error) {
    console.error(`Cannot reach ClickHouse (${error.message}). Start it, or use --mode api-only.`);
    process.exit(1);
  }
}
let admin;
if (mode === "full") {
  try {
    const kafka = new Kafka({
      clientId: "loadtest",
      brokers,
      logLevel: logLevel.NOTHING,
      connectionTimeout: 10_000,
      requestTimeout: 15_000,
    });
    admin = kafka.admin();
    await admin.connect();
    await admin.fetchTopicOffsets(topic);
  } catch (error) {
    log(`WARNING: cannot read Redpanda (${error.message}). Consumer lag will not be measured.`);
    admin = undefined;
  }
}

const startedAt = new Date();
const sinceIso = startedAt.toISOString();
const sinceUnix = Math.floor(startedAt.getTime() / 1000) - 5;
const dlqBefore = admin ? await endOffset(admin, dlqTopic) : 0;

/* ---------- sampler ---------- */
const samples = [];
const t0 = Date.now();
let sampling = false;
async function takeSample() {
  if (sampling) return;
  sampling = true;
  const sample = { t: (Date.now() - t0) / 1000 };
  try {
    if (admin) Object.assign(sample, await sampleKafka(admin, topic, groupId));
  } catch {
    // keep going: a missed sample is not an error
  }
  try {
    if (ch) Object.assign(sample, await liveCounters(ch, tenants, sinceIso));
  } catch {
    // keep going
  }
  samples.push(sample);
  sampling = false;
}
const timer = setInterval(() => void takeSample(), intervalMs);

/* ---------- k6 ---------- */
log(
  `starting k6: ${config.peak_events_per_second} events/s peak, ${config.events_per_request} events per request`,
);
const k6Args = [
  "run",
  "--no-color",
  "--quiet",
  "--out",
  `json=${rawPath}`,
  "-e",
  `API_KEYS=${keys}`,
  "-e",
  `INGEST_URL=${ingestUrl}`,
  "-e",
  `PEAK_EVENTS_PER_SEC=${config.peak_events_per_second}`,
  "-e",
  `EVENTS_PER_REQUEST=${config.events_per_request}`,
  "-e",
  `WARMUP=${config.warmup}`,
  "-e",
  `RAMP=${config.ramp}`,
  "-e",
  `HOLD=${config.hold}`,
  "-e",
  `RESULTS_DIR=${dir.replace(/[\\/]$/, "")}`,
  fileURLToPath(new URL("../k6-ingest.js", import.meta.url)),
];
const k6 = spawn("k6", k6Args, { stdio: "inherit" });
const k6Code = await new Promise((resolve) => {
  k6.on("error", (error) => {
    console.error(`Could not start k6 (${error.message}). Install it first (winget install k6).`);
    resolve(-1);
  });
  k6.on("close", resolve);
});
if (k6Code === -1) process.exit(1);
const loadEnd = (Date.now() - t0) / 1000;
log(
  `k6 finished (exit code ${k6Code}; 99 means a threshold was crossed). Waiting for the pipeline to drain...`,
);

/* ---------- drain ---------- */
let drainedAt = loadEnd;
if (mode === "full") {
  let stableFor = 0;
  let lastWritten = -1;
  const deadline = Date.now() + drainTimeout * 1000;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    await takeSample();
    const last = samples[samples.length - 1];
    const lagZero = last.lag === undefined || last.lag === 0;
    stableFor = last.written === lastWritten ? stableFor + 1 : 0;
    lastWritten = last.written;
    if (lagZero && stableFor >= 3) {
      drainedAt = last.t;
      break;
    }
    drainedAt = last.t;
  }
}
clearInterval(timer);
while (sampling) await sleep(100);
const drainSeconds = drainedAt - loadEnd;

/* ---------- results ---------- */
const finishedAt = new Date();
const k6Summary = JSON.parse(readFileSync(`${dir}k6-summary.json`, "utf8"));
const lines = readFileSync(rawPath, "utf8").split("\n");
const series = bucketK6Points(lines, 5);
if (!options["keep-raw"]) rmSync(rawPath, { force: true });

let clickhouse = null;
let lookup = null;
let kafkaInfo = null;
if (ch) {
  clickhouse = await finalStats(ch, { database, tenants, sinceIso, sinceUnix });
  lookup = await lookupBench(ch, { tenants, sinceIso });
}
if (admin) kafkaInfo = { dead_lettered: (await endOffset(admin, dlqTopic)) - dlqBefore };

const k6Version = spawnSync("k6", ["version"], { encoding: "utf8" }).stdout?.trim() ?? "unknown";
const docker = spawnSync("docker", ["info", "--format", "{{.NCPU}} CPUs, {{.MemTotal}} bytes"], {
  encoding: "utf8",
});
const environment = {
  os: `${os.type()} ${os.release()} (${os.arch()})`,
  cpu: `${os.cpus().length} x ${os.cpus()[0]?.model ?? "unknown"}`,
  memory_gb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
  node: process.version,
  k6: k6Version,
  docker: docker.status === 0 ? docker.stdout.trim() : "not available",
  note: "k6, the API, the worker and the databases ran on this one machine unless you say otherwise",
};

const summary = buildSummary({
  name,
  config,
  environment,
  k6: k6Summary,
  series,
  samples,
  kafka: kafkaInfo,
  clickhouse,
  drainSeconds,
  lookup,
  startedAt: startedAt.toISOString(),
  finishedAt: finishedAt.toISOString(),
});

const point = (list, key) => list.filter((s) => s[key] != null).map((s) => ({ x: s.t, y: s[key] }));
const rate = (key) => ratesFromCounter(samples, key).map((r) => ({ x: r.t, y: r.rate }));
const showEmptyPanels = mode === "full"; // in API-only runs, leave out panels that cannot have data
const chart = renderChart({
  title: `Load test ${name}`,
  header: [
    `Target ${config.peak_events_per_second} events/s, ${config.events_per_request} events per request. ${environment.cpu}, ${environment.memory_gb} GB RAM.`,
    `API p50 ${summary.api.p50_ms} ms, p95 ${summary.api.p95_ms} ms, p99 ${summary.api.p99_ms} ms. Errors ${(summary.api.failed_rate * 100).toFixed(2)}%. ` +
      (summary.verdict.dropped_events === null
        ? "Stored events not measured."
        : `Dropped events: ${summary.verdict.dropped_events}.`),
  ],
  panels: [
    {
      title: "Events per second",
      series: [
        {
          name: "accepted by the API (k6)",
          color: COLORS.blue,
          points: series.map((s) => ({ x: s.t + 2.5, y: s.events_accepted_per_second })),
        },
        { name: "published to Redpanda", color: COLORS.green, points: rate("published") },
        { name: "written to ClickHouse", color: COLORS.orange, points: rate("written") },
      ],
    },
    {
      title: "API latency (ms)",
      series: [
        {
          name: "p50",
          color: COLORS.green,
          points: series.map((s) => ({ x: s.t + 2.5, y: s.p50_ms })),
        },
        {
          name: "p95",
          color: COLORS.orange,
          points: series.map((s) => ({ x: s.t + 2.5, y: s.p95_ms })),
        },
        {
          name: "p99",
          color: COLORS.red,
          points: series.map((s) => ({ x: s.t + 2.5, y: s.p99_ms })),
        },
      ],
    },
    {
      title: "Consumer lag (events behind)",
      series: [{ name: "lag", color: COLORS.purple, points: point(samples, "lag") }],
      note: "Redpanda lag not measured in this run",
    },
    {
      title: "Active parts in the spans table",
      series: [{ name: "parts", color: COLORS.gray, points: point(samples, "parts") }],
      note: "ClickHouse not measured in this run",
    },
  ].filter((p) => showEmptyPanels || p.series.some((s) => s.points.length > 0)),
});

writeFileSync(`${dir}summary.json`, JSON.stringify(summary, null, 2));
writeFileSync(`${dir}summary.md`, toMarkdown(summary));
writeFileSync(`${dir}chart.svg`, chart);
writeFileSync(`${dir}environment.json`, JSON.stringify(environment, null, 2));
writeFileSync(`${dir}series.json`, JSON.stringify({ k6_5s_windows: series, samples }, null, 2));

console.log("\n" + toMarkdown(summary));
console.log(`Saved to loadtest/results/${name}/ (summary.md, chart.svg, summary.json)`);
if (admin) await admin.disconnect().catch(() => undefined);
if (ch) await ch.close();
process.exit(summary.verdict.zero_dropped === false ? 2 : 0);
