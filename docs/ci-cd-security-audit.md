# CI/CD security audit (2026-12-12)

## Before

- Triggers: pushes to `deployment/postgres-migration`, PRs to `main`.
  Production feature branch and hardening branches got no CI.
- `permissions: contents: write` plus a step auto-committing/pushing a
  refreshed bun.lock.
- Non-frozen `bun install` in CI and Railway build.
- API smoke: health endpoint only; no test suites.

## After (local change, not pushed)

- Triggers: pushes to `main`, `fix/**`, `feature/**`; PRs to `main`
  (canonical release branch).
- `permissions: contents: read`; automatic lockfile commits removed.
- Frozen lockfile installs everywhere (CI + Railway build command).
- Build job: typecheck, production build, player-bundle secret scan,
  admin claim UI + polling tests.
- API job (PostgreSQL 16 service): migration execution, database
  integrity, auth, claim, wallet, draw-lock, API reliability suites,
  then release migration + health smoke.
- CI credentials are throwaway test-only values in the workflow; no
  production secrets; nothing deploys automatically.
- Workflow YAML validated locally; every test command is the same one
  run locally in Batch 6. GitHub-hosted execution itself (service
  container startup, runner image) cannot be reproduced locally and
  must be confirmed on first push/PR by the owner.

## Remaining

- Branch protection on `main` (require CI + review) is a GitHub setting,
  owner action.
- Dependency vulnerability scanning not added (registry advisory access
  was blocked in this environment previously); owner may enable
  Dependabot.
