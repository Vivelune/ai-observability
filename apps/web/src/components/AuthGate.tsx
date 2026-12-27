import { useState, type FormEvent } from "react";

interface Props {
  onSubmitKey: (key: string) => void;
  error: string | null;
}

export function AuthGate({ onSubmitKey, error }: Props) {
  const [key, setKey] = useState("");

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedKey = key.trim();
    if (trimmedKey) onSubmitKey(trimmedKey);
  }

  return (
    <form className="auth-card" onSubmit={handleSubmit}>
      <strong>Connect to Query API</strong>
      <label htmlFor="api-key">API key</label>
      <input
        id="api-key"
        type="password"
        value={key}
        onChange={(event) => setKey(event.target.value)}
        autoComplete="off"
        required
      />
      {error && <div className="error-banner">{error}</div>}
      <button type="submit" className="btn">
        Sign In
      </button>
    </form>
  );
}
