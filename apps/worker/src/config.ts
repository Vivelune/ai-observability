import { z } from "zod";

const schema = z.object({
  KAFKA_BROKERS: z.string().default("localhost:19092"),
  KAFKA_EVENTS_TOPIC: z.string().default("events"),
  KAFKA_DLQ_TOPIC: z.string().default("events.dlq"),
  KAFKA_GROUP_ID: z.string().default("ai-observability-worker"),
  KAFKA_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  KAFKA_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  CLICKHOUSE_URL: z.string().default("http://localhost:8123"),
  CLICKHOUSE_USER: z.string().default("aiobs"),
  CLICKHOUSE_PASSWORD: z.string().default("aiobs_dev"),
  CLICKHOUSE_DB: z.string().default("aiobs"),
  DATABASE_URL: z.string().default("postgres://aiobs:aiobs_dev@localhost:5432/aiobs"),
  // Flush when this many events are buffered, or after this long, whichever comes first.
  BATCH_MAX_EVENTS: z.coerce.number().int().positive().default(5000),
  BATCH_MAX_WAIT_MS: z.coerce.number().int().positive().default(1000),
  // A failing insert is retried this many times before a data error is isolated and dead-lettered.
  INSERT_MAX_RETRIES: z.coerce.number().int().positive().default(5),
  RETRY_BASE_MS: z.coerce.number().int().positive().default(500),
  RETRY_MAX_MS: z.coerce.number().int().positive().default(30_000),
  PRICING_REFRESH_MS: z.coerce.number().int().positive().default(60_000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export interface Config {
  kafkaBrokers: string[];
  eventsTopic: string;
  dlqTopic: string;
  groupId: string;
  kafkaConnectionTimeoutMs: number;
  kafkaRequestTimeoutMs: number;
  clickhouse: { url: string; username: string; password: string; database: string };
  databaseUrl: string;
  batchMaxEvents: number;
  batchMaxWaitMs: number;
  insertMaxRetries: number;
  retryBaseMs: number;
  retryMaxMs: number;
  pricingRefreshMs: number;
  logLevel: "debug" | "info" | "warn" | "error";
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const p = schema.parse(env);
  return {
    kafkaBrokers: p.KAFKA_BROKERS.split(",").map((broker) => broker.trim()),
    eventsTopic: p.KAFKA_EVENTS_TOPIC,
    dlqTopic: p.KAFKA_DLQ_TOPIC,
    groupId: p.KAFKA_GROUP_ID,
    kafkaConnectionTimeoutMs: p.KAFKA_CONNECTION_TIMEOUT_MS,
    kafkaRequestTimeoutMs: p.KAFKA_REQUEST_TIMEOUT_MS,
    clickhouse: {
      url: p.CLICKHOUSE_URL,
      username: p.CLICKHOUSE_USER,
      password: p.CLICKHOUSE_PASSWORD,
      database: p.CLICKHOUSE_DB,
    },
    databaseUrl: p.DATABASE_URL,
    batchMaxEvents: p.BATCH_MAX_EVENTS,
    batchMaxWaitMs: p.BATCH_MAX_WAIT_MS,
    insertMaxRetries: p.INSERT_MAX_RETRIES,
    retryBaseMs: p.RETRY_BASE_MS,
    retryMaxMs: p.RETRY_MAX_MS,
    pricingRefreshMs: p.PRICING_REFRESH_MS,
    logLevel: p.LOG_LEVEL,
  };
}
