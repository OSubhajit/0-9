// Number Game 0–9 — UNIFIED schema (TEST MODE ONLY).
//
// ONE database shared by the Player view and the Admin view of this app:
// the same users, rounds, bets, balances, notifications, claim limits and
// results drive both sides. Everything the admin does (swap, broadcast,
// claim-limit change) writes to these tables, and everything a player
// does (signup, top-up, bet, claim) is read back from them by the admin
// console. All money is simulated test money in whole rupees. No real
// payment, payout, or SMS provider is connected anywhere in this artifact.

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  phone: text("phone").notNull().unique(),
  name: text("name").notNull().default(""),
  upiId: text("upi_id").notNull().default(""),
  // Test-mode password credential (simple placeholder hash — see actions).
  // Empty string = no password set yet (OTP-only account).
  passwordHash: text("password_hash").notNull().default(""),
  // Legacy single balance in whole rupees (test money). Kept in sync as
  // depositBalance + winningBalance; the two split amounts below are the
  // source of truth.
  balance: integer("balance").notNull().default(0),
  // Deposit Amount: topped-up money. Playable, but NEVER claimable.
  depositBalance: integer("deposit_balance").notNull().default(0),
  // Winning Amount: 2× win credits land here only. The only claimable money.
  winningBalance: integer("winning_balance").notNull().default(0),
  // Admin-set Winning Amount claim limit: max claims per rolling 12
  // hours for THIS user. Null = the default limit (5 claims in 12
  // hours) applies. Set from the Admin view Users section only; the
  // player's claim action enforces exactly this stored value.
  claimLimit: integer("claim_limit"),
  // When the admin last changed this user's claim limit (null = never).
  claimLimitUpdatedAt: integer("claim_limit_updated_at"),
  createdAt: integer("created_at").notNull(),
  // When this user last logged in (null = never recorded a login).
  lastLoginAt: integer("last_login_at"),
});

export const otpCodes = sqliteTable("otp_codes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  phone: text("phone").notNull(),
  code: text("code").notNull(),
  expiresAt: integer("expires_at").notNull(),
  consumed: integer("consumed").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

// Player login sessions. A user counts as online / watching in the admin
// console while a session's lastSeenAt is inside the presence window
// (touched by the player's own polling); placing a bet in the current
// round makes them "playing" instead.
export const sessions = sqliteTable("sessions", {
  token: text("token").primaryKey(),
  userId: integer("user_id").notNull(),
  createdAt: integer("created_at").notNull(),
  lastSeenAt: integer("last_seen_at").notNull().default(0),
});

export const walletTxns = sqliteTable("wallet_txns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  kind: text("kind", {
    enum: ["topup", "bet", "win", "withdraw"],
  }).notNull(),
  // Signed rupees: credits positive, debits negative.
  amount: integer("amount").notNull(),
  balanceAfter: integer("balance_after").notNull(),
  // Running split balances after this transaction.
  depositAfter: integer("deposit_after").notNull().default(0),
  winningAfter: integer("winning_after").notNull().default(0),
  ref: text("ref").notNull().default(""),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at").notNull(),
});

export const rounds = sqliteTable("rounds", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  startsAt: integer("starts_at").notNull(),
  // Betting closes at endsAt; result displays until resultEndsAt.
  endsAt: integer("ends_at").notNull(),
  resultEndsAt: integer("result_ends_at").notNull(),
  status: text("status", { enum: ["open", "settled", "void"] })
    .notNull()
    .default("open"),
  autoDigit: integer("auto_digit"),
  finalDigit: integer("final_digit"),
  // Admin-armed result swap for this round (null = auto logic applies).
  // Written by the Admin view only; never exposed to the Player view.
  overrideDigit: integer("override_digit"),
  totalEntries: integer("total_entries").notNull().default(0),
  totalPool: integer("total_pool").notNull().default(0),
  payoutTotal: integer("payout_total").notNull().default(0),
  settledAt: integer("settled_at"),
});

export const bets = sqliteTable("bets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  roundId: integer("round_id").notNull(),
  // Null userId = simulated crowd entry (clearly separated from real users).
  userId: integer("user_id"),
  digit: integer("digit").notNull(),
  stake: integer("stake").notNull().default(10),
  isCrowd: integer("is_crowd").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

// One row per result swap: which round, which digit the result was
// swapped to. Admin-side record only — there is deliberately no reason
// field, and this log is never sent to the Player view.
export const overrideLog = sqliteTable("override_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  roundId: integer("round_id").notNull(),
  digit: integer("digit").notNull(),
  createdAt: integer("created_at").notNull(),
});

// In-app notifications for the player (test mode: no SMS is ever sent).
// Created server-side when a wallet/round/account event happens, and by
// admin broadcasts (kind "broadcast") — the same rows the player reads
// in their Notifications tab.
export const notifications = sqliteTable("notifications", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  kind: text("kind", {
    enum: [
      "win",
      "result",
      "topup",
      "withdraw_processing",
      "withdraw_paid",
      "withdraw_failed",
      "account",
      "broadcast",
    ],
  }).notNull(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  // 0 = unread, 1 = read.
  read: integer("read").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

// One row per admin broadcast: the message, how many users it was sent
// to, and when. The per-user copies live in `notifications`.
export const broadcasts = sqliteTable("broadcasts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  message: text("message").notNull(),
  recipientCount: integer("recipient_count").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

// Winning Amount claims. A claim IS a withdrawal row in this unified
// app: claims in the rolling last 12 hours are counted from these rows
// and checked against the user's effective claim limit (their admin-set
// custom limit, or the default of 5). Both the player's claim gate and
// the admin's per-user claim counters read this one table.
export const withdrawals = sqliteTable("withdrawals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  amount: integer("amount").notNull(),
  upiId: text("upi_id").notNull(),
  status: text("status", { enum: ["processing", "paid", "failed"] })
    .notNull()
    .default("processing"),
  ref: text("ref").notNull(),
  createdAt: integer("created_at").notNull(),
  paidAt: integer("paid_at"),
});

// Audit trail of admin claim-limit changes: which user, the effective
// limit before the change, the new limit, and when it was changed.
export const claimLimitChanges = sqliteTable("claim_limit_changes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  previousLimit: integer("previous_limit").notNull(),
  newLimit: integer("new_limit").notNull(),
  createdAt: integer("created_at").notNull(),
});

// Admin sessions for the Admin view. The admin password itself is never
// stored here — only the random session token issued after a successful
// server-side password check.
export const adminSessions = sqliteTable("admin_sessions", {
  token: text("token").primaryKey(),
  createdAt: integer("created_at").notNull(),
});

// One-time admin entry grants. When the admin mobile number's OTP is
// verified on the player login page, the server issues one of these
// instead of a session, and the client shows a choice for that number
// only. The grant is short-lived and single-use across both branches:
// presenting it to open the player side consumes it and issues a player
// session; presenting it together with the correct admin password
// (checked server-side only) consumes it and issues an admin session.
// Neither the admin number nor the admin password ever leaves the server.
export const adminGrants = sqliteTable("admin_grants", {
  token: text("token").primaryKey(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
});
