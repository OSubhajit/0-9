# Claim atomicity audit — 2026-12-12

Branch: `fix/atomic-draw-lock` (local only).

## Existing claim architecture before this batch

- Creation endpoint: `requestWithdrawal` in `server/src/actions.ts`.
  The previous wallet batch already made it transactional and idempotent:
  wallet row lock, eligibility/limit/balance checks, withdrawal insert,
  Winning debit + ledger, notification, and idempotency result commit or
  roll back together.
- Remaining creation weakness: the withdrawal row was inserted before the
  wallet debit inside that transaction, and the claim did not store the
  ledger row id. A committed partial claim was already impossible, but
  the ordering and explicit claim↔ledger link needed strengthening.
- Payment path: `settleWithdrawals` flipped `processing -> paid` after
  8 seconds in test mode. It used a conditional update and exactly-once
  notification, but did not verify a linked wallet ledger debit before
  marking paid.
- Admin approval/rejection/cancellation/payment endpoints: none existed.
  Admin could only view claims and set claim limits (`setClaimLimit`).
- Statuses were only `processing`, `paid`, `failed`; no controlled
  approve/reject/cancel lifecycle, claim event audit, or refund path.
- `withdrawals` had no foreign key to its wallet ledger entry and no
  refund ledger link. Claim-limit counting included every withdrawal row,
  including a hypothetical rejected/refunded claim.
- Direct balance/ledger writes outside `server/src/wallet.ts`: none.

## Existing business rules preserved

- Claims debit Winning Amount immediately; there is no reservation model.
- Winning must be more than ₹150; amount cannot exceed Winning.
- Rolling 12-hour claim limit, default 5, admin-adjustable.
- `processing` remains the API-visible pending status and test-mode
  auto-payment after 8 seconds remains, but only after ledger verification.
- Reject/cancel refunds the original Winning debit exactly once.
