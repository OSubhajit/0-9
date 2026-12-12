// Number Game 0–9 — unified PostgreSQL schema. TEST MODE ONLY.
import {
  bigint,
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
  claimLimitUpdatedAt: bigint("claim_limit_updated_at", { mode: "number" }),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  lastLoginAt: bigint("last_login_at", { mode: "number" }),
});
export const otpCodes = pgTable("otp_codes", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull(),
  code: text("code").notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  consumed: integer("consumed").notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});
export const sessions = pgTable("sessions", {
  token: text("token").primaryKey(),
  userId: integer("user_id").notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  lastSeenAt: bigint("last_seen_at", { mode: "number" }).notNull().default(0),
});
export const walletTxns = pgTable("wallet_txns", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  kind: text("kind", { enum: ["topup", "bet", "win", "withdraw", "admin_adjust", "qr_send", "qr_receive"] }).notNull(),
  amount: integer("amount").notNull(),
  balanceAfter: integer("balance_after").notNull(),
  depositAfter: integer("deposit_after").notNull().default(0),
  winningAfter: integer("winning_after").notNull().default(0),
  ref: text("ref").notNull().default(""),
  note: text("note").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});
// Game ids for the three Ending World games. One round exists per
// (game, draw slot); bets and swap-log rows carry the game too so admin
// aggregates can filter by game without joining rounds.
export const games = ["sangam", "chetak", "super"] as const;
export type GameId = (typeof games)[number];
export const GAME_META: Record<GameId, { name: string; sub: string }> = {
  sangam: { name: "7 SANGAM", sub: "GOLDEN STAR" },
  chetak: { name: "7 CHETAK", sub: "ROYAL RIDER" },
  super: { name: "7 SUPER", sub: "MEGA JACKPOT" },
};
export const rounds = pgTable("rounds", {
  id: serial("id").primaryKey(),
  game: text("game").notNull().default("sangam"),
  startsAt: bigint("starts_at", { mode: "number" }).notNull(),
  endsAt: bigint("ends_at", { mode: "number" }).notNull(),
  resultEndsAt: bigint("result_ends_at", { mode: "number" }).notNull(),
  status: text("status", { enum: ["open", "settled", "void"] }).notNull().default("open"),
  autoDigit: integer("auto_digit"),
  finalDigit: integer("final_digit"),
  overrideDigit: integer("override_digit"),
  totalEntries: integer("total_entries").notNull().default(0),
  totalPool: integer("total_pool").notNull().default(0),
  payoutTotal: integer("payout_total").notNull().default(0),
  settledAt: bigint("settled_at", { mode: "number" }),
}, (table) => [uniqueIndex("rounds_game_starts_at_unique").on(table.game, table.startsAt)]);
export const bets = pgTable("bets", {
  id: serial("id").primaryKey(),
  roundId: integer("round_id").notNull(),
  game: text("game").notNull().default("sangam"),
  userId: integer("user_id"),
  digit: integer("digit").notNull(),
  stake: integer("stake").notNull().default(10),
  isCrowd: integer("is_crowd").notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [index("bets_round_id_idx").on(table.roundId)]);
export const overrideLog = pgTable("override_log", {
  id: serial("id").primaryKey(),
  roundId: integer("round_id").notNull(),
  game: text("game").notNull().default("sangam"),
  digit: integer("digit").notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});
export const notifications = pgTable("notifications", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  kind: text("kind", { enum: ["win", "result", "topup", "withdraw_processing", "withdraw_paid", "withdraw_failed", "account", "broadcast"] }).notNull(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  read: integer("read").notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});
export const broadcastAudiences = ["all", "logged_in", "winning"] as const;
export type BroadcastAudience = (typeof broadcastAudiences)[number];
export const broadcasts = pgTable("broadcasts", {
  id: serial("id").primaryKey(),
  title: text("title").notNull().default("Message from the game team"),
  message: text("message").notNull(),
  audience: text("audience", { enum: broadcastAudiences })
    .notNull()
    .default("all"),
  recipientCount: integer("recipient_count").notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});
export const withdrawals = pgTable("withdrawals", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  amount: integer("amount").notNull(),
  upiId: text("upi_id").notNull(),
  status: text("status", { enum: ["processing", "paid", "failed"] }).notNull().default("processing"),
  ref: text("ref").notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  paidAt: bigint("paid_at", { mode: "number" }),
});
// Admin balance adjustments (test mode): every add/set of a player's
// Deposit Amount or Winning Amount by an admin is one row here, plus
// one walletTxns row (kind "admin_adjust") per affected user.
// amountType + previousAmount/newAmount identify the edited wallet.
// previousDeposit/newDeposit remain for backward compatibility with
// older audit readers; for a Winning edit they record the unchanged
// Deposit Amount, never a fabricated Deposit change.
export const amountTypes = ["deposit", "winning"] as const;
export type AmountType = (typeof amountTypes)[number];
export const balanceAdjustments = pgTable("balance_adjustments", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  amountType: text("amount_type", { enum: amountTypes })
    .notNull()
    .default("deposit"),
  mode: text("mode", { enum: ["add", "set"] }).notNull(),
  amount: integer("amount").notNull(),
  previousAmount: integer("previous_amount").notNull().default(0),
  newAmount: integer("new_amount").notNull().default(0),
  previousDeposit: integer("previous_deposit").notNull(),
  newDeposit: integer("new_deposit").notNull(),
  note: text("note").notNull().default(""),
  ref: text("ref").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});
// Simulated QR test transfers: one row per send. senderUserId is null
// when the admin sends (the admin has no wallet to debit — the credit
// is an admin adjustment, logged in balanceAdjustments too).
export const qrTransfers = pgTable("qr_transfers", {
  id: serial("id").primaryKey(),
  senderUserId: integer("sender_user_id"),
  recipientUserId: integer("recipient_user_id").notNull(),
  amount: integer("amount").notNull(),
  payString: text("pay_string").notNull().default(""),
  ref: text("ref").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});
export const claimLimitChanges = pgTable("claim_limit_changes", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  previousLimit: integer("previous_limit").notNull(),
  newLimit: integer("new_limit").notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});
export const adminSessions = pgTable("admin_sessions", {
  token: text("token").primaryKey(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});
export const adminGrants = pgTable("admin_grants", {
  token: text("token").primaryKey(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
});
