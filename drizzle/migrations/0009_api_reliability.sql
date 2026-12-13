-- API reliability: record initiating admin + idempotency key on
-- broadcasts and swap log. Additive/backward-compatible.
-- Rollback: drop the new indexes/columns; history rows are preserved.
ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS actor_id text NOT NULL DEFAULT '';
ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS idempotency_key text NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS broadcasts_idempotency_key_unique
  ON broadcasts (idempotency_key) WHERE idempotency_key <> '';
ALTER TABLE override_log ADD COLUMN IF NOT EXISTS actor_id text NOT NULL DEFAULT '';
ALTER TABLE override_log ADD COLUMN IF NOT EXISTS idempotency_key text NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS override_log_idempotency_key_unique
  ON override_log (idempotency_key) WHERE idempotency_key <> '';
