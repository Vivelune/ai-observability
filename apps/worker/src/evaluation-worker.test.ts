
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  processor: undefined as
    | ((job: { data: unknown; id?: string }) => Promise<void>)
    | undefined,
  handlers: {} as Record<string, (...args: unknown[]) => void>,
  closed: false,
  redisClosed: false,
}));

vi.mock("bullmq", () => ({
  Worker: class {
    constructor(
      _name: string,
      processor: typeof state.processor,
      _options: unknown,
    ) {
      state.processor = processor;
    }

    on(event: string, handler: (...args: unknown[]) => void) {
      state.handlers[event] = handler;
      return this;
    }

    async close() {
      state.closed = true;
    }
  },
}));

vi.mock("ioredis", () => ({
  default: class {
    async quit() {
      state.redisClosed = true;
    }
  },
}));

import type { ClickHouseClient } from "@clickhouse/client";
import { loadConfig } from "./config";
import { createEvaluationWorker } from "./evaluation-worker";
import { silentLogger } from "./logger";

const config = loadConfig({
  OPENAI_API_KEY: "test-key",
});

const tenantId = "11111111-1111-4111-8111-111111111111";
const traceId = "22222222-2222-4222-8222-222222222222";
const spanId = "33333333-3333-4333-8333-333333333333";

function build() {
  const clickhouse = {
    query: vi.fn().mockResolvedValue({
      json: async () => [
        {
          span_id: spanId,
          input: "What is artificial intelligence?",
          output:
            "Artificial intelligence enables machines to perform tasks requiring human-like intelligence.",
        },
      ],
    }),
  } as unknown as ClickHouseClient;

  const evaluator = {
    evaluate: vi.fn().mockResolvedValue({
      score: 1,
      reasoning: "The response directly answers the question.",
    }),
  };

  const publisher = {
    publishEvent: vi.fn().mockResolvedValue(undefined),
  };

  const worker = createEvaluationWorker(
    "redis://localhost:6379",
    clickhouse,
    evaluator,
    publisher,
    config,
    silentLogger,
  );

  return { worker, clickhouse, evaluator, publisher };
}

beforeEach(() => {
  state.processor = undefined;
  state.handlers = {};
  state.closed = false;
  state.redisClosed = false;
});

describe("EvaluationWorker", () => {
  it("retrieves a trace, evaluates it and publishes the result", async () => {
    const { clickhouse, evaluator, publisher } = build();

    expect(state.processor).toBeDefined();

    await state.processor!({
      id: `eval-${tenantId}-${traceId}-relevance`,
      data: {
        tenant_id: tenantId,
        trace_id: traceId,
        eval_name: "relevance",
      },
    });

    expect(clickhouse.query).toHaveBeenCalledOnce();

    expect(evaluator.evaluate).toHaveBeenCalledWith({
      input: "What is artificial intelligence?",
      output:
        "Artificial intelligence enables machines to perform tasks requiring human-like intelligence.",
    });

    expect(publisher.publishEvent).toHaveBeenCalledOnce();

    const event = publisher.publishEvent.mock.calls[0][0];

    expect(event).toMatchObject({
      schema_version: "0.1",
      event_type: "eval_result",
      tenant_id: tenantId,
      data: {
        trace_id: traceId,
        span_id: spanId,
        name: "relevance",
        score: 1,
        reasoning: "The response directly answers the question.",
        judge_model: config.evalModel,
      },
    });

    expect(event.event_id).toBeDefined();
    expect(event.data.eval_id).toBeDefined();
  });

  it("does not publish when no completed LLM span exists", async () => {
    const { clickhouse, evaluator, publisher } = build();

    vi.mocked(clickhouse.query).mockResolvedValue({
      json: async () => [],
    } as never);

    await expect(
      state.processor!({
        data: {
          tenant_id: tenantId,
          trace_id: traceId,
          eval_name: "relevance",
        },
      }),
    ).rejects.toThrow(
      "No completed LLM span with input and output was found for this trace",
    );

    expect(evaluator.evaluate).not.toHaveBeenCalled();
    expect(publisher.publishEvent).not.toHaveBeenCalled();
  });

  it("propagates evaluator failures so BullMQ can retry the job", async () => {
    const { evaluator, publisher } = build();

    vi.mocked(evaluator.evaluate).mockRejectedValueOnce(
      new Error("Temporary judge API failure"),
    );

    await expect(
      state.processor!({
        data: {
          tenant_id: tenantId,
          trace_id: traceId,
          eval_name: "relevance",
        },
      }),
    ).rejects.toThrow("Temporary judge API failure");

    expect(publisher.publishEvent).not.toHaveBeenCalled();
  });

  it("closes the BullMQ worker and Redis connection", async () => {
    const { worker } = build();

    await worker.close();

    expect(state.closed).toBe(true);
    expect(state.redisClosed).toBe(true);
  });
});
