# Staging provisioning guide

Preparation only. Nothing provisioned; no paid resources without owner
approval. All staging resources isolated from production.

## Minimum infrastructure

| Service | Requirement | Owner action | Possible cost |
|---|---|---|---|
| Railway staging backend | Separate service/environment, 1 replica, source = release candidate branch, healthcheck /health | Create service, set env, set release command | Railway usage-based; small service + egress. Confirm current pricing before provisioning |
| Railway PostgreSQL staging | Separate empty database, no production restore | Create DB, copy its DATABASE_URL into staging backend only | Railway usage/storage-based |
| Vercel staging frontend | Separate project or preview with own domain, VITE_API_URL = staging backend | Create project, set env, deploy candidate | Vercel plan limits; preview deployments may be included — confirm plan |
| OTP delivery | Staging test mode (EXPOSE_TEST_OTP=1, non-production NODE_ENV, restricted access) OR separate SMS account/sender | Choose policy; if SMS, create provider account + templates | SMS per-message cost if chosen; test mode free |
| Health monitoring | Uptime check on staging /health + log review | Configure monitor/alert destination | Free tier may suffice; confirm |
| GitHub CI | Existing workflow on branch/PR | Push branch, enable branch protection on main | Included minutes depend on plan/repo visibility |

## Provider configuration

Railway: build `bun install --frozen-lockfile` (railway.json), release
step `bun run db:migrate:release` once, start `bun run start`
(server-only, schema gate), healthcheck /health 120 s, one replica.
Never point staging service at production database or vice versa.
Vercel: frozen install, `bun run build`, output client/dist, rewrites
and security headers from vercel.json; CSP connect-src allows
`https://*.up.railway.app` — update CSP first if staging API domain
differs. Staging secrets generated fresh, stored only in platform env,
never in chat/git, never copied from production.
