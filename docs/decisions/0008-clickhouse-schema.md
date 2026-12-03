# 0008. ClickHouse schema: ReplacingMergeTree, key order, retention and money

Status: accepted (draft: rewrite in your own words)
Date: 2026-12-02

## Context

Events are delivered at-least-once, so the same event can arrive twice. A span is also updated by sending it again (running, then ok or error). The main read is "all spans of one trace for one tenant", plus per-trace totals for lists. Data is only useful for a limited time, and money must stay exact.

## Decision

- Three tables (`spans`, `traces`, `evals`), all `ReplacingMergeTree(sent_at)`: rows with the same key collapse to the one with the latest `sent_at`.
- `spans` is ordered by `(tenant_id, trace_id, span_id)`. Tenant first isolates tenants and makes "this trace for this tenant" a primary-key lookup.
- Partitioned by month (`toYYYYMM(start_time)`) with a 30-day TTL, so old data expires and whole partitions can be dropped cheaply.
- Timestamps are `DateTime64(3)`, ids are `UUID`, and `type`, `status`, `model` and `provider` are `LowCardinality(String)`. Large text (input, output) uses ZSTD.
- Cost is `UInt64` micro-dollars, never a float. The price used is recorded in `pricing_version`.
- Trace totals come from a plain view (`trace_summary`) over `spans FINAL`, not from a materialized view.

## Alternatives considered

- A materialized view with `sum()` for trace totals: it adds up every INSERT, so duplicates and span updates would be counted twice. We checked this against the dedupe behavior.
- `ORDER BY (tenant_id, start_time, trace_id)`: better for "latest traces", but a single trace lookup would no longer be a key lookup, and a span whose start time changed would not collapse. Time-range filtering uses the monthly partitions and a min-max index instead.
- Float or Decimal for cost: floats drift. Integer micro-dollars are exact and sum correctly.
- `AggregatingMergeTree`: the right tool for pre-aggregation, but it has the same double-counting problem with at-least-once input.

## Consequences

Duplicates are removed during background merges, not at insert time, so any query that needs exact numbers must use `FINAL` (cheap when filtered by tenant and trace; we measured a median of about 7 ms for a 50-span trace among 20,000 spans). Dedupe only works within a partition, so `start_time` must never change for a span (the SDK guarantees this). A trace list over a long time range scans more data than a pre-aggregated table would, which we accept for v0. ClickHouse silently wraps overflowing numbers and clamps dates outside 1900 to 2299, so the worker checks both before inserting (see ADR 0009).
