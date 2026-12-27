import { useEffect, useState } from "react";
import { fetchTraces, type TraceListItem } from "../api";

interface Props {
  apiKey: string;
  onSelectTrace: (traceId: string) => void;
}

export function TraceListView({ apiKey, onSelectTrace }: Props) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [status, setStatus] = useState("");
  const [model, setModel] = useState("");
  const [cursorStack, setCursorStack] = useState<(string | undefined)[]>([undefined]);
  const [items, setItems] = useState<TraceListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const activeCursor = cursorStack[cursorStack.length - 1];

  useEffect(() => {
    let cancelled = false;

    setLoading(true);
    setError(null);

    fetchTraces(apiKey, {
      from: from || undefined,
      to: to || undefined,
      status: status || undefined,
      model: model || undefined,
      cursor: activeCursor,
      limit: 50,
    })
      .then((data) => {
        if (cancelled) return;
        setItems(data.items);
        setNextCursor(data.next_cursor);
      })
      .catch((err: Error) => {
        if (!cancelled) {
          setError(err.message);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [apiKey, from, to, status, model, activeCursor, refreshKey]);

  function resetPagination() {
    setCursorStack([undefined]);
  }

  function handleRefresh() {
    resetPagination();
    setRefreshKey((prev) => prev + 1);
  }

  return (
    <section>
      <div className="filters">
        <input
          type="text"
          placeholder="from (ISO)"
          value={from}
          onChange={(e) => {
            setFrom(e.target.value);
            resetPagination();
          }}
        />

        <input
          type="text"
          placeholder="to (ISO)"
          value={to}
          onChange={(e) => {
            setTo(e.target.value);
            resetPagination();
          }}
        />

        <select
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            resetPagination();
          }}
        >
          <option value="">all statuses</option>
          <option value="ok">ok</option>
          <option value="error">error</option>
          <option value="unset">unset</option>
        </select>

        <input
          type="text"
          placeholder="model (e.g. gpt-4o-mini)"
          value={model}
          onChange={(e) => {
            setModel(e.target.value);
            resetPagination();
          }}
        />

        <button type="button" className="btn btn-secondary" onClick={handleRefresh}>
          Refresh
        </button>
      </div>

      {error && <div className="error-banner">{error}</div>}

      {loading && <div className="panel">Loading traces...</div>}

      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Start Time</th>
            <th>Duration (ms)</th>
            <th>Tokens</th>
            <th>Cost ($)</th>
            <th>Status</th>
            <th>Trace ID</th>
          </tr>
        </thead>

        <tbody>
          {items.map((t) => (
            <tr key={t.trace_id} className="clickable" onClick={() => onSelectTrace(t.trace_id)}>
              <td>{t.name || "(unnamed)"}</td>
              <td>{t.start_time}</td>
              <td>{t.duration_ms}</td>
              <td>{t.total_tokens}</td>
              <td>{(t.cost_micro_usd / 1_000_000).toFixed(6)}</td>
              <td className={t.status === "error" ? "badge-error" : "badge-ok"}>{t.status}</td>
              <td>{t.trace_id}</td>
            </tr>
          ))}

          {!loading && items.length === 0 && (
            <tr>
              <td colSpan={7}>No traces found.</td>
            </tr>
          )}
        </tbody>
      </table>

      <div className="filters">
        <button
          type="button"
          className="btn btn-secondary"
          disabled={cursorStack.length <= 1}
          onClick={() => setCursorStack((prev) => prev.slice(0, -1))}
        >
          Prev Page
        </button>

        <button
          type="button"
          className="btn btn-secondary"
          disabled={!nextCursor}
          onClick={() => {
            if (nextCursor) {
              setCursorStack((prev) => [...prev, nextCursor]);
            }
          }}
        >
          Next Page
        </button>

        <span>Page {cursorStack.length}</span>
      </div>
    </section>
  );
}
