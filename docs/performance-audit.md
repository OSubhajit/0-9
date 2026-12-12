# Performance audit — 0-9 game (2026-12-12)

Branch: `fix/atomic-draw-lock`. Isolated PostgreSQL only; no production data
or production experiments. Raw baseline output: `docs/performance-before.log`.
Benchmark: `server/test/performance-benchmark.ts` (`bun run test:performance`
through `server/test/run-isolated-pg.sh`).

## Method and dataset

- Migrations 0000-0007 applied to a fresh isolated database.
- 1,000 users and sessions, 100 players with current bets/wins/claims,
  three current rounds with simulated crowd, settled history from sync.
- Query count measured by wrapping the PostgreSQL client query function.
- Payload is JSON byte length of the action result.
- Local embedded PostgreSQL, pool max 20. These numbers compare before/after
  on the same harness; they are not production latency claims. Production
  `getState` was previously observed at 66.87 s once and board load around
  8-23 s, which also includes network/pool/hosting effects not reproduced here.

## Baseline measurements

| Endpoint | Avg | P95 | P99 | SQL queries/call | Payload |
|---|---:|---:|---:|---:|---:|
| `getState` guest | 18.14 ms | 59.76 ms | 65.00 ms | 17 | 3,264 B |
| `getState` player | 9.64 ms | 12.60 ms | 13.60 ms | 20 | 3,391 B |
| `getWallet` | 2.95 ms | 6.52 ms | 6.85 ms | 7 | 511 B |
| `getAdminState`, 1,000 users | 87.71 ms | 114.91 ms | 114.91 ms | 265 | 73,707 B |

Concurrent player `getState` (same harness):

| Concurrency | Wall | Avg | P95 | P99 | Queries | Errors |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 10.7 ms | 10.5 ms | 10.5 ms | 10.5 ms | 20 | 0 |
| 100 | 970.5 ms | 955.8 ms | 968.9 ms | 969.9 ms | 2,000 | 0 |
| 500 | 4,108.4 ms | 4,014.9 ms | 4,096.4 ms | 4,104.3 ms | 10,000 | 0 |
| 1,000 | 7,507.3 ms | 7,285.9 ms | 7,484.9 ms | 7,499.5 ms | 20,000 | 0 |

Ten concurrent admin-state calls: 687.7 ms wall, 650.8 ms average,
2,650 queries, 0 errors. Pool reached 20 connections; no waiters remained
after completion. RSS rose 14-25 MB during the large player bursts in this
process; CPU time was approximately wall time, showing the local harness is
CPU/query-count bound.

## Frontend request frequency

- Player `getState`: every 1 s, including hidden tabs (React Query default
  interval behaviour in this code does not add a visibility guard).
- Player wallet and notifications: every 5 s each.
- My Account wallet: adaptive only for processing claims; QR code 30 s;
  another notifications query 5 s.
- Admin state: every 3 s; user detail 5 s; admin QR 30 s.
- API layer deduplicates only identical wallet mutations. Reads have no
  timeout, abort signal, or shared in-flight promise beyond React Query's
  per-key cache. Overlapping polls are possible when a request outlives its
  interval.
- Player countdown re-renders every 100 ms.

At 1,000 visible players, baseline polling alone is about 1,000 `getState`
calls/s plus 400 wallet/notification calls/s, or roughly 23,600 SQL
queries/s before mutations. This is the dominant load multiplier.

## `getState` findings

`syncRounds` runs on every poll and sequentially:

1. Selects all open rounds.
2. Selects today's rounds for backfill.
3. Selects each current round separately (3 queries).
4. Checks stale crowd stakes.

Then `getState` reads session + user (2), updates presence (1 write),
selects settled history (1), calls `roundSummary` once per settled round
(up to 8 bet queries), selects declared draws (1), and selects all visible
bets separately for each game (3). Player total measured: 20 queries in the
seeded state; guest 17. Counts/stakes/my entries are computed in JS after
transferring every visible bet row.

Optimisation targets that preserve the response:

- Batch current-round lookup and visible-bet aggregation.
- Aggregate counts/stakes/my entries in SQL grouped by round/digit.
- Batch history summaries into one grouped bet query.
- Combine session/user lookup with a join.
- Throttle presence writes (presence window is 5 minutes; writing every
  second is unnecessary).
- Avoid backfill scan work when today's three current rounds and declared
  slots are already present, without weakening settlement/backfill rules.
- Parallelise independent reads where the pool benefits; do not cache
  private balances/entries.

## Admin-state findings

Measured 265 queries with 1,000 registered users because the user list is
capped at newest 100 and each listed user triggers separate bet and win
queries (200 queries), plus recent-bet round lookups and last-100-round bet
queries. Earlier audit estimate of 360+ used a larger settled-history shape.
Payload was 73,707 bytes every 3 s for one admin.

Additional correctness consequence: search, profile selection, and bulk
claim-limit selection only cover newest 100 users. Totals use separate
aggregates in places, but listed-user statistics and search do not cover the
complete dataset.

Optimisation targets:

- One grouped query for per-user bet/win/claim statistics for the page.
- Server-side user search + pagination parameters with backward-compatible
  defaults; return total count.
- Batch recent-bet round names and last-100 digit counts with grouped SQL.
- Keep claim history/events batched.
- Reduce admin polling and pause it when hidden; refresh immediately after
  mutations (already invalidated) and on visibility return.

## Wallet/result/admin query findings

- `getWallet`: 7 queries for user, claim info, statement, totals. It can
  share the joined session/user lookup and batch independent reads.
- `getLastResults`: sync + user + settled select + up to 100 summary bet
  queries. Same grouped-summary fix applies.
- Result chart: sync + one rounds query; acceptable after sync optimisation.
- Admin user detail: user + all bets + wins + wallet/claims/notifications/
  adjustments; bets are unbounded and should be capped/paginated in display
  data without changing totals (use aggregates for totals).

## Indexes and query plans (baseline EXPLAIN ANALYZE)

- Bets by round: bitmap index scan via `bets_round_id_idx`, 0.134 ms.
- Bets by user aggregate: sequential scan, 1,242 rows removed, 0.116 ms on
  this small table. Justifies `bets(user_id, created_at)` or
  `bets(user_id, round_id, digit)` for admin/player aggregates as data grows.
- Wins by user: existing wallet user/created index, 0.036 ms.
- Settled/open rounds: sequential scan on 9 rows; at production history
  size this justifies partial/status indexes:
  `rounds(status, starts_at)` and `rounds(status, id DESC)` cannot both be
  one index; choose based on final queries, likely `(status, starts_at)`
  plus existing PK for newest settled filtering, or partial settled index.
- Recent real bets: PK backward scan, 0.025 ms.
- Missing likely indexes: notifications `(user_id, created_at)`,
  bets `(round_id, digit, created_at)` for grouped live counts if plan
  benefits, bets `(user_id, id DESC)` for recent player bets, users search
  support (phone unique exists; name/UPI search may need trigram only if
  measured on a large dataset — do not add extension speculatively).
- Duplicate index check: no exact duplicates found in schema; migration
  0003 created adjustment/QR indexes not declared in schema (drift risk),
  so any new migration must be checked against the live catalog names.

## Preservation constraints

- No global caching of player balances, entries, claims, or admin data.
- Settlement, BUY, swap, wallet, claim, and auth locking unchanged.
- API response fields preserved; admin pagination/search inputs additive.
- Polling may slow when hidden/closed, but must refresh immediately on
  visibility return and after mutations, and stay timely near lock/draw.

## After optimisation (same isolated harness)

Raw output: `docs/performance-after.log`.

| Endpoint | Avg before → after | P95 before → after | Queries before → after |
|---|---:|---:|---:|
| `getState` guest | 18.14 → 9.71 ms | 59.76 → 31.34 ms | 17 → 6 |
| `getState` player | 9.64 → 7.92 ms | 12.60 → 23.61 ms | 20 → 7 |
| `getWallet` | 2.95 → 4.38 ms | 6.52 → 7.58 ms | 7 → 6 |
| `getAdminState`, 1,000 users | 87.71 → 24.63 ms | 114.91 → 40.32 ms | 265 → 29 |

Concurrent player `getState` wall time: 100 players 970.5 → 489.5 ms;
500 players 4,108.4 → 1,804.0 ms; 1,000 players 7,507.3 → 3,198.5 ms.
Queries fell proportionally (20,000 → 7,000 at 1,000 concurrent), errors
remained 0, pool max remained 20. Ten concurrent admin calls:
687.7 → 134.8 ms wall, 2,650 → 290 queries.

Small-sample P95 for player `getState`/`getWallet` was noisier after;
the query-count and concurrent wall-time reductions are the reliable
signals on this local harness. Production latency still needs live
measurement after an approved deploy.

Polling load after: early betting 5 s, mid 3 s, last 5 minutes/locked/
result 1 s, closed 30 s, hidden paused, failure backoff to 30 s.
Wallet/notifications 15 s idle, 3 s with a processing claim. Admin 10 s.
