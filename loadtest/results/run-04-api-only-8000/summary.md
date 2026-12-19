### Run `run-04-api-only-8000`

Target 8000 events/s (20 events per request), ramp 20s, hold 45s. Started 2026-12-12T06:58:57.297Z.

| Measure                           | Result                                                  |
| --------------------------------- | ------------------------------------------------------- |
| API latency p50 / p95 / p99       | 940.9 / 1749.8 / 2005.3 ms (max 2963.3 ms)              |
| Requests                          | 21845, failed 0.01% (429: 0, 5xx: 0)                    |
| Events sent / accepted / rejected | 436900 / 436860 / 0                                     |
| Throughput                        | average 5139 events/s, peak 7840 events/s (5 s windows) |
| Consumer lag                      | not measured in this run                                |
| ClickHouse                        | not measured in this run                                |
