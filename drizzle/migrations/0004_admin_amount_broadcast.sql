-- New admin panel backend sync:
-- 1. Admins may add/set either Deposit Amount or Winning Amount. The
--    audit row now identifies the edited wallet and its previous/new
--    value. Existing rows were Deposit edits, so backfill from the
--    legacy Deposit columns.
ALTER TABLE "balance_adjustments"
  ADD COLUMN IF NOT EXISTS "amount_type" text NOT NULL DEFAULT 'deposit';
--> statement-breakpoint
ALTER TABLE "balance_adjustments"
  ADD COLUMN IF NOT EXISTS "previous_amount" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "balance_adjustments"
  ADD COLUMN IF NOT EXISTS "new_amount" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE "balance_adjustments"
SET "previous_amount" = "previous_deposit",
    "new_amount" = "new_deposit"
WHERE "amount_type" = 'deposit'
  AND "previous_amount" = 0
  AND "new_amount" = 0;
--> statement-breakpoint
-- 2. Broadcasts gain a title and an audience. Existing broadcasts were
--    sent to every registered player, hence the 'all' default.
ALTER TABLE "broadcasts"
  ADD COLUMN IF NOT EXISTS "title" text NOT NULL DEFAULT 'Message from the game team';
--> statement-breakpoint
ALTER TABLE "broadcasts"
  ADD COLUMN IF NOT EXISTS "audience" text NOT NULL DEFAULT 'all';
