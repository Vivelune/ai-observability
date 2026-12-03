import type { Logger } from "./logger";

/**
 * Prices are stored as integer micro-dollars per million tokens (1 USD = 1,000,000 micro-dollars),
 * for example $0.15 per million tokens = 150000. Integers keep money exact. To read it as "$ per
 * 1K tokens", divide by 1,000 and then by 1,000,000.
 */
export interface PriceRow {
  id: number;
  provider: string;
  modelPrefix: string;
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
  effectiveFrom: Date;
}

export interface PriceSource {
  load(): Promise<PriceRow[]>;
}

export class PriceBook {
  private rows: PriceRow[] = [];

  constructor(
    private readonly source: PriceSource | undefined,
    private readonly logger: Logger,
  ) {}

  /** Reload prices. If it fails, keep the previous prices so costing never stops. */
  async refresh(): Promise<void> {
    if (!this.source) return;
    try {
      this.rows = await this.source.load();
      this.logger.info("prices loaded", { count: this.rows.length });
    } catch (error) {
      this.logger.warn("could not load prices, keeping the previous ones", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  setRows(rows: PriceRow[]): void {
    this.rows = rows;
  }

  /**
   * The price that applied when the span started: matching provider, a model that starts with
   * the prefix, effective on or before `at`. The longest prefix wins ("gpt-4o-mini" beats
   * "gpt-4o"), then the most recent effective date, then the newest row.
   */
  find(provider: string, model: string, at: Date): PriceRow | undefined {
    const p = provider.toLowerCase();
    const m = model.toLowerCase();
    let best: PriceRow | undefined;
    for (const row of this.rows) {
      if (row.provider.toLowerCase() !== p) continue;
      if (!m.startsWith(row.modelPrefix.toLowerCase())) continue;
      if (row.effectiveFrom.getTime() > at.getTime()) continue;
      if (!best || isBetter(row, best)) best = row;
    }
    return best;
  }
}

function isBetter(a: PriceRow, b: PriceRow): boolean {
  if (a.modelPrefix.length !== b.modelPrefix.length)
    return a.modelPrefix.length > b.modelPrefix.length;
  if (a.effectiveFrom.getTime() !== b.effectiveFrom.getTime()) {
    return a.effectiveFrom.getTime() > b.effectiveFrom.getTime();
  }
  return a.id > b.id;
}

/** Cost in micro-dollars, rounded to the nearest micro-dollar. */
export function costMicros(price: PriceRow, inputTokens: number, outputTokens: number): number {
  return Math.round(
    (inputTokens * price.inputMicrosPerMillion + outputTokens * price.outputMicrosPerMillion) /
      1_000_000,
  );
}
