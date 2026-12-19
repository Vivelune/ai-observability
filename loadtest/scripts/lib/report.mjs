import { ratesFromCounter } from "./series.mjs";

const n = (value, digits = 1) =>
  value === null || value === undefined ? "n/a" : Number(Number(value).toFixed(digits));

/** Combine everything measured in a run into one summary object. */
export function buildSummary({
  name,
  config,
  environment,
  k6,
  series,
  samples,
  kafka,
  clickhouse,
  drainSeconds,
  lookup,
  startedAt,
  finishedAt,
}) {
  const metric = (key) => k6.metrics?.[key]?.values ?? {};
  const duration = metric("http_req_duration");
  const accepted = metric("events_accepted").count ?? 0;
  const sent = metric("events_sent").count ?? 0;
  const rejected = metric("events_rejected").count ?? 0;
  const loadSeconds = (k6.state?.testRunDurationMs ?? 0) / 1000;
  const peakAccepted = Math.max(0, ...series.map((s) => s.events_accepted_per_second));
  const peakLag = Math.max(0, ...samples.map((s) => s.lag ?? 0));
  const peakParts = Math.max(0, ...samples.map((s) => s.parts ?? 0));
  const dropped = clickhouse ? accepted - clickhouse.distinct_events : null;

  const summary = {
    name,
    started_at: startedAt,
    finished_at: finishedAt,
    config,
    environment,
    api: {
      requests: metric("http_reqs").count ?? 0,
      failed_rate: metric("http_req_failed").rate ?? 0,
      p50_ms: n(duration.med),
      p95_ms: n(duration["p(95)"]),
      p99_ms: n(duration["p(99)"]),
      max_ms: n(duration.max),
      events_sent: sent,
      events_accepted: accepted,
      events_rejected: rejected,
      http_429: metric("http_429").count ?? 0,
      http_5xx: metric("http_5xx").count ?? 0,
      average_events_per_second: loadSeconds ? n(accepted / loadSeconds, 0) : null,
      peak_events_per_second: n(peakAccepted, 0),
    },
    pipeline: kafka
      ? {
          kafka_measured: true,
          peak_consumer_lag: peakLag,
          drain_seconds: drainSeconds,
          dead_lettered_events: kafka.dead_lettered,
          peak_active_parts: peakParts,
        }
      : { kafka_measured: false },
    clickhouse: clickhouse ? { ...clickhouse, lookup } : null,
    verdict: {
      dropped_events: dropped,
      zero_dropped: dropped === null ? null : dropped === 0,
      error_rate_ok: (metric("http_req_failed").rate ?? 0) < 0.01,
      api_p95_under_500ms: (duration["p(95)"] ?? Infinity) < 500,
    },
  };
  return summary;
}

export function toMarkdown(s) {
  const lines = [];
  lines.push(`### Run \`${s.name}\``, "");
  lines.push(
    `Target ${s.config.peak_events_per_second} events/s (${s.config.events_per_request} events per request), ramp ${s.config.ramp}, hold ${s.config.hold}. Started ${s.started_at}.`,
    "",
  );
  lines.push("| Measure | Result |", "| --- | --- |");
  lines.push(
    `| API latency p50 / p95 / p99 | ${s.api.p50_ms} / ${s.api.p95_ms} / ${s.api.p99_ms} ms (max ${s.api.max_ms} ms) |`,
  );
  lines.push(
    `| Requests | ${s.api.requests}, failed ${n(s.api.failed_rate * 100, 2)}% (429: ${s.api.http_429}, 5xx: ${s.api.http_5xx}) |`,
  );
  lines.push(
    `| Events sent / accepted / rejected | ${s.api.events_sent} / ${s.api.events_accepted} / ${s.api.events_rejected} |`,
  );
  lines.push(
    `| Throughput | average ${s.api.average_events_per_second} events/s, peak ${s.api.peak_events_per_second} events/s (5 s windows) |`,
  );
  if (s.pipeline.kafka_measured) {
    lines.push(
      `| Consumer lag | peak ${s.pipeline.peak_consumer_lag} events, drained ${n(s.pipeline.drain_seconds, 0)} s after the load ended |`,
    );
    lines.push(`| Dead-lettered events | ${s.pipeline.dead_lettered_events} |`);
    lines.push(`| Active ClickHouse parts (spans) | peak ${s.pipeline.peak_active_parts} |`);
  } else {
    lines.push("| Consumer lag | not measured in this run |");
  }
  if (s.clickhouse) {
    const i = s.clickhouse.span_inserts;
    lines.push(
      `| ClickHouse events stored (distinct) | ${s.clickhouse.distinct_events} (duplicate rows before merge: ${s.clickhouse.duplicate_rows}) |`,
    );
    lines.push(
      i
        ? `| ClickHouse span insert time p50 / p95 / p99 | ${i.p50_ms} / ${i.p95_ms} / ${i.p99_ms} ms (${i.count} inserts, avg ${i.avg_rows} rows) |`
        : "| ClickHouse span insert time | not available (system.query_log is disabled on this server) |",
    );
    if (s.clickhouse.lookup) {
      const l = s.clickhouse.lookup;
      lines.push(
        `| Trace by id right after the load (${l.traces_sampled} traces) | FINAL p50 ${l.final.p50_ms} / p95 ${l.final.p95_ms} ms, LIMIT 1 BY p50 ${l.limit_1_by.p50_ms} / p95 ${l.limit_1_by.p95_ms} ms |`,
      );
    }
    lines.push(
      `| **Dropped events** (accepted but not stored) | **${s.verdict.dropped_events}** ${s.verdict.zero_dropped ? "(zero, as required)" : "(NOT zero)"} |`,
    );
  } else {
    lines.push("| ClickHouse | not measured in this run |");
  }
  lines.push("");
  return lines.join("\n");
}

export { ratesFromCounter };
