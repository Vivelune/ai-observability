/**
 * ClickHouse server error codes that mean "this row's DATA is bad". Retrying cannot fix them, so
 * after the normal retries the row is isolated and dead-lettered.
 * 6 CANNOT_PARSE_TEXT, 26 CANNOT_PARSE_QUOTED_STRING, 27 CANNOT_PARSE_INPUT_ASSERTION_FAILED,
 * 32 ATTEMPT_TO_READ_AFTER_EOF, 38 CANNOT_PARSE_DATE, 41 CANNOT_PARSE_DATETIME, 53 TYPE_MISMATCH,
 * 69 ARGUMENT_OUT_OF_BOUND, 70 CANNOT_CONVERT_TYPE, 72 CANNOT_PARSE_NUMBER, 117 INCORRECT_DATA,
 * 376 CANNOT_PARSE_UUID, 407 DECIMAL_OVERFLOW.
 *
 * Everything else (connection refused, timeouts, missing table, auth, too many parts, memory) is
 * an OPERATIONAL problem. It is retried with backoff until it clears and never dead-letters data.
 */
const DATA_ERROR_CODES = new Set([6, 26, 27, 32, 38, 41, 53, 69, 70, 72, 117, 376, 407]);

export function isDataError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^\d+$/.test(code)) return DATA_ERROR_CODES.has(Number(code));
  if (typeof code === "number") return DATA_ERROR_CODES.has(code);
  return false; // network errors carry codes like ECONNREFUSED and are never data errors
}

/** Thrown when retries are used up and the failure is caused by the data itself. */
export class DataError extends Error {
  constructor(
    message: string,
    readonly original: unknown,
  ) {
    super(message);
    this.name = "DataError";
  }
}

/** Thrown to abandon a flush on shutdown. Nothing was committed, so Kafka redelivers. */
export class StoppedError extends Error {
  constructor() {
    super("worker is stopping");
    this.name = "StoppedError";
  }
}

export function backoffDelay(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(ceiling / 2 + random() * (ceiling / 2));
}
