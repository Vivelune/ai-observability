import { describe, expect, it } from "vitest";
import { isDataError } from "./errors";
import { transformMessage } from "./transform";
import {
  clickhouseError,
  evalEvent,
  llmSpanEvent,
  networkError,
  prices,
  spanEvent,
  stored,
  traceEvent,
  uuid,
} from "./testing/builders";

const book = prices();
const run = (event: object, tenant?: string) => transformMessage(stored(event, tenant), book);

describe("transformMessage: spans", () => {
  it("maps a span to one row, with the tenant from the message", () => {
    const trace = uuid();
    const event = spanEvent(trace, { parent_span_id: uuid(), metadata: { a: 1 } });
    const result = run(event, "tenant-x");
    expect(result).toMatchObject({ ok: true, table: "spans" });
    if (!result.ok) return;
    expect(result.row).toMatchObject({
      tenant_id: "tenant-x",
      trace_id: trace,
      span_id: event.data.span_id,
      parent_span_id: event.data.parent_span_id,
      type: "generic",
      status: "ok",
      duration_ms: 1000,
      event_id: event.event_id,
      sent_at: event.sent_at,
      metadata: '{"a":1}',
      cost_micro_usd: 0,
      pricing_version: 0,
    });
  });

  it("leaves end_time and duration empty for a running span", () => {
    const result = run(spanEvent(uuid(), { status: "running", end_time: undefined }));
    expect(result).toMatchObject({
      ok: true,
      row: { end_time: null, duration_ms: null, status: "running" },
    });
  });

  it("stores error details", () => {
    const result = run(
      spanEvent(uuid(), { status: "error", error: { type: "TimeoutError", message: "slow" } }),
    );
    expect(result).toMatchObject({
      ok: true,
      row: { error_type: "TimeoutError", error_message: "slow" },
    });
  });

  it("flattens messages arrays to JSON text and records the format", () => {
    const input = [{ role: "user", content: "hi" }];
    const result = run(llmSpanEvent(uuid(), { input, output: "hello" }));
    expect(result).toMatchObject({
      ok: true,
      row: {
        input: JSON.stringify(input),
        input_format: "messages",
        output: "hello",
        output_format: "text",
        provider: "openai",
      },
    });
  });
});

describe("transformMessage: cost", () => {
  it("computes micro-dollars from the price table, as an integer", () => {
    // 1000 input tokens at $0.15/M = 150 micro-dollars, 500 output at $0.60/M = 300
    const result = run(llmSpanEvent(uuid(), { input_tokens: 1000, output_tokens: 500 }));
    expect(result).toMatchObject({
      ok: true,
      unpriced: false,
      row: { cost_micro_usd: 450, pricing_version: 1 },
    });
  });

  it("matches a dated model name to the longest prefix", () => {
    const result = run(
      llmSpanEvent(uuid(), {
        model: "gpt-4o-mini-2024-07-18",
        input_tokens: 1_000_000,
        output_tokens: 0,
      }),
    );
    expect(result).toMatchObject({ row: { cost_micro_usd: 150_000, pricing_version: 1 } });
  });

  it("flags an unknown model as unpriced instead of guessing", () => {
    const result = run(
      llmSpanEvent(uuid(), { model: "mystery-1", input_tokens: 10, output_tokens: 10 }),
    );
    expect(result).toMatchObject({
      ok: true,
      unpriced: true,
      row: { cost_micro_usd: 0, pricing_version: 0 },
    });
  });

  it("does not price a span that reports no tokens", () => {
    expect(run(llmSpanEvent(uuid(), {}))).toMatchObject({
      unpriced: false,
      row: { cost_micro_usd: 0 },
    });
  });
});

describe("transformMessage: values ClickHouse would silently corrupt", () => {
  it("saturates token counts at the UInt32 maximum but prices the real number", () => {
    const result = run(llmSpanEvent(uuid(), { input_tokens: 5_000_000_000, output_tokens: 0 }));
    expect(result).toMatchObject({
      ok: true,
      row: { input_tokens: 4_294_967_295, output_tokens: 0 },
    });
    if (result.ok) expect(result.row.cost_micro_usd).toBe(750_000_000); // 5e9 tokens at $0.15/M
  });

  it("sends a timestamp outside 1900-2299 to the dead-letter topic", () => {
    const early = transformMessage(
      stored(
        spanEvent(uuid(), {
          start_time: "0001-01-01T00:00:00.000Z",
          end_time: undefined,
          status: "running",
        }),
      ),
      book,
    );
    expect(early).toMatchObject({ ok: false });
    const late = transformMessage(
      stored(traceEvent(uuid(), { start_time: "9999-12-31T00:00:00.000Z", end_time: undefined })),
      book,
    );
    expect(late).toMatchObject({ ok: false });
    if (!late.ok) expect(late.reason).toContain("1900-2299");
  });
});

describe("transformMessage: traces and evals", () => {
  it("maps a trace", () => {
    const result = run(
      traceEvent(uuid(), { user_id: "u1", session_id: "s1", tags: ["prod"], metadata: { v: 2 } }),
    );
    expect(result).toMatchObject({
      ok: true,
      table: "traces",
      row: {
        user_id: "u1",
        session_id: "s1",
        tags: ["prod"],
        metadata: '{"v":2}',
        tenant_id: "tenant-acme",
      },
    });
  });

  it("maps an eval result", () => {
    const result = run(evalEvent(uuid()));
    expect(result).toMatchObject({
      ok: true,
      table: "evals",
      row: { name: "relevance", score: 0.9, span_id: null, reasoning: "" },
    });
  });
});

describe("transformMessage: messages that can never be inserted", () => {
  const reason = (value: string | null) => {
    const result = transformMessage(value, book);
    return result.ok ? "OK" : result.reason;
  };

  it("rejects non-JSON, empty and unstamped messages", () => {
    expect(reason("not json")).toContain("not valid JSON");
    expect(reason(null)).toContain("no value");
    expect(reason(JSON.stringify(spanEvent(uuid())))).toContain("tenant_id");
  });

  it("rejects an unsupported schema version", () => {
    expect(reason(stored({ ...spanEvent(uuid()), schema_version: "9.0" }))).toContain(
      "unsupported schema_version",
    );
  });

  it("rejects an event that fails the contract", () => {
    expect(reason(stored({ ...spanEvent(uuid()), event_type: "banana" }))).toContain(
      "invalid event",
    );
  });
});

describe("error classification", () => {
  it("treats parse and type errors as data errors", () => {
    for (const code of ["27", "41", "72", "53", "376"]) {
      expect(isDataError(clickhouseError(code))).toBe(true);
    }
  });

  it("treats everything operational as retryable", () => {
    expect(isDataError(networkError())).toBe(false);
    expect(isDataError(clickhouseError("60"))).toBe(false); // table does not exist
    expect(isDataError(clickhouseError("516"))).toBe(false); // authentication failed
    expect(isDataError(clickhouseError("252"))).toBe(false); // too many parts
    expect(isDataError(new Error("boom"))).toBe(false);
  });
});
