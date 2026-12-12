# Withdrawal accounting verification — 2026-12-12

Equations verified from immutable ledgers on isolated PostgreSQL
(adversarial suite, real HTTP):

- Player Winning debit (wallet_txns kind=withdraw) = 400
  = treasury collections (treasury_txns kind=collection) = 400
  = collected receipt amount.
- Treasury redistributions = 400 = player Deposit credits
  (wallet_txns treasury redistribution entries) = 400.
- Treasury balance = collections − redistributions = 0; never negative
  under 10 concurrent redistributions of 100 against 400 (exactly 4
  succeeded).
- Every movement has matching immutable entries: player debit ↔ claim
  `wallet_txn_id`; collection ↔ `treasury_txns` + claim
  `treasury_txn_id` + claim event; redistribution ↔ treasury entry
  `wallet_txn_id` ↔ player ledger entry. Update/delete on both ledgers
  blocked by DB triggers.
- Partial success impossible: collection/redistribution run in one
  transaction with row locks (claim → treasury → player wallet);
  failures (expired/revoked/forged/over-balance) left balances and
  status unchanged in tests.
- Reversals cannot silently alter history: collected claims reject
  cancel/refund transitions; refunds only via reject/cancel before
  collection, exactly once, as new compensating ledger entries.

Regressions (0 failed): withdrawal receipt 23, adversarial 20,
database integrity 23, claim atomicity 40, wallet concurrency 35,
API reliability 28, auth security 32, admin claim UI 37, staging E2E
18 (+1 skipped draws closed), typecheck, production build.
