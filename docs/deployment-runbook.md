# Deployment runbook — 0-9 game

Local preparation only; every production step needs separate owner approval.

## Preconditions (owner actions)

1. Rotate `ADMIN_PASSWORD` in Railway (old value in public git history).
2. Set dedicated `AUTH_OTP_SECRET`; set `NODE_ENV=production`.
3. Decide OTP mode: real SMS (no `EXPOSE_TEST_OTP`) or explicit test mode
   (`EXPOSE_TEST_OTP=1` requires non-production NODE_ENV — startup now
   rejects the combination, so test-mode deploy must not set production).
4. Set `CORS_ORIGIN` to the exact Vercel origin; `ADMIN_PHONE` set.
5. Correct Vercel `VITE_API_URL` to the Railway API URL, redeploy, verify
   bundle, then remove the client shim in a separately approved change.
6. Merge production branch into canonical branch; point Railway/Vercel at
   it. Until then Railway auto-deploys pushes to the feature branch —
   never push fixes there incrementally.

## Staged migration procedure

1. Backup first (backup-restore runbook); verify restore on isolated DB.
2. Deploy backend only. Start command runs migrations 0000→0010 in journal
   order, then API. Single replica only during migration (start-command
   migrations race across replicas).
3. Lock impact: 0008 plain CREATE INDEX briefly blocks writes per index;
   0010 NOT VALID constraints take brief locks, no table scans; triggers
   are instant. Expected impact at current table sizes: seconds.
4. Verify `/health`: ok, commit matches, pool waiting 0,
   checks.overdueOpenRounds/stuckProcessingClaims/walletSplitMismatches
   reviewed (nonzero stuck/overdue needs incident runbook, not redeploy).
5. Run read-only reports `docs/constraint-violation-reports.sql` against
   production (owner-approved, read-only). Remediate by compensating
   entries/owner decision — never delete/rewrite financial history.
6. Validate constraints one at a time off-peak:
   `ALTER TABLE <t> VALIDATE CONSTRAINT <name>;` (SHARE UPDATE EXCLUSIVE
   lock; writes continue). Re-run report; expect zero NOT VALID rows.
7. Deploy frontend; verify public bundle contains correct API URL and no
   admin action names/secrets; check guest board, login, one BUY, admin
   login, one broadcast to test audience.
8. Failure handling: migration failure = API does not start, previous
   deployment keeps serving if Railway keeps it; do not hand-edit
   `drizzle.__drizzle_migrations`. Fix forward with a new migration or
   restore backup into a new database and repoint DATABASE_URL.
   0007 rollback invalidates sessions/OTPs (documented, irreversible).

## Rollback

Frontend: redeploy previous Vercel deployment, re-check alias assignment.
Backend: redeploy previous commit only if its code is compatible with the
migrated schema (additive migrations 0005/0006/0008/0009/0010 are;
0007 is not — old code expects raw token columns). Otherwise restore
backup. Never roll back by deleting financial rows.
