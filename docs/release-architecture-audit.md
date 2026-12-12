# Release architecture audit — Batch 1 (2026-12-12)

Local inspection only; nothing merged, pushed, or deployed. Remote refs
are as last fetched locally; production was not contacted.

## Branch state (local evidence)

| Branch | Head | Contains |
|---|---|---|
| `main` / `origin/main` | `5bd5ebc` | Wallet UPI merge; **no shim, no new admin, no hardening** |
| `fix/api-url-shim` | `eef78af` | main + API URL shim only; deployed to Vercel production earlier |
| `feature/new-admin-panel-production` | `8b900f4` | shim + new admin + migration 0004; Railway source branch per project records; live backend/frontend commit |
| `fix/atomic-draw-lock` (current) | `8b900f4` + uncommitted hardening | All batches since: draw lock, wallet, claims, auth, performance, reliability, DB integrity, ops — **uncommitted** |
| `deployment/postgres-migration` | `931743f` | Older backend line; CI trigger branch; superseded |
| `fix/backend-admin-controls` | `931743f` + uncommitted quarantined work | Unrequested preview controls; discard-or-stash undecided; **exclude from release** |
| ~55 `fix/*`/`feature/*` branches | various | Historical visual iterations, already merged into main line or superseded |

Ancestry verified: `main` is ancestor of current HEAD; current branch is
2 commits ahead of main, 0 ahead/behind the production feature branch
(hardening is uncommitted working-tree change).

## Canonical release branch recommendation

**`main` should be the canonical release branch.** It is `origin/HEAD`,
the PR target in CI, and the only branch a clean redeploy should use.
Release path (owner-approved steps, not done here):
1. Commit hardening on `fix/atomic-draw-lock` in reviewable commits.
2. PR `fix/atomic-draw-lock` → `main`; CI must pass (Batch 3).
3. Merge; point Railway source and Vercel production at `main`.
4. Correct `VITE_API_URL`; verify bundle/board; remove shim in follow-up.
5. Retire feature/shim branches after one verified release from main.

## Can deployment safely use a clean release branch today?

**No.** Redeploying `main` today loses the shim (site cannot reach
backend), the new admin panel, migration 0004 backend, and all hardening.
It becomes safe only after steps 1–4 above. Until then Railway
auto-deploys pushes to `feature/new-admin-panel-production` — never push
incremental fixes there.

## Temporary shims and removal conditions

| Shim | Location | Remove when |
|---|---|---|
| API URL rewrite | `client/src/api.ts` | VITE_API_URL corrected + bundle verified + board live |
| Legacy QR prefix `endingworld:test:` accepted | server QR parsing | No legacy codes in circulation; owner decision |
| Legacy password hash upgrade path | `server/src/auth.ts` | All users upgraded (audit hash formats) |
| NOT VALID constraints | migrations 0005/0006/0010 | Violation reports clean + VALIDATE run |
| Test OTP exposure flag | `server/src/auth.ts` | SMS delivery live |

## Deployment configuration summary

Railway: RAILPACK, non-frozen install, start runs migrations then API,
healthcheck `/health` 120 s. Vercel: frozen install, build, rewrites, no
security headers. CI: narrow triggers, write permission, auto-commit
lockfile. Batches 2–5 address migration execution, CI, env validation,
and headers respectively.
