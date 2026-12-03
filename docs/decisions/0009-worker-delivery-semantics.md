# 0009. Worker: batch, commit after insert, retry vs dead-letter

Status: accepted (draft: rewrite in your own words)
Date: 2026-12-02

## Context

The worker reads events from Redpanda and writes them to ClickHouse. ClickHouse wants few, large inserts. We must not lose events if the worker or ClickHouse fails, one malformed event must not block everything behind it, and an outage must not be mistaken for bad data.

## Decision

- One consumer group (`ai-observability-worker`) with auto-commit off.
- Messages are buffered and written in batches of up to 5,000 events, or after 1 second, whichever comes first. One INSERT per table per batch.
- Offsets are committed only after the insert (and any dead-lettering) has succeeded. A crash before that point means the batch is read again. Duplicates collapse in ClickHouse.
- Operational failures (connection, timeout, table missing, overload) are retried forever with exponential backoff and jitter, up to a 30 second delay. Nothing is dead-lettered during an outage.
- Data failures (ClickHouse parse and type errors) are retried a few times, then the batch is split in half repeatedly to isolate the bad rows. Only those rows go to the `events.dlq` topic, together with the reason and their original topic, partition and offset.
- Messages that can never become a row (not JSON, not from the ingest API, unsupported version, timestamp outside 1900 to 2299) go to the dead-letter topic without touching ClickHouse.
- Token counts are saturated at the column maximum (ClickHouse would silently wrap them), and cost is computed from the price in effect when the span started.

## Alternatives considered

- Auto-commit offsets: simple, but a crash after the commit and before the insert loses data.
- Dead-letter a batch after N failed retries: matches the simple textbook design, but a 10 minute ClickHouse outage would then dead-letter healthy data.
- Insert one event at a time: simple, but ClickHouse creates a data part per insert and falls behind.
- Exactly-once with transactions: not available between Kafka and ClickHouse without extra machinery. At-least-once with a replacing table gives the same result.

## Consequences

What happens if the consumer dies mid-batch: its offsets were never committed, so the next consumer re-reads the batch, some rows are inserted twice, and `ReplacingMergeTree` collapses them (the version with the latest `sent_at` wins). While ClickHouse is down the worker stops committing and consumption backs up in Kafka, which is the intended behavior. Cost: a poisoned batch takes a few extra inserts to isolate, and the dead-letter topic needs someone to look at it.
