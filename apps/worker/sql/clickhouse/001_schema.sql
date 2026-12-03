-- ClickHouse schema for AI observability. Statements are idempotent (IF NOT EXISTS) and use
-- unqualified names, so they run in whichever database the client is connected to.
--
-- Why ReplacingMergeTree: delivery is at-least-once, so the same event can arrive twice, and a
-- span is updated by sending it again (running, then ok or error). Rows with the same ORDER BY key
-- collapse into the one with the highest sent_at. Collapsing happens during background merges,
-- NOT at insert time, so queries that must be exact use FINAL (cheap when filtered by the key).
--
-- Money is stored as integer micro-dollars (1,000,000 = 1 USD), never as a float.
-- Retention: rows expire 30 days after start_time. Partitions are monthly, so old data drops cheaply.

CREATE TABLE IF NOT EXISTS spans
(
    tenant_id       String,
    trace_id        UUID,
    span_id         UUID,
    parent_span_id  Nullable(UUID),
    type            LowCardinality(String),
    name            String,
    start_time      DateTime64(3, 'UTC'),
    end_time        Nullable(DateTime64(3, 'UTC')),
    duration_ms     Nullable(UInt32),
    status          LowCardinality(String),
    error_type      LowCardinality(String),
    error_message   String CODEC(ZSTD(3)),
    provider        LowCardinality(String),
    model           LowCardinality(String),
    input           String CODEC(ZSTD(3)),
    input_format    LowCardinality(String),
    output          String CODEC(ZSTD(3)),
    output_format   LowCardinality(String),
    io_truncated    Bool,
    input_tokens    UInt32,
    output_tokens   UInt32,
    cost_micro_usd  UInt64,
    pricing_version UInt32,
    parameters      String CODEC(ZSTD(3)),
    metadata        String CODEC(ZSTD(3)),
    event_id        UUID,
    sent_at         DateTime64(3, 'UTC'),
    received_at     DateTime64(3, 'UTC'),
    ingested_at     DateTime64(3, 'UTC') DEFAULT now64(3),
    INDEX idx_start_time start_time TYPE minmax GRANULARITY 4
)
ENGINE = ReplacingMergeTree(sent_at)
PARTITION BY toYYYYMM(start_time)
ORDER BY (tenant_id, trace_id, span_id)
TTL toDateTime(start_time) + INTERVAL 30 DAY;

CREATE TABLE IF NOT EXISTS traces
(
    tenant_id   String,
    trace_id    UUID,
    name        String,
    start_time  DateTime64(3, 'UTC'),
    end_time    Nullable(DateTime64(3, 'UTC')),
    user_id     String,
    session_id  String,
    tags        Array(LowCardinality(String)),
    metadata    String CODEC(ZSTD(3)),
    event_id    UUID,
    sent_at     DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    ingested_at DateTime64(3, 'UTC') DEFAULT now64(3),
    INDEX idx_start_time start_time TYPE minmax GRANULARITY 4,
    INDEX idx_user_id user_id TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_session_id session_id TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = ReplacingMergeTree(sent_at)
PARTITION BY toYYYYMM(start_time)
ORDER BY (tenant_id, trace_id)
TTL toDateTime(start_time) + INTERVAL 30 DAY;

CREATE TABLE IF NOT EXISTS evals
(
    tenant_id   String,
    eval_id     UUID,
    trace_id    UUID,
    span_id     Nullable(UUID),
    name        LowCardinality(String),
    score       Float32,
    reasoning   String CODEC(ZSTD(3)),
    judge_model LowCardinality(String),
    event_id    UUID,
    sent_at     DateTime64(3, 'UTC'),
    received_at DateTime64(3, 'UTC'),
    ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(sent_at)
PARTITION BY toYYYYMM(sent_at)
ORDER BY (tenant_id, trace_id, eval_id)
TTL toDateTime(sent_at) + INTERVAL 30 DAY;

-- Per-trace totals for trace lists. This is a plain view, not a materialized view on purpose:
-- a materialized view would add up every INSERT, so duplicates and span updates would be counted
-- twice. The view reads deduplicated spans (FINAL) and groups by trace.
CREATE VIEW IF NOT EXISTS trace_summary AS
SELECT
    tenant_id,
    trace_id,
    first_start                                  AS start_time,
    last_end                                     AS end_time,
    dateDiff('millisecond', first_start, last_end) AS duration_ms,
    spans_total                                  AS span_count,
    errors_total                                 AS error_count,
    tokens_in                                    AS input_tokens,
    tokens_out                                   AS output_tokens,
    cost_total                                   AS cost_micro_usd
FROM
(
    SELECT
        tenant_id,
        trace_id,
        min(start_time)           AS first_start,
        max(end_time)             AS last_end,
        count()                   AS spans_total,
        countIf(status = 'error') AS errors_total,
        sum(input_tokens)         AS tokens_in,
        sum(output_tokens)        AS tokens_out,
        sum(cost_micro_usd)       AS cost_total
    FROM spans FINAL
    GROUP BY tenant_id, trace_id
);
