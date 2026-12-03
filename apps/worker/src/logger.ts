type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** One JSON object per line on stdout. Never pass secrets or event bodies to it. */
export class JsonLogger implements Logger {
  constructor(
    private readonly level: Level = "info",
    private readonly write: (line: string) => void = (line) =>
      void process.stdout.write(line + "\n"),
  ) {}

  debug(msg: string, fields: Record<string, unknown> = {}): void {
    this.emit("debug", msg, fields);
  }
  info(msg: string, fields: Record<string, unknown> = {}): void {
    this.emit("info", msg, fields);
  }
  warn(msg: string, fields: Record<string, unknown> = {}): void {
    this.emit("warn", msg, fields);
  }
  error(msg: string, fields: Record<string, unknown> = {}): void {
    this.emit("error", msg, fields);
  }

  private emit(level: Level, msg: string, fields: Record<string, unknown>): void {
    if (ORDER[level] < ORDER[this.level]) return;
    try {
      this.write(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));
    } catch {
      // Logging must never throw.
    }
  }
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
