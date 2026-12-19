# apps/worker

Reads events from Redpanda, computes cost, and writes them to ClickHouse in large batches.

```
Redpanda "events" -> worker -> ClickHouse (spans, traces, evals)
                        |-> Postgres model_prices (read only, for cost)
                        '-> Redpanda "events.dlq" (messages that can never be written)
```

## Run it (Windows PowerShell, from the repo root)

```
pnpm install
pnpm build
pnpm infra:up
pnpm db:migrate          # Postgres: tenants, api keys, model prices
pnpm db:clickhouse       # ClickHouse: tables, indexes, view
pnpm worker:start        # keep this window open
```

Start the ingest API (`pnpm ingest:start`) in another window and send events with the SDK or the
sample script. A line like `{"msg":"batch written","messages":3,...}` means they reached ClickHouse.

## Check that events arrived

```
docker exec ai-observability-clickhouse clickhouse-client -u aiobs --password aiobs_dev -d aiobs -q "SELECT count() FROM spans FINAL"
```

Look up one trace (the tenant id is printed by `db:create-key`, the trace id is in the ingest log or
in `spans`) and see how long it takes:

```
pnpm --filter @ai-observability/worker query-trace <tenant_id> <trace_id>
```

Or in SQL. Use this pattern for one trace: it keeps the latest version of each span without `FINAL`, which
gets slow when ClickHouse has many unmerged parts (ADR 0010, measured in `docs/load-test-report.md`):

```
SELECT name, type, status, model, cost_micro_usd, duration_ms
FROM (
  SELECT * FROM spans
  WHERE tenant_id = '<tenant_id>' AND trace_id = '<trace_id>'
  ORDER BY span_id, sent_at DESC
  LIMIT 1 BY span_id
)
ORDER BY start_time
```

Per-trace totals for a tenant:

```
SELECT trace_id, span_count, error_count, cost_micro_usd, duration_ms
FROM trace_summary WHERE tenant_id = '<tenant_id>' ORDER BY start_time DESC LIMIT 20
```

## Tables

| Table           | Contains                | ORDER BY                       |
| --------------- | ----------------------- | ------------------------------ |
| `spans`         | one row per span        | `tenant_id, trace_id, span_id` |
| `traces`        | one row per trace       | `tenant_id, trace_id`          |
| `evals`         | one row per eval result | `tenant_id, trace_id, eval_id` |
| `trace_summary` | view: totals per trace  | (groups `spans FINAL`)         |

All three are `ReplacingMergeTree(sent_at)`, partitioned by month, with a 30 day TTL. Reads must
deduplicate: use `LIMIT 1 BY` for one trace (ADR 0010) and `FINAL` for larger reads (ADR 0008). Money is integer micro-dollars:
`cost_micro_usd / 1,000,000` is US dollars.

## Cost

Cost is computed here, from the `model_prices` table in Postgres, using the price that was in
effect when the span started (longest matching model prefix wins, so `gpt-4o-mini-2024-07-18`
matches `gpt-4o-mini`). A span with an unknown model gets cost 0 and `pricing_version` 0, and is
counted as `unpriced` in the stats log.

```
pnpm --filter @ai-observability/ingest db:set-price openai gpt-4o-mini 0.15 0.60
```

adds a new price version (dollars per million tokens). The worker reloads prices every minute, so
no restart is needed. The example prices created by the migration are only examples: check them
against your provider's price list.

## What happens if the consumer dies mid-batch?

Offsets are committed only after the insert succeeds. If the worker is killed before that, nothing
was committed, so Kafka gives the same messages to the next consumer. Some rows are inserted twice,
and ClickHouse collapses rows with the same key, keeping the one with the latest `sent_at`.
That is at-least-once delivery. A test in `src/batch-processor.test.ts` shows exactly this.

## Failures

| Problem                                                     | What the worker does                                                          |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------- |
| ClickHouse down, slow, table missing, overloaded            | Retry forever with backoff (max 30 s). Nothing is committed or dead-lettered. |
| ClickHouse rejects specific rows (parse or type error)      | Retry a few times, split the batch to find them, dead-letter only those rows. |
| Message is not an event, unsupported version, bad timestamp | Dead-letter it immediately, never touch ClickHouse.                           |
| Dead-letter topic unavailable                               | Retry until it accepts, before committing.                                    |
| Worker stopped (Ctrl+C)                                     | Write what is buffered (up to 10 s), then exit. Anything else is re-read.     |

Dead letters are JSON in topic `events.dlq` with `code`, `reason` and the original message:

```
docker exec ai-observability-redpanda rpk topic consume events.dlq -o start -n 5
```

ClickHouse does not reject out-of-range numbers or dates, it silently wraps or clamps them. The
worker therefore saturates token counts at 4,294,967,295 and dead-letters timestamps outside 1900
to 2299.

## Settings (`.env`, all optional)

| Variable                          | Default                 | Meaning                                  |
| --------------------------------- | ----------------------- | ---------------------------------------- |
| `BATCH_MAX_EVENTS`                | 5000                    | Write when this many events are buffered |
| `BATCH_MAX_WAIT_MS`               | 1000                    | ...or after this long                    |
| `INSERT_MAX_RETRIES`              | 5                       | Attempts before a data error is isolated |
| `RETRY_BASE_MS` / `RETRY_MAX_MS`  | 500 / 30000             | Backoff range                            |
| `PRICING_REFRESH_MS`              | 60000                   | How often prices are reloaded            |
| `KAFKA_GROUP_ID`                  | ai-observability-worker | Consumer group                           |
| `KAFKA_DLQ_TOPIC`                 | events.dlq              | Dead-letter topic                        |
| `CLICKHOUSE_URL/USER/PASSWORD/DB` | localhost:8123 / aiobs  | Where to write                           |

## Tests

`pnpm test` runs everything with fakes. To also run the tests against a real ClickHouse (they create
and delete their own temporary database):

```
$env:TEST_CLICKHOUSE_URL="http://localhost:8123"; $env:TEST_CLICKHOUSE_USER="aiobs"; $env:TEST_CLICKHOUSE_PASSWORD="aiobs_dev"; pnpm test
```
