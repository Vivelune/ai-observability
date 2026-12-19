### Run `run-03-api-only-5000`

Target 5000 events/s (20 events per request), ramp 20s, hold 45s. Started 2026-12-12T06:57:31.419Z.

| Measure                           | Result                                                  |
| --------------------------------- | ------------------------------------------------------- |
| API latency p50 / p95 / p99       | 1.2 / 159.7 / 235.6 ms (max 403.2 ms)                   |
| Requests                          | 15949, failed 0% (429: 0, 5xx: 0)                       |
| Events sent / accepted / rejected | 318980 / 318980 / 0                                     |
| Throughput                        | average 3753 events/s, peak 5116 events/s (5 s windows) |
| Consumer lag                      | not measured in this run                                |
| ClickHouse                        | not measured in this run                                |
