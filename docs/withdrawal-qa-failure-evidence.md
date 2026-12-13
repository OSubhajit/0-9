# Withdrawal QA failure evidence — 2026-12-12

No product failures in the final run (20/20 browser QA). Harness
issues found and fixed during QA, recorded for honesty:

1. Playwright package absent from repo; used playwright-core from a
   /tmp harness with the cached Chromium headless shell (version
   mismatch resolved via explicit executable path). No repo dependency
   added.
2. First run QA-07/QA-08 failed because the receipt download button is
   on the Wallet tab, not the account Dashboard. Harness fixed to open
   Wallet first; re-run passed. This is also a discoverability note:
   receipt history lives under Wallet.
3. Failure/security cases verified with exact errors in
   `docs/qa-evidence/results.json`: replaced QR, unauthorized receipt
   access, revoked QR, forged QR, insufficient treasury, network abort
   with unchanged balance. Session-expiry, duplicate submission,
   rollback, and concurrent redistribution are covered by the
   adversarial/reliability suites (20/20 and 28/28).

Regressions (0 failed): receipt 23, adversarial 20, database integrity
23, claim 40, wallet 35, API reliability 28, auth 32, staging E2E 18
(+1 skipped draws closed), typecheck, production build (browser QA
build). Balances before/after and ledger equations are in
`docs/withdrawal-accounting-verification.md`.
