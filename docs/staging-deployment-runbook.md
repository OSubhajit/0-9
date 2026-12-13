# Staging deployment runbook

Exact commands for the owner/operator. Not executed here.

## Backend (Railway staging)

1. Set env from `docs/staging-environment-template.md`.
2. Release step, exactly once per release:
   `bun run db:migrate:release`
   Advisory lock serializes concurrent runners; later runners exit 0
   with migrations already applied; failure exits non-zero and stops
   the release. Verify journal count = 12 migrations (0000–0011).
3. Start: `bun run start` (server only; schema gate refuses
   incompatible schema). One replica.
4. Health: `curl https://<staging-backend>/health` → ok true, checks
   zero, commit matches candidate.

## Frontend (Vercel staging)

1. `VITE_API_URL=https://<staging-backend>` in staging project env.
2. Deploy candidate commit; verify public bundle contains staging API
   URL once and no production address/secrets.
3. Open staging site: board loads, CSP console clean, fonts load,
   QR camera permission prompt works, paste fallback works.

## Failure recovery

- Migration failure: stop, do not start backend, fix forward or
  recreate staging DB (synthetic data only). Never hand-edit journal.
- Backend schema-gate refusal: release step was skipped or failed;
  run it once, then restart.
- Frontend cannot reach API: check VITE_API_URL/CORS_ORIGIN exact
  match and CSP connect-src domain.
- Bad release: redeploy previous staging deployment; staging DB can
  be reset freely (no real data).
