### Run `run-01-api-only-1000`

Target 1000 events/s (20 events per request), ramp 20s, hold 45s. Started 2026-12-12T06:54:29.808Z.

| Measure                           | Result                                                 |
| --------------------------------- | ------------------------------------------------------ |
| API latency p50 / p95 / p99       | 1.3 / 4.3 / 9.3 ms (max 23.9 ms)                       |
| Requests                          | 3199, failed 0% (429: 0, 5xx: 0)                       |
| Events sent / accepted / rejected | 63980 / 63980 / 0                                      |
| Throughput                        | average 753 events/s, peak 1004 events/s (5 s windows) |
| Consumer lag                      | not measured in this run                               |
| ClickHouse                        | not measured in this run                               |
