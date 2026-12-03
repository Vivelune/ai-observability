-- Model prices used by the worker to compute cost. Money is integer micro-dollars (1 USD =
-- 1,000,000) per million tokens, so $0.15 per million tokens is stored as 150000.
-- The worker picks the price that was effective when the span started: the longest matching
-- model prefix, then the latest effective_from. To change a price, add a new row (see
-- scripts/set-price.mjs) instead of editing an old one, so old spans keep the price they were
-- charged. Idempotent.
CREATE TABLE IF NOT EXISTS model_prices (
  id                        bigserial PRIMARY KEY,
  provider                  text NOT NULL,
  model_prefix              text NOT NULL,
  input_micros_per_million  bigint NOT NULL CHECK (input_micros_per_million >= 0),
  output_micros_per_million bigint NOT NULL CHECK (output_micros_per_million >= 0),
  effective_from            timestamptz NOT NULL DEFAULT now(),
  created_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, model_prefix, effective_from)
);

-- EXAMPLE prices to get started. Check them against the provider's current price list and add
-- your own models with set-price.
INSERT INTO model_prices (provider, model_prefix, input_micros_per_million, output_micros_per_million, effective_from)
VALUES
  ('openai', 'gpt-4o-mini', 150000, 600000, '2024-01-01T00:00:00Z'),
  ('openai', 'gpt-4o', 2500000, 10000000, '2024-01-01T00:00:00Z')
ON CONFLICT (provider, model_prefix, effective_from) DO NOTHING;
