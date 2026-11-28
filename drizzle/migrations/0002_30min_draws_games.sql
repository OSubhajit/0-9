-- 30-minute draws, three games (Ending World).
--
-- Rounds, bets and the admin swap log gain a `game` column
-- ('sangam' | 'chetak' | 'super'). One round exists per (game, draw
-- slot), so the old unique index on rounds.starts_at alone is replaced
-- by a unique index on (game, starts_at). Pre-existing rows (the old
-- single-game 23-second rounds) default to 'sangam' and keep working:
-- they settle under the old timing and stay in history as sangam
-- rounds. Timestamps stay bigint (epoch ms) as fixed in 0001.
ALTER TABLE "rounds" ADD COLUMN IF NOT EXISTS "game" text NOT NULL DEFAULT 'sangam';
--> statement-breakpoint
ALTER TABLE "bets" ADD COLUMN IF NOT EXISTS "game" text NOT NULL DEFAULT 'sangam';
--> statement-breakpoint
ALTER TABLE "override_log" ADD COLUMN IF NOT EXISTS "game" text NOT NULL DEFAULT 'sangam';
--> statement-breakpoint
DROP INDEX IF EXISTS "rounds_starts_at_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rounds_game_starts_at_unique" ON "rounds" ("game", "starts_at");
