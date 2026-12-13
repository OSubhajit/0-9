# Direct production release plan (staging skipped by owner decision)

Skipping staging removes the rehearsal safety net; every staging
acceptance item therefore becomes a production smoke item with
rollback ready. Backups, migration safety, and CI are not skipped.

## Sequence
1. Owner approves commit groups (docs/release-pr-description.md);
   commit on fix/atomic-draw-lock, push, CI must be green.
2. PR to main, review, merge. Record release commit.
3. Owner production env (names only): DATABASE_URL (existing),
   ADMIN_PHONE, ADMIN_PASSWORD rotated ≥12, AUTH_OTP_SECRET ≥32,
   CORS_ORIGIN exact frontend origin, NODE_ENV=production,
   GAME_MODE=TEST_ONLY, EXPOSE_TEST_OTP unset, PGPOOL_MAX.
4. OTP delivery live before deploy (see preflight — currently the
   blocking gap). Test OTP must not be enabled in production.
5. Production backup + restore verification (procedure in
   docs/backup-restore-runbook.md) before any migration.
6. Read-only violation reports (docs/constraint-violation-reports.sql)
   only with explicit owner approval to run against production.
7. Railway release step once: bun run db:migrate:release; backend
   deploy from main; health/commit/checks verified.
8. Correct VITE_API_URL; frontend deploy from main; bundle verified.
9. Smoke plan; go/no-go; first draw cycle monitoring.
10. Follow-ups: shim removal, constraint validation off-peak,
    branch retirement.

## OTP provider
Owner previously named MSG91. Required: MSG91 auth key (secure env,
never chat), Sender ID, DLT Entity ID, DLT-approved OTP template ID,
OTP length/expiry matching app (6 digits, 5 min). No MSG91 sending
code exists in the repo yet — integration + test-mode verification
is mandatory work before production login can function with
EXPOSE_TEST_OTP disabled.
