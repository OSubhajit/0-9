# Wallet concurrency audit — 2026-12-12

Branch: `fix/atomic-draw-lock` (local only; no commit/push/deploy until all
user-specified fixes are complete).

## Wallet-changing endpoints found

| Endpoint | File/function | Before this fix |
|---|---|---|
| `placeBuy` | `server/src/actions.ts` | Atomic draw+wallet lock already added; no idempotency key; ledger lacked before balances |
| settlement | `settleLockedRound` | Atomic draw lock and locked wallets; no deterministic ledger idempotency key |
| `requestWithdrawal` (claim) | `server/src/actions.ts` | Read stale user, inserted withdrawal before debit batch, claim limit checked outside lock; concurrent claims could double-debit/bypass limit |
| `adjustBalance` | `server/src/actions.ts` | Read each user unlocked, computed absolute balances, batch-written later; concurrent player/admin writes could be lost; no admin actor/reason/idempotency |
| `qrSend` | `server/src/actions.ts` | Sender/recipient read unlocked and absolute balances batch-written; duplicate/concurrent sends could double-spend or lose credits |
| `adminQrSend` | `server/src/actions.ts` | Recipient read unlocked and absolute balance batch-written; retries could duplicate credit |
| `topUp` | `server/src/actions.ts` | Disabled; no wallet change |
| refund | — | No refund endpoint exists in this codebase |

## Schema before this fix

- `users.balance`, `users.deposit_balance`, `users.winning_balance` had no
  non-negative or split-sum checks.
- `wallet_txns` stored amount and after-balances only: no before balances,
  direction, status, actor, reason, or idempotency key.
- No idempotency table or unique wallet-operation keys.
- Withdrawal/QR/adjustment references were not unique.
- Wallet history had no user/time index.

## Fix design

- Central `server/src/wallet.ts`: row locks in consistent order,
  conditional balance update from exact locked before-balances,
  non-negative result enforcement, immutable ledger insert in the same
  transaction, deadlock/serialization retry (max 3 attempts).
- `idempotency_keys(scope, actor_key, key)` primary key; request hash and
  JSON result stored in the same transaction as the mutation.
- Migration `0005_wallet_concurrency_ledger.sql` is additive. Historical
  split before-balances that were never stored remain `NULL` rather than
  being fabricated; new ledger rows always store exact before/after values.
- User/ledger checks are added `NOT VALID` so deployment cannot fail on
  pre-existing inconsistent test data, while new writes are enforced.
  Validate constraints after a production ledger audit.
