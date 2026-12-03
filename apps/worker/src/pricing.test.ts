import { describe, expect, it, vi } from "vitest";
import { silentLogger } from "./logger";
import { PriceBook, costMicros, type PriceRow } from "./pricing";
import { defaultPrices } from "./testing/builders";

const row = (over: Partial<PriceRow>): PriceRow => ({
  id: 1,
  provider: "openai",
  modelPrefix: "gpt-4o",
  inputMicrosPerMillion: 1,
  outputMicrosPerMillion: 1,
  effectiveFrom: new Date("2024-01-01T00:00:00Z"),
  ...over,
});

describe("PriceBook.find", () => {
  const at = new Date("2026-11-20T00:00:00Z");

  it("prefers the longest matching prefix", () => {
    const book = new PriceBook(undefined, silentLogger);
    book.setRows(defaultPrices());
    expect(book.find("openai", "gpt-4o-mini-2024-07-18", at)?.modelPrefix).toBe("gpt-4o-mini");
    expect(book.find("openai", "gpt-4o-2024-08-06", at)?.modelPrefix).toBe("gpt-4o");
  });

  it("uses the price that was effective when the span started", () => {
    const book = new PriceBook(undefined, silentLogger);
    book.setRows([
      row({ id: 1, inputMicrosPerMillion: 100, effectiveFrom: new Date("2024-01-01T00:00:00Z") }),
      row({ id: 2, inputMicrosPerMillion: 50, effectiveFrom: new Date("2026-06-01T00:00:00Z") }),
    ]);
    expect(book.find("openai", "gpt-4o", new Date("2026-01-01T00:00:00Z"))?.id).toBe(1);
    expect(book.find("openai", "gpt-4o", new Date("2026-07-01T00:00:00Z"))?.id).toBe(2);
    expect(book.find("openai", "gpt-4o", new Date("2023-01-01T00:00:00Z"))).toBeUndefined();
  });

  it("ignores other providers and is case-insensitive", () => {
    const book = new PriceBook(undefined, silentLogger);
    book.setRows(defaultPrices());
    expect(book.find("anthropic", "gpt-4o", at)).toBeUndefined();
    expect(book.find("OpenAI", "GPT-4o-mini", at)?.id).toBe(1);
  });
});

describe("costMicros", () => {
  it("is exact integer arithmetic in micro-dollars", () => {
    const price = row({ inputMicrosPerMillion: 150_000, outputMicrosPerMillion: 600_000 });
    expect(costMicros(price, 1_000_000, 0)).toBe(150_000); // $0.15
    expect(costMicros(price, 1000, 500)).toBe(450);
    expect(costMicros(price, 0, 0)).toBe(0);
  });

  it("rounds a fraction of a micro-dollar to the nearest whole one", () => {
    const price = row({ inputMicrosPerMillion: 150_000, outputMicrosPerMillion: 0 });
    expect(costMicros(price, 12, 0)).toBe(2); // 1.8
    expect(costMicros(price, 2, 0)).toBe(0); // 0.3
  });
});

describe("PriceBook.refresh", () => {
  it("keeps the previous prices if reloading fails", async () => {
    let fail = false;
    const book = new PriceBook(
      { load: async () => (fail ? Promise.reject(new Error("db down")) : defaultPrices()) },
      silentLogger,
    );
    await book.refresh();
    fail = true;
    await book.refresh();
    expect(book.find("openai", "gpt-4o", new Date())).toBeDefined();
  });

  it("picks up a new price version after a refresh", async () => {
    const load = vi.fn(async () => defaultPrices());
    const book = new PriceBook({ load }, silentLogger);
    await book.refresh();
    load.mockResolvedValueOnce([
      ...defaultPrices(),
      row({
        id: 9,
        modelPrefix: "gpt-4o-mini",
        inputMicrosPerMillion: 1,
        effectiveFrom: new Date("2026-11-01T00:00:00Z"),
      }),
    ]);
    await book.refresh();
    expect(book.find("openai", "gpt-4o-mini", new Date("2026-11-20T00:00:00Z"))?.id).toBe(9);
  });
});
