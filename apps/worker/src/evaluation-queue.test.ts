
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  queueName: "",
  options: undefined as Record<string, unknown> | undefined,
  jobs: [] as Array<{
    name: string;
    data: unknown;
    options: Record<string, unknown>;
  }>,
  closed: false,
  redisClosed: false,
}));

vi.mock("bullmq", () => ({
  Queue: class {
    constructor(name: string, options: Record<string, unknown>) {
      state.queueName = name;
      state.options = options;
    }

    async add(
      name: string,
      data: unknown,
      options: Record<string, unknown>,
    ) {
      state.jobs.push({ name, data, options });
      return { id: options.jobId };
    }

    async close() {
      state.closed = true;
    }
  },
}));

vi.mock("ioredis", () => ({
  default: class {
    constructor() {}

    async quit() {
      state.redisClosed = true;
    }
  },
}));

import { createEvaluationQueue } from "./evaluation-queue";

const tenantId = "11111111-1111-4111-8111-111111111111";
const traceId = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  state.queueName = "";
  state.options = undefined;
  state.jobs.length = 0;
  state.closed = false;
  state.redisClosed = false;
});

describe("EvaluationQueue", () => {
  it("creates the trace evaluation queue", () => {
    const queue = createEvaluationQueue("redis://localhost:6379");

    expect(state.queueName).toBe("trace-evaluations");
    expect(state.options).toBeDefined();

    void queue.close();
  });

  it("enqueues relevance evaluations with deterministic job IDs", async () => {
    const queue = createEvaluationQueue("redis://localhost:6379");

    const job = {
      tenant_id: tenantId,
      trace_id: traceId,
      eval_name: "relevance",
    };

    await queue.enqueue(job);
    await queue.enqueue(job);

    expect(state.jobs).toHaveLength(2);

    expect(state.jobs[0]).toMatchObject({
      name: "eval:relevance",
      data: job,
      options: {
        jobId: `eval-${tenantId}-${traceId}-relevance`,
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: 2000,
        },
        removeOnComplete: false,
        removeOnFail: false,
      },
    });

    expect(state.jobs[1].options.jobId).toBe(
      state.jobs[0].options.jobId,
    );

    await queue.close();
  });

  it("uses different job IDs for different tenants", async () => {
    const queue = createEvaluationQueue("redis://localhost:6379");

    await queue.enqueue({
      tenant_id: tenantId,
      trace_id: traceId,
      eval_name: "relevance",
    });

    await queue.enqueue({
      tenant_id: "44444444-4444-4444-8444-444444444444",
      trace_id: traceId,
      eval_name: "relevance",
    });

    expect(state.jobs[0].options.jobId).not.toBe(
      state.jobs[1].options.jobId,
    );

    await queue.close();
  });

  it("closes the queue and Redis connection", async () => {
    const queue = createEvaluationQueue("redis://localhost:6379");

    await queue.close();

    expect(state.closed).toBe(true);
    expect(state.redisClosed).toBe(true);
  });
});
