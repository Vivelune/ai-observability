// Creates the ClickHouse tables, views and indexes. Safe to run repeatedly.
//   pnpm db:clickhouse      (build first: pnpm build)
import { createClient } from "@clickhouse/client";
import { fileURLToPath } from "node:url";
import compiled from "../dist/migrate.js";

const { migrate } = compiled;
const url = process.env.CLICKHOUSE_URL || "http://localhost:8123";
const username = process.env.CLICKHOUSE_USER || "aiobs";
const password = process.env.CLICKHOUSE_PASSWORD ?? "aiobs_dev";
const database = process.env.CLICKHOUSE_DB || "aiobs";

// Make sure the database exists first (connect without one), then migrate inside it.
const admin = createClient({ url, username, password });
await admin.command({ query: `CREATE DATABASE IF NOT EXISTS ${database}` });
await admin.close();

const client = createClient({ url, username, password, database });
try {
  const sqlDir = fileURLToPath(new URL("../sql/clickhouse/", import.meta.url));
  await migrate(client, sqlDir, (message) => console.log(message));
  console.log(`ClickHouse schema is ready in database "${database}"`);
} finally {
  await client.close();
}
