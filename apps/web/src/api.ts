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

const API_BASE = (import.meta.env.VITE_QUERY_API_URL as string | undefined) ?? "";

async function apiFetch<T>(path: string, apiKey: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`${res.status} ${res.statusText}: ${body}`);
  }
  return res.json() as Promise<T>;
}

export function fetchTraces(
  apiKey: string,
  filters: {
    from?: string;
    to?: string;
    status?: string;
    model?: string;
    cursor?: string;
    limit?: number;
  },
) {
  const params = new URLSearchParams();
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);
  if (filters.status) params.set("status", filters.status);
  if (filters.model) params.set("model", filters.model);
  if (filters.cursor) params.set("cursor", filters.cursor);
  params.set("limit", String(filters.limit ?? 50));
  return apiFetch<{ items: TraceListItem[]; next_cursor: string | null }>(
    `/v1/traces?${params.toString()}`,
    apiKey,
  );
}

export function fetchTraceSpans(apiKey: string, traceId: string) {
  return apiFetch<{ trace_id: string; spans: SpanRecord[] }>(
    `/v1/traces/${encodeURIComponent(traceId)}`,
    apiKey,
  );
}

export function fetchCost(
  apiKey: string,
  groupBy: "trace" | "tenant",
  from?: string,
  to?: string,
) {
  const params = new URLSearchParams({ group_by: groupBy });
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  return apiFetch<{ group_by: "trace" | "tenant"; rows: CostGroupRow[] }>(
    `/v1/cost?${params.toString()}`,
    apiKey,
  );
}