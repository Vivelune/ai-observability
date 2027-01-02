import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { ClickHouseClient } from "@clickhouse/client";
import { CLICKHOUSE_CLIENT } from "./tokens";
import { decodeCursor, encodeCursor } from "./cursor";

export interface ListTracesParams {
  tenantId: string;
  from?: string;
  to?: string;
  status?: "ok" | "error" | "unset";
  model?: string;
  limit?: number;
  cursor?: string;
}

export interface TraceListItem {
  trace_id: string;
  name: string;
  start_time: string;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cost_micro_usd: number;
  status: string;
  models: string[];
  span_count: number;
}

export interface SpanRecord {
  span_id: string;
  parent_span_id: string | null;
  trace_id: string;
  type: string;
  name: string;
  status: string;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cost_micro_usd: number;
  duration_ms: number;
  start_time: string;
  sent_at: string;
  input_json: string | null;
  output_json: string | null;
  attributes_json: string | null;
}

export interface CostGroupRow {
  key: string;
  trace_count: number;
  span_count: number;
  input_tokens: number;
  output_tokens: number;
  cost_micro_usd: number;
  cost_usd: number;
}

@Injectable()
export class QueryService {
  constructor(
    @Inject(CLICKHOUSE_CLIENT)
    private readonly ch: ClickHouseClient,
  ) {}

  async listTraces(params: ListTracesParams): Promise<{
    items: TraceListItem[];
    next_cursor: string | null;
  }> {
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const fetchLimit = limit + 1;

    const having: string[] = [];
    const queryParams: Record<string, unknown> = {
      tenant_id: params.tenantId,
      limit: fetchLimit,
    };

    if (params.from) {
      if (Number.isNaN(Date.parse(params.from))) {
        throw new BadRequestException("Invalid 'from' timestamp");
      }

      having.push(
        "min(start_time) >= parseDateTime64BestEffort({from:String}, 3)",
      );

      queryParams.from = params.from;
    }

    if (params.to) {
      if (Number.isNaN(Date.parse(params.to))) {
        throw new BadRequestException("Invalid 'to' timestamp");
      }

      having.push(
        "min(start_time) <= parseDateTime64BestEffort({to:String}, 3)",
      );

      queryParams.to = params.to;
    }

    if (params.status) {
      having.push(
        "if(countIf(status = 'error') > 0, 'error', any(status)) = {status:String}",
      );
      queryParams.status = params.status;
    }

    if (params.model) {
      having.push(
        "has(arrayFilter(x -> x != '', groupUniqArray(model)), {model:String})",
      );
      queryParams.model = params.model;
    }

    if (params.cursor) {
      let decoded;

      try {
        decoded = decodeCursor(params.cursor);
      } catch (err) {
        throw new BadRequestException((err as Error).message);
      }

      having.push(
        "(min(start_time), trace_id) < (parseDateTime64BestEffort({cursor_start:String}, 3), {cursor_trace_id:UUID})",
      );

      queryParams.cursor_start = decoded.startTime;
      queryParams.cursor_trace_id = decoded.traceId;
    }

    const sql = `
      SELECT
        trace_id,
        any(name) AS trace_name,
        min(start_time) AS trace_start_time,

        dateDiff(
          'millisecond',
          min(start_time),
          max(ifNull(end_time, now64(3, 'UTC')))
        ) AS trace_duration_ms,

        toInt64(sum(input_tokens)) AS input_tokens_total,
        toInt64(sum(output_tokens)) AS output_tokens_total,
        toInt64(sum(input_tokens + output_tokens)) AS total_tokens_sum,
        toInt64(sum(cost_micro_usd)) AS trace_cost_micro_usd,

        if(
          countIf(status = 'error') > 0,
          'error',
          any(status)
        ) AS trace_status,

        arrayFilter(
          x -> x != '',
          groupUniqArray(model)
        ) AS trace_models,

        toUInt64(count()) AS trace_span_count

      FROM (
        SELECT *
        FROM spans
        WHERE tenant_id = {tenant_id:String}
        ORDER BY span_id, sent_at DESC
        LIMIT 1 BY span_id
      )

      GROUP BY tenant_id, trace_id

      HAVING ${having.join(" AND ") || "1 = 1"}


      ORDER BY trace_start_time DESC, trace_id DESC
      LIMIT {limit:UInt32}
    `;

    const result = await this.ch.query({
      query: sql,
      query_params: queryParams,
      format: "JSONEachRow",
    });

    type TraceQueryRow = {
      trace_id: string;
      trace_name: string;
      trace_start_time: string;
      trace_duration_ms: number;
      input_tokens_total: number;
      output_tokens_total: number;
      total_tokens_sum: number;
      trace_cost_micro_usd: number;
      trace_status: string;
      trace_models: string[];
      trace_span_count: number;
    };

    const rows = await result.json<TraceQueryRow>();

    const hasMore = rows.length > limit;
    const selectedRows = hasMore ? rows.slice(0, limit) : rows;

    const items: TraceListItem[] = selectedRows.map((row) => ({
      trace_id: row.trace_id,
      name: row.trace_name,
      start_time: row.trace_start_time,
      duration_ms: row.trace_duration_ms,
      input_tokens: row.input_tokens_total,
      output_tokens: row.output_tokens_total,
      total_tokens: row.total_tokens_sum,
      cost_micro_usd: row.trace_cost_micro_usd,
      status: row.trace_status,
      models: row.trace_models,
      span_count: row.trace_span_count,
    }));

    const last = items[items.length - 1];

    const nextCursor =
      hasMore && last
        ? encodeCursor({
            startTime: last.start_time,
            traceId: last.trace_id,
          })
        : null;

    return {
      items,
      next_cursor: nextCursor,
    };
  }

  async getTraceSpans(
    tenantId: string,
    traceId: string,
  ): Promise<{
    trace_id: string;
    spans: SpanRecord[];
  }> {
    const sql = `
      SELECT
        span_id,
        parent_span_id,
        trace_id,
        type,
        name,
        status,

        if(model = '', NULL, model) AS model,

        toInt64(input_tokens) AS input_tokens,
        toInt64(output_tokens) AS output_tokens,
        toInt64(cost_micro_usd) AS cost_micro_usd,

        toInt64(ifNull(duration_ms, 0)) AS duration_ms,

        start_time,
        sent_at,

        if(input = '', NULL, input) AS input_json,
        if(output = '', NULL, output) AS output_json,

        toJSONString(
          map(
            'parameters', parameters,
            'metadata', metadata
          )
        ) AS attributes_json

      FROM (
        SELECT *
        FROM spans
        WHERE tenant_id = {tenant_id:String}
          AND trace_id = {trace_id:UUID}
        ORDER BY span_id, sent_at DESC
        LIMIT 1 BY span_id
      )

      ORDER BY start_time ASC, span_id ASC
    `;

    const result = await this.ch.query({
      query: sql,
      query_params: {
        tenant_id: tenantId,
        trace_id: traceId,
      },
      format: "JSONEachRow",
    });

    const spans = await result.json<SpanRecord>();

    if (spans.length === 0) {
      throw new NotFoundException(`Trace ${traceId} not found`);
    }

    return {
      trace_id: traceId,
      spans,
    };
  }

  async getCostSummary(
    tenantId: string,
    groupBy: "trace" | "tenant",
    from?: string,
    to?: string,
  ): Promise<{
    group_by: "trace" | "tenant";
    rows: CostGroupRow[];
  }> {
    const filters: string[] = ["tenant_id = {tenant_id:String}"];

    const queryParams: Record<string, unknown> = {
      tenant_id: tenantId,
    };

    if (from) {
      if (Number.isNaN(Date.parse(from))) {
        throw new BadRequestException("Invalid 'from' timestamp");
      }

      filters.push("start_time >= parseDateTime64BestEffort({from:String}, 3)");

      queryParams.from = from;
    }

    if (to) {
      if (Number.isNaN(Date.parse(to))) {
        throw new BadRequestException("Invalid 'to' timestamp");
      }

      filters.push("start_time <= parseDateTime64BestEffort({to:String}, 3)");

      queryParams.to = to;
    }

    const selectKey = groupBy === "trace" ? "toString(trace_id)" : "tenant_id";

    const groupExpr = groupBy === "trace" ? "trace_id" : "tenant_id";

    const sql = `
      SELECT
        ${selectKey} AS cost_group_key,
        toUInt64(uniqExact(trace_id)) AS trace_count,
        toUInt64(count()) AS span_count,
        toInt64(sum(input_tokens)) AS input_tokens_total,
        toInt64(sum(output_tokens)) AS output_tokens_total,
        toInt64(sum(cost_micro_usd)) AS total_cost_micro_usd,
        toFloat64(sum(cost_micro_usd) / 1000000.0) AS total_cost_usd

      FROM (
        SELECT *
        FROM spans
        WHERE ${filters.join(" AND ")}
        ORDER BY span_id, sent_at DESC
        LIMIT 1 BY span_id
      )

      GROUP BY ${groupExpr}
      ORDER BY total_cost_micro_usd DESC
      LIMIT 200
    `;

    const result = await this.ch.query({
      query: sql,
      query_params: queryParams,
      format: "JSONEachRow",
    });

    type CostQueryRow = {
      cost_group_key: string;
      trace_count: number;
      span_count: number;
      input_tokens_total: number;
      output_tokens_total: number;
      total_cost_micro_usd: number;
      total_cost_usd: number;
    };

    const rows = await result.json<CostQueryRow>();

    const items: CostGroupRow[] = rows.map((row) => ({
      key: row.cost_group_key,
      trace_count: row.trace_count,
      span_count: row.span_count,
      input_tokens: row.input_tokens_total,
      output_tokens: row.output_tokens_total,
      cost_micro_usd: row.total_cost_micro_usd,
      cost_usd: row.total_cost_usd,
    }));

    return {
      group_by: groupBy,
      rows: items,
    };
  }
}
