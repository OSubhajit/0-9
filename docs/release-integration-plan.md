# Release integration plan (2026-12-12)

Comparison from local refs only; no merge performed.

| Ref | Head | Content |
|---|---|---|
| `main` | `5bd5ebc` | Wallet UPI merge; no shim/admin/hardening |
| `feature/new-admin-panel-production` | `8b900f4` | main + `eef78af` shim + new admin panel + migration 0004; current production |
| `fix/atomic-draw-lock` | `8b900f4` + uncommitted | All hardening: 14 modified tracked files (+3,459/−1,384), new modules/tests/docs/evidence, migrations 0005–0011 |

Required commits ahead of main: `eef78af`, `8b900f4`, plus the hardening
working tree, which should be committed in reviewable groups:
1. Draw lock + wallet + claims (migrations 0005–0006, admin Claims UI).
2. Auth/session hardening (migration 0007).
3. Performance + API reliability (migrations 0008–0009).
4. Database integrity (0010), withdrawal receipt/treasury (0011) + ops/config/CI/headers.
5. Docs/runbooks.

Migrations required in order: 0004 (already in production), then
0005–0010 via the release step. Compatibility: additive except 0007
(irreversible; pending OTPs invalidated, sessions preserved hashed).
Frontend and backend must deploy from the same commit; backend first.

## Safe ordered integration (owner-approved steps)

1. Commit hardening groups above on `fix/atomic-draw-lock`; push branch.
2. CI must pass on the branch (full suites now wired).
3. Deploy that commit to staging (staging plan); run staging checklist.
4. PR `fix/atomic-draw-lock` → `main`; review; merge. `main` becomes
   canonical; production admin panel and hardening preserved because
   the branch descends from the production commit.
5. Production: backup, `db:migrate:release`, deploy backend from main,
   verify health, deploy frontend from main, verify bundle/board/BUY/
   admin/broadcast.
6. Point Railway source + Vercel production at `main`; correct
   `VITE_API_URL`; verify; remove shim in a follow-up commit.
7. Retire `feature/new-admin-panel-production` and `fix/api-url-shim`
   after one verified release from main. Quarantined
   `fix/backend-admin-controls` stays excluded pending owner decision.
