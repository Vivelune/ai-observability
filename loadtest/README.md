# loadtest

Tools to measure the platform under load and to find what limits it.

| Tool                                                                               | What it does                                                                                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `k6-ingest.js`                                                                     | The k6 script: ramps to a target events per second, then holds it                                                                          |
| `scripts/run.mjs` (`pnpm loadtest`)                                                | One command: runs k6, watches Redpanda lag and ClickHouse, waits for the drain, counts dropped events, writes `summary.md` and `chart.svg` |
| `scripts/seed.mjs`                                                                 | Generates 1,000,000 realistic spans inside ClickHouse (a separate database)                                                                |
| `scripts/bench-trace.mjs`                                                          | Benchmarks "trace by id" and other reads on that data                                                                                      |
| `scripts/bench-worker.mjs`                                                         | Measures how fast the worker and ClickHouse can write, for several batch sizes                                                             |
| `scripts/analyze-cpuprofile.mjs`                                                   | Shows where a Node CPU profile spent its time                                                                                              |
| `scripts/chart-benchmarks.mjs` (`pnpm --filter @ai-observability/loadtest charts`) | Draws the charts in `docs/load-test/` from the saved results                                                                               |

Every run writes its own folder under `results/`. Keep them all: they are the evidence in
`docs/load-test-report.md`.

## The full run: 1,000 events/s through the whole pipeline

Use a machine with at least 8 GB of RAM (a 2-core or 4-core GitHub Codespace works; a 4 GB laptop
does not). k6 shares the machine with everything else, which makes the result conservative.

**1. Install k6** (once). Windows: `winget install k6`. Linux or a Codespace:

```
curl -sL https://github.com/grafana/k6/releases/download/v0.55.0/k6-v0.55.0-linux-amd64.tar.gz | tar xz
sudo cp k6-v0.55.0-linux-amd64/k6 /usr/local/bin/
```

**2. Start the stack** (the rate limit is raised for the test so it measures capacity, not the limiter)

```
pnpm install
pnpm build
pnpm infra:up
pnpm db:migrate
pnpm db:clickhouse
```

Add these two lines to `.env`, and remove them after the test:

```
RATE_LIMIT_EVENTS_PER_SEC=1000000
RATE_LIMIT_BURST=1000000
```

Then, in two separate terminals: `pnpm ingest:start` and `pnpm worker:start`.

**3. Create a NEW tenant for every run** so the counts are exact. It prints a tenant id and an API key.

```
pnpm --filter @ai-observability/ingest db:create-key loadtest-run-01
```

**4. Run it** (about 5 minutes: 20 s warm-up, 60 s ramp, 3 min hold, then it waits for the drain)

```
pnpm loadtest --name run-01-full-1000 --keys <api key> --tenants <tenant id>
```

Options: `--peak 1000` events per second, `--per-request 20`, `--warmup 20s --ramp 60s --hold 3m`,
`--mode api-only` (k6 against the API alone, for example with `INGEST_DRY_RUN=1`), `--drain-timeout 300`.
Start with `--peak 200 --hold 60s` to check that everything is connected.

**5. Read the result**: `results/run-01-full-1000/summary.md` (tables), `chart.svg` (events per
second, API latency, consumer lag, ClickHouse parts), `summary.json` and `series.json` (raw numbers).
The run exits with code 2 if any accepted event is missing from ClickHouse.

What "dropped" means: events the API accepted (`202`) minus distinct events found in ClickHouse for
that tenant after the pipeline drained. Dead-lettered events are reported separately.

## Component benchmarks (no Redpanda needed)

```
pnpm build
pnpm --filter @ai-observability/loadtest seed --rows 1000000 --reset
pnpm --filter @ai-observability/loadtest bench-trace --name trace-bench-10-parts
pnpm --filter @ai-observability/loadtest bench-worker --name worker-bench-1
```

`seed --stop-merges --chunk 5000` leaves many small parts (a busy system), and `bench-trace --optimize`
merges them first, so you can compare the two states.

Profile the API under load: start it with `node --cpu-prof --cpu-prof-dir=/tmp/prof apps/ingest/dist/main.js`
(use `INGEST_DRY_RUN=1` to leave Redpanda out), run k6, stop it with Ctrl+C, then
`node loadtest/scripts/analyze-cpuprofile.mjs /tmp/prof`.

## Notes

- `INGEST_DRY_RUN=1` makes the ingest API authenticate, rate-limit and validate, but not publish.
  Events sent to a dry-run API are NOT stored. It exists only to measure the API on its own.
- Run a test against a throwaway tenant, never against real customer data.
