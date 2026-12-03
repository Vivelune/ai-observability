import { BatchProcessor } from "./batch-processor";
import { ClickHouseSink, createClickHouseClient } from "./clickhouse-sink";
import { loadConfig } from "./config";
import { KafkaWorker } from "./kafka-worker";
import { JsonLogger } from "./logger";
import { PgPriceSource } from "./pg-price-source";
import { PriceBook } from "./pricing";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = new JsonLogger(config.logLevel);

  const clickhouse = createClickHouseClient(config.clickhouse);
  const sink = new ClickHouseSink(clickhouse);
  const priceSource = new PgPriceSource(config.databaseUrl);
  const prices = new PriceBook(priceSource, logger);
  await prices.refresh();
  const priceTimer = setInterval(() => void prices.refresh(), config.pricingRefreshMs);
  priceTimer.unref();

  const worker = new KafkaWorker(config, logger);
  const processor = new BatchProcessor(
    {
      maxEvents: config.batchMaxEvents,
      maxRetries: config.insertMaxRetries,
      retryBaseMs: config.retryBaseMs,
      retryMaxMs: config.retryMaxMs,
    },
    { sink, committer: worker, dlq: worker, prices, logger },
  );
  worker.bind(processor);
  await worker.start();

  const statsTimer = setInterval(
    () => logger.info("stats", { ...processor.stats, buffered: processor.buffered }),
    10_000,
  );
  statsTimer.unref();

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("shutting down", { signal });
    clearInterval(priceTimer);
    clearInterval(statsTimer);
    await worker.stop();
    await sink.close().catch(() => undefined);
    await priceSource.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: Error) => {
  console.error(JSON.stringify({ level: "fatal", msg: error.message }));
  process.exit(1);
});
