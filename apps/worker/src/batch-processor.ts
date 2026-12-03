import { DataError, StoppedError, backoffDelay, isDataError } from "./errors";
import type { Logger } from "./logger";
import type { PriceBook } from "./pricing";
import { transformMessage } from "./transform";
import type {
  DeadLetter,
  DeadLetterQueue,
  InboundMessage,
  Offset,
  OffsetCommitter,
  Row,
  Sink,
  TableName,
} from "./types";

export interface ProcessorOptions {
  /** Flush as soon as this many messages are buffered. */
  maxEvents: number;
  /** Attempts for a failing insert before a data error is isolated and dead-lettered. */
  maxRetries: number;
  retryBaseMs: number;
  retryMaxMs: number;
}

export interface ProcessorDeps {
  sink: Sink;
  committer: OffsetCommitter;
  dlq: DeadLetterQueue;
  prices: PriceBook;
  logger: Logger;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

interface Pair {
  row: Row;
  message: InboundMessage;
}

const TABLES: TableName[] = ["spans", "traces", "evals"];
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Buffers messages and writes them in large batches. The order inside flush() is the whole
 * delivery guarantee:
 *
 *   1. insert every row into ClickHouse (retry until it works)
 *   2. dead-letter anything that can never be inserted
 *   3. ONLY THEN commit the Kafka offsets
 *
 * If the process dies anywhere before step 3, the offsets were not committed, so Kafka hands the
 * same messages to the next consumer. That can insert rows twice, which is fine: ReplacingMergeTree
 * collapses rows with the same key (the one with the latest sent_at wins). That is at-least-once.
 */
export class BatchProcessor {
  private pending: InboundMessage[] = [];
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  readonly stats = {
    consumed: 0,
    batches: 0,
    spans: 0,
    traces: 0,
    evals: 0,
    deadLettered: 0,
    insertRetries: 0,
    unpriced: 0,
  };

  constructor(
    private readonly options: ProcessorOptions,
    private readonly deps: ProcessorDeps,
  ) {
    this.sleep = deps.sleep ?? defaultSleep;
    this.random = deps.random ?? Math.random;
  }

  get buffered(): number {
    return this.pending.length;
  }

  /** Add a message. When the buffer is full this waits for the flush, which slows consumption. */
  async add(message: InboundMessage): Promise<void> {
    this.pending.push(message);
    this.stats.consumed++;
    if (this.pending.length >= this.options.maxEvents) await this.flush();
  }

  /** Flushes are serialized, so a timer flush and a size flush never overlap. */
  flush(): Promise<void> {
    const run = this.chain.then(() => this.flushNow());
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Abandon retries. Used on shutdown. Uncommitted messages are redelivered by Kafka. */
  stop(): void {
    this.stopped = true;
  }

  private async flushNow(): Promise<void> {
    const batch = this.pending;
    if (batch.length === 0) return;
    this.pending = [];

    const byTable: Record<TableName, Pair[]> = { spans: [], traces: [], evals: [] };
    const letters: DeadLetter[] = [];
    for (const message of batch) {
      const result = transformMessage(message.value, this.deps.prices);
      if (!result.ok) {
        letters.push({ source: message, code: "invalid_message", reason: result.reason });
        continue;
      }
      if (result.unpriced) this.stats.unpriced++;
      byTable[result.table].push({ row: result.row, message });
    }

    try {
      for (const table of TABLES) {
        letters.push(...(await this.insertRows(table, byTable[table], this.options.maxRetries)));
      }
      if (letters.length > 0) await this.deadLetter(letters);
      await this.commit(batch);
    } catch (error) {
      // Not committed, so nothing is lost. Put the messages back in front, for the next flush.
      this.pending = batch.concat(this.pending);
      throw error;
    }
    this.stats.batches++;
    this.deps.logger.info("batch written", {
      messages: batch.length,
      spans: byTable.spans.length,
      traces: byTable.traces.length,
      evals: byTable.evals.length,
      dead_lettered: letters.length,
    });
  }

  /** Insert rows. Returns the messages that had to be dead-lettered (bad data only). */
  private async insertRows(
    table: TableName,
    pairs: Pair[],
    maxAttempts: number,
  ): Promise<DeadLetter[]> {
    if (pairs.length === 0) return [];
    try {
      await this.insertWithRetry(
        table,
        pairs.map((pair) => pair.row),
        maxAttempts,
      );
      this.stats[table] += pairs.length;
      return [];
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      if (pairs.length === 1) {
        return [{ source: pairs[0].message, code: "insert_failed", reason: error.message }];
      }
      // Something in this group is bad data. Split it in half to find the bad rows. Retrying a
      // data error cannot help, so the halves are tried once each.
      const middle = pairs.length >> 1;
      const first = await this.insertRows(table, pairs.slice(0, middle), 1);
      const second = await this.insertRows(table, pairs.slice(middle), 1);
      return [...first, ...second];
    }
  }

  /**
   * Operational errors (ClickHouse down, slow, overloaded) are retried FOREVER with capped
   * backoff, because dead-lettering healthy data during an outage would be wrong. Data errors
   * are retried up to maxAttempts and then reported as DataError.
   */
  private async insertWithRetry(table: TableName, rows: Row[], maxAttempts: number): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      if (this.stopped) throw new StoppedError();
      try {
        await this.deps.sink.insert(table, rows);
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.stats.insertRetries++;
        if (isDataError(error) && attempt >= maxAttempts) throw new DataError(message, error);
        this.deps.logger.warn("insert failed, will retry", {
          table,
          rows: rows.length,
          attempt,
          data_error: isDataError(error),
          error: message,
        });
        await this.sleep(
          backoffDelay(attempt, this.options.retryBaseMs, this.options.retryMaxMs, this.random),
        );
      }
    }
  }

  private async deadLetter(letters: DeadLetter[]): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      if (this.stopped) throw new StoppedError();
      try {
        await this.deps.dlq.send(letters);
        this.stats.deadLettered += letters.length;
        this.deps.logger.warn("messages dead-lettered", {
          count: letters.length,
          reasons: [...new Set(letters.map((letter) => letter.reason))].slice(0, 3),
        });
        return;
      } catch (error) {
        this.deps.logger.error("could not write to the dead-letter topic, will retry", {
          error: error instanceof Error ? error.message : String(error),
        });
        await this.sleep(
          backoffDelay(attempt, this.options.retryBaseMs, this.options.retryMaxMs, this.random),
        );
      }
    }
  }

  private async commit(batch: InboundMessage[]): Promise<void> {
    const highest = new Map<string, Offset & { value: bigint }>();
    for (const message of batch) {
      const key = `${message.topic}:${message.partition}`;
      const next = BigInt(message.offset) + 1n;
      const current = highest.get(key);
      if (!current || next > current.value) {
        highest.set(key, {
          topic: message.topic,
          partition: message.partition,
          offset: next.toString(),
          value: next,
        });
      }
    }
    const offsets = [...highest.values()].map(({ topic, partition, offset }) => ({
      topic,
      partition,
      offset,
    }));
    try {
      await this.deps.committer.commit(offsets);
    } catch (error) {
      // A failed commit is safe: Kafka redelivers, and duplicates collapse in ClickHouse.
      this.deps.logger.warn("offset commit failed, messages may be redelivered", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
