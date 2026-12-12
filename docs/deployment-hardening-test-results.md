# Deployment hardening test results — 2026-12-12

Local branch `fix/atomic-draw-lock`. No commit, push, merge, deployment,
or production connection.

## Changes by batch

1. Release architecture audit (`docs/release-architecture-audit.md`):
   `main` recommended canonical; production cannot safely redeploy from
   main today; shim removal conditions documented. No merge/push.
2. Migration execution: `server/src/migrate.ts` release command with
   PostgreSQL advisory-lock serialization, non-zero exit on failure;
   backend start no longer migrates and refuses incompatible schema
   (required table/column gate); `dev:server` keeps local convenience;
   Railway build frozen lockfile.
3. CI/CD: triggers main + fix/** + feature/** pushes and PRs to main;
   `contents: read`; no auto lockfile commits; frozen installs; full
   suites + bundle secret scan; no automatic deployment.
4. Env/secret validation: dedicated AUTH_OTP_SECRET only (fallback to
   ADMIN_PASSWORD/DATABASE_URL removed); production strength checks
   (admin password ≥12, OTP secret ≥32, names only); PORT range;
   https CORS URLs; EXPOSE_TEST_OTP rejected in production; health mode
   from GAME_MODE (TEST_ONLY default, validated).
5. Frontend/transport: Vercel security headers — HSTS, nosniff,
   X-Frame-Options DENY, Referrer-Policy, Permissions-Policy
   (camera self for QR scanner), CSP allowing self + Google Fonts +
   Railway API connect-src, frame-ancestors none. API URL shim retained
   with documented removal procedure. PGSSL cert verification remains
   provider-dependent (documented, unchanged).

## Test results (isolated PostgreSQL)

- Migration execution: **8 passed, 0 failed** (clean, rerun, 3-way
  simultaneous applied once, upgrade preserves data, failure non-zero)
- Config validation: **20 passed, 0 failed** (10 rejection cases, no
  secret values in output)
- Startup/shutdown: empty-schema start rejected exit 1; migrated start
  health ok with checks; SIGTERM clean exit 0
- Database integrity 23/23 · Auth 32/32 · Claim 40/40 · Wallet 35/35 ·
  Draw-lock 32/32 · API reliability 28/28 · Admin claim UI 37/37 ·
  Polling 11/11
- Performance query counts unchanged (6/7/6/29), 0 errors
- Typecheck + production build passed; player bundle secret/admin-action
  scan all zero; workflow YAML validated locally

## Unresolved / manual owner actions

1. Commit/PR/merge to main, point Railway+Vercel at main (approval).
2. Rotate ADMIN_PASSWORD; set AUTH_OTP_SECRET (≥32), GAME_MODE decision.
3. Correct VITE_API_URL, verify, remove shim in follow-up.
4. Configure Railway release step to run `db:migrate:release` once;
   backend start no longer migrates.
5. GitHub branch protection on main; confirm first CI run on GitHub
   (hosted execution not reproducible locally).
6. CSP/connect-src must be re-checked if API domain changes; test QR
   camera + fonts after first deploy with headers.
7. Real-money NO-GO items unchanged (simulated money, no SMS/provider).
