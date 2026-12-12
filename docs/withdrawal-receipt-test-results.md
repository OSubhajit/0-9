# Withdrawal receipt test results — 2026-12-12

Isolated PostgreSQL, real HTTP, test accounts/currency only.

## Dedicated suite (`server/test/withdrawal-receipt.test.ts`)

**23 passed, 0 failed:** migration 0011 clean apply, receipt ID,
Winning debit, PDF header/content/virtual-currency wording, QR payload
contains no amount, hash-only token storage, player self-collect
rejected, forged token rejected, scan preview collectable, scan alone
credits nothing, 3 concurrent collects → one treasury txn, treasury
credited exactly once, screenshot reuse does not re-credit, history
Collected status, redistribution duplicate-safe, over-redistribution
rejected, treasury totals, download rotates QR, old screenshot invalid,
expired receipt rejected, reject refunds exactly once, treasury ledger
immutable.

## Regressions (all 0 failed)

Migration execution 8 · Database integrity 23 · Auth 32 · Claim
atomicity 40 · Wallet concurrency 35 · Atomic draw-lock 32 · API
reliability 28 · Staging E2E 18 (+1 skipped, draws closed) · Admin
claim UI 37 · Polling 11 · Config validation 20. Performance query
counts unchanged (6/7/6/29). Typecheck and production build passed;
player bundle contains no admin receipt/treasury action names
(admin chunk only).

## Manual checks still required

QR scan from a real phone screen and printed paper, admin camera
permission flow on iOS/Android, PDF visual check in a reader, and
treasury page walkthrough in a real browser. Reversal after collection
is intentionally not implemented; it needs a separate audited process
and owner decision.
