# Rollback and recovery plan

- Frontend: redeploy previous Vercel deployment; verify bundle/board.
  Note: previous frontend may expect previous backend contract.
- Backend: redeploy previous commit only if schema-compatible.
  Migrations 0005/0006/0008–0011 are additive; 0007 is irreversible
  (raw tokens/OTPs dropped) — pre-0007 code cannot run on migrated DB.
- Database: restore pre-migration backup into a NEW database, verify
  balances/ledger/FKs/triggers/health, repoint DATABASE_URL, keep old
  database until verified. Never delete/rewrite financial history to
  roll back; corrections are compensating entries.
- Failed migration: launch stops; fix forward or restore. Never
  hand-edit the migration journal.
- Failed settlement/stuck claim: health checks surface counts; use
  admin claim transitions; never hand-credit. Lost mutation response:
  same idempotency key retry / operation status, never a fresh key
  until status is known.
- Treasury discrepancy: freeze redistribution, reconcile immutable
  treasury + wallet ledgers, compensating admin adjustment with reason.
- Incident signals: health 503/checks non-zero, structured action logs
  (errorCode, duration), pool waiting count. Platform alerting must be
  configured by owner; none is evidenced in repo.
