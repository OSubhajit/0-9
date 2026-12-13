# Staging environment template

Names and rules only — no values. Generate every secret fresh for
staging; never reuse production credentials.

## Backend (Railway staging service)

```
DATABASE_URL=<staging PostgreSQL only>
ADMIN_PHONE=<staging test admin number>
ADMIN_PASSWORD=<staging-only, at least 12 characters>
AUTH_OTP_SECRET=<staging-only random, at least 32 characters>
CORS_ORIGIN=https://<staging frontend domain>
NODE_ENV=staging            # not "production" while test OTP is used
GAME_MODE=TEST_ONLY
EXPOSE_TEST_OTP=1           # staging-only test policy; restricted access
PGPOOL_MAX=10
PORT=<platform assigned>
```

Policy: with `EXPOSE_TEST_OTP=1`, anyone reaching staging can log in
as any test number — restrict staging access, use only synthetic
accounts/currency, and never set it with `NODE_ENV=production`
(startup rejects that combination). If staging SMS is chosen instead:
`NODE_ENV=production`, `EXPOSE_TEST_OTP` unset, provider credentials
staging-only.

## Frontend (Vercel staging)

```
VITE_API_URL=https://<staging backend domain>
```

Verify after build: bundle contains staging backend once, no
production backend address, no secrets, shim is a no-op. Confirm
CORS_ORIGIN exactly matches the staging frontend origin.
