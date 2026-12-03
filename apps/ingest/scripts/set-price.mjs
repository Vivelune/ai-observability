// Adds a price version. Prices are in US dollars per MILLION tokens.
//   pnpm --filter @ai-observability/ingest db:set-price <provider> <model prefix> <input $/M> <output $/M> [effective from, ISO date]
// Example: db:set-price openai gpt-4o-mini 0.15 0.60
// The worker reloads prices every minute, so no restart or redeploy is needed.
import pg from "pg";

const [provider, modelPrefix, inputUsd, outputUsd, effectiveFrom] = process.argv.slice(2);
if (!provider || !modelPrefix || !inputUsd || !outputUsd) {
  console.error(
    "Usage: pnpm --filter @ai-observability/ingest db:set-price <provider> <model prefix> <input $/M> <output $/M> [effective from]",
  );
  process.exit(1);
}

const toMicros = (usd) => Math.round(Number(usd) * 1_000_000);
const input = toMicros(inputUsd);
const output = toMicros(outputUsd);
if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
  console.error("Prices must be non-negative numbers, in dollars per million tokens.");
  process.exit(1);
}

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL || "postgres://aiobs:aiobs_dev@localhost:5432/aiobs",
});
await client.connect();
try {
  const result = await client.query(
    `INSERT INTO model_prices (provider, model_prefix, input_micros_per_million, output_micros_per_million, effective_from)
     VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now()))
     ON CONFLICT (provider, model_prefix, effective_from)
     DO UPDATE SET input_micros_per_million = EXCLUDED.input_micros_per_million,
                   output_micros_per_million = EXCLUDED.output_micros_per_million
     RETURNING id, effective_from`,
    [provider, modelPrefix, input, output, effectiveFrom ?? null],
  );
  const row = result.rows[0];
  console.log(
    `price #${row.id}: ${provider}/${modelPrefix} input $${inputUsd}/M, output $${outputUsd}/M, effective ${row.effective_from.toISOString()}`,
  );
} finally {
  await client.end();
}
