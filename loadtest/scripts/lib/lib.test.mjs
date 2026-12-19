import { describe, expect, it } from "vitest";
import { renderChart } from "./chart.mjs";
import { computeLag, endOffset, sampleKafka } from "./kafka-lag.mjs";
import { buildSummary, toMarkdown } from "./report.mjs";
import { bucketK6Points, percentileOf, ratesFromCounter } from "./series.mjs";

const point = (metric, seconds, value) =>
  JSON.stringify({
    type: "Point",
    metric,
    data: { time: new Date(Date.UTC(2026, 11, 1, 10, 0, seconds)).toISOString(), value },
  });

describe("series", () => {
  it("groups k6 points into windows with request rate, accepted events and percentiles", () => {
    const lines = [
      point("http_req_duration", 0, 10),
      point("http_req_duration", 1, 20),
      point("http_req_duration", 2, 30),
      point("http_req_duration", 3, 40),
      point("http_req_duration", 4, 500),
      point("events_accepted", 1, 20),
      point("events_accepted", 3, 20),
      point("http_req_duration", 6, 5),
      point("events_accepted", 6, 20),
      JSON.stringify({ type: "Metric", data: {} }),
      "not json",
    ];
    const [first, second] = bucketK6Points(lines, 5);
    expect(first).toMatchObject({ t: 0, requests_per_second: 1, events_accepted_per_second: 8 });
    expect(first.p50_ms).toBe(30);
    expect(first.p99_ms).toBe(500);
    expect(second).toMatchObject({
      t: 5,
      requests_per_second: 0.2,
      events_accepted_per_second: 4,
      p50_ms: 5,
    });
  });

  it("turns a cumulative counter into per-second rates", () => {
    const samples = [
      { t: 0, written: 0 },
      { t: 2, written: 2000 },
      { t: 4, written: 3000 },
      { t: 6 },
    ];
    expect(ratesFromCounter(samples, "written")).toEqual([
      { t: 2, rate: 1000 },
      { t: 4, rate: 500 },
    ]);
  });

  it("computes percentiles of an unsorted list", () => {
    expect(percentileOf([5, 1, 4, 2, 3], 50)).toBe(3);
    expect(percentileOf([], 95)).toBe(0);
  });
});

describe("kafka lag", () => {
  it("is the distance between the end of each partition and the committed position", () => {
    const topic = [
      { partition: 0, high: "100", low: "0" },
      { partition: 1, high: "50", low: "0" },
    ];
    const group = [
      { partition: 0, offset: "90" },
      { partition: 1, offset: "50" },
    ];
    expect(computeLag(topic, group)).toEqual({ published: 150, committed: 140, lag: 10 });
  });

  it("treats a partition with no committed offset (-1) as starting from the beginning", () => {
    const topic = [{ partition: 0, high: "40", low: "10" }];
    expect(computeLag(topic, [{ partition: 0, offset: "-1" }]).lag).toBe(30);
    expect(computeLag(topic, []).lag).toBe(30);
  });

  it("reads both sides through the admin client", async () => {
    const admin = {
      fetchTopicOffsets: async () => [{ partition: 0, high: "10", low: "0" }],
      fetchOffsets: async () => [{ partitions: [{ partition: 0, offset: "4" }] }],
    };
    expect(await sampleKafka(admin, "events", "group")).toEqual({
      published: 10,
      committed: 4,
      lag: 6,
    });
    expect(await endOffset(admin, "events")).toBe(10);
    expect(
      await endOffset(
        { fetchTopicOffsets: async () => Promise.reject(new Error("no topic")) },
        "dlq",
      ),
    ).toBe(0);
  });
});

describe("chart", () => {
  const chart = renderChart({
    title: "Run <1> & test",
    header: ["header line"],
    panels: [
      {
        title: "Events per second",
        series: [
          {
            name: "accepted",
            color: "#2563eb",
            points: [
              { x: 0, y: 0 },
              { x: 10, y: 1000 },
              { x: 20, y: 950 },
            ],
          },
        ],
      },
      {
        title: "Consumer lag",
        series: [{ name: "lag", color: "#7c3aed", points: [] }],
        note: "not measured here",
      },
    ],
  });

  it("is a complete SVG with every panel title and one line per series", () => {
    expect(chart.startsWith("<svg")).toBe(true);
    expect(chart.trim().endsWith("</svg>")).toBe(true);
    expect(chart).toContain("Events per second");
    expect(chart).toContain("Consumer lag");
    expect((chart.match(/<path /g) ?? []).length).toBe(1);
  });

  it("escapes text and explains an empty panel", () => {
    expect(chart).toContain("Run &lt;1&gt; &amp; test");
    expect(chart).toContain("not measured here");
  });
});

describe("summary", () => {
  const k6 = {
    state: { testRunDurationMs: 100_000 },
    metrics: {
      http_req_duration: { values: { med: 2.5, "p(95)": 8, "p(99)": 20, max: 90 } },
      http_req_failed: { values: { rate: 0 } },
      http_reqs: { values: { count: 5000 } },
      events_sent: { values: { count: 100_000 } },
      events_accepted: { values: { count: 100_000 } },
      events_rejected: { values: { count: 0 } },
      http_429: { values: { count: 0 } },
      http_5xx: { values: { count: 0 } },
    },
  };
  const base = {
    name: "run-x",
    config: { peak_events_per_second: 1000, events_per_request: 20, ramp: "60s", hold: "3m" },
    environment: {},
    k6,
    series: [{ events_accepted_per_second: 1000 }],
    samples: [
      { lag: 5, parts: 12 },
      { lag: 900, parts: 40 },
      { lag: 0, parts: 38 },
    ],
    drainSeconds: 6,
    startedAt: "2026-12-01T10:00:00Z",
    finishedAt: "2026-12-01T10:05:00Z",
  };
  const stored = (distinct) => ({
    distinct_events: distinct,
    raw_rows: distinct + 40,
    duplicate_rows: 40,
    span_inserts: {
      count: 90,
      p50_ms: 30,
      p95_ms: 80,
      p99_ms: 120,
      max_ms: 200,
      avg_rows: 900,
      total_rows: 80_000,
    },
  });
  const lookup = {
    traces_sampled: 40,
    final: { p50_ms: 40, p95_ms: 90, max_ms: 120 },
    limit_1_by: { p50_ms: 15, p95_ms: 30, max_ms: 50 },
  };

  it("reports zero dropped when every accepted event is stored", () => {
    const summary = buildSummary({
      ...base,
      kafka: { dead_lettered: 0 },
      clickhouse: stored(100_000),
      lookup,
    });
    expect(summary.verdict).toMatchObject({
      dropped_events: 0,
      zero_dropped: true,
      error_rate_ok: true,
    });
    expect(summary.pipeline).toMatchObject({ peak_consumer_lag: 900, peak_active_parts: 40 });
    expect(summary.api.average_events_per_second).toBe(1000);
    const markdown = toMarkdown(summary);
    expect(markdown).toContain("**0** (zero, as required)");
    expect(markdown).toContain("2.5 / 8 / 20 ms");
  });

  it("flags missing events", () => {
    const summary = buildSummary({
      ...base,
      kafka: { dead_lettered: 0 },
      clickhouse: stored(99_990),
      lookup,
    });
    expect(summary.verdict).toMatchObject({ dropped_events: 10, zero_dropped: false });
    expect(toMarkdown(summary)).toContain("NOT zero");
  });

  it("copes with a ClickHouse that has no query log", () => {
    const summary = buildSummary({
      ...base,
      kafka: { dead_lettered: 0 },
      clickhouse: { ...stored(100_000), span_inserts: null },
      lookup,
    });
    expect(toMarkdown(summary)).toContain("system.query_log is disabled");
  });

  it("says what was not measured in an API-only run", () => {
    const summary = buildSummary({ ...base, kafka: null, clickhouse: null, lookup: null });
    expect(summary.verdict.zero_dropped).toBeNull();
    const markdown = toMarkdown(summary);
    expect(markdown).toContain("not measured in this run");
  });
});
