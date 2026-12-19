// Load test for POST /v1/events. Run it with loadtest/scripts/run.mjs (which also watches
// Redpanda lag and ClickHouse), or on its own:
//
//   k6 run -e API_KEYS=aiobs_xxx loadtest/k6-ingest.js
//
// Settings (all optional, pass with -e NAME=value):
//   API_KEYS             comma separated API keys; requests rotate through them (one per tenant)
//   INGEST_URL           default http://localhost:3001
//   PEAK_EVENTS_PER_SEC  default 1000   the rate to reach and hold
//   EVENTS_PER_REQUEST   default 20     events in each POST (4 traces of 5 events each)
//   WARMUP / RAMP / HOLD default 20s / 60s / 3m
//   RESULTS_DIR          default loadtest/results/default (k6-summary.json is written there)
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const env = (name, fallback) =>
  __ENV[name] !== undefined && __ENV[name] !== "" ? __ENV[name] : fallback;

const URL = env("INGEST_URL", "http://localhost:3001");
const KEYS = env("API_KEYS", env("API_KEY", "dev-key")).split(",");
const PEAK = Number(env("PEAK_EVENTS_PER_SEC", "1000"));
const PER_REQUEST = Number(env("EVENTS_PER_REQUEST", "20"));
const RESULTS_DIR = env("RESULTS_DIR", "loadtest/results/default");
const PEAK_REQUESTS = Math.max(1, Math.round(PEAK / PER_REQUEST));

export const options = {
  scenarios: {
    ingest: {
      executor: "ramping-arrival-rate",
      timeUnit: "1s",
      startRate: 1,
      preAllocatedVUs: Math.max(20, PEAK_REQUESTS),
      maxVUs: Math.max(100, PEAK_REQUESTS * 4),
      stages: [
        { target: Math.max(1, Math.round(PEAK_REQUESTS * 0.25)), duration: env("WARMUP", "20s") },
        { target: PEAK_REQUESTS, duration: env("RAMP", "60s") },
        { target: PEAK_REQUESTS, duration: env("HOLD", "3m") },
        { target: 0, duration: "10s" },
      ],
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<500", "p(99)<1000"],
    events_rejected: ["count==0"],
  },
  summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
};

const eventsSent = new Counter("events_sent");
const eventsAccepted = new Counter("events_accepted");
const eventsRejected = new Counter("events_rejected");
const rateLimited = new Counter("http_429");
const serverErrors = new Counter("http_5xx");

function hex(n) {
  let out = "";
  for (let i = 0; i < n; i++) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;

const QUESTION = "How do I reset my password and recover access to my account? ".repeat(6);
const ANSWER =
  "Open Settings, choose Security, then select Reset password and follow the steps. ".repeat(5);

// One realistic trace = 5 events: a retrieval span, an llm span, a tool span, a generic span and
// the trace itself. All ids are fresh, so every event is unique and countable afterwards.
function traceEvents(now) {
  const traceId = uuid();
  const start = new Date(now - 1500).toISOString();
  const end = new Date(now - 200).toISOString();
  const sentAt = new Date(now).toISOString();
  const base = { schema_version: "0.1", sent_at: sentAt };
  const span = (type, name, extra) => ({
    ...base,
    event_id: uuid(),
    event_type: "span",
    data: Object.assign(
      {
        span_id: uuid(),
        trace_id: traceId,
        type,
        name,
        start_time: start,
        end_time: end,
        status: "ok",
      },
      extra,
    ),
  });
  return [
    span("retrieval", "retrieve docs", { metadata: { top_k: 5 } }),
    span("llm", "answer", {
      llm: {
        model: "gpt-4o-mini",
        provider: "openai",
        input: [
          { role: "system", content: "Answer using the context." },
          { role: "user", content: QUESTION },
        ],
        output: ANSWER,
        input_tokens: 300,
        output_tokens: 150,
        parameters: { temperature: 0.2 },
      },
    }),
    span("tool", "lookup account", {}),
    span("generic", "format", {}),
    {
      ...base,
      event_id: uuid(),
      event_type: "trace",
      data: {
        trace_id: traceId,
        name: "support-chat",
        start_time: start,
        end_time: end,
        user_id: `user-${hex(4)}`,
        tags: ["loadtest"],
      },
    },
  ];
}

function batch(size) {
  const now = Date.now();
  const events = [];
  while (events.length < size) events.push(...traceEvents(now));
  return events.slice(0, size);
}

export default function () {
  const events = batch(PER_REQUEST);
  const key = KEYS[__ITER % KEYS.length];
  const res = http.post(`${URL}/v1/events`, JSON.stringify({ events }), {
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    tags: { name: "POST /v1/events" },
  });

  eventsSent.add(events.length);
  if (res.status === 429) rateLimited.add(1);
  if (res.status >= 500) serverErrors.add(1);

  const ok = check(res, { "status is 202": (r) => r.status === 202 });
  if (ok) {
    const body = res.json();
    eventsAccepted.add(body.accepted);
    eventsRejected.add(body.rejected.length);
  }
}

export function handleSummary(data) {
  const out = {};
  out[`${RESULTS_DIR}/k6-summary.json`] = JSON.stringify(data, null, 2);
  const d = data.metrics.http_req_duration.values;
  const text =
    `requests: ${data.metrics.http_reqs.values.count}  events accepted: ${data.metrics.events_accepted ? data.metrics.events_accepted.values.count : 0}\n` +
    `latency ms  p50 ${d.med.toFixed(1)}  p95 ${d["p(95)"].toFixed(1)}  p99 ${d["p(99)"].toFixed(1)}  max ${d.max.toFixed(1)}\n` +
    `failed ${(data.metrics.http_req_failed.values.rate * 100).toFixed(2)}%\n`;
  out.stdout = text;
  return out;
}
