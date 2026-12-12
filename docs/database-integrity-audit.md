# Database integrity audit — 0-9 game (2026-12-12)

Branch `fix/atomic-draw-lock`. Isolated PostgreSQL only; production was not
connected to or modified. Inspect-before-change: this audit was written
before any schema change in this task.

## Current state verified

- Money is integer rupees everywhere (`integer` columns, whole-rupee
  validation in wallet service); no float money math. Aggregates cast sums
  to int — overflow would error rather than round, acceptable at test scale,
  noted as residual for real-money scale.
- Wallet balances: non-negative + split-matches-total checks exist
  (`NOT VALID` from 0005, enforced on new writes).
- Every balance mutation goes through `server/src/wallet.ts`
  `applyWalletDelta` (repository search: no balance writes or ledger inserts
  outside it); ledger row commits in the same transaction.
- Refund exactly-once: deterministic `claim-refund:<id>` ledger key +
  unique refund link. Settlement exactly-once: draw lock + deterministic
  `settlement:<round>:<user>` keys. Claims link exact debit via
  `wallet_txn_id` FK + unique index, verified before pay.
- Idempotency: `(scope, actor_key, key)` PK; result stored in same tx.
- No application code deletes users or financial history; no `DELETE` on
  wallet/claim/bet tables in `server/src`.

## Findings

### F1 — High — Missing foreign keys on most relationships
Tables: sessions, wallet_txns, bets, override_log, notifications,
withdrawals, balance_adjustments, qr_transfers, claim_limit_changes.
Only claim→ledger and claim_events→withdrawal FKs exist. A ledger/bet/
notification row can reference a nonexistent user/round, and deleting a
user (no app path today, but manual/DB access) would orphan financial
history silently.
Reproduction: `INSERT INTO wallet_txns(user_id,...) VALUES (999999,...)`
succeeds on isolated DB before fix.
Fix: add FKs `NOT VALID` (enforced for new writes immediately, no scan of
historical rows, no deployment failure on legacy orphans), default
`NO ACTION` delete policy — never cascade. Validate later after an orphan
audit on production-shaped data.

### F2 — Medium — Missing domain checks
Bets digit/stake/game/is_crowd, rounds game/status/digits/totals,
QR amount and self-send, adjustment amounts, broadcast audience/recipient
count, notification read flag, OTP consumed/purpose, user claim limit,
wallet kind/direction/status and split-after consistency are enforced in
application code only.
Reproduction: direct SQL insert of bet digit 42 / stake -5 succeeds.
Fix: `NOT VALID` checks mirroring application rules.

### F3 — Medium — Ledger immutability is convention only
Nothing at DB level stops `UPDATE/DELETE wallet_txns` or `claim_events`
by a buggy code path or manual SQL.
Fix: BEFORE UPDATE/DELETE trigger raising an exception on both tables.
Historical backfills already shipped; a future legitimate migration can
disable the trigger explicitly inside its own transaction.

### F4 — Low — NOT VALID constraints from 0005–0007 never validated
Wallet/claim/auth checks and claim FKs remain `NOT VALID`. They enforce
new writes; historical rows are unverified.
Fix: document validation queries in test results; validate on production
only after orphan/violation audit there (manual deployment step, not done
here).

### F5 — Low — Schema/migration drift
Migration 0003 created adjustment/QR indexes not declared in schema.ts
(partly superseded by 0005 indexes). Drizzle generate could try to drop
undeclared indexes.
Fix: declare current indexes in schema (done in earlier batches for
0005+); do not run `db:generate` blindly — review generated SQL.

### F6 — Info — Presence/online tracking
`sessions.last_seen_at` + expiry/revoked checks; no separate presence
table. Orphan sessions possible pre-F1; FK fix covers it.

### F7 — Info — Migration order/rollback
0000–0009 ordered in journal; additive after 0004 except 0007 auth
(hash-and-drop raw token/OTP columns — irreversible by design, documented
in that file; rollback invalidates sessions/OTPs, preserves accounts and
financial data). Backfills conservative: unknown historical split
before-balances stay NULL; claim-ledger backfill only unambiguous matches.
Unique indexes added as partial (`<> ''`) so historical empty keys cannot
collide.

## Fix plan (this task)

Migration `0010_database_integrity.sql`: F1 FKs + F2 checks, all
`NOT VALID` where PostgreSQL supports it, plus F3 immutability triggers.
Schema.ts updated to match. Tests: clean migration, historical upgrade,
constraint/FK violations, immutability, concurrency/rollback/deadlock,
full regressions.
