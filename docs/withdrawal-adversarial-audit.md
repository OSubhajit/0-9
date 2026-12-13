# Withdrawal receipt adversarial audit — 2026-12-12

Local/isolated only. Audit first; one verified gap fixed, one usability
issue clarified, no architecture rewrite.

## Findings

1. **QR download rotation (usability, by design, now explicit).**
   Token is 32 random bytes, only SHA-256 hash stored, 7-day expiry.
   Because the raw token is never stored, re-rendering the same QR is
   impossible; each PDF download regenerates and invalidates older
   copies/screenshots. Verified: 3 concurrent downloads serialize on
   the claim row lock and exactly one resulting QR stays valid.
   Recommendation: keep hash-only storage (a database leak must not
   yield collectable QRs) and treat download as explicit regeneration.
   Player button renamed "Download fresh receipt PDF (replaces QR)";
   PDF itself warns older copies stop working. A stable-token design
   would require storing the token encrypted at rest — not recommended
   for a bearer collection instrument.
2. **No explicit revocation existed (fixed).** Added admin-only
   `adminRevokeReceipt`: sets `receipt_revoked_at`, records claim
   event with actor/reason, claim/debit unchanged; player can
   regenerate via download or admin can reject/cancel for the
   exactly-once refund. Revoked QR reuse verified rejected.
3. **Authorization is server-side on every endpoint.** Player token and
   forged admin token rejected for collect/redistribute/treasury read;
   two distinct admin sessions collecting concurrently produce one
   treasury transaction. There is one admin role by design, so "another
   admin's resources" does not exist as a separate scope; actor identity
   is recorded per session hash.
4. **Lifecycle verified.** Receipt claims never auto-pay (backdated
   claim stayed processing); historical non-receipt claims keep
   existing auto-pay (claim suite); reject/cancel refund exactly once;
   collected receipt cannot be cancelled/refunded; expired and revoked
   receipts rejected without marking collected; failed collection
   leaves status and balances unchanged (transaction rollback).
5. **PDF verified statically.** IST timestamp, masked player ID
   (full phone absent), virtual-currency label, status label, unique
   receipt IDs. Real-device checks not performed — see manual QA
   checklist.

## Test results

Adversarial suite `server/test/withdrawal-adversarial.test.ts`:
**20 passed, 0 failed.** Receipt suite 23/23. Regressions in
`docs/withdrawal-accounting-verification.md`.
