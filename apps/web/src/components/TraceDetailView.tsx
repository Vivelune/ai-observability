import { useEffect, useMemo, useState, type ReactElement } from "react";
import { fetchTraceSpans, type SpanRecord } from "../api";

interface Props {
  apiKey: string;
  traceId: string;
  onBack: () => void;
}

interface TreeNode {
  span: SpanRecord;
  depth: number;
  children: TreeNode[];
}

function buildSpanTree(spans: SpanRecord[]): TreeNode[] {
  const byId = new Map<string, TreeNode>();
  for (const span of spans) {
    byId.set(span.span_id, { span, depth: 0, children: [] });
  }
  const roots: TreeNode[] = [];
  for (const node of byId.values()) {
    const parentId = node.span.parent_span_id;
    if (parentId && byId.has(parentId)) {
      byId.get(parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  function assignDepth(nodes: TreeNode[], depth: number) {
    for (const n of nodes) {
      n.depth = depth;
      assignDepth(n.children, depth + 1);
    }
  }
  assignDepth(roots, 0);
  return roots;
}

function formatJson(raw: string | null): string {
  if (!raw) return "null";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function TraceDetailView({ apiKey, traceId, onBack }: Props) {
  const [spans, setSpans] = useState<SpanRecord[]>([]);
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    fetchTraceSpans(apiKey, traceId)
      .then((res) => {
        if (cancelled) return;
        setSpans(res.spans);
        setSelectedSpanId(res.spans[0]?.span_id ?? null);
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [apiKey, traceId]);

  const roots = useMemo(() => buildSpanTree(spans), [spans]);
  const selectedSpan = spans.find((s) => s.span_id === selectedSpanId) ?? null;

  const timelineBounds = useMemo(() => {
    if (spans.length === 0) return { minMs: 0, totalMs: 1 };
    const times = spans.map((s) => Date.parse(s.start_time) || 0);
    const minMs = Math.min(...times);
    const maxEnd = Math.max(
      ...spans.map((s, idx) => times[idx] + Math.max(s.duration_ms, 1)),
    );
    return { minMs, totalMs: Math.max(maxEnd - minMs, 1) };
  }, [spans]);

  function toggleCollapse(spanId: string) {
    setCollapsed((prev) => ({ ...prev, [spanId]: !prev[spanId] }));
  }

  function renderTree(nodes: TreeNode[]): ReactElement[] {
    const out: ReactElement[] = [];
    for (const node of nodes) {
      const hasChildren = node.children.length > 0;
      const isCollapsed = !!collapsed[node.span.span_id];
      out.push(
        <div
          key={node.span.span_id}
          className={`tree-row ${selectedSpanId === node.span.span_id ? "selected" : ""}`}
          style={{ paddingLeft: `${node.depth * 18 + 6}px` }}
          onClick={() => setSelectedSpanId(node.span.span_id)}
        >
          {hasChildren ? (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={(e) => {
                e.stopPropagation();
                toggleCollapse(node.span.span_id);
              }}
            >
              {isCollapsed ? "+" : "-"}
            </button>
          ) : (
            <span>·</span>
          )}
          <span className={node.span.status === "error" ? "badge-error" : "badge-ok"}>
            [{node.span.type}]
          </span>
          <strong>{node.span.name}</strong>
          <span>{node.span.duration_ms}ms</span>
          {node.span.model && <span>({node.span.model})</span>}
        </div>,
      );
      if (hasChildren && !isCollapsed) {
        out.push(...renderTree(node.children));
      }
    }
    return out;
  }

  return (
    <section>
      <div className="filters">
        <button type="button" className="btn btn-secondary" onClick={onBack}>
          ← Back to Traces
        </button>
        <strong>Trace: {traceId}</strong>
        <span>Spans: {spans.length}</span>
      </div>

      {error && <div className="error-banner">{error}</div>}

      <div className="panel">
        <strong>Timeline / Flame View</strong>
        <div style={{ marginTop: 8 }}>
          {spans.map((s) => {
            const start = Date.parse(s.start_time) || timelineBounds.minMs;
            const leftPct = Math.max(
              0,
              Math.min(99, ((start - timelineBounds.minMs) / timelineBounds.totalMs) * 100),
            );
            const widthPct = Math.max(
              1.5,
              Math.min(100 - leftPct, (Math.max(s.duration_ms, 1) / timelineBounds.totalMs) * 100),
            );
            return (
              <div key={s.span_id} className="flame-track" title={`${s.name} (${s.duration_ms}ms)`}>
                <div
                  className={`flame-bar ${s.status === "error" ? "error" : ""}`}
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  onClick={() => setSelectedSpanId(s.span_id)}
                >
                  {s.name} ({s.duration_ms}ms)
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="detail-grid" style={{ marginTop: 12 }}>
        <div className="panel">
          <strong>Span Tree</strong>
          <div style={{ marginTop: 8 }}>{renderTree(roots)}</div>
        </div>

        <div className="panel">
          <strong>Span Payload Inspector</strong>
          {selectedSpan ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
              <div>
                <strong>{selectedSpan.name}</strong> ({selectedSpan.span_id}) ·{" "}
                {selectedSpan.input_tokens} in / {selectedSpan.output_tokens} out · $
                {(selectedSpan.cost_micro_usd / 1_000_000).toFixed(6)}
              </div>
              <div>
                <strong>Prompt / Input</strong>
                <pre className="json-pre">{formatJson(selectedSpan.input_json)}</pre>
              </div>
              <div>
                <strong>Completion / Output</strong>
                <pre className="json-pre">{formatJson(selectedSpan.output_json)}</pre>
              </div>
              <div>
                <strong>Attributes</strong>
                <pre className="json-pre">{formatJson(selectedSpan.attributes_json)}</pre>
              </div>
            </div>
          ) : (
            <p>Select a span to inspect prompt and completion.</p>
          )}
        </div>
      </div>
    </section>
  );
}