// Number Game 0–9 — unified PostgreSQL schema. TEST MODE ONLY.
import {
  integer,
  index,
  pgTable,
  serial,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull().unique(),
  name: text("name").notNull().default(""),
  upiId: text("upi_id").notNull().default(""),
  passwordHash: text("password_hash").notNull().default(""),
  balance: integer("balance").notNull().default(0),
  depositBalance: integer("deposit_balance").notNull().default(0),
  winningBalance: integer("winning_balance").notNull().default(0),
  claimLimit: integer("claim_limit"),
  claimLimitUpdatedAt: integer("claim_limit_updated_at"),
  createdAt: integer("created_at").notNull(),
  lastLoginAt: integer("last_login_at"),
});
export const otpCodes = pgTable("otp_codes", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull(),
  code: text("code").notNull(),
  expiresAt: integer("expires_at").notNull(),
  consumed: integer("consumed").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});
export const sessions = pgTable("sessions", {
  token: text("token").primaryKey(),
  userId: integer("user_id").notNull(),
  createdAt: integer("created_at").notNull(),
  lastSeenAt: integer("last_seen_at").notNull().default(0),
});
export const walletTxns = pgTable("wallet_txns", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  kind: text("kind", { enum: ["topup", "bet", "win", "withdraw"] }).notNull(),
  amount: integer("amount").notNull(),
  balanceAfter: integer("balance_after").notNull(),
  depositAfter: integer("deposit_after").notNull().default(0),
  winningAfter: integer("winning_after").notNull().default(0),
  ref: text("ref").notNull().default(""),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at").notNull(),
});
export const rounds = pgTable("rounds", {
  id: serial("id").primaryKey(),
  startsAt: integer("starts_at").notNull(),
  endsAt: integer("ends_at").notNull(),
  resultEndsAt: integer("result_ends_at").notNull(),
  status: text("status", { enum: ["open", "settled", "void"] }).notNull().default("open"),
  autoDigit: integer("auto_digit"),
  finalDigit: integer("final_digit"),
  overrideDigit: integer("override_digit"),
  totalEntries: integer("total_entries").notNull().default(0),
  totalPool: integer("total_pool").notNull().default(0),
  payoutTotal: integer("payout_total").notNull().default(0),
  settledAt: integer("settled_at"),
}, (table) => [uniqueIndex("rounds_starts_at_unique").on(table.startsAt)]);
export const bets = pgTable("bets", {
  id: serial("id").primaryKey(),
  roundId: integer("round_id").notNull(),
  userId: integer("user_id"),
  digit: integer("digit").notNull(),
  stake: integer("stake").notNull().default(10),
  isCrowd: integer("is_crowd").notNull().default(0),
  createdAt: integer("created_at").notNull(),
}, (table) => [index("bets_round_id_idx").on(table.roundId)]);
export const overrideLog = pgTable("override_log", {
  id: serial("id").primaryKey(),
  roundId: integer("round_id").notNull(),
  digit: integer("digit").notNull(),
  createdAt: integer("created_at").notNull(),
});
export const notifications = pgTable("notifications", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  kind: text("kind", { enum: ["win", "result", "topup", "withdraw_processing", "withdraw_paid", "withdraw_failed", "account", "broadcast"] }).notNull(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  read: integer("read").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});
export const broadcasts = pgTable("broadcasts", {
  id: serial("id").primaryKey(),
  message: text("message").notNull(),
  recipientCount: integer("recipient_count").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});
export const withdrawals = pgTable("withdrawals", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  amount: integer("amount").notNull(),
  upiId: text("upi_id").notNull(),
  status: text("status", { enum: ["processing", "paid", "failed"] }).notNull().default("processing"),
  ref: text("ref").notNull(),
  createdAt: integer("created_at").notNull(),
  paidAt: integer("paid_at"),
});
export const claimLimitChanges = pgTable("claim_limit_changes", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  previousLimit: integer("previous_limit").notNull(),
  newLimit: integer("new_limit").notNull(),
  createdAt: integer("created_at").notNull(),
});
export const adminSessions = pgTable("admin_sessions", {
  token: text("token").primaryKey(),
  createdAt: integer("created_at").notNull(),
});
export const adminGrants = pgTable("admin_grants", {
  token: text("token").primaryKey(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
});
