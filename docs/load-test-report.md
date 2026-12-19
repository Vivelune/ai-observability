# Load test report

Status: the **component measurements are done** and are reported below. The **full pipeline run at
1,000 events/s** needs a machine with enough memory and is prepared as one command (section 6). Fill
section 6 in with its output before this report is final.

## 1. Goal and approach

The target is 1,000 events per second sustained for a few minutes through the whole write path
(k6, ingest API, Redpanda, worker, ClickHouse) with zero dropped events, and a trace lookup by id
in under 100 ms on 1,000,000 stored spans.

The development laptop has 3.9 GB of RAM and cannot run Redpanda, ClickHouse and Postgres at once
(Redpanda's own log showed its event loop stalling for up to 1.5 s, with 324 MB of memory free). So
each stage was measured on its own, with the real software:

| Stage                     | How it was measured here                                                           |
| ------------------------- | ---------------------------------------------------------------------------------- |
| Ingest API                | k6 against the real API and a real Postgres, with `INGEST_DRY_RUN=1` (no Redpanda) |
| Worker and ClickHouse     | the real worker code writing synthetic events into a real ClickHouse 24.8          |
| Reads                     | 1,000,000 seeded spans in a real ClickHouse 24.8                                   |
| Redpanda and consumer lag | not measured in these runs. Covered by the full run in section 6                   |

## 2. Setup and hardware

|           | Component runs (this report)                                                    | Full run (section 6)            |
| --------- | ------------------------------------------------------------------------------- | ------------------------------- |
| Machine   | cloud container, **1 vCPU** (Intel Xeon 2.10 GHz), **3.9 GB RAM**               | [fill in: provider, vCPUs, RAM] |
| Shared by | k6, the API, Postgres, ClickHouse and the benchmark scripts all on the one core | [fill in]                       |
| Software  | Node 22, k6 0.55, ClickHouse 24.8.14.39, PostgreSQL 16                          | + Redpanda 24.2.7, Docker       |

Because everything shared one core, these numbers are conservative for the API but should be read as
**indicative, not as capacity figures**.

**Load profile.** k6 `ramping-arrival-rate`: a warm-up to 25% of the target, a ramp to 100%, a hold,
and a 10 s ramp down. Each request carries 20 events (4 traces of 5 events: a retrieval span, an LLM
span with messages and token counts, a tool span, a generic span and the trace itself). Every event id is
unique, so each event can be counted afterwards. The component runs were shortened to 10 s warm-up,
20 s ramp and 45 s hold; the default for the full run is 20 s, 60 s and 3 minutes.

## 3. Results

### 3.1 The ingest API alone (dry run)

![API latency at increasing load](load-test/api-latency.svg)

| Run                  | Offered | Accepted per second (average / peak) | p50      | p95        | p99        | max        | Failed |
| -------------------- | ------- | ------------------------------------ | -------- | ---------- | ---------- | ---------- | ------ |
| run-01-api-only-1000 | 1,000/s | 753 / 1,004                          | 1.3 ms   | 4.3 ms     | 9.3 ms     | 23.9 ms    | 0.00%  |
| run-02-api-only-2500 | 2,500/s | 1,875 / 2,512                        | 1.1 ms   | 7.6 ms     | 29.9 ms    | 112.4 ms   | 0.00%  |
| run-03-api-only-5000 | 5,000/s | 3,753 / 5,116                        | 1.2 ms   | 159.7 ms   | 235.6 ms   | 403.2 ms   | 0.00%  |
| run-04-api-only-8000 | 8,000/s | 5,139 / 7,840                        | 940.9 ms | 1,749.8 ms | 2,005.3 ms | 2,963.3 ms | 0.01%  |

The average includes the warm-up, ramp and ramp down; the peak is the best 5-second window.

At 1,000 events/s the API answers in a few milliseconds with no errors. Latency starts to climb at
about 5,000 events/s and the API saturates between 5,000 and 8,000 events/s, where requests queue and
latency reaches seconds. That is the ceiling of one shared core, about 5 times the target. The chart
of the 1,000 events/s run:

![API-only run at 1,000 events per second](load-test/api-only-run-1000-chart.svg)

### 3.2 Where the API spends its CPU (profile at a 4,000 events/s target)

`results/profile-api-4000/analysis.txt`. The API was busy 21% of the sampled time (9.2 s of 44 s).

| Share of busy time | Area                                                                                |
| ------------------ | ----------------------------------------------------------------------------------- |
| 48.8%              | Node internals and system calls (the largest single item is socket writes, 18.7%)   |
| 20.7%              | garbage collection                                                                  |
| 12.5%              | zod validation (4.4% is rebuilding the date-time regular expression on every check) |
| 9.2%               | HTTP and JSON body parsing                                                          |
| 7.4%               | our own request handling                                                            |
| 0.1%               | the NestJS framework                                                                |

There is no single hot spot in our code. The cost is spread across I/O, allocation and validation.

### 3.3 Trace by id on 1,000,000 spans

Seeded with `seed.mjs`: 1,000,000 spans, 20,000 traces of 50 spans, 5 tenants, 51 MB on disk. One lookup
returns a whole trace (50 rows, all columns). 300 samples (100 for the fragmented and merged runs).

![Trace by id by number of parts](load-test/trace-by-id.svg)

| Run                      | Active parts | Query      | p50      | p95      | p99      |
| ------------------------ | ------------ | ---------- | -------- | -------- | -------- |
| trace-bench-3-merged     | 2            | FINAL      | 12.5 ms  | 18.1 ms  | 32.3 ms  |
|                          |              | LIMIT 1 BY | 12.9 ms  | 19.6 ms  | 34.7 ms  |
| trace-bench-1-10-parts   | 10           | FINAL      | 35.4 ms  | 50.7 ms  | 58.9 ms  |
|                          |              | LIMIT 1 BY | 15.2 ms  | 21.7 ms  | 34.7 ms  |
| trace-bench-2-fragmented | 350          | FINAL      | 385.8 ms | 474.7 ms | 557.1 ms |
|                          |              | LIMIT 1 BY | 108.6 ms | 154.8 ms | 175.4 ms |

The lookup uses the primary key, so **the number of rows is not the problem. The number of unmerged parts is.**
The saved query plans show why: with 10 parts it reads 10 of 127 index blocks, with 350 tiny parts it has to touch
346 of 350 (one in nearly every part), and after merging it reads 2 of 251. The target of under 100 ms holds when the table is
merged or lightly fragmented, and is missed when many small parts pile up, which is what a busy stream of
inserts produces. Other reads on the same data: totals for one trace through `trace_summary` took
p50 12.4 ms (merged), 32.1 ms (10 parts) and 193.4 ms (350 parts); the 20 most recent traces of a
tenant took p50 29.6 ms, 42.6 ms and 196.3 ms.

### 3.4 Worker and ClickHouse throughput

![Worker throughput by batch size](load-test/worker-throughput.svg)

Synthetic events through the real `BatchProcessor` into a real ClickHouse (40,000 events per run).
Turning a message into a row costs 25 to 45 ms per 1,000 events (22,000 to 40,000 events/s on one core) before
any insert.

| Run                                  | Compression | Batch         | Events/s        | Insert p50     | Insert p95      | Time spent in inserts |
| ------------------------------------ | ----------- | ------------- | --------------- | -------------- | --------------- | --------------------- |
| worker-bench-1-gzip                  | on          | 500           | 10,115          | 15.1 ms        | 34.7 ms         | 68%                   |
|                                      |             | 2,000         | 16,927          | 29.5 ms        | 83.6 ms         | 50%                   |
|                                      |             | 5,000         | 18,091          | 57.7 ms        | 115.1 ms        | 43%                   |
|                                      |             | 20,000        | 21,767          | 270.1 ms       | 373.0 ms        | 40%                   |
| worker-bench-2-no-compression        | off         | 500           | 13,095          | 10.8 ms        | 22.2 ms         | 60%                   |
|                                      |             | 2,000         | 23,919          | 16.3 ms        | 50.1 ms         | 40%                   |
|                                      |             | 5,000         | 30,163          | 34.0 ms        | 66.5 ms         | 36%                   |
|                                      |             | 20,000        | 23,174          | 160.4 ms       | 209.8 ms        | 25%                   |
| worker-bench-3-gzip-repeat           | on          | 2,000 / 5,000 | 23,055 / 21,858 | 26.1 / 59.6 ms | 42.3 / 108.0 ms | 48% / 44%             |
| worker-bench-4-no-compression-repeat | off         | 2,000 / 5,000 | 22,165 / 26,817 | 17.5 / 36.8 ms | 51.2 / 73.5 ms  | 41% / 35%             |

The worker sustains roughly 18,000 to 30,000 events/s on a single shared core, **18 to 30 times the
1,000 events/s target** (the worker at 1,000 events/s uses about 5% of a core). Run-to-run noise on one
shared core is large (the throughput of the same setting varied by up to 30%), but one result was the same in both
pairs of runs: with request compression off, the insert time at a batch size of 5,000 was about 40% lower
(57.7 to 34.0 ms and 59.6 to 36.8 ms).

## 4. Bottlenecks found

Ranked by how much they threaten the stated targets.

1. **Unmerged parts make trace lookups slow.** Latency rose 31 times (12.5 to 385.8 ms at p50) as the table
   went from 2 to 350 parts, and the 100 ms target was missed with `FINAL`. This is the only measured
   bottleneck that breaks a target.
2. **The API ceiling is about 5,000 events/s per core.** Four times more headroom than the target needs, with
   the cost spread over garbage collection, socket writes, validation and parsing.
3. **Insert time in the worker.** Inserts take 25% to 68% of the worker's time, and with request compression on they
   are about 1.7 times slower than with it off (the network is loopback, so there is no bandwidth to save).
4. **Memory on the development laptop.** Not a software limit, but it is what stopped the full-stack run:
   with 324 MB free, Redpanda stalled for up to 1.5 s and every service timed out.

At 1,000 events/s neither the API (about 20% of a core) nor the worker (about 5%) is expected to be the
limit on a machine with enough memory. This is a prediction from the component numbers until the full
run in section 6 confirms it.

## 5. The fix, and the re-run

**Change made (ADR 0010):** lookups of one trace deduplicate with `LIMIT 1 BY span_id` (latest `sent_at` wins,
the same rule as the table engine) instead of `FINAL`. It is used by `query-trace.mjs` and is the required
pattern for the query API.

| State of the table | Metric | Before (`FINAL`) | After (`LIMIT 1 BY`) | Change           |
| ------------------ | ------ | ---------------- | -------------------- | ---------------- |
| 350 parts          | p50    | 385.8 ms         | 108.6 ms             | 3.6 times faster |
| 350 parts          | p95    | 474.7 ms         | 154.8 ms             | 3.1 times faster |
| 350 parts          | p99    | 557.1 ms         | 175.4 ms             | 3.2 times faster |
| 10 parts           | p50    | 35.4 ms          | 15.2 ms              | 2.3 times faster |
| 10 parts           | p95    | 50.7 ms          | 21.7 ms              | 2.3 times faster |
| 1 part (merged)    | p50    | 12.5 ms          | 12.9 ms              | no difference    |

Both variants ran in the same run against the same data, so the comparison is direct.

**What it does not solve:** at 350 parts the p95 is still 155 ms, above the target. The remaining cost is
reading from hundreds of parts, so the active part count has to be kept low too (larger and less frequent
inserts, merges that keep up). The full run records the active part count over time and measures the lookup
right after the load, before any merge.

**Measured but deliberately not changed yet**, to keep each change attributable: turning request compression
off (about 40% less insert time), and compiling the date-time check once instead of per event (4.4% of API CPU).

## 6. The full run at 1,000 events/s (to complete)

Run it as described in `loadtest/README.md` on a machine with at least 8 GB of RAM:

```
pnpm loadtest --name run-01-full-1000 --keys <api key> --tenants <tenant id>
```

Paste `loadtest/results/run-01-full-1000/summary.md` here, and copy its `chart.svg` to
`docs/load-test/full-run-1000-chart.svg`.

```
[paste summary.md here]
```

![Full pipeline run at 1,000 events per second](load-test/full-run-1000-chart.svg)

Acceptance for the "done" criterion:

- [ ] sustained 1,000 events/s for the hold period
- [ ] dropped events = 0 (accepted by the API minus distinct events stored in ClickHouse)
- [ ] API error rate under 1% and p95 under 500 ms
- [ ] consumer lag returns to 0 after the load ends
- [ ] trace by id under 100 ms right after the load (record the active part count)

## 7. What I would do for 10 times the load (10,000 events/s)

10,000 events/s is about 860 million events a day, and every number below follows from the measurements above.

1. **Ingest API:** run 3 or more stateless instances behind a load balancer (one core handles about 5,000
   events/s, so 10,000 needs headroom). Move the rate limiter to Redis, otherwise the limit is multiplied by the
   number of instances. Cut CPU per event: compile the date-time check once, avoid validating twice (the worker
   validates again), and reduce allocations.
2. **Redpanda:** raise partitions from 6 to 24 or more now, because the partition count cannot be changed without
   remapping keys. Use a 3-node cluster with replication factor 3, fast storage (the logs warned the data
   directory is not on XFS), enough memory (the stalls seen on the laptop), and batch several requests into one
   produce call instead of one produce per request.
3. **Worker:** one consumer per partition up to the partition count. Each instance measured 18,000 to 30,000
   events/s on one core, so the worker is not the first limit. Skip re-validating events the API already validated,
   and turn request compression off on a local network.
4. **ClickHouse:** keep inserts large (5,000 to 20,000 rows) and watch the active part count, since it drives read
   latency. Plan replication and sharding once one node's CPU or disk saturates. Move trace lists to a
   pre-aggregated table or projection, because the list view scans a tenant's spans (200 ms at 350 parts).
5. **Reads:** use the `LIMIT 1 BY` pattern for single traces and cache hot traces.
6. **Operations:** dashboards and alerts for consumer lag, active parts, insert time, and 429 and 5xx rates.
   Alert when active parts pass about 100 or lag keeps growing.
7. **How to test it:** a load generator on a separate machine, many tenants (`--keys` takes several), a 30 minute
   soak, and fault injection (kill the worker mid-run, restart ClickHouse) with the same zero-loss check.

## 8. Every run

| Folder in `loadtest/results/`                                        | What it is                                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `run-01-api-only-1000` to `run-04-api-only-8000`                     | API alone, dry run, at 1,000 / 2,500 / 5,000 / 8,000 events/s                    |
| `profile-api-4000`                                                   | CPU profile of the API under load                                                |
| `trace-bench-1-unmerged`                                             | first trace-by-id baseline on 10 parts (before the `LIMIT 1 BY` variant existed) |
| `trace-bench-1-10-parts`                                             | 10 parts, all variants                                                           |
| `trace-bench-2-fragmented`                                           | 350 parts, merges stopped                                                        |
| `trace-bench-3-merged`                                               | same data merged to one part                                                     |
| `worker-bench-1-gzip`, `worker-bench-2-no-compression`               | worker throughput by batch size                                                  |
| `worker-bench-3-gzip-repeat`, `worker-bench-4-no-compression-repeat` | repeats to measure noise                                                         |
| `run-01-full-1000`                                                   | the full pipeline run (to be added)                                              |

One batch of earlier API-only runs was discarded and is not reported: the API process had stopped between
two commands, so every request failed (it showed as 100% errors and 0 ms latency).

## 9. Caveats

- All component runs shared a single core with k6, so absolute numbers are indicative.
- The events are synthetic. Real events differ in size and shape, and larger prompts cost more to store and parse.
- The component runs are short (about 85 seconds). A soak test would show memory growth and merge behavior over time.
- Redpanda, consumer lag and the end-to-end zero-loss check are not covered until section 6 is run.
- The worker benchmark skips Kafka, so it measures the worker and ClickHouse, not Kafka consumption.
