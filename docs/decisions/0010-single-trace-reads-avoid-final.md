# 0010. Single-trace reads deduplicate with LIMIT 1 BY, not FINAL

Status: accepted (draft: rewrite in your own words)
Date: 2026-12-10

## Context

The spans table is a ReplacingMergeTree, so the same span can exist more than once until a background merge collapses it. Reads that need exact results must deduplicate. The load test seeded 1,000,000 spans and measured "trace by id" (one trace of 50 spans) against the target of under 100 ms. The result depended far more on the number of unmerged parts than on the number of rows.

## Decision

For lookups of one trace (or any small, key-filtered set of spans), read with:

```sql
SELECT * FROM (
  SELECT * FROM spans
  WHERE tenant_id = {tenant} AND trace_id = {trace}
  ORDER BY span_id, sent_at DESC
  LIMIT 1 BY span_id
) ORDER BY start_time
```

This keeps the latest version of each span (the one with the highest `sent_at`, the same rule as the table engine) without `FINAL`. The query API must use this pattern. `FINAL` stays acceptable for rare, large reads where exactness matters more than speed.

## Alternatives considered

- `SELECT ... FINAL`: simplest and always correct, but at 350 unmerged parts the lookup had a p50 of 386 ms and p95 of 475 ms, against 109 and 155 ms with `LIMIT 1 BY` on the same data.
- A plain read without deduplication: fastest, but would show duplicates and stale span states.
- Force merges (`OPTIMIZE ... FINAL`) on a schedule: fixes the part count, but is heavy, blocks other work, and cannot keep up with a continuous stream.
- A separate pre-deduplicated table: more machinery than a v0 needs.

## Consequences

At 1 part the two approaches cost the same (about 12 ms), at 10 parts `LIMIT 1 BY` is about 2.3 times faster, and at 350 parts about 3.5 times faster. The pattern does not remove the cost of reading many parts: at 350 parts p95 is still 155 ms, above the target. Keeping the active part count low (larger, less frequent inserts and healthy background merges) is therefore still required, and the load test runner records the active part count over time. `LIMIT 1 BY` must not be used on unfiltered scans: it sorts everything it reads, where `FINAL` merges in key order.
