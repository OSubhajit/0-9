# Production readiness audit — 0-9 game (2026-12-12)

Local branch `fix/atomic-draw-lock`. No production connection, secret, or
deployment was used. Audit written before changes in this task.

## Deployment shape

- Backend: Railway, `bun install` build, start `bun run start` =
  `drizzle-kit migrate && bun run server/src/index.ts`, healthcheck
  `/health` 120 s. Migrations run on every start (idempotent via drizzle
  journal; concurrent replicas could race migrations — single replica
  assumed, must stay that way or move migrations to a release step).
- Frontend: Vercel, frozen install, `bun run build`, output
  `client/dist`, rewrites for result-chart/my-account/about/profile.
- CI: only pushes to `deployment/postgres-migration` and PRs to `main`;
  `contents: write` + auto-commit lockfile; non-frozen install; API smoke
  is health-only. Production feature/fix branches get no CI. **Gap.**
- Production currently depends on unmerged branches and the API-URL shim
  (see deployment runbook). **Blocker for clean redeploy from main.**

## Environment variables

| Variable | Where | Required | Notes |
|---|---|---|---|
| DATABASE_URL | Railway | yes | startup throws if missing |
| ADMIN_PHONE | Railway | yes for admin | empty = admin entry impossible, silently |
| ADMIN_PASSWORD | Railway | yes for admin | empty = admin login impossible; old value in public git history, rotation outstanding |
| AUTH_OTP_SECRET | Railway | yes in production | falls back to ADMIN_PASSWORD/DATABASE_URL; dedicated secret required |
| EXPOSE_TEST_OTP | Railway | test mode only | `=1` + non-production NODE_ENV shows OTP on screen; must be unset for real SMS |
| NODE_ENV | Railway | production | gates OTP exposure and secret requirement |
| CORS_ORIGIN | Railway | yes | defaults localhost; wrong value breaks frontend silently |
| PGPOOL_MAX | Railway | no | default 10, previously unbounded |
| PGSSL | Railway | if required | `require` disables cert verification (`rejectUnauthorized:false`) — residual risk |
| PORT | Railway | platform | default 3000 |
| VITE_API_URL | Vercel build | yes | stale value currently masked by client shim; fix + remove shim |
| RAILWAY_GIT_COMMIT_SHA | platform | no | health diagnostic only |

Missing validation found: ADMIN_PHONE/PASSWORD, AUTH_OTP_SECRET,
CORS_ORIGIN, NODE_ENV, PGPOOL upper bound, pool timeouts. Fixed in this
task for `NODE_ENV=production` (fail fast, names only, no values logged).

## Migrations 0000–0010

Ordered journal; start command applies in order. DB role needs DDL:
create/alter tables, indexes, constraints, triggers, function. 0007 is
irreversible by design (hash/drop raw OTP/token columns). 0005/0006/0010
constraints are NOT VALID (new writes enforced, history unscanned).
0008 indexes are plain CREATE INDEX (brief write lock per index; small
tables today). Rollback notes exist in 0005–0010 headers.

## Secrets in source/bundle

- Current tree: no secret literals found by search; `.env.example` has
  placeholders only. Historical admin password remains in public git
  history — rotation is an owner action, still outstanding.
- Built player bundle verified in earlier batches: 0 hits for
  ADMIN_PASSWORD/DATABASE_URL/postgres:// and admin action names.

## Monitoring gaps found

- `/health` was SELECT 1 + commit/mode/CORS count only: no pool state,
  settlement lag, stuck claims, or ledger inconsistency signal.
- Action errors logged unstructured with full error object; no request
  duration/status metrics; idempotency conflicts indistinguishable.
- No alerting/uptime/metrics integration in repo (platform-level, owner).
- OTP delivery: no SMS provider yet; test-mode exposure only. Delivery
  failure detection impossible until provider exists. **Real-money
  blocker.**
- Fixed in this task: structured JSON action logs (action, status,
  durationMs, error code class; never body/token/OTP/password), health
  readiness with pool counts, overdue open rounds, stuck processing
  claims (>1 h), and wallet split-mismatch count. Health stays cheap:
  4 small aggregate queries, no user data.

## GO / NO-GO (summary; detail in test results)

- Test-mode deployment of this branch: **GO after owner env actions**
  (AUTH_OTP_SECRET, EXPOSE_TEST_OTP decision, admin password rotation,
  VITE_API_URL fix) and staged migration procedure.
- Real-money production: **NO-GO** — simulated claims/QR/crowd, no SMS,
  no payment provider, placeholder Terms, seeded result history,
  unvalidated constraints, no backup/alerting evidence on platform.
