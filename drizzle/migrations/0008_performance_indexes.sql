-- Performance indexes justified by docs/performance-audit.md EXPLAIN
-- ANALYZE on isolated PostgreSQL. Additive and backward-compatible.
-- Rollback: drop these indexes; no data is changed.
CREATE INDEX IF NOT EXISTS rounds_status_starts_at_idx
  ON rounds (status, starts_at);
CREATE INDEX IF NOT EXISTS rounds_status_id_idx
  ON rounds (status, id DESC);
CREATE INDEX IF NOT EXISTS bets_round_digit_created_idx
  ON bets (round_id, digit, created_at);
CREATE INDEX IF NOT EXISTS bets_user_created_idx
  ON bets (user_id, created_at);
CREATE INDEX IF NOT EXISTS notifications_user_created_idx
  ON notifications (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS claim_limit_changes_user_created_idx
  ON claim_limit_changes (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS override_log_round_idx
  ON override_log (round_id);
