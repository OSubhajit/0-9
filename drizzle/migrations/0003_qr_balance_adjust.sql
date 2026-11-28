-- Admin balance adjustments + simulated QR test transfers.
--
-- balanceAdjustments: one row per user per admin add/set of their
-- Deposit Amount (mode 'add' | 'set'), with previous/new Deposit
-- Amount so the admin console can show a full audit history.
-- qrTransfers: one row per simulated QR send (player -> player debits
-- the sender and credits the recipient; admin -> player credits only,
-- and is also logged in balanceAdjustments as an admin adjustment).
-- walletTxns.kind is plain text in Postgres (no CHECK constraint), so
-- the new kinds "admin_adjust", "qr_send" and "qr_receive" need no
-- ALTER there — they are added to the TypeScript enum in schema.ts.
-- Timestamps stay bigint (epoch ms) as fixed in 0001.
CREATE TABLE IF NOT EXISTS "balance_adjustments" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL,
  "mode" text NOT NULL,
  "amount" integer NOT NULL,
  "previous_deposit" integer NOT NULL,
  "new_deposit" integer NOT NULL,
  "note" text DEFAULT '' NOT NULL,
  "ref" text DEFAULT '' NOT NULL,
  "created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "qr_transfers" (
  "id" serial PRIMARY KEY NOT NULL,
  "sender_user_id" integer,
  "recipient_user_id" integer NOT NULL,
  "amount" integer NOT NULL,
  "pay_string" text DEFAULT '' NOT NULL,
  "ref" text DEFAULT '' NOT NULL,
  "created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "balance_adjustments_user_id_idx" ON "balance_adjustments" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qr_transfers_recipient_user_id_idx" ON "qr_transfers" ("recipient_user_id");
