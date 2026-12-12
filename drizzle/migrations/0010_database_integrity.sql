-- Database integrity hardening (docs/database-integrity-audit.md).
-- FKs and checks are NOT VALID: enforced on every new write immediately,
-- but historical rows are not scanned, so deployment cannot fail on
-- legacy orphans. Validate after a production orphan/violation audit:
--   ALTER TABLE <t> VALIDATE CONSTRAINT <name>;
-- Delete policy is default NO ACTION everywhere: deleting a user/round
-- with financial history is rejected, never cascaded.
-- Rollback: drop the triggers/function, constraints below; no data change.
DO $$ BEGIN
  ALTER TABLE sessions ADD CONSTRAINT sessions_user_fk
    FOREIGN KEY (user_id) REFERENCES users(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE wallet_txns ADD CONSTRAINT wallet_txns_user_fk
    FOREIGN KEY (user_id) REFERENCES users(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE bets ADD CONSTRAINT bets_round_fk
    FOREIGN KEY (round_id) REFERENCES rounds(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE bets ADD CONSTRAINT bets_user_fk
    FOREIGN KEY (user_id) REFERENCES users(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE override_log ADD CONSTRAINT override_log_round_fk
    FOREIGN KEY (round_id) REFERENCES rounds(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE notifications ADD CONSTRAINT notifications_user_fk
    FOREIGN KEY (user_id) REFERENCES users(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE withdrawals ADD CONSTRAINT withdrawals_user_fk
    FOREIGN KEY (user_id) REFERENCES users(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE balance_adjustments ADD CONSTRAINT balance_adjustments_user_fk
    FOREIGN KEY (user_id) REFERENCES users(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE qr_transfers ADD CONSTRAINT qr_transfers_sender_fk
    FOREIGN KEY (sender_user_id) REFERENCES users(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE qr_transfers ADD CONSTRAINT qr_transfers_recipient_fk
    FOREIGN KEY (recipient_user_id) REFERENCES users(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE claim_limit_changes ADD CONSTRAINT claim_limit_changes_user_fk
    FOREIGN KEY (user_id) REFERENCES users(id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_claim_limit_valid
    CHECK (claim_limit IS NULL OR (claim_limit >= 1 AND claim_limit <= 100)) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE bets ADD CONSTRAINT bets_digit_valid
    CHECK (digit BETWEEN 0 AND 9) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE bets ADD CONSTRAINT bets_stake_positive
    CHECK (stake > 0) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE bets ADD CONSTRAINT bets_game_valid
    CHECK (game IN ('sangam','chetak','super')) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE bets ADD CONSTRAINT bets_crowd_flag_valid
    CHECK (is_crowd IN (0,1)) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE rounds ADD CONSTRAINT rounds_game_valid
    CHECK (game IN ('sangam','chetak','super')) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE rounds ADD CONSTRAINT rounds_status_valid
    CHECK (status IN ('open','settled','void')) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE rounds ADD CONSTRAINT rounds_digits_valid
    CHECK ((auto_digit IS NULL OR auto_digit BETWEEN 0 AND 9)
       AND (final_digit IS NULL OR final_digit BETWEEN 0 AND 9)
       AND (override_digit IS NULL OR override_digit BETWEEN 0 AND 9)) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE rounds ADD CONSTRAINT rounds_totals_nonnegative
    CHECK (total_entries >= 0 AND total_pool >= 0 AND payout_total >= 0) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE rounds ADD CONSTRAINT rounds_time_order_valid
    CHECK (ends_at > starts_at AND result_ends_at >= ends_at) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE qr_transfers ADD CONSTRAINT qr_transfers_amount_positive
    CHECK (amount > 0) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE qr_transfers ADD CONSTRAINT qr_transfers_not_self
    CHECK (sender_user_id IS NULL OR sender_user_id <> recipient_user_id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE balance_adjustments ADD CONSTRAINT balance_adjustments_amounts_nonnegative
    CHECK (amount >= 0 AND previous_amount >= 0 AND new_amount >= 0
       AND previous_deposit >= 0 AND new_deposit >= 0) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_audience_valid
    CHECK (audience IN ('all','logged_in','winning') AND recipient_count >= 0) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE notifications ADD CONSTRAINT notifications_read_valid
    CHECK (read IN (0,1)) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE otp_codes ADD CONSTRAINT otp_codes_flags_valid
    CHECK (consumed IN (0,1) AND purpose IN ('login','reset')) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE wallet_txns ADD CONSTRAINT wallet_txns_kind_valid
    CHECK (kind IN ('topup','bet','win','withdraw','admin_adjust','qr_send','qr_receive','claim_refund')) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE wallet_txns ADD CONSTRAINT wallet_txns_direction_status_valid
    CHECK (direction IN ('credit','debit','adjustment') AND status = 'completed') NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE wallet_txns ADD CONSTRAINT wallet_txns_split_after_matches
    CHECK (balance_after = deposit_after + winning_after) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE idempotency_keys ADD CONSTRAINT idempotency_keys_nonempty
    CHECK (scope <> '' AND actor_key <> '' AND key <> '' AND request_hash <> '') NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Immutable financial/audit history: normal application operations can
-- never edit or delete ledger or claim-event rows. Corrections are new
-- compensating entries. A future legitimate migration may disable these
-- triggers explicitly inside its own transaction.
CREATE OR REPLACE FUNCTION reject_immutable_history_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS wallet_txns_immutable ON wallet_txns;
CREATE TRIGGER wallet_txns_immutable
  BEFORE UPDATE OR DELETE ON wallet_txns
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_history_change();
DROP TRIGGER IF EXISTS claim_events_immutable ON claim_events;
CREATE TRIGGER claim_events_immutable
  BEFORE UPDATE OR DELETE ON claim_events
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_history_change();
