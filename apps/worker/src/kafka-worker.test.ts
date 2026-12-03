import { beforeEach, describe, expect, it, vi } from "vitest";

// A scripted stand-in for kafkajs, so the wiring can be tested without a broker.
const state = vi.hoisted(() => ({
  runConfig: undefined as
    undefined | { autoCommit: boolean; eachMessage: (payload: unknown) => Promise<void> },
  subscribed: undefined as undefined | { topic: string; fromBeginning: boolean },
  committed: [] as unknown[],
  produced: [] as unknown[],
  groupId: undefined as string | undefined,
}));

vi.mock("kafkajs", () => {
  class Kafka {
    admin() {
      return {
        connect: async () => undefined,
        disconnect: async () => undefined,
        createTopics: async () => true,
      };
    }
    consumer(options: { groupId: string }) {
      state.groupId = options.groupId;
      return {
        connect: async () => undefined,
        disconnect: async () => undefined,
        subscribe: async (args: { topic: string; fromBeginning: boolean }) =>
          void (state.subscribed = args),
        run: async (config: NonNullable<typeof state.runConfig>) => void (state.runConfig = config),
        commitOffsets: async (offsets: unknown[]) => void state.committed.push(offsets),
      };
    }
    producer() {
      return {
        connect: async () => undefined,
        disconnect: async () => undefined,
        send: async (request: unknown) => void state.produced.push(request),
      };
    }
  }
  return { Kafka, logLevel: { WARN: 2 } };
});

import { BatchProcessor } from "./batch-processor";
import { loadConfig } from "./config";
import { KafkaWorker } from "./kafka-worker";
import { silentLogger } from "./logger";
import { FakeWarehouse, message, prices, resetOffsets, spanEvent, uuid } from "./testing/builders";

const config = loadConfig({ BATCH_MAX_WAIT_MS: "20", BATCH_MAX_EVENTS: "1000" });

function build() {
  const worker = new KafkaWorker(config, silentLogger);
  const warehouse = new FakeWarehouse();
  const processor = new BatchProcessor(
    { maxEvents: 1000, maxRetries: 3, retryBaseMs: 1, retryMaxMs: 5 },
    { sink: warehouse, committer: worker, dlq: worker, prices: prices(), logger: silentLogger },
  );
  worker.bind(processor);
  return { worker, warehouse, processor };
}

const kafkaRecord = (event: object | string, partition = 0) => {
  const m = message(event, partition);
  return {
    topic: m.topic,
    partition,
    message: {
      offset: m.offset,
      key: Buffer.from(m.key ?? ""),
      value: Buffer.from(m.value ?? ""),
      timestamp: "0",
    },
  };
};

beforeEach(() => {
  resetOffsets();
  state.committed.length = 0;
  state.produced.length = 0;
});

describe("KafkaWorker", () => {
  it("uses a consumer group, reads from the start and never auto-commits", async () => {
    const { worker } = build();
    await worker.start();
    expect(state.groupId).toBe("ai-observability-worker");
    expect(state.subscribed).toEqual({ topic: "events", fromBeginning: true });
    expect(state.runConfig?.autoCommit).toBe(false);
    await worker.stop(50);
  });

  it("flushes a partial batch on the timer and commits only afterwards", async () => {
    const { worker, warehouse } = build();
    await worker.start();
    await state.runConfig!.eachMessage(kafkaRecord(spanEvent(uuid())));
    await state.runConfig!.eachMessage(kafkaRecord(spanEvent(uuid())));
    expect(state.committed).toHaveLength(0); // buffered, not yet written

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(warehouse.raw.spans).toHaveLength(2);
    expect(state.committed).toEqual([[{ topic: "events", partition: 0, offset: "2" }]]);
    await worker.stop(50);
  });

  it("writes dead letters to the dead-letter topic with the original message", async () => {
    const { worker } = build();
    await worker.start();
    await state.runConfig!.eachMessage(kafkaRecord("not json at all"));
    await new Promise((resolve) => setTimeout(resolve, 80));

    const request = state.produced[0] as {
      topic: string;
      messages: Array<{ value: string; key: string | null }>;
    };
    expect(request.topic).toBe("events.dlq");
    expect(JSON.parse(request.messages[0].value)).toMatchObject({
      code: "invalid_message",
      source: { topic: "events", partition: 0, offset: "0", value: "not json at all" },
    });
    await worker.stop(50);
  });

  it("writes what is buffered before stopping", async () => {
    const { worker, warehouse } = build();
    await worker.start();
    await state.runConfig!.eachMessage(kafkaRecord(spanEvent(uuid())));
    await worker.stop(1000);
    expect(warehouse.raw.spans).toHaveLength(1);
    expect(state.committed).toHaveLength(1);
  });
});
