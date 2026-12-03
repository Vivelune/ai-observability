import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClickHouseClient } from "@clickhouse/client";

/** Split a SQL file into statements. Comment lines are dropped, so no semicolons in comments. */
export function splitStatements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/**
 * Apply every .sql file in sqlDir, in name order, to the database the client is connected to.
 * Safe to run repeatedly. The first version of this project created a placeholder `spans`
 * table (with a `kind` column). It is renamed to spans_legacy, never dropped.
 */
export async function migrate(
  client: ClickHouseClient,
  sqlDir: string,
  log: (message: string) => void = () => undefined,
): Promise<void> {
  const legacy = await client.query({
    query:
      "SELECT count() AS n FROM system.columns " +
      "WHERE database = currentDatabase() AND table = 'spans' AND name = 'kind'",
    format: "JSONEachRow",
  });
  const rows = await legacy.json<{ n: string }>();
  if (Number(rows[0]?.n ?? 0) > 0) {
    await client.command({ query: "RENAME TABLE spans TO spans_legacy" });
    log("renamed the old placeholder table spans to spans_legacy");
  }

  for (const file of readdirSync(sqlDir)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    const statements = splitStatements(readFileSync(join(sqlDir, file), "utf8"));
    for (const query of statements) await client.command({ query });
    log(`applied ${file} (${statements.length} statements)`);
  }
}
