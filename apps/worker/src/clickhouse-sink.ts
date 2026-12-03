import { createClient, type ClickHouseClient } from "@clickhouse/client";
import type { Config } from "./config";
import type { Row, Sink, TableName } from "./types";

export function createClickHouseClient(config: Config["clickhouse"]): ClickHouseClient {
  return createClient({
    url: config.url,
    username: config.username,
    password: config.password,
    database: config.database,
    request_timeout: 60_000,
    compression: { request: true },
    clickhouse_settings: {
      // The SDK sends ISO-8601 timestamps with a trailing Z. best_effort parses them.
      date_time_input_format: "best_effort",
    },
  });
}

export class ClickHouseSink implements Sink {
  constructor(private readonly client: ClickHouseClient) {}

  /** One INSERT for the whole array: ClickHouse is built for few, large inserts. */
  async insert(table: TableName, rows: Row[]): Promise<void> {
    if (rows.length === 0) return;
    await this.client.insert({ table, values: rows, format: "JSONEachRow" });
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
