# Results

Measured on December 27, 2026, on commit `a5184b0`, on a cloud machine with 4 cores and 16 GB of memory. The files in `docs/results/` were written by the commands shown.

| ID  | Passed | Evidence                                                                                                                                                                                         | Command           |
| --- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| AC1 | Yes    | 100 of 100 seeds ended with identical documents. 1,000,000 edits, 1,909 cut connections, 380 closed tabs, 2,025 snapshots compared with the full history. [converge.json](results/converge.json) | `make converge`   |
| AC2 | Yes    | 50 kills, 0 of 22,587 confirmed edits lost, none repeated. [crash.json](results/crash.json)                                                                                                      | `make crash-test` |
| AC3 | Yes    | 39 of 39 attacks blocked. [attack.json](results/attack.json)                                                                                                                                     | `make attack`     |
| AC4 | Yes    | The mark appears within a second for both people and clears when the text is restored. `e2e/queries.spec.ts`                                                                                     | `make verify`     |
| AC5 | Yes    | See the table below. [load.json](results/load.json)                                                                                                                                              | `make load`       |
| AC6 | Yes    | Missing, expired, altered and wrong tokens, strangers, viewers and removed links get nothing. `tests/unit/access.test.ts`                                                                        | `make verify`     |
| AC7 | Yes    | All browser tests use two servers and pass in CI, [run 52145065957](https://github.com/ManasN10/query-pad/actions/runs/52145065957)                                                              | `make verify`     |

The M0 gate also passed: two windows typing in the same word agreed 100 times out of 100. It runs with every `make verify`.

## Edit latency

Median / 95th percentile, in milliseconds. 20 seconds per row, five characters a second per person.

| People | Edits | Until confirmed | Until others see it |
| ------ | ----- | --------------- | ------------------- |
| 2      | 198   | 3 / 3.8         | 5.1 / 6.3           |
| 10     | 988   | 2.2 / 3.6       | 3.6 / 5.6           |
| 50     | 4,945 | 2.1 / 4.7       | 3.6 / 6.9           |

Clients, two servers, PostgreSQL and Redis shared this one machine, so there is no real network delay. The dataset download and other tests were not running at the time.
