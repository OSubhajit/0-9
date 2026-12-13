# Production preflight report — 2026-12-12

Decision: **NOT READY FOR PRODUCTION DEPLOYMENT**

Pre-push verification: PASS (docs/pre-push-verification-report.md;
92 paths, migrations 0000–0011 journal-consistent, typecheck/build/
all suites 0 failed, CI workflow complete after adding missing
suites, no secrets/production credentials in tree).

## Mandatory blockers
1. Commit/push/PR/merge not yet approved or done; hosted CI unproven.
2. OTP delivery: no SMS integration code (MSG91 named by owner;
   sender/DLT/template/keys outstanding). With EXPOSE_TEST_OTP
   correctly disabled in production, nobody could log in.
3. ADMIN_PASSWORD rotation unverified (old value in public history).
4. AUTH_OTP_SECRET production value not set/verified.
5. Production backup taken + restore-verified: not evidenced;
   platform backup/PITR unconfirmed.
6. VITE_API_URL correction + bundle verification not done; shim
   still load-bearing.
7. Physical QA Not Tested (Android/iPhone camera, printed receipt) —
   with staging skipped this must pass in smoke or launch pauses.
8. Violation reports not run (require explicit owner approval);
   NOT VALID constraints therefore unvalidated.

## Deferrable
Firefox verification (smoke), shim removal (follow-up after URL
fix), constraint VALIDATE (off-peak after reports), branch cleanup,
HttpOnly cookie migration, real-money Phase 3 (separate programme;
this launch is virtual-currency/test-mode only), Terms content
(owner/legal — deferrable only if launch remains test-mode).
