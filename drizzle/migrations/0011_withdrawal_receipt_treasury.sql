-- Withdrawal receipt + admin treasury (virtual currency only).
-- Additive: historical claims keep NULL receipt fields and existing
-- behaviour. Rollback: drop treasury tables/triggers and receipt
-- columns/indexes; claim and ledger history is preserved.
ALTER TABLE "withdrawals" ADD COLUMN "receipt_id" text;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD COLUMN "qr_token_hash" text;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD COLUMN "receipt_expires_at" bigint;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD COLUMN "receipt_revoked_at" bigint;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD COLUMN "collected_at" bigint;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD COLUMN "collected_by" text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE "withdrawals" ADD COLUMN "treasury_txn_id" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "withdrawals_receipt_id_unique" ON "withdrawals" ("receipt_id") WHERE "receipt_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "withdrawals_treasury_txn_unique" ON "withdrawals" ("treasury_txn_id") WHERE "treasury_txn_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE "admin_treasury" (
	"id" integer PRIMARY KEY,
	"balance" integer NOT NULL DEFAULT 0,
	"total_collected" integer NOT NULL DEFAULT 0,
	"total_redistributed" integer NOT NULL DEFAULT 0,
	"updated_at" bigint NOT NULL DEFAULT 0,
	CONSTRAINT "admin_treasury_singleton" CHECK ("id" = 1),
	CONSTRAINT "admin_treasury_nonnegative" CHECK ("balance" >= 0 AND "total_collected" >= 0 AND "total_redistributed" >= 0)
);--> statement-breakpoint
INSERT INTO "admin_treasury" ("id") VALUES (1);--> statement-breakpoint
CREATE TABLE "treasury_txns" (
	"id" serial PRIMARY KEY,
	"kind" text NOT NULL,
	"amount" integer NOT NULL,
	"balance_before" integer NOT NULL,
	"balance_after" integer NOT NULL,
	"withdrawal_id" integer REFERENCES "withdrawals"("id"),
	"receipt_id" text NOT NULL DEFAULT '',
	"user_id" integer REFERENCES "users"("id"),
	"wallet_txn_id" integer REFERENCES "wallet_txns"("id"),
	"actor_id" text NOT NULL DEFAULT '',
	"reason" text NOT NULL DEFAULT '',
	"ref" text NOT NULL DEFAULT '',
	"idempotency_key" text NOT NULL DEFAULT '',
	"created_at" bigint NOT NULL,
	CONSTRAINT "treasury_txns_kind_valid" CHECK ("kind" IN ('collection','redistribution')),
	CONSTRAINT "treasury_txns_amount_positive" CHECK ("amount" > 0),
	CONSTRAINT "treasury_txns_balance_math" CHECK ("balance_after" >= 0 AND "balance_before" >= 0)
);--> statement-breakpoint
CREATE INDEX "treasury_txns_created_idx" ON "treasury_txns" ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "treasury_txns_idempotency_key_unique" ON "treasury_txns" ("idempotency_key") WHERE "idempotency_key" <> '';--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_treasury_txn_fk" FOREIGN KEY ("treasury_txn_id") REFERENCES "treasury_txns"("id") NOT VALID;--> statement-breakpoint
CREATE TRIGGER "treasury_txns_immutable" BEFORE UPDATE OR DELETE ON "treasury_txns" FOR EACH ROW EXECUTE FUNCTION "reject_immutable_history_change"();
