export interface TraceKeysetCursor {
  startTime: string; // ISO timestamp
  traceId: string;
}

export function encodeCursor(cursor: TraceKeysetCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeCursor(raw: string): TraceKeysetCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid cursor encoding");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as TraceKeysetCursor).startTime !== "string" ||
    typeof (parsed as TraceKeysetCursor).traceId !== "string"
  ) {
    throw new Error("Malformed keyset cursor");
  }
  const { startTime, traceId } = parsed as TraceKeysetCursor;
  if (Number.isNaN(Date.parse(startTime)) || !traceId) {
    throw new Error("Invalid cursor values");
  }
  return { startTime, traceId };
}
