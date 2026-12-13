# Release PR description (draft — not created)

Title: Release hardening, admin panel, withdrawal receipts and treasury

## Summary
Brings `main` up to the production admin panel plus all local
hardening on `fix/atomic-draw-lock`: atomic draw lock, wallet
concurrency/ledger/idempotency, claim lifecycle + admin Claims UI,
auth/session hardening, performance, API reliability, database
integrity, deployment/CI hardening, virtual-currency withdrawal
receipt PDF + admin treasury collection/redistribution.

## Commit groups (dependency order)
1. Shim + production admin panel (existing `eef78af`, `8b900f4`,
   migration 0004) — base everything else descends from.
2. Draw lock + wallet + claims (0005–0006, wallet.ts, claim-actions).
3. Auth/session hardening (0007, auth.ts). Irreversible migration.
4. Performance + API reliability (0008–0009, polling.ts).
5. Database integrity + ops/config/CI/headers (0010, migrate.ts,
   workflow, railway/vercel config).
6. Withdrawal receipt + treasury (0011, receipt-pdf.ts, Treasury UI).
7. Tests + docs + QA evidence.
Each group depends on the previous; migrations apply strictly
0000→0011 via `db:migrate:release` advisory lock.

## Verification
Local suites (0 failed): browser QA 20, receipt 23, adversarial 20,
integrity 23, claim 40, wallet 35, draw-lock 32, reliability 28,
auth 32, staging E2E 18+1 skip, migration 8, config 20, UI 37,
polling 11; typecheck + build; bundle secret scan clean.
CI checklist: workflow green on branch and PR, frozen installs,
contents:read, no auto-deploy, bundle scan step passes.

## Rollback
Frontend redeploy previous; backend only if schema-compatible
(0007 irreversible); database restore pre-migration backup to new
DB and repoint. See `docs/rollback-and-recovery-plan.md`.

## Not in this PR / owner actions
Staging provisioning, secret rotation/setting, OTP delivery,
VITE_API_URL correction + shim removal follow-up, constraint
validation, platform backup/alerting, physical QA.
