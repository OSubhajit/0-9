CREATE TABLE IF NOT EXISTS "users" (
  "id" serial PRIMARY KEY NOT NULL,
  "phone" text NOT NULL UNIQUE,
  "name" text DEFAULT '' NOT NULL,
  "upi_id" text DEFAULT '' NOT NULL,
  "password_hash" text DEFAULT '' NOT NULL,
  "balance" integer DEFAULT 0 NOT NULL,
  "deposit_balance" integer DEFAULT 0 NOT NULL,
  "winning_balance" integer DEFAULT 0 NOT NULL,
  "claim_limit" integer,
  "claim_limit_updated_at" integer,
  "created_at" integer NOT NULL,
  "last_login_at" integer
);
CREATE TABLE IF NOT EXISTS "otp_codes" (
  "id" serial PRIMARY KEY NOT NULL,
  "phone" text NOT NULL,
  "code" text NOT NULL,
  "expires_at" integer NOT NULL,
  "consumed" integer DEFAULT 0 NOT NULL,
  "created_at" integer NOT NULL
);
CREATE TABLE IF NOT EXISTS "sessions" (
  "token" text PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL,
  "created_at" integer NOT NULL,
  "last_seen_at" integer DEFAULT 0 NOT NULL
);
CREATE TABLE IF NOT EXISTS "wallet_txns" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL,
  "kind" text NOT NULL,
  "amount" integer NOT NULL,
  "balance_after" integer NOT NULL,
  "deposit_after" integer DEFAULT 0 NOT NULL,
  "winning_after" integer DEFAULT 0 NOT NULL,
  "ref" text DEFAULT '' NOT NULL,
  "note" text DEFAULT '' NOT NULL,
  "created_at" integer NOT NULL
);
CREATE TABLE IF NOT EXISTS "rounds" (
  "id" serial PRIMARY KEY NOT NULL,
  "starts_at" integer NOT NULL,
  "ends_at" integer NOT NULL,
  "result_ends_at" integer NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "auto_digit" integer,
  "final_digit" integer,
  "override_digit" integer,
  "total_entries" integer DEFAULT 0 NOT NULL,
  "total_pool" integer DEFAULT 0 NOT NULL,
  "payout_total" integer DEFAULT 0 NOT NULL,
  "settled_at" integer
);
CREATE UNIQUE INDEX IF NOT EXISTS "rounds_starts_at_unique" ON "rounds" ("starts_at");
CREATE TABLE IF NOT EXISTS "bets" (
  "id" serial PRIMARY KEY NOT NULL,
  "round_id" integer NOT NULL,
  "user_id" integer,
  "digit" integer NOT NULL,
  "stake" integer DEFAULT 10 NOT NULL,
  "is_crowd" integer DEFAULT 0 NOT NULL,
  "created_at" integer NOT NULL
);
CREATE INDEX IF NOT EXISTS "bets_round_id_idx" ON "bets" ("round_id");
CREATE TABLE IF NOT EXISTS "override_log" (
  "id" serial PRIMARY KEY NOT NULL,
  "round_id" integer NOT NULL,
  "digit" integer NOT NULL,
  "created_at" integer NOT NULL
);
CREATE TABLE IF NOT EXISTS "notifications" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL,
  "kind" text NOT NULL,
  "title" text NOT NULL,
  "body" text DEFAULT '' NOT NULL,
  "read" integer DEFAULT 0 NOT NULL,
  "created_at" integer NOT NULL
);
CREATE TABLE IF NOT EXISTS "broadcasts" (
  "id" serial PRIMARY KEY NOT NULL,
  "message" text NOT NULL,
  "recipient_count" integer DEFAULT 0 NOT NULL,
  "created_at" integer NOT NULL
);
CREATE TABLE IF NOT EXISTS "withdrawals" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL,
  "amount" integer NOT NULL,
  "upi_id" text NOT NULL,
  "status" text DEFAULT 'processing' NOT NULL,
  "ref" text NOT NULL,
  "created_at" integer NOT NULL,
  "paid_at" integer
);
CREATE TABLE IF NOT EXISTS "claim_limit_changes" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL,
  "previous_limit" integer NOT NULL,
  "new_limit" integer NOT NULL,
  "created_at" integer NOT NULL
);
CREATE TABLE IF NOT EXISTS "admin_sessions" (
  "token" text PRIMARY KEY NOT NULL,
  "created_at" integer NOT NULL
);
CREATE TABLE IF NOT EXISTS "admin_grants" (
  "token" text PRIMARY KEY NOT NULL,
  "created_at" integer NOT NULL,
  "expires_at" integer NOT NULL
);
