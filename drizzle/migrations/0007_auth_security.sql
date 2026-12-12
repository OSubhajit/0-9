-- Authentication/session hardening.
-- Existing users, wallets, claims and draws are preserved. Existing
-- session/grant bearer tokens are hashed in SQL so live sessions can
-- continue without storing raw tokens. Pending OTP plaintext is not
-- preserved: those 5-minute codes are invalidated and must be resent.
-- Rollback: deploy previous application only after recreating legacy
-- token/code columns; raw tokens/OTPs cannot be recovered from hashes,
-- so rollback invalidates sessions/grants/OTPs but preserves accounts
-- and all game/wallet/claim data. Password hashes are not changed by
-- this migration; legacy hashes upgrade on successful login.

ALTER TABLE "otp_codes" ADD COLUMN "purpose" text DEFAULT 'login' NOT NULL;
--> statement-breakpoint
ALTER TABLE "otp_codes" ADD COLUMN "code_hash" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "otp_codes" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "otp_codes" ADD COLUMN "consumed_at" bigint;
--> statement-breakpoint
UPDATE "otp_codes" SET "consumed" = 1, "consumed_at" = "created_at" WHERE "consumed" = 0;
--> statement-breakpoint
ALTER TABLE "otp_codes" DROP COLUMN "code";
--> statement-breakpoint
CREATE INDEX "otp_codes_phone_purpose_created_idx" ON "otp_codes" ("phone","purpose","created_at");
--> statement-breakpoint
ALTER TABLE "otp_codes" ADD CONSTRAINT "otp_codes_attempts_nonnegative" CHECK ("attempts" >= 0) NOT VALID;
--> statement-breakpoint
ALTER TABLE "otp_codes" ADD CONSTRAINT "otp_codes_purpose_valid" CHECK ("purpose" IN ('login','reset')) NOT VALID;
--> statement-breakpoint

ALTER TABLE "sessions" ADD COLUMN "token_hash" text;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "expires_at" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "revoked_at" bigint;
--> statement-breakpoint
UPDATE "sessions"
SET "token_hash" = encode(sha256(convert_to("token", 'UTF8')), 'hex'),
    "expires_at" = "created_at" + 2592000000;
--> statement-breakpoint
ALTER TABLE "sessions" DROP CONSTRAINT "sessions_pkey";
--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "token_hash" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_pkey" PRIMARY KEY ("token_hash");
--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN "token";
--> statement-breakpoint
CREATE INDEX "sessions_user_expires_idx" ON "sessions" ("user_id","expires_at");
--> statement-breakpoint
CREATE INDEX "sessions_last_seen_idx" ON "sessions" ("last_seen_at");
--> statement-breakpoint

ALTER TABLE "admin_sessions" ADD COLUMN "token_hash" text;
--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD COLUMN "expires_at" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD COLUMN "revoked_at" bigint;
--> statement-breakpoint
UPDATE "admin_sessions"
SET "token_hash" = encode(sha256(convert_to("token", 'UTF8')), 'hex'),
    "expires_at" = "created_at" + 43200000;
--> statement-breakpoint
ALTER TABLE "admin_sessions" DROP CONSTRAINT "admin_sessions_pkey";
--> statement-breakpoint
ALTER TABLE "admin_sessions" ALTER COLUMN "token_hash" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_pkey" PRIMARY KEY ("token_hash");
--> statement-breakpoint
ALTER TABLE "admin_sessions" DROP COLUMN "token";
--> statement-breakpoint
CREATE INDEX "admin_sessions_expires_idx" ON "admin_sessions" ("expires_at");
--> statement-breakpoint

ALTER TABLE "admin_grants" ADD COLUMN "token_hash" text;
--> statement-breakpoint
ALTER TABLE "admin_grants" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "admin_grants" ADD COLUMN "consumed_at" bigint;
--> statement-breakpoint
UPDATE "admin_grants"
SET "token_hash" = encode(sha256(convert_to("token", 'UTF8')), 'hex');
--> statement-breakpoint
ALTER TABLE "admin_grants" DROP CONSTRAINT "admin_grants_pkey";
--> statement-breakpoint
ALTER TABLE "admin_grants" ALTER COLUMN "token_hash" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "admin_grants" ADD CONSTRAINT "admin_grants_pkey" PRIMARY KEY ("token_hash");
--> statement-breakpoint
ALTER TABLE "admin_grants" DROP COLUMN "token";
--> statement-breakpoint
CREATE INDEX "admin_grants_expires_idx" ON "admin_grants" ("expires_at");
--> statement-breakpoint
ALTER TABLE "admin_grants" ADD CONSTRAINT "admin_grants_attempts_nonnegative" CHECK ("attempts" >= 0) NOT VALID;
