# Decisioning API load test

Run 2026-10-01 12:52 UTC · 20s per level · database: PGlite (in-process WebAssembly Postgres) · 4 × Intel(R) Core(TM) i5-3427U CPU @ 1.80GHz · 8 GB RAM · Node v22.22.2
Preloaded 10,000 score runs and decisions per lender (20,000 total) in 62s.
Mix: 60% score runs with a ~700-row statement, 25% decisions, 15% list of the latest 50 decisions; two lenders.

| Concurrent clients | Requests/s | Errors | Score run p50 / p95 | Decision p50 / p95 | List p50 / p95 |
|---|---|---|---|---|---|
| 1 | 21.9 | 0 | 43 / 56 ms | 46 / 59 ms | 46 / 61 ms |
| 5 | 23.3 | 0 | 213 / 241 ms | 216 / 240 ms | 215 / 238 ms |
| 20 | 21.9 | 0 | 896 / 1239 ms | 878 / 1510 ms | 903 / 1219 ms |
| 50 | 22.7 | 0 | 2238 / 3624 ms | 2235 / 3621 ms | 2238 / 3591 ms |

**Reading.** Throughput levels off at about 23 requests/s; beyond that, extra clients only queue, so latency grows in proportion to concurrency. With one client every endpoint answers in about 43 ms (p50), including scoring a ~700-row statement. For scale: 23 requests/s is about 83k an hour, far above what one lender's officers generate, but below the year-one peak target of ~83/s (5,000/min, docs/03-ARCHITECTURE.md §9).

**Caveat:** PGlite runs Postgres as single-threaded WebAssembly in the same Node process as the API, so every query competes with request handling on one core. This is a floor, not a production estimate. Re-run with `DATABASE_URL=postgres://…` against the staging database before quoting capacity.
