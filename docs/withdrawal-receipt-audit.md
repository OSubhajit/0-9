# Withdrawal receipt + admin QR collection — audit (2026-12-12)

Local only, isolated PostgreSQL. Virtual currency only; no payment,
banking, or payout integration.

## Existing architecture found

- Claim flow: `requestWithdrawal` debits Winning immediately through the
  central wallet service (`server/src/wallet.ts`), inserts the claim
  linked to the exact ledger row (`wallet_txn_id`), records a `create`
  claim event, all in one transaction with DB idempotency. Eligibility:
  Winning > 150, amount ≤ Winning, rolling 12h limit (default 5).
- Lifecycle: `processing → approved → paid`, `processing → rejected/
  cancelled` with exactly-once Winning refund (`claim-refund:<id>`),
  `failed` for unverified debit. Admin transitions via
  `adminClaimAction`, events in immutable `claim_events`.
- **Conflict found:** test-mode `settleWithdrawals` auto-pays
  `processing` claims after 8 s. Receipt claims awaiting admin
  collection must be excluded from auto-pay, or collection would race
  it. Historical claims without receipts keep existing behaviour.
- Wallet: Deposit/Winning split on `users`; immutable `wallet_txns`
  ledger with before/after, actor, reason, idempotency key; DB trigger
  blocks update/delete. No admin treasury exists; admin is not a user
  row, so treasury must be a dedicated internal account, not a player
  wallet.
- QR: `qrcode` (encode) and `jsqr` (decode) already dependencies;
  player/admin scanners exist (`client/src/qr.tsx`) with manual entry.
  Pay strings `endingworld:pay:<id>` are identifiers, not secrets —
  receipt QR needs a separate unguessable token, hash-only storage.
- PDF: no PDF library. A minimal server-side PDF writer embedding the
  QR as vector rectangles avoids a new dependency.
- Idempotency: shared `runIdempotent` scopes; add receipt collection
  and treasury redistribution scopes to the same system.
- Migrations 0000–0010 ordered; next is 0011, additive only.

## Design decisions

- Receipt fields on `withdrawals`: `receipt_id` unique, `qr_token_hash`,
  `receipt_expires_at`, `receipt_revoked_at`, `collected_at`,
  `collected_by`, `treasury_txn_id`. Status mapping reuses claim
  lifecycle: processing = awaiting admin collection, paid = collected,
  rejected/cancelled refund as today, failed unchanged. No new claim
  statuses.
- Treasury: singleton `admin_treasury` balance/totals +
  immutable `treasury_txns` (collection/redistribution, actor, receipt,
  idempotency key, before/after). Redistribution credits the player
  through the existing wallet service in the same transaction.
- QR payload `endingworld:receipt:<receiptId>:<token>`; only SHA-256
  hash stored. PDF download rotates the token (old QR/screenshot
  invalidated) because the raw token is never stored.
- Collection: admin-only, explicit confirm, claim row lock, debit
  verification, treasury credit + ledger + status + event atomic,
  idempotent; repeat returns original result.
