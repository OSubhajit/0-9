-- Wallet concurrency, immutable ledger fields, and idempotency.
-- Backward-compatible/additive only: no balances or history are reset.
-- Rollback: deploy the previous application first, then drop the new
-- indexes/tables/columns added below. Ledger history in the original
-- columns remains readable throughout.

ALTER TABLE "wallet_txns" ADD COLUMN "balance_before" integer;
--> statement-breakpoint
ALTER TABLE "wallet_txns" ADD COLUMN "deposit_before" integer;
--> statement-breakpoint
ALTER TABLE "wallet_txns" ADD COLUMN "winning_before" integer;
--> statement-breakpoint
ALTER TABLE "wallet_txns" ADD COLUMN "direction" text DEFAULT 'adjustment' NOT NULL;
--> statement-breakpoint
ALTER TABLE "wallet_txns" ADD COLUMN "status" text DEFAULT 'completed' NOT NULL;
--> statement-breakpoint
ALTER TABLE "wallet_txns" ADD COLUMN "idempotency_key" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "wallet_txns" ADD COLUMN "actor_type" text DEFAULT 'system' NOT NULL;
--> statement-breakpoint
ALTER TABLE "wallet_txns" ADD COLUMN "actor_id" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "wallet_txns" ADD COLUMN "reason" text DEFAULT '' NOT NULL;
--> statement-breakpoint
-- Backfill only what historical rows prove. Total before-balance is
-- balance_after - amount. Split before-balances are exact for QR/top-up
-- (Deposit only) and win/withdraw (Winning only); for historical BUY and
-- admin rows the split was not stored, so those split-before fields stay
-- NULL rather than fabricating history. New rows always store exact
-- locked before/after split balances.
UPDATE "wallet_txns"
SET
  "balance_before" = "balance_after" - "amount",
  "deposit_before" = CASE
    WHEN "kind" IN ('topup', 'qr_send', 'qr_receive') THEN "deposit_after" - "amount"
    WHEN "kind" IN ('win', 'withdraw') THEN "deposit_after"
    ELSE NULL
  END,
  "winning_before" = CASE
    WHEN "kind" IN ('win', 'withdraw') THEN "winning_after" - "amount"
    WHEN "kind" IN ('topup', 'qr_send', 'qr_receive') THEN "winning_after"
    ELSE NULL
  END,
  "direction" = CASE WHEN "amount" > 0 THEN 'credit' WHEN "amount" < 0 THEN 'debit' ELSE 'adjustment' END,
  "reason" = 'historical backfill';
--> statement-breakpoint
ALTER TABLE "withdrawals" ADD COLUMN "idempotency_key" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "balance_adjustments" ADD COLUMN "idempotency_key" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "balance_adjustments" ADD COLUMN "actor_id" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "balance_adjustments" ADD COLUMN "reason" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "qr_transfers" ADD COLUMN "idempotency_key" text DEFAULT '' NOT NULL;
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
  "scope" text NOT NULL,
  "actor_key" text NOT NULL,
  "key" text NOT NULL,
  "request_hash" text NOT NULL,
  "result_json" text DEFAULT '' NOT NULL,
  "created_at" bigint NOT NULL,
  CONSTRAINT "idempotency_keys_scope_actor_key_key_pk" PRIMARY KEY("scope","actor_key","key")
);
--> statement-breakpoint
CREATE INDEX "wallet_txns_user_created_idx" ON "wallet_txns" ("user_id","created_at");
--> statement-breakpoint
CREATE INDEX "wallet_txns_ref_idx" ON "wallet_txns" ("ref");
--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_txns_idempotency_key_unique" ON "wallet_txns" ("idempotency_key") WHERE "wallet_txns"."idempotency_key" <> '';
--> statement-breakpoint
CREATE INDEX "idempotency_keys_created_idx" ON "idempotency_keys" ("created_at");
--> statement-breakpoint
CREATE INDEX "withdrawals_user_created_idx" ON "withdrawals" ("user_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "withdrawals_idempotency_key_unique" ON "withdrawals" ("idempotency_key") WHERE "withdrawals"."idempotency_key" <> '';
--> statement-breakpoint
CREATE INDEX "balance_adjustments_user_created_idx" ON "balance_adjustments" ("user_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "balance_adjustments_idempotency_user_unique" ON "balance_adjustments" ("idempotency_key","user_id") WHERE "balance_adjustments"."idempotency_key" <> '';
--> statement-breakpoint
CREATE INDEX "qr_transfers_recipient_created_idx" ON "qr_transfers" ("recipient_user_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "qr_transfers_idempotency_key_unique" ON "qr_transfers" ("idempotency_key") WHERE "qr_transfers"."idempotency_key" <> '';
--> statement-breakpoint
-- NOT VALID enforces these checks for new/updated rows without making
-- deployment fail on any pre-existing inconsistent test data. Validate
-- them after a production ledger audit:
--   ALTER TABLE users VALIDATE CONSTRAINT users_deposit_nonnegative;
--   ALTER TABLE users VALIDATE CONSTRAINT users_winning_nonnegative;
--   ALTER TABLE users VALIDATE CONSTRAINT users_balance_matches_split;
ALTER TABLE "users" ADD CONSTRAINT "users_deposit_nonnegative" CHECK ("deposit_balance" >= 0) NOT VALID;
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_winning_nonnegative" CHECK ("winning_balance" >= 0) NOT VALID;
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_balance_matches_split" CHECK ("balance" = "deposit_balance" + "winning_balance") NOT VALID;
--> statement-breakpoint
ALTER TABLE "wallet_txns" ADD CONSTRAINT "wallet_txns_balances_nonnegative" CHECK ("balance_before" >= 0 AND "balance_after" >= 0 AND "deposit_before" >= 0 AND "deposit_after" >= 0 AND "winning_before" >= 0 AND "winning_after" >= 0) NOT VALID;
--> statement-breakpoint
ALTER TABLE "wallet_txns" ADD CONSTRAINT "wallet_txns_amount_matches_balances" CHECK ("amount" = "balance_after" - "balance_before") NOT VALID;
