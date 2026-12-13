-- Claim atomicity: explicit claim<->ledger links, controlled lifecycle,
-- and immutable claim events. Additive/backward-compatible only.
-- Rollback: deploy previous application first, then drop claim_events,
-- indexes/constraints, and the two link columns. Existing claim and
-- ledger rows are preserved.

ALTER TABLE "withdrawals" ADD COLUMN "wallet_txn_id" integer;
--> statement-breakpoint
ALTER TABLE "withdrawals" ADD COLUMN "refund_wallet_txn_id" integer;
--> statement-breakpoint
-- Backfill only an unambiguous historical debit: same user, kind
-- withdraw, same ref, and amount exactly negating the claim.
UPDATE "withdrawals" AS w
SET "wallet_txn_id" = t."id"
FROM "wallet_txns" AS t
WHERE t."user_id" = w."user_id"
  AND t."kind" = 'withdraw'
  AND t."ref" = w."ref"
  AND t."amount" = -w."amount"
  AND w."wallet_txn_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_wallet_txn_id_wallet_txns_id_fk"
  FOREIGN KEY ("wallet_txn_id") REFERENCES "wallet_txns"("id") NOT VALID;
--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_refund_wallet_txn_id_wallet_txns_id_fk"
  FOREIGN KEY ("refund_wallet_txn_id") REFERENCES "wallet_txns"("id") NOT VALID;
--> statement-breakpoint
CREATE TABLE "claim_events" (
  "id" serial PRIMARY KEY NOT NULL,
  "withdrawal_id" integer NOT NULL REFERENCES "withdrawals"("id"),
  "actor_type" text NOT NULL,
  "actor_id" text DEFAULT '' NOT NULL,
  "action" text NOT NULL,
  "from_status" text DEFAULT '' NOT NULL,
  "to_status" text NOT NULL,
  "reason" text DEFAULT '' NOT NULL,
  "idempotency_key" text DEFAULT '' NOT NULL,
  "created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "withdrawals_status_created_idx" ON "withdrawals" ("status","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "withdrawals_wallet_txn_unique" ON "withdrawals" ("wallet_txn_id") WHERE "withdrawals"."wallet_txn_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "withdrawals_refund_wallet_txn_unique" ON "withdrawals" ("refund_wallet_txn_id") WHERE "withdrawals"."refund_wallet_txn_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "claim_events_withdrawal_created_idx" ON "claim_events" ("withdrawal_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "claim_events_idempotency_key_unique" ON "claim_events" ("idempotency_key") WHERE "claim_events"."idempotency_key" <> '';
--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_amount_positive" CHECK ("amount" > 0) NOT VALID;
--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_status_valid" CHECK ("status" IN ('processing','approved','rejected','paid','cancelled','failed')) NOT VALID;
