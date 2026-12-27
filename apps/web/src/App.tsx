import { useState } from "react";
import { AuthGate } from "./components/AuthGate";
import { CostView } from "./components/CostView";
import { TraceDetailView } from "./components/TraceDetailView";
import { TraceListView } from "./components/TraceListView";

const STORAGE_KEY = "aiobs_api_key";

export function App() {
  const [apiKey, setApiKey] = useState<string>(() => sessionStorage.getItem(STORAGE_KEY) ?? "");
  const [tab, setTab] = useState<"traces" | "cost">("traces");
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  function handleLogin(key: string) {
    sessionStorage.setItem(STORAGE_KEY, key);
    setAuthError(null);
    setApiKey(key);
  }

  function handleLogout() {
    sessionStorage.removeItem(STORAGE_KEY);
    setSelectedTraceId(null);
    setApiKey("");
  }

  if (!apiKey) {
    return (
      <div className="shell">
        <header className="topbar">
          <div className="topbar-left">
            <span className="brand">ai-observability</span>
          </div>
        </header>
        <main className="main">
          <AuthGate onSubmitKey={handleLogin} error={authError} />
        </main>
      </div>
    );
  }

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand">ai-observability</span>
          <button
            type="button"
            className={`nav-btn ${tab === "traces" ? "active" : ""}`}
            onClick={() => setTab("traces")}
          >
            Traces
          </button>
          <button
            type="button"
            className={`nav-btn ${tab === "cost" ? "active" : ""}`}
            onClick={() => {
              setSelectedTraceId(null);
              setTab("cost");
            }}
          >
            Cost
          </button>
        </div>
        <button type="button" className="nav-btn" onClick={handleLogout}>
          Sign Out
        </button>
      </header>

      <main className="main">
        {tab === "traces" && selectedTraceId ? (
          <TraceDetailView
            apiKey={apiKey}
            traceId={selectedTraceId}
            onBack={() => setSelectedTraceId(null)}
          />
        ) : tab === "traces" ? (
          <TraceListView
            apiKey={apiKey}
            onSelectTrace={(traceId) => setSelectedTraceId(traceId)}
          />
        ) : (
          <CostView apiKey={apiKey} />
        )}
      </main>
    </div>
  );
}