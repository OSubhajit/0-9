# Production readiness test results — 2026-12-12

Local branch `fix/atomic-draw-lock`, isolated PostgreSQL only.
No commit, push, deployment, production connection, or production secret.

## Changes in this task

- `server/src/index.ts`: production config fail-fast (ADMIN_PHONE,
  ADMIN_PASSWORD, AUTH_OTP_SECRET, CORS_ORIGIN required; localhost CORS
  and EXPOSE_TEST_OTP rejected in production; names only, no values),
  PGPOOL_MAX capped at 50, pool connect/idle/statement timeouts,
  structured secret-free JSON action logs (action/status/durationMs/
  errorCode incl. idempotency_conflict and rate_limited), `/health`
  readiness with pool counts and overdue-round/stuck-claim/wallet-split
  checks, 503 when DB unavailable.
- `.env.example`: AUTH_OTP_SECRET, NODE_ENV, EXPOSE_TEST_OTP, PGSSL
  documented without values.
- Docs: production-readiness-audit, deployment-runbook,
  backup-restore-runbook, incident-recovery-runbook,
  constraint-violation-reports.sql (read-only).
- `server/test/backup-restore.ts`: local backup/restore verification.

## Results

- Backup/restore (isolated PG16 cluster, pg_dump/pg_restore):
  **7 passed, 0 failed** — dump, restore to fresh DB, balances + ledger
  preserved, FKs and immutability triggers restored, app starts against
  restored DB, health ok (including new checks fields).
  Note: pg_dump major must be >= server major (PG16 tools refuse PG19
  embedded test server; test therefore ran on a local PG16 cluster).
- Auth security: **32 passed, 0 failed**
- Claim atomicity: **40 passed, 0 failed**
- Wallet concurrency: **35 passed, 0 failed**
- Atomic draw-lock: **32 passed, 0 failed**
- API reliability: **28 passed, 0 failed**
- Database integrity: **23 passed, 0 failed** (rollback, connection
  loss, deadlock, constraint/FK violations, historical upgrade)
- Admin claim UI: **37 passed, 0 failed**
- Polling: **11 passed, 0 failed**
- Performance: query counts unchanged (guest 6, player 7, wallet 6,
  admin 29), 0 errors.
- Typecheck + production build: passed.

Recovery scenarios are covered by existing suites as mapped in the
incident runbook; no automatic financial repair was added.

## GO / NO-GO

**Test-mode deployment of this branch: GO, after owner actions**
1. Rotate ADMIN_PASSWORD (old value in public git history).
2. Set AUTH_OTP_SECRET, NODE_ENV, CORS_ORIGIN, ADMIN_PHONE.
3. OTP mode decision: SMS integration, or explicit test mode without
   NODE_ENV=production + EXPOSE_TEST_OTP=1.
4. Correct VITE_API_URL; merge to canonical branch; point Railway/Vercel
   at it; remove shim after verification.
5. Pre-migration backup + restore verification; staged migration;
   read-only violation reports; validate constraints off-peak.
6. Confirm platform backup/PITR and alerting; single backend replica
   while migrations run from start command.

**Real-money production: NO-GO**
- Simulated claims/QR/crowd entries; no payment/payout provider.
- No SMS OTP delivery; placeholder Terms; seeded result history.
- Constraints NOT VALID until production data audited/validated.
- No evidenced platform backup/PITR, alerting, or load test at scale.
- CI does not cover production branches; PGSSL cert verification off
  when PGSSL=require.
