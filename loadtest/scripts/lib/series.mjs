// Turns raw measurements into time series for the chart.

export const percentileOf = (values, p) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};

/**
 * k6 writes one JSON line per measurement (--out json). Group the ones we care about into
 * fixed time windows: requests/s, accepted events/s and API latency percentiles.
 * `lines` is any iterable of JSON strings.
 */
export function bucketK6Points(lines, bucketSeconds = 5) {
  const buckets = new Map();
  let first = Infinity;
  const at = (time) => {
    const t = Date.parse(time) / 1000;
    first = Math.min(first, t);
    return t;
  };
  const points = [];
  for (const line of lines) {
    if (!line || !line.includes('"type":"Point"')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const metric = row.metric;
    if (metric !== "http_req_duration" && metric !== "events_accepted" && metric !== "events_sent")
      continue;
    points.push({ metric, t: at(row.data.time), value: row.data.value });
  }
  for (const point of points) {
    const index = Math.floor((point.t - first) / bucketSeconds);
    const bucket = buckets.get(index) ?? { durations: [], accepted: 0, sent: 0 };
    if (point.metric === "http_req_duration") bucket.durations.push(point.value);
    if (point.metric === "events_accepted") bucket.accepted += point.value;
    if (point.metric === "events_sent") bucket.sent += point.value;
    buckets.set(index, bucket);
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, b]) => ({
      t: index * bucketSeconds,
      requests_per_second: b.durations.length / bucketSeconds,
      events_sent_per_second: b.sent / bucketSeconds,
      events_accepted_per_second: b.accepted / bucketSeconds,
      p50_ms: percentileOf(b.durations, 50),
      p95_ms: percentileOf(b.durations, 95),
      p99_ms: percentileOf(b.durations, 99),
    }));
}

/** Per-second rate from a cumulative counter sampled over time: [{t, value}] -> [{t, rate}]. */
export function ratesFromCounter(samples, key) {
  const out = [];
  for (let i = 1; i < samples.length; i++) {
    const dt = samples[i].t - samples[i - 1].t;
    const previous = samples[i - 1][key];
    const current = samples[i][key];
    if (dt <= 0 || previous == null || current == null) continue;
    out.push({ t: samples[i].t, rate: Math.max(0, (current - previous) / dt) });
  }
  return out;
}
