# Launch readiness report — 2026-12-12

Local audit only. No production connection, commit, push, merge, tag,
or deployment. Branch `fix/atomic-draw-lock` at `8b900f4` + 30
uncommitted paths (14 modified tracked files, +3,459/−1,384, plus new
modules/tests/docs/evidence).

## Decision

- **READY FOR STAGING** — once owner provisions isolated staging and
  commits/pushes the branch for CI. Code, migrations, and rehearsals
  are verified locally.
- **NOT READY FOR PRODUCTION REVIEW** — production blockers below are
  operational and physical-QA items automated tests cannot close.
  Automated passes alone do not declare production readiness.

## Findings

| # | Finding | Status | Evidence | Risk | Required action | Blocks |
|---|---|---|---|---|---|---|
| 1 | main missing shim, admin panel, all hardening, migrations 0005–0011 | BLOCKED | main 5bd5ebc, branch 2 commits ahead + uncommitted | Redeploy from main breaks site | Commit groups, PR to main, CI, merge (integration plan) | Production |
| 2 | Admin password rotation unverified; old literal in public git history | BLOCKED | project records | Admin compromise | Owner rotates in Railway, retests login | Production |
| 3 | AUTH_OTP_SECRET not set in production (unverified) | BLOCKED | fail-fast requires ≥32 chars | Backend refuses start / weak OTP HMAC | Owner sets dedicated secret | Production |
| 4 | No production OTP delivery (no SMS provider) | FAIL | OTP only via test exposure, rejected in production | Players cannot log in | SMS provider or explicit test-mode launch decision | Production |
| 5 | EXPOSE_TEST_OTP production guard | PASS | config tests 20/20 | — | Keep unset in production | No |
| 6 | CORS/VITE_API_URL stale value + shim | BLOCKED | shim in client/src/api.ts | Site breaks if shim lost | Correct VITE_API_URL, verify bundle, remove shim | Production |
| 7 | Secrets in bundle/tracked files | PASS | scans zero; .env.example placeholders | — | Re-scan release build | No |
| 8 | Admin server-side authorization | PASS | adversarial 20/20 | — | — | No |
| 9 | Session expiry/revocation, hashed tokens | PASS | auth suite 32/32 | Player token in localStorage (accepted risk) | Consider HttpOnly cookies later | No |
| 10 | CSP/security headers | PASS (static) | vercel.json asserted | CSP breakage on real deploy | Verify console/camera/fonts on staging | Staging check |
| 11 | DB pool/timeouts, schema gate | PASS | startup/shutdown rehearsal | PGSSL cert verification off if enabled | Confirm provider TLS | No |
| 12 | Migrations 0000–0011 ordered, advisory-lock release step, concurrent-safe | PASS | migration suite 8/8 | 0007 irreversible | Backup before release step | No |
| 13 | NOT VALID constraints unvalidated on production data | BLOCKED | 0005/0006/0010 | Historical violations unknown | Violation reports, then VALIDATE off-peak | Production |
| 14 | Treasury/receipt integrity | PASS | receipt 23/23, adversarial 20/20, accounting equations | — | — | No |
| 15 | Historical data preservation | PASS | upgrade tests, additive migrations | — | Pre-migration backup | No |
| 16 | Backup/restore | PASS locally / BLOCKED platform | PG16 restore 7/7; Railway backup/PITR unevidenced | Data loss | Owner confirms schedule/retention, restore drill on staging | Production |
| 17 | Health/logs/monitoring | PASS code / BLOCKED platform | health checks, structured logs; no alerting evidenced | Silent failure | Uptime/alert integration, log review routine | Production |
| 18 | Stuck claims / reconciliation visibility | PASS | health stuck-claim + wallet mismatch counts; treasury totals | Manual follow-up | Daily reconciliation routine | No |
| 19 | Physical QA (camera/print/PDF share) | NOT TESTED | emulation only | QR collection fails on real devices | Manual checklist on Android/iPhone/print | Production |
| 20 | Firefox | NOT TESTED | not installed locally | Browser-specific breakage | Test on staging | No |
| 21 | Real-money readiness | FAIL | simulated money/claims/QR/crowd, placeholder Terms, seeded history | Legal/financial | Separate Phase 3 programme | Real-money launch |
| 22 | CI on GitHub | NOT TESTED | workflow validated locally only | Hosted failures unseen | First push/PR run | Staging |
| 23 | Live BUY/admin login after deploy | NOT TESTED | no funded test account previously | Undetected live breakage | Smoke plan with test account | Production |

## Test evidence summary

Browser QA 20/20; receipt 23, adversarial 20, integrity 23, claim 40,
wallet 35, draw-lock 32, reliability 28, auth 32, staging E2E 18+1
skip, migration 8, config 20, UI 37, polling 11 — all zero failed.
Typecheck and production build pass.
