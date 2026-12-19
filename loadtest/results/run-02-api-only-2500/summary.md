### Run `run-02-api-only-2500`

Target 2500 events/s (20 events per request), ramp 20s, hold 45s. Started 2026-12-12T06:55:57.239Z.

| Measure                           | Result                                                  |
| --------------------------------- | ------------------------------------------------------- |
| API latency p50 / p95 / p99       | 1.1 / 7.6 / 29.9 ms (max 112.4 ms)                      |
| Requests                          | 7969, failed 0% (429: 0, 5xx: 0)                        |
| Events sent / accepted / rejected | 159380 / 159380 / 0                                     |
| Throughput                        | average 1875 events/s, peak 2512 events/s (5 s windows) |
| Consumer lag                      | not measured in this run                                |
| ClickHouse                        | not measured in this run                                |
