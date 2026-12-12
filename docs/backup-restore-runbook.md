# Backup/restore runbook — 0-9 game

Verified locally 2026-12-12 (`server/test/backup-restore.ts`, 7/7):
pg_dump custom format → pg_restore into fresh isolated database →
balances, ledger history, FKs, immutability triggers preserved → app
starts against restored DB and `/health` returns ok.

## Procedure

1. `pg_dump --format=custom --file backup-<timestamp>.dump "$DATABASE_URL"`
   pg_dump major version must be >= server major version (local test:
   PG16 tools against PG16 server; PG16 pg_dump refuses a PG19 server).
2. Store dump off-platform, encrypted, with timestamp + git commit +
   migration journal state. A dump includes schema, data, constraints,
   triggers, and drizzle migration metadata table.
3. Restore test (isolated): create fresh DB,
   `pg_restore --dbname <restore-url> --no-owner backup.dump`, run
   integrity counts, start app with restore DATABASE_URL, check /health.
4. Production restore (owner approval only): restore into a NEW database,
   verify, then repoint DATABASE_URL; keep the old database untouched
   until verification passes.

## Limitations / objectives

- Logical dump is point-in-time at dump start; no PITR/WAL archiving is
  configured in this repo. RPO = time since last dump; RTO = restore +
  verify + repoint time (local small DB: seconds; production unmeasured).
- Platform (Railway) backup/PITR status is not evidenced in repo — owner
  must confirm schedule, retention, and restore drill on the platform.
- Dumps contain password hashes, OTP hashes, UPI ids, phone numbers:
  treat as secrets; never commit or share publicly.
- Recommended: daily dump + pre-migration dump, retention >= 30 days,
  monthly restore drill into isolated DB using the test script pattern.
