# Staging verification results — local rehearsal 2026-12-12

Isolated PostgreSQL + local backend over real HTTP, test-only env
(`EXPOSE_TEST_OTP=1`, non-production), synthetic accounts, test currency.
No staging infrastructure was created; nothing deployed.

## Automated E2E (`server/test/staging-e2e.test.ts`)

**18 passed, 0 failed, 1 skipped.**
Covered: release migration, health/readiness checks, registration,
OTP issue/verify, wrong OTP rejection, admin grant+password login,
admin Deposit/Winning adjustment + duplicate adjustment, wallet
balances and ledger, getState 3 games, QR transfer duplicate-safe,
claim creation, admin claim visibility, reject with exactly-once
refund and balance restoration, broadcast duplicate-safe, CORS
unknown-origin rejection.
Skipped honestly: BUY/SWAP/settlement live steps — draws were closed
at rehearsal time (22:xx IST); those paths are covered by the
draw-lock/wallet/claim/reliability suites (32/35/40/28, all passing)
and must be re-run on staging during betting hours.

## Checklist for real staging (owner-run after provisioning)

- [ ] Register/login with staging OTP mode; wrong/expired OTP rejected
- [ ] BUY during betting window; duplicate BUY same result; balance/ledger
- [ ] Admin SWAP arm/clear; player side shows no swap information
- [ ] Settlement at draw: winner credited 2× once, notifications plain
- [ ] Claim approve/pay and reject/refund from Claims page
- [ ] QR send/receive between test accounts; camera scan on real phone
- [ ] Broadcast audiences all/logged-in/winning
- [ ] Lost-response retry returns original result (same key)
- [ ] Health checks zero mismatches; structured logs secret-free
- [ ] Migration from previous staging schema via release step only

## Browser security verification (static/local)

- vercel.json headers present and asserted: HSTS, nosniff,
  X-Frame-Options DENY, Referrer-Policy, Permissions-Policy
  `camera=(self)` (QR scanner), CSP with Google Fonts + Railway
  `connect-src`, `frame-ancestors 'none'`.
- Build with staging API URL: bundle contains staging backend once;
  shim is a no-op for non-stale values.
- Player bundle scan: 0 for ADMIN_PASSWORD, DATABASE_URL,
  AUTH_OTP_SECRET, adminClaimAction, getAdminState, setOverride;
  admin code in separate lazy chunk (route separation).
- CORS unknown origin rejected in E2E.
- Manual/browser-only checks still required on real staging: CSP
  console violations, QR camera on iOS/Android, Google Fonts loading,
  HSTS behaviour, admin entry flow in a real browser.
