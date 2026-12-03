import { EventSchema, isSupportedVersion, type Io } from "@ai-observability/schema";
import { z } from "zod";
import { costMicros, type PriceBook } from "./pricing";
import type { Row, TableName } from "./types";

/** Fields the ingest API adds after validation. The worker trusts these and nothing else. */
const StoredFieldsSchema = z.object({
  tenant_id: z.string().min(1),
  received_at: z.string().datetime(),
});

export type TransformResult =
  { ok: true; table: TableName; row: Row; unpriced: boolean } | { ok: false; reason: string };

// ClickHouse does NOT reject out-of-range values. It silently wraps a UInt32 (5,000,000,000 tokens
// becomes 705,032,704) and clamps DateTime64 to 1900..2299. Both would store wrong data without
// any error, so the worker guards them itself.
const UINT32_MAX = 4_294_967_295;
const MIN_TIME = Date.UTC(1900, 0, 1);
const MAX_TIME = Date.UTC(2299, 11, 31, 23, 59, 59);
const saturate = (value: number): number => Math.min(value, UINT32_MAX);
const outOfRange = (timestamps: Array<string | undefined>): boolean =>
  timestamps.some((iso) => {
    if (iso === undefined) return false;
    const time = Date.parse(iso);
    return time < MIN_TIME || time > MAX_TIME;
  });

const json = (value: unknown): string => (value === undefined ? "" : JSON.stringify(value));

function io(value: Io | undefined): { text: string; format: "text" | "messages" } {
  if (value === undefined) return { text: "", format: "text" };
  return typeof value === "string"
    ? { text: value, format: "text" }
    : { text: JSON.stringify(value), format: "messages" };
}

function durationMs(start: string, end: string | undefined): number | null {
  if (end === undefined) return null;
  return Math.min(Math.max(0, Date.parse(end) - Date.parse(start)), UINT32_MAX);
}

/**
 * Turn one Kafka message value into one ClickHouse row. A message that can never become a row
 * (not JSON, wrong shape, unsupported version) returns ok:false and goes to the dead-letter topic.
 */
export function transformMessage(value: string | null, prices: PriceBook): TransformResult {
  if (value === null) return { ok: false, reason: "message has no value" };

  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    return { ok: false, reason: "message is not valid JSON" };
  }

  const stored = StoredFieldsSchema.safeParse(raw);
  if (!stored.success) {
    return {
      ok: false,
      reason: "missing tenant_id or received_at (was this sent by the ingest API?)",
    };
  }
  const version = (raw as { schema_version?: unknown }).schema_version;
  if (
    typeof version === "string" &&
    /^\d+$/.test(version.split(".")[0] ?? "") &&
    !isSupportedVersion(version)
  ) {
    return { ok: false, reason: `unsupported schema_version ${version}` };
  }
  const parsed = EventSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, reason: `invalid event: ${issue?.path.join(".")}: ${issue?.message}` };
  }

  const event = parsed.data;
  const times =
    event.event_type === "eval_result"
      ? [event.sent_at]
      : [event.sent_at, event.data.start_time, event.data.end_time];
  if (outOfRange([...times, stored.data.received_at])) {
    return { ok: false, reason: "a timestamp is outside 1900-2299, which ClickHouse cannot store" };
  }
  const common = {
    tenant_id: stored.data.tenant_id,
    event_id: event.event_id,
    sent_at: event.sent_at,
    received_at: stored.data.received_at,
  };

  if (event.event_type === "trace") {
    const t = event.data;
    return {
      ok: true,
      table: "traces",
      unpriced: false,
      row: {
        ...common,
        trace_id: t.trace_id,
        name: t.name,
        start_time: t.start_time,
        end_time: t.end_time ?? null,
        user_id: t.user_id ?? "",
        session_id: t.session_id ?? "",
        tags: t.tags ?? [],
        metadata: json(t.metadata),
      },
    };
  }

  if (event.event_type === "eval_result") {
    const e = event.data;
    return {
      ok: true,
      table: "evals",
      unpriced: false,
      row: {
        ...common,
        eval_id: e.eval_id,
        trace_id: e.trace_id,
        span_id: e.span_id ?? null,
        name: e.name,
        score: e.score,
        reasoning: e.reasoning ?? "",
        judge_model: e.judge_model ?? "",
      },
    };
  }

  const s = event.data;
  const llm = s.llm;
  const input = io(llm?.input);
  const output = io(llm?.output);
  const inputTokens = llm?.input_tokens ?? 0;
  const outputTokens = llm?.output_tokens ?? 0;

  // Cost is computed here, from the price that applied when the span started, so a wrong price
  // can be fixed in the database without redeploying any SDK. 0 / version 0 means "not priced".
  let cost = 0;
  let pricingVersion = 0;
  let unpriced = false;
  if (llm && (llm.input_tokens !== undefined || llm.output_tokens !== undefined)) {
    const price = prices.find(llm.provider, llm.model, new Date(s.start_time));
    if (price) {
      cost = costMicros(price, inputTokens, outputTokens);
      pricingVersion = price.id;
    } else {
      unpriced = true;
    }
  }

  return {
    ok: true,
    table: "spans",
    unpriced,
    row: {
      ...common,
      trace_id: s.trace_id,
      span_id: s.span_id,
      parent_span_id: s.parent_span_id ?? null,
      type: s.type,
      name: s.name,
      start_time: s.start_time,
      end_time: s.end_time ?? null,
      duration_ms: durationMs(s.start_time, s.end_time),
      status: s.status,
      error_type: s.error?.type ?? "",
      error_message: s.error?.message ?? "",
      provider: llm?.provider ?? "",
      model: llm?.model ?? "",
      input: input.text,
      input_format: input.format,
      output: output.text,
      output_format: output.format,
      io_truncated: llm?.io_truncated ?? false,
      input_tokens: saturate(inputTokens),
      output_tokens: saturate(outputTokens),
      cost_micro_usd: cost,
      pricing_version: pricingVersion,
      parameters: json(llm?.parameters),
      metadata: json(s.metadata),
    },
  };
}
