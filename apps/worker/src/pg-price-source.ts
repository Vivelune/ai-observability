import { Pool } from "pg";
import type { PriceRow, PriceSource } from "./pricing";

export class PgPriceSource implements PriceSource {
  private readonly pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 3000 });
    this.pool.on("error", () => undefined); // an idle client dying must not crash the worker
  }

  async load(): Promise<PriceRow[]> {
    const result = await this.pool.query<{
      id: string;
      provider: string;
      model_prefix: string;
      input_micros_per_million: string;
      output_micros_per_million: string;
      effective_from: Date;
    }>(
      `SELECT id, provider, model_prefix, input_micros_per_million, output_micros_per_million,
              effective_from
         FROM model_prices`,
    );
    return result.rows.map((row) => ({
      id: Number(row.id),
      provider: row.provider,
      modelPrefix: row.model_prefix,
      inputMicrosPerMillion: Number(row.input_micros_per_million),
      outputMicrosPerMillion: Number(row.output_micros_per_million),
      effectiveFrom: new Date(row.effective_from),
    }));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
