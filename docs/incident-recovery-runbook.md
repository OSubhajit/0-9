# Incident recovery runbook — 0-9 game

No automatic financial repair. Every money-affecting recovery is a
compensating ledger entry through existing admin/wallet paths, with
reason recorded, after the facts are established.

## Signals

- `/health`: ok=false/503 = DB unavailable; pool.waiting > 0 sustained =
  connection exhaustion; checks.overdueOpenRounds > 0 = settlement lag;
  stuckProcessingClaims > 0 = claims processing > 1 h;
  walletSplitMismatches > 0 = stop money operations, investigate first.
- Structured logs: JSON per action {action,status,durationMs,errorCode}.
  Watch 5xx rate, durationMs p95, errorCode=idempotency_conflict spikes,
  rate_limited spikes. Logs never contain bodies/tokens/OTPs/passwords.

## Scenarios

- Backend restart during transaction: PostgreSQL rolls back uncommitted
  work; client retry with same idempotency key returns original result if
  committed, executes once if not. Verified in integrity/reliability
  suites (rollback, connection loss, lost response).
- Database disconnection: health 503, actions 500 generic; pool timeouts
  bound waits (connect 10 s, statement 30 s). Restore connectivity; no
  data repair needed for rolled-back transactions.
- Failed migration: API does not start. Do not edit migration journal by
  hand. Fix forward or restore backup to new DB and repoint (deployment
  runbook). 0007 cannot roll back to raw-token code.
- Failed settlement: overdueOpenRounds > 0. Settlement is poll-driven and
  exactly-once under draw lock; next getState/admin poll retries it.
  If a round stays open past result window, check logs for settle errors
  and DB locks before any manual action; never hand-credit winners.
- Stuck claim: processing > 1 h. Check claim_events + linked ledger:
  valid debit → admin approve/pay or reject/cancel (exactly-once refund)
  through Claims UI; missing/mismatched debit → auto-pay marks failed,
  never paid; investigate before any compensating entry.
- Lost mutation response: client retries same key automatically;
  `getOperationStatus` confirms completed vs not_found. Never reissue
  with a fresh key until status is known.
- Repeated broadcast: same key returns original broadcastId, no duplicate
  notifications. A genuinely new broadcast needs a new key/intent.
- Backup restoration: backup-restore runbook; restore to new DB, verify
  counts/health, repoint, keep old DB until verified.
- Wallet inconsistency: walletSplitMismatches > 0 or ledger/balance
  disagreement: freeze admin adjustments, export ledger for the user,
  reconcile from immutable ledger before/after chain, correct only via
  compensating admin adjustment with reason.
