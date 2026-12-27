import { z } from "zod";

const schema = z.object({
  QUERY_PORT: z.coerce.number().int().positive().default(3002),
  DATABASE_URL: z.string().default("postgres://aiobs:aiobs_dev@localhost:5432/aiobs"),
  CLICKHOUSE_URL: z.string().default("http://localhost:8123"),
  CLICKHOUSE_DB: z.string().default("aiobs"),
  CLICKHOUSE_USER: z.string().default("aiobs"),
  CLICKHOUSE_PASSWORD: z.string().default("aiobs_dev"),
  KEY_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(60_000),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export interface QueryConfig {
  port: number;
  databaseUrl: string;
  clickhouseUrl: string;
  clickhouseDb: string;
  clickhouseUser: string;
  clickhousePassword: string;
  keyCacheTtlMs: number;
  corsOrigin: string;
  logLevel: "debug" | "info" | "warn" | "error";
}

export function loadQueryConfig(
  env: Record<string, string | undefined> = process.env,
): QueryConfig {
  const parsed = schema.parse(env);
  return {
    port: parsed.QUERY_PORT,
    databaseUrl: parsed.DATABASE_URL,
    clickhouseUrl: parsed.CLICKHOUSE_URL,
    clickhouseDb: parsed.CLICKHOUSE_DB,
    clickhouseUser: parsed.CLICKHOUSE_USER,
    clickhousePassword: parsed.CLICKHOUSE_PASSWORD,
    keyCacheTtlMs: parsed.KEY_CACHE_TTL_MS,
    corsOrigin: parsed.CORS_ORIGIN,
    logLevel: parsed.LOG_LEVEL,
  };
}
