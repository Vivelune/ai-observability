import type { JsonLogger } from "./logger";
import type { EventProducer, OutgoingMessage } from "./types";

/**
 * Used when INGEST_DRY_RUN=1. It accepts messages and throws them away, so a load test can measure
 * the API on its own (authentication, rate limit, validation) without Redpanda. Never use it for
 * real traffic: events sent to a dry-run API are NOT stored anywhere.
 */
export class NullEventProducer implements EventProducer {
  discarded = 0;

  constructor(logger: JsonLogger) {
    logger.warn("DRY RUN: events are validated but NOT published. Do not use for real traffic.");
  }

  async send(messages: OutgoingMessage[]): Promise<void> {
    this.discarded += messages.length;
  }

  async ping(): Promise<boolean> {
    return true;
  }
}
