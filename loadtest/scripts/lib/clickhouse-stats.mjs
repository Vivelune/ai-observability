import { percentile } from "../clickhouse.mjs";

const ms = (n) => Number(Number(n).toFixed(1));

async function rows(client, query, query_params) {
  const result = await client.query({ query, query_params, format: "JSONEachRow" });
  return result.json();
}

const tenantList = (tenants) => tenants.map((t) => `'${String(t).replace(/'/g, "")}'`).join(",");

/** Cheap counters for the live sampler (primary-key prefix reads only). */
export async function liveCounters(client, tenants, sinceIso) {
  const list = tenantList(tenants);
  const [r] = await rows(
    client,
    `SELECT
       (SELECT count() FROM spans  WHERE tenant_id IN (${list}) AND received_at >= parseDateTime64BestEffort({since:String}, 3, 'UTC')) +
       (SELECT count() FROM traces WHERE tenant_id IN (${list}) AND received_at >= parseDateTime64BestEffort({since:String}, 3, 'UTC')) AS written,
       (SELECT count() FROM system.parts WHERE active AND database = currentDatabase() AND table = 'spans') AS parts`,
    { since: sinceIso },
  );
  return { written: Number(r.written), parts: Number(r.parts) };
}

/** Final numbers: how many distinct events were stored, duplicates, and ClickHouse insert times. */
export async function finalStats(client, { database, tenants, sinceIso, sinceUnix }) {
  const list = tenantList(tenants);
  const since = "parseDateTime64BestEffort({since:String}, 3, 'UTC')";
  const [stored] = await rows(
    client,
    `SELECT uniqExact(event_id) AS distinct_events, count() AS raw_rows FROM (
       SELECT event_id FROM spans  WHERE tenant_id IN (${list}) AND received_at >= ${since}
       UNION ALL
       SELECT event_id FROM traces WHERE tenant_id IN (${list}) AND received_at >= ${since})`,
    { since: sinceIso },
  );

  // Insert timings come from system.query_log. If the server has it switched off, say so instead of failing.
  let spanInserts = null;
  try {
    await client.command({ query: "SYSTEM FLUSH LOGS" });
    const [insert] = await rows(
      client,
      `SELECT count() AS inserts,
              quantile(0.5)(query_duration_ms)  AS p50,
              quantile(0.95)(query_duration_ms) AS p95,
              quantile(0.99)(query_duration_ms) AS p99,
              max(query_duration_ms)            AS max_ms,
              avg(written_rows)                 AS avg_rows,
              sum(written_rows)                 AS total_rows
         FROM system.query_log
        WHERE type = 'QueryFinish' AND query_kind = 'Insert'
          AND event_time >= toDateTime({unix:UInt32})
          AND has(tables, concat({db:String}, '.spans'))`,
      { unix: sinceUnix, db: database },
    );
    spanInserts = {
      count: Number(insert.inserts),
      p50_ms: ms(insert.p50),
      p95_ms: ms(insert.p95),
      p99_ms: ms(insert.p99),
      max_ms: ms(insert.max_ms),
      avg_rows: Math.round(Number(insert.avg_rows)),
      total_rows: Number(insert.total_rows),
    };
  } catch {
    spanInserts = null; // system.query_log is not enabled on this server
  }
  return {
    distinct_events: Number(stored.distinct_events),
    raw_rows: Number(stored.raw_rows),
    duplicate_rows: Number(stored.raw_rows) - Number(stored.distinct_events),
    span_inserts: spanInserts,
  };
}

/**
 * Trace-by-id latency measured right after the load, while parts are still unmerged. This is the
 * number that matters for the "under 100 ms" target, not a lookup on a freshly merged table.
 */
export async function lookupBench(client, { tenants, sinceIso, count = 40 }) {
  const list = tenantList(tenants);
  const sample = await rows(
    client,
    `SELECT tenant_id, trace_id FROM spans
      WHERE tenant_id IN (${list}) AND received_at >= parseDateTime64BestEffort({since:String}, 3, 'UTC')
      GROUP BY tenant_id, trace_id ORDER BY cityHash64(trace_id) LIMIT ${Number(count)}`,
    { since: sinceIso },
  );
  const variants = {
    final:
      "SELECT * FROM spans FINAL WHERE tenant_id = {t:String} AND trace_id = {id:UUID} ORDER BY start_time",
    limit_1_by:
      "SELECT * FROM (SELECT * FROM spans WHERE tenant_id = {t:String} AND trace_id = {id:UUID} ORDER BY span_id, sent_at DESC LIMIT 1 BY span_id) ORDER BY start_time",
  };
  const out = { traces_sampled: sample.length };
  for (const [name, query] of Object.entries(variants)) {
    const times = [];
    for (const row of sample) {
      const started = performance.now();
      await rows(client, query, { t: row.tenant_id, id: row.trace_id });
      times.push(performance.now() - started);
    }
    times.sort((a, b) => a - b);
    out[name] = {
      p50_ms: ms(percentile(times, 50)),
      p95_ms: ms(percentile(times, 95)),
      max_ms: ms(times[times.length - 1] ?? 0),
    };
  }
  return out;
}
