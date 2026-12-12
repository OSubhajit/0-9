# Staging recovery rehearsal results — local 2026-12-12

Isolated staging-like PostgreSQL only. No production connection.

| Scenario | Method | Result |
|---|---|---|
| Failed migration | Conflicting pre-existing table; release command | Exit non-zero, release stops (migration-execution suite 8/8) |
| Simultaneous migrations | 3 concurrent release runners | Serialized by advisory lock; applied exactly once; all exit 0 |
| Backend restart | Start, health ok, SIGTERM, restart | Clean shutdown exit 0; health ok after restart, checks zero |
| Database disconnection | Start against unreachable DB | Schema gate refuses start, exit 1 (fail-closed, no partial serving) |
| Lost BUY response | Same-key retry + operation status | Covered in API reliability suite 28/28; live BUY step skipped in E2E (draws closed) |
| Duplicate claim/QR/broadcast/adjustment | Same idempotency key resubmitted over HTTP | Original result returned, executed once (E2E 18/18) |
| Backup restore | pg_dump/restore into fresh DB, app start, verify | Verified earlier 2026-12-12 on isolated PG16: 7/7 (balances, ledger, FKs, triggers, health). Not re-run here: embedded PG19 vs system pg_dump 16 mismatch documented in backup runbook |
| Financial history after recovery | Ledger immutability triggers + reconciliation checks | Integrity suite 23/23; health walletSplitMismatches=0 after restart |

Residual: restore drill must be repeated on real staging with matching
pg_dump major version and platform backup settings confirmed by owner.
