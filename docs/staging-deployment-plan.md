# Staging deployment plan (2026-12-12)

Planning only. Nothing created, connected, or deployed. Staging must be
fully isolated from production: separate services, database, secrets,
and data. No production credentials or data copies.

## Railway staging backend

- New Railway service (separate project or environment), source = the
  release candidate branch/commit under test, never auto-deploy from a
  branch production uses.
- Build: `bun install --frozen-lockfile` (railway.json).
- Release step: run `bun run db:migrate:release` once before starting
  the new backend version; start command `bun run start` (server only,
  schema gate). One replica is sufficient for staging.
- Healthcheck `/health`, timeout 120 s.
- Env: `DATABASE_URL` (staging DB), `ADMIN_PHONE` (staging test number),
  `ADMIN_PASSWORD` (staging-only, ≥12 chars), `AUTH_OTP_SECRET`
  (staging-only, ≥32 chars), `CORS_ORIGIN` (exact staging frontend
  origin, https), `NODE_ENV`, `GAME_MODE=TEST_ONLY`, `PGPOOL_MAX`,
  `PORT` from platform.

## PostgreSQL staging database

- Separate Railway PostgreSQL service/database, empty at creation.
- Migrations 0000–0010 applied only via the release step.
- Seed only synthetic test accounts and non-redeemable test currency
  (admin adjustments/QR between test accounts). Never restore a
  production backup into staging (contains phone/UPI/hash data).
- Backup/restore rehearsal uses staging's own dumps.

## Vercel staging frontend

- Separate Vercel project or preview deployment with its own domain.
- `VITE_API_URL` = staging backend URL (build-time). The API URL shim
  must be a no-op there because the value is not the stale production
  address; verify in the built bundle.
- Security headers from vercel.json apply; CSP connect-src currently
  allows `https://*.up.railway.app`, which covers a Railway staging
  backend. If staging API moves off that domain, update CSP first.

## Secrets and OTP mode

- All staging secrets generated fresh, stored only in platform env,
  never shared with production, never in chat or git.
- OTP: either staging SMS provider credentials (separate sender/account)
  or clearly controlled test mode: `EXPOSE_TEST_OTP=1` with
  `NODE_ENV` not `production`, staging domain access restricted, and
  the understanding that anyone reaching staging can log in as any test
  number. Production config validation rejects test OTP exposure.
- Admin access only via staging admin number + staging password.

## Promotion rule

Staging verifies a commit; production deploys that same commit through
the deployment runbook. No code changes between staging pass and
production deploy except env values.
