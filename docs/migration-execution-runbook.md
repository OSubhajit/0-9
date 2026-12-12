# Migration execution runbook

## Architecture

- Release step (once, controlled): `bun run db:migrate:release`
  (`server/src/migrate.ts`). Takes a PostgreSQL advisory lock, applies
  drizzle migrations in journal order, exits non-zero on any failure —
  a failed migration stops the release.
- Backend start (`bun run start`): server only. Before listening it
  verifies required tables/columns exist (schema compatibility gate) and
  refuses to start against an incompatible schema, naming missing
  columns. Normal restarts never run migrations and cannot race.
- Simultaneous migration attempts serialize on the advisory lock; later
  runners find migrations applied and exit 0. Verified locally:
  clean, rerun, 3-way simultaneous (applied exactly once), upgrade from
  0004 with data preserved, failed migration non-zero
  (`server/test/migration-execution.test.ts`, 8/8).
- Local development: `bun run dev:server` = release migrate + server.

## Release procedure (owner-approved, not done here)

1. Backup + restore verification (backup-restore runbook).
2. Run `db:migrate:release` once against production DATABASE_URL
   (Railway pre-deploy/release command or one-off job).
3. Deploy backend; healthcheck must pass (schema gate + /health checks).
4. Deploy frontend; verify bundle/board/BUY/admin.
5. On migration failure: do not deploy backend; fix forward or restore
   backup to a new database. Never hand-edit the migration journal.
   Migration 0007 remains irreversible by design.
