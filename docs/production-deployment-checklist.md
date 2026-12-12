# Production deployment checklist

Owner-executed, in order. Nothing here has been done.

## Before
- [ ] Staging passed incl. betting-hours BUY/settlement and physical QA
- [ ] PR merged to main; CI green on main; release commit recorded
- [ ] ADMIN_PASSWORD rotated; AUTH_OTP_SECRET (≥32) set; ADMIN_PHONE set
- [ ] NODE_ENV/GAME_MODE decided; EXPOSE_TEST_OTP unset in production
- [ ] OTP delivery live (SMS) or explicit test-mode launch decision
- [ ] CORS_ORIGIN = exact frontend origin; VITE_API_URL = backend URL
- [ ] Platform backup/PITR confirmed; pre-migration backup taken and
      restore-verified; alerting/uptime configured
- [ ] Railway release step configured: `bun run db:migrate:release`
      once; backend start is server-only; single replica during release

## Deploy
- [ ] Run release migration; non-zero exit stops the launch
- [ ] Deploy backend from main; health ok, checks zero, commit matches
- [ ] Deploy frontend from main; bundle contains correct API URL,
      no secrets/admin actions in player bundle
- [ ] Point Railway/Vercel production source at main
- [ ] Smoke test plan executed; results recorded

## After
- [ ] Violation reports run; NOT VALID constraints validated off-peak
- [ ] Remove API URL shim in follow-up commit; redeploy; re-verify
- [ ] Retire feature/shim branches; decide quarantined branch
- [ ] Daily reconciliation: wallet, treasury, stuck claims, health
