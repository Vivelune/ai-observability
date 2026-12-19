// Shared helpers for the load-test scripts.
import { createClient } from "@clickhouse/client";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Absolute path of loadtest/results/<name>, created if needed. Works from any working folder. */
export function resultsDir(name) {
  const dir = fileURLToPath(new URL(`../results/${name}/`, import.meta.url));
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function connect(database, requestTimeoutMs = 600_000) {
  return createClient({
    url: process.env.CLICKHOUSE_URL || "http://localhost:8123",
    username: process.env.CLICKHOUSE_USER || "aiobs",
    password: process.env.CLICKHOUSE_PASSWORD ?? "aiobs_dev",
    database,
    request_timeout: requestTimeoutMs,
    clickhouse_settings: {
      date_time_input_format: "best_effort",
      send_progress_in_http_headers: 1,
      http_headers_progress_interval_ms: "30000",
    },
  });
}

export function args(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--" || !argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    out[key] = next === undefined || next.startsWith("--") ? true : next;
    if (out[key] !== true) i++;
  }
  return out;
}

export const percentile = (sorted, p) =>
  sorted.length === 0
    ? 0
    : sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

export async function rows(client, query, query_params) {
  const result = await client.query({ query, query_params, format: "JSONEachRow" });
  return result.json();
}
