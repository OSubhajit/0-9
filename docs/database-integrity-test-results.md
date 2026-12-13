# Database integrity test results — 2026-12-12

Local branch `fix/atomic-draw-lock`, isolated PostgreSQL only.
Nothing committed, pushed, deployed, or run against production.

## Changes

- Migration `0010_database_integrity.sql` (+ journal idx 10):
  - 11 foreign keys added `NOT VALID`, delete policy NO ACTION (no
    cascades): sessions/wallet_txns/notifications/withdrawals/
    balance_adjustments/qr_transfers(sender+recipient)/
    claim_limit_changes → users; bets → rounds + users;
    override_log → rounds.
  - Domain checks `NOT VALID`: claim limit range, bet digit/stake/game/
    crowd flag, round game/status/digits/totals/time order, QR amount
    positive + not self-send, adjustment amounts non-negative, broadcast
    audience/recipient count, notification read flag, OTP flags, wallet
    kind/direction/status, ledger split-after consistency, idempotency
    fields non-empty.
  - Immutability triggers on `wallet_txns` and `claim_events`
    (UPDATE/DELETE raise). Corrections remain compensating entries.
- `server/src/schema.ts` declares the new FK references and key checks.
- New suite `server/test/database-integrity.test.ts`
  (`bun run test:database-integrity`).
- Test helper `run-isolated-pg.sh` now returns to repo root after
  recreating the isolated PostgreSQL package.

`NOT VALID` means: enforced on every new write immediately; historical
rows not scanned, so deployment cannot fail on legacy orphans.

## Results (isolated PostgreSQL)

- Database integrity: **23 passed, 0 failed**
  - Historical upgrade: production-shaped data at migration 0004
    (legacy user/balances/ledger + orphan notification) upgraded through
    0010; balances preserved; orphan retained, not deleted.
  - Clean-database migration: all 11 migrations, ≥17 tables, ≥13 FKs.
  - FK violations rejected: ledger/bet/notification nonexistent parents.
  - User with financial history cannot be deleted.
  - Checks rejected: digit 42, negative stake, negative deposit, split
    mismatch, QR self-send, ledger split-after mismatch.
  - Ledger UPDATE/DELETE rejected by trigger.
  - Duplicate idempotency PK rejected.
  - Rollback after partial execution: balance restored, no ledger row.
  - Connection loss mid-transaction: server rollback verified.
  - Deadlock: opposite lock order produced SQLSTATE 40P01, which the
    wallet transaction wrapper retries (bounded, 3 attempts).
- Auth security: **32 passed, 0 failed**
- Claim atomicity: **40 passed, 0 failed**
- Wallet concurrency: **35 passed, 0 failed**
- Atomic draw-lock: **32 passed, 0 failed**
- API reliability: **28 passed, 0 failed**
- Admin claim UI: **37 passed, 0 failed**
- Polling: **11 passed, 0 failed**
- Typecheck + production build: passed.
- Performance query counts unchanged vs baseline: guest getState 6,
  player getState 7, getWallet 6, admin state 29 queries/call; 0 errors.
  (Local timings noisy; query counts are the comparison.)

Concurrent wallet debit/credit, refund/settlement exactly-once, claim
create/cancel races, and concurrent admin adjustments remain covered by
the wallet (35), claim (40), draw-lock (32), and reliability (28) suites
above, all rerun after migration 0010.

## Unresolved risks / manual deployment requirements

1. Validate NOT VALID constraints on production only after orphan/
   violation audits there, e.g.
   `SELECT count(*) FROM wallet_txns w LEFT JOIN users u ON u.id=w.user_id WHERE u.id IS NULL;`
   then `ALTER TABLE wallet_txns VALIDATE CONSTRAINT wallet_txns_user_fk;`
   per constraint. Not done here; production untouched.
2. Migration 0007 remains irreversible by design (raw tokens/OTPs hashed
   and dropped); rollback invalidates sessions/OTPs, preserves accounts
   and financial data.
3. Money aggregates cast to 32-bit int; fine at test scale, revisit
   before real-money volume.
4. Do not run `drizzle-kit generate` blindly: migration 0003 indexes not
   fully declared in schema; review generated SQL before applying.
5. Immutability triggers: a future legitimate backfill migration must
   disable them explicitly in its own transaction and re-enable.
