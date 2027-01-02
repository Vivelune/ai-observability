
import { Kafka, logLevel, type Consumer, type Producer } from "kafkajs";
import type { BatchProcessor } from "./batch-processor";
import type { Config } from "./config";
import type { Logger } from "./logger";
import type {
  DeadLetter,
  DeadLetterQueue,
  Offset,
  OffsetCommitter,
} from "./types";

/** Kafka consumer group that feeds a BatchProcessor and commits only what the processor confirms. */
export class KafkaWorker implements OffsetCommitter, DeadLetterQueue {
  private readonly kafka: Kafka;
  private readonly consumer: Consumer;
  private readonly producer: Producer;
  private timer?: ReturnType<typeof setInterval>;
  private processor?: BatchProcessor;

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
  ) {
    this.kafka = new Kafka({
      clientId: "ai-observability-worker",
      brokers: config.kafkaBrokers,
      connectionTimeout: config.kafkaConnectionTimeoutMs,
      requestTimeout: config.kafkaRequestTimeoutMs,
      retry: { retries: 5, initialRetryTime: 300 },
      logLevel: logLevel.WARN,
      logCreator: () => (entry) =>
        this.logger.warn("kafkajs", {
          kafka_level: entry.level,
          message: entry.log.message,
        }),
    });

    this.consumer = this.kafka.consumer({
      groupId: config.groupId,
      sessionTimeout: 60_000,
      heartbeatInterval: 5_000,
      maxBytesPerPartition: 2 * 1024 * 1024,
    });

    this.producer = this.kafka.producer({
      allowAutoTopicCreation: false,
    });
  }

  bind(processor: BatchProcessor): void {
    this.processor = processor;
  }

  /* ---------- Event publishing ---------- */

  async publishEvent(event: Record<string, unknown>): Promise<void> {
    await this.producer.send({
      topic: this.config.eventsTopic,
      acks: -1,
      messages: [
        {
          key: String(event.event_id ?? ""),
          value: JSON.stringify(event),
        },
      ],
    });
  }

  /* ---------- OffsetCommitter ---------- */

  async commit(offsets: Offset[]): Promise<void> {
    await this.consumer.commitOffsets(offsets);
  }

  /* ---------- DeadLetterQueue ---------- */

  async send(letters: DeadLetter[]): Promise<void> {
    await this.producer.send({
      topic: this.config.dlqTopic,
      acks: -1,
      messages: letters.map((letter) => ({
        key: letter.source.key,
        value: JSON.stringify({
          code: letter.code,
          reason: letter.reason,
          failed_at: new Date().toISOString(),
          source: {
            topic: letter.source.topic,
            partition: letter.source.partition,
            offset: letter.source.offset,
            key: letter.source.key,
            value: letter.source.value,
          },
        }),
        headers: { code: letter.code },
      })),
    });
  }

  /* ---------- lifecycle ---------- */

  async start(): Promise<void> {
    const processor = this.processor;
    if (!processor) {
      throw new Error("bind() a processor before start()");
    }

    await this.ensureTopics();
    await this.producer.connect();
    await this.consumer.connect();

    await this.consumer.subscribe({
      topic: this.config.eventsTopic,
      fromBeginning: true,
    });

    await this.consumer.run({
      autoCommit: false,
      eachMessage: async ({ topic, partition, message }) => {
        await processor.add({
          topic,
          partition,
          offset: message.offset,
          key: message.key?.toString() ?? null,
          value: message.value?.toString() ?? null,
          timestamp: message.timestamp,
        });
      },
    });

    this.timer = setInterval(() => {
      processor.flush().catch((error: Error) => {
        if (error.name !== "StoppedError") {
          this.logger.error("flush failed", {
            error: error.message,
          });
        }
      });
    }, this.config.batchMaxWaitMs);

    this.logger.info("worker started", {
      topic: this.config.eventsTopic,
      group: this.config.groupId,
      batch_max_events: this.config.batchMaxEvents,
    });
  }

  /** Try to write what is buffered (for at most timeoutMs), then stop. */
  async stop(timeoutMs = 10_000): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
    }

    const processor = this.processor;

    if (processor) {
      const deadline = new Promise<void>((resolve) =>
        setTimeout(resolve, timeoutMs).unref(),
      );

      await Promise.race([
        processor.flush().catch(() => undefined),
        deadline,
      ]);

      processor.stop();
    }

    await this.consumer.disconnect().catch(() => undefined);
    await this.producer.disconnect().catch(() => undefined);
  }

  private async ensureTopics(): Promise<void> {
    const admin = this.kafka.admin();

    try {
      await admin.connect();

      await admin.createTopics({
        waitForLeaders: true,
        topics: [
          {
            topic: this.config.dlqTopic,
            numPartitions: 1,
            replicationFactor: 1,
          },
        ],
      });
    } catch (error) {
      this.logger.warn(
        "could not verify or create the dead-letter topic, continuing",
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
    } finally {
      await admin.disconnect().catch(() => undefined);
    }
  }
}
