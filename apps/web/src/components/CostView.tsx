import { useEffect, useState } from "react";
import { fetchCost, type CostGroupRow } from "../api";

interface Props {
  apiKey: string;
}

export function CostView({ apiKey }: Props) {
  const [groupBy, setGroupBy] = useState<"trace" | "tenant">("trace");
  const [rows, setRows] = useState<CostGroupRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    fetchCost(apiKey, groupBy)
      .then((res) => {
        if (!cancelled) setRows(res.rows);
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [apiKey, groupBy]);

  const maxCost = Math.max(...rows.map((r) => r.cost_micro_usd), 1);

  return (
    <section>
      <div className="filters">
        <label>
          Group By:{" "}
          <select
            value={groupBy}
            onChange={(e) => setGroupBy(e.target.value as "trace" | "tenant")}
          >
            <option value="trace">trace</option>
            <option value="tenant">tenant</option>
          </select>
        </label>
      </div>

      {error && <div className="error-banner">{error}</div>}

      <table>
        <thead>
          <tr>
            <th>{groupBy === "trace" ? "Trace ID" : "Tenant ID"}</th>
            <th>Traces</th>
            <th>Spans</th>
            <th>Input Tokens</th>
            <th>Output Tokens</th>
            <th>Cost ($)</th>
            <th>Bar</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td>{r.key}</td>
              <td>{r.trace_count}</td>
              <td>{r.span_count}</td>
              <td>{r.input_tokens}</td>
              <td>{r.output_tokens}</td>
              <td>{r.cost_usd.toFixed(6)}</td>
              <td>
                <div className="bar-wrap">
                  <div
                    className="bar-fill"
                    style={{ width: `${Math.max(2, (r.cost_micro_usd / maxCost) * 100)}%` }}
                  />
                </div>
              </td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={7}>No cost records found.</td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}
