# Production Deployment Dependency Audit — Batch 1

Branch: `fix/atomic-draw-lock` · Date: 2026-12-12 · Local inspection only.
No application code changed, no production connection, no commit/push/deploy.
Evidence gathered from source, config, migration files, git-tracked file
scan, and the locally built frontend bundle in `client/dist`.

## 1. Environment variables

### Backend (`server/src/index.ts`, `server/src/actions.ts`, `server/src/auth.ts`)

| Variable | Required | Default / fallback | Validation |
|---|---|---|---|
| `DATABASE_URL` | Yes | none | Startup throws if missing |
| `ADMIN_PHONE` | Production | `""` (admin entry impossible) | Fail-fast in production (added previous batch) |
| `ADMIN_PASSWORD` | Production | `""` (admin login impossible) | Fail-fast in production |
| `AUTH_OTP_SECRET` | Production | falls back to `ADMIN_PASSWORD`, then `DATABASE_URL`; dev fallback string outside production | Fail-fast in production; fallback chain is a finding (F4) |
| `NODE_ENV` | Production | unset = non-production behaviour | Gates OTP exposure + fail-fast checks |
| `EXPOSE_TEST_OTP` | Test only | unset | `=1` + non-production shows OTP on screen; rejected in production |
| `CORS_ORIGIN` | Production | `http://localhost:5173` | Localhost rejected in production; exact-match allowlist, normalised |
| `PGPOOL_MAX` | No | 10 | Capped at 50, invalid → 10 |
| `PGSSL` | If DB requires | off | `require` enables TLS with `rejectUnauthorized:false` (F6) |
| `PORT` | Platform | 3000 | numeric coercion, no range check (low) |
| `RAILWAY_GIT_COMMIT_SHA` / `VERCEL_GIT_COMMIT_SHA` | No | `"unknown"` | Health diagnostic only, truncated to 7 chars |

### Frontend (`client/src/api.ts`)

| Variable | Required | Notes |
|---|---|---|
| `VITE_API_URL` | Yes, build-time | Inlined by Vite; missing value logs console error and API calls fail loudly. Stale production value currently masked by shim (F2) |

No other `process.env` / `import.meta.env` reads exist in `server/src`,
`client/src`, `drizzle.config.ts`, or `vite.config.ts` (grep-verified,
13 variables total). `.env.example` documents all of them with
placeholder/empty values only.

## 2. Required secrets and validation

Secrets: `DATABASE_URL`, `ADMIN_PASSWORD`, `AUTH_OTP_SECRET`.
Validation: presence fail-fast in production (names only reported, values
never logged); admin password compared constant-time; OTP HMAC keyed by
`AUTH_OTP_SECRET`; session/grant tokens stored SHA-256 hashed; passwords
Argon2id. No strength/length validation on `ADMIN_PASSWORD` or
`AUTH_OTP_SECRET` values themselves (F5).

## 3. Migrations 0001–0010 and execution order

Journal `drizzle/migrations/meta/_journal.json` orders 0000→0010;
`bun run start` = `drizzle-kit migrate && bun run server/src/index.ts`,
so migrations run on every backend start, in journal order, before the
API listens. Railway healthcheck `/health`, 120 s timeout.

| Migration | Content | Risk notes |
|---|---|---|
| 0000 | 13 tables, indexes | initial schema |
| 0001 | 22 ALTERs, 1 table | — |
| 0002 | 30-min draws/games, unique index | — |
| 0003 | QR + balance adjustments, 2 tables/indexes | indexes not fully declared in schema.ts (drift, F9) |
| 0004 | admin amount/broadcast columns | additive, defaults/backfill |
| 0005 | wallet ledger, idempotency table, NOT VALID checks | historical split before-balances stay NULL |
| 0006 | claim ledger links, claim_events, FKs NOT VALID | backfill only unambiguous matches |
| 0007 | auth: hash OTP/tokens, drop 4 raw columns | **irreversible by design**; pending OTPs invalidated; rollback invalidates sessions |
| 0008 | 7 performance indexes | plain CREATE INDEX: brief write lock each |
| 0009 | broadcast/override actor+key, unique partial indexes | additive |
| 0010 | 11 FKs + domain checks NOT VALID, immutability triggers/function | new writes enforced; history unscanned until VALIDATE |

Findings: start-command migrations race if >1 replica (F3); no
migration lock/timeout configured; downgrade path exists only as
documented manual rollback, and 0007 has none.

## 4. PostgreSQL permissions required

Runtime role needs: SELECT/INSERT/UPDATE on all tables (DELETE only via
no app path — immutability triggers block ledger/claim-event
update/delete), sequence usage, and for migrations: CREATE/ALTER TABLE,
CREATE INDEX, ADD CONSTRAINT, CREATE FUNCTION/TRIGGER, DROP COLUMN
(0007). In practice the Railway DATABASE_URL role is owner-level; no
least-privilege split between migration role and runtime role exists
(F7). Runtime also needs no superuser; `pg_stat`/extension rights unused.

## 5. Backend startup and shutdown

Startup: env validation → pool creation (connect 10 s, idle 30 s,
statement 30 s timeouts) → Elysia listen `0.0.0.0:$PORT`. Migrations run
before process start via start command; if migration fails the API never
listens (fail-closed). No readiness gate beyond `/health` (DB checks,
pool counts, overdue rounds, stuck claims, wallet mismatches; 503 on DB
failure). Shutdown: SIGINT/SIGTERM → `app.stop()` then `pool.end()` then
exit 0; no forced-exit timeout if stop hangs (low, F10); in-flight
transactions roll back on connection close, clients recover via
idempotency keys.

## 6. Frontend/backend production URLs and configuration

- Frontend: Vercel, `endingworldlottery-olive.vercel.app` (from project
  records; not contacted in this audit).
- Backend: Railway, `endingworldlottery.up.railway.app`.
- `client/src/api.ts` contains a temporary shim rewriting the stale
  `https://0-9-production.up.railway.app` VITE_API_URL value to the
  current backend; a correctly set VITE_API_URL is untouched. Production
  therefore depends on the shim until Vercel env is corrected (F2).
- CORS allowlist must exactly match the Vercel origin via `CORS_ORIGIN`.
- Production depends on unmerged branches; redeploying `main` would lose
  the shim and current admin/backend (F1).

## 7. Railway / Vercel deployment configuration

- `railway.json`: RAILPACK builder, `bun install` (non-frozen, F8),
  start `bun run start`, healthcheck `/health` 120 s. No replica count,
  region, restart policy, or resource limits in repo (platform-side,
  unverified).
- `vercel.json`: frozen install, `bun run build`, output `client/dist`,
  rewrites for `/result-chart`, `/my-account`, `/about`, `/profile`.
  No security headers (CSP etc.) configured (F11).
- CI `.github/workflows/build.yml`: only `deployment/postgres-migration`
  pushes and PRs to `main`; `contents: write` with auto-commit lockfile;
  non-frozen install; API smoke is health-only. Production/fix branches
  get no CI (F8).

## 8. Secret exposure scan

- Git-tracked files: only `.env.example` is env-like; placeholders only.
  Pattern scan (credential URLs, private keys, cloud keys) matched only
  `.env.example` placeholder host and CI localhost test database URL.
- Locally built initial player bundle: 0 occurrences each of
  `ADMIN_PASSWORD`, `DATABASE_URL`, `AUTH_OTP_SECRET`, `postgres://`,
  `adminClaimAction`, `getAdminState`, `setOverride`, `sendBroadcast`.
  Admin code is a separate lazy chunk.
- **Historical exposure:** an old admin password literal remains in
  public git history (project record). Rotation is an owner action;
  whether the current live password was already rotated is unverified
  from local evidence (F1/F5). History was not rewritten.

## 9. Development / test / production differences

| Aspect | Dev/test | Production |
|---|---|---|
| OTP | `EXPOSE_TEST_OTP=1` + non-prod shows code; tests inject env secrets | SMS required (not implemented); exposure rejected |
| AUTH_OTP_SECRET | dev fallback string | required, fail-fast |
| CORS | localhost default | exact Vercel origin required |
| Database | isolated embedded/local PG, fake clocks in suites | Railway PG, real time |
| Money/claims/QR/crowd | simulated test mode everywhere | still simulated — **real-money NO-GO** |
| Health mode | `TEST_ONLY` hardcoded | `TEST_ONLY` hardcoded (not env-derived, F12) |

## Findings

| # | Severity | Finding | Affected files | Evidence | Recommended action |
|---|---|---|---|---|---|
| F1 | High | Production depends on unmerged branches + shim; redeploy from main breaks site; admin password rotation unverified | `client/src/api.ts`, branch state | shim code; project records | Owner: rotate password, correct VITE_API_URL, merge canonical branch, remove shim after verification |
| F2 | High | Stale VITE_API_URL masked by client shim | `client/src/api.ts:7-13` | exact-match rewrite | Fix Vercel env, redeploy, verify bundle, remove shim |
| F3 | Medium | Migrations in start command race across replicas; single replica assumed | `package.json`, `railway.json` | start script | Keep 1 replica or move migrations to release step |
| F4 | Medium | AUTH_OTP_SECRET fallback chain to ADMIN_PASSWORD/DATABASE_URL | `server/src/auth.ts` | fallback order | Require dedicated secret always in production (fail-fast exists; remove fallback reliance) |
| F5 | Medium | No strength validation for ADMIN_PASSWORD/AUTH_OTP_SECRET | `server/src/index.ts`, `auth.ts` | presence-only checks | Owner sets strong values; optionally min-length check |
| F6 | Medium | PGSSL=require disables certificate verification | `server/src/index.ts` | `rejectUnauthorized:false` | Use proper CA verification if provider supports it |
| F7 | Medium | Single owner-level DB role for migrations + runtime | deployment config | DATABASE_URL only | Split roles if platform allows; runtime without DDL |
| F8 | Medium | CI misses production branches, contents:write, non-frozen installs (Railway + CI) | `.github/workflows/build.yml`, `railway.json` | workflow triggers | CI on release branch, least privilege, frozen lockfile |
| F9 | Low | Migration 0003 indexes not fully declared in schema (drift) | `drizzle/migrations/0003*`, `server/src/schema.ts` | earlier audit | Review generated SQL before any `db:generate` |
| F10 | Low | Shutdown has no forced-exit timeout; PORT unvalidated | `server/src/index.ts` | signal handlers | Add timeout race; validate PORT range |
| F11 | Low | No frontend security headers in vercel.json | `vercel.json` | config contents | Add CSP/nosniff/frame/referrer headers, test QR camera |
| F12 | Low | Health mode hardcoded TEST_ONLY, not env-derived | `server/src/index.ts` | literal | Derive from validated env when real mode exists |

## Conclusion

Dependency surface is small and inventoried: 13 env variables, 3
secrets, 11 ordered migrations, 2 platform configs. No secrets in
tracked files or the player bundle. Blocking items are operational, not
code: F1/F2 (branch/shim/rotation), plus real-money gaps recorded in
previous audits. Awaiting review before any further batch.
