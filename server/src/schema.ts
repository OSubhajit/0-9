// Number Game 0–9 — unified PostgreSQL schema. TEST MODE ONLY.
import {
  bigint,
  check,
  integer,
  index,
  pgTable,
  primaryKey,
  serial,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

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
}, (table) => [
  check("users_deposit_nonnegative", sql`${table.depositBalance} >= 0`),
  check("users_winning_nonnegative", sql`${table.winningBalance} >= 0`),
  check("users_balance_matches_split", sql`${table.balance} = ${table.depositBalance} + ${table.winningBalance}`),
  check("users_claim_limit_valid", sql`${table.claimLimit} IS NULL OR (${table.claimLimit} >= 1 AND ${table.claimLimit} <= 100)`),
]);
export const otpCodes = pgTable("otp_codes", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull(),
  purpose: text("purpose", { enum: ["login", "reset"] }).notNull().default("login"),
  codeHash: text("code_hash").notNull().default(""),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  consumed: integer("consumed").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  consumedAt: bigint("consumed_at", { mode: "number" }),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [
  index("otp_codes_phone_purpose_created_idx").on(table.phone, table.purpose, table.createdAt),
  check("otp_codes_attempts_nonnegative", sql`${table.attempts} >= 0`),
]);
export const sessions = pgTable("sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull().default(0),
  revokedAt: bigint("revoked_at", { mode: "number" }),
  lastSeenAt: bigint("last_seen_at", { mode: "number" }).notNull().default(0),
}, (table) => [
  index("sessions_user_expires_idx").on(table.userId, table.expiresAt),
  index("sessions_last_seen_idx").on(table.lastSeenAt),
]);
// Immutable wallet ledger. Historical rows are never updated by wallet
// operations; corrections are new compensating entries. Before/after
// split balances make every entry independently auditable.
export const walletTxns = pgTable("wallet_txns", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  kind: text("kind", { enum: ["topup", "bet", "win", "withdraw", "admin_adjust", "qr_send", "qr_receive", "claim_refund"] }).notNull(),
  amount: integer("amount").notNull(),
  balanceBefore: integer("balance_before"),
  balanceAfter: integer("balance_after").notNull(),
  depositBefore: integer("deposit_before"),
  depositAfter: integer("deposit_after").notNull().default(0),
  winningBefore: integer("winning_before"),
  winningAfter: integer("winning_after").notNull().default(0),
  direction: text("direction", { enum: ["credit", "debit", "adjustment"] }).notNull().default("adjustment"),
  status: text("status", { enum: ["completed"] }).notNull().default("completed"),
  idempotencyKey: text("idempotency_key").notNull().default(""),
  actorType: text("actor_type").notNull().default("system"),
  actorId: text("actor_id").notNull().default(""),
  reason: text("reason").notNull().default(""),
  ref: text("ref").notNull().default(""),
  note: text("note").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [
  index("wallet_txns_user_created_idx").on(table.userId, table.createdAt),
  index("wallet_txns_ref_idx").on(table.ref),
  uniqueIndex("wallet_txns_idempotency_key_unique")
    .on(table.idempotencyKey)
    .where(sql`${table.idempotencyKey} <> ''`),
  check("wallet_txns_balances_nonnegative", sql`${table.balanceBefore} >= 0 AND ${table.balanceAfter} >= 0 AND ${table.depositBefore} >= 0 AND ${table.depositAfter} >= 0 AND ${table.winningBefore} >= 0 AND ${table.winningAfter} >= 0`),
  check("wallet_txns_amount_matches_balances", sql`${table.amount} = ${table.balanceAfter} - ${table.balanceBefore}`),
  check("wallet_txns_split_after_matches", sql`${table.balanceAfter} = ${table.depositAfter} + ${table.winningAfter}`),
]);

// One row per accepted wallet-changing request. Inserted and completed
// in the same transaction as the wallet mutation; the composite primary
// key is the database-level duplicate barrier.
export const idempotencyKeys = pgTable("idempotency_keys", {
  scope: text("scope").notNull(),
  actorKey: text("actor_key").notNull(),
  key: text("key").notNull(),
  requestHash: text("request_hash").notNull(),
  resultJson: text("result_json").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.scope, table.actorKey, table.key] }),
  index("idempotency_keys_created_idx").on(table.createdAt),
]);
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
}, (table) => [
  uniqueIndex("rounds_game_starts_at_unique").on(table.game, table.startsAt),
  index("rounds_status_starts_at_idx").on(table.status, table.startsAt),
  index("rounds_status_id_idx").on(table.status, table.id),
  check("rounds_digits_valid", sql`(${table.autoDigit} IS NULL OR ${table.autoDigit} BETWEEN 0 AND 9) AND (${table.finalDigit} IS NULL OR ${table.finalDigit} BETWEEN 0 AND 9) AND (${table.overrideDigit} IS NULL OR ${table.overrideDigit} BETWEEN 0 AND 9)`),
  check("rounds_totals_nonnegative", sql`${table.totalEntries} >= 0 AND ${table.totalPool} >= 0 AND ${table.payoutTotal} >= 0`),
]);
export const bets = pgTable("bets", {
  id: serial("id").primaryKey(),
  roundId: integer("round_id").notNull().references(() => rounds.id),
  game: text("game").notNull().default("sangam"),
  userId: integer("user_id").references(() => users.id),
  digit: integer("digit").notNull(),
  stake: integer("stake").notNull().default(10),
  isCrowd: integer("is_crowd").notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [
  index("bets_round_id_idx").on(table.roundId),
  index("bets_round_digit_created_idx").on(table.roundId, table.digit, table.createdAt),
  index("bets_user_created_idx").on(table.userId, table.createdAt),
  check("bets_digit_valid", sql`${table.digit} BETWEEN 0 AND 9`),
  check("bets_stake_positive", sql`${table.stake} > 0`),
]);
export const overrideLog = pgTable("override_log", {
  id: serial("id").primaryKey(),
  roundId: integer("round_id").notNull().references(() => rounds.id),
  game: text("game").notNull().default("sangam"),
  digit: integer("digit").notNull(),
  actorId: text("actor_id").notNull().default(""),
  idempotencyKey: text("idempotency_key").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [
  index("override_log_round_idx").on(table.roundId),
  uniqueIndex("override_log_idempotency_key_unique")
    .on(table.idempotencyKey)
    .where(sql`${table.idempotencyKey} <> ''`),
]);
export const notifications = pgTable("notifications", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  kind: text("kind", { enum: ["win", "result", "topup", "withdraw_processing", "withdraw_paid", "withdraw_failed", "account", "broadcast"] }).notNull(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  read: integer("read").notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [index("notifications_user_created_idx").on(table.userId, table.createdAt)]);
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
  actorId: text("actor_id").notNull().default(""),
  idempotencyKey: text("idempotency_key").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [
  uniqueIndex("broadcasts_idempotency_key_unique")
    .on(table.idempotencyKey)
    .where(sql`${table.idempotencyKey} <> ''`),
]);
// Claim lifecycle: processing (pending) -> approved -> paid, or
// processing/approved -> rejected/cancelled with exactly one Winning
// refund. Failed is reserved for a claim whose linked debit cannot be
// verified; it can never be paid.
export const claimStatuses = [
  "processing",
  "approved",
  "rejected",
  "paid",
  "cancelled",
  "failed",
] as const;
export type ClaimStatus = (typeof claimStatuses)[number];
export const withdrawals = pgTable("withdrawals", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  amount: integer("amount").notNull(),
  upiId: text("upi_id").notNull(),
  status: text("status", { enum: claimStatuses }).notNull().default("processing"),
  ref: text("ref").notNull(),
  idempotencyKey: text("idempotency_key").notNull().default(""),
  walletTxnId: integer("wallet_txn_id").references(() => walletTxns.id),
  refundWalletTxnId: integer("refund_wallet_txn_id").references(() => walletTxns.id),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  paidAt: bigint("paid_at", { mode: "number" }),
  receiptId: text("receipt_id"),
  qrTokenHash: text("qr_token_hash"),
  receiptExpiresAt: bigint("receipt_expires_at", { mode: "number" }),
  receiptRevokedAt: bigint("receipt_revoked_at", { mode: "number" }),
  collectedAt: bigint("collected_at", { mode: "number" }),
  collectedBy: text("collected_by").notNull().default(""),
  treasuryTxnId: integer("treasury_txn_id"),
}, (table) => [
  index("withdrawals_user_created_idx").on(table.userId, table.createdAt),
  index("withdrawals_status_created_idx").on(table.status, table.createdAt),
  uniqueIndex("withdrawals_idempotency_key_unique")
    .on(table.idempotencyKey)
    .where(sql`${table.idempotencyKey} <> ''`),
  uniqueIndex("withdrawals_wallet_txn_unique")
    .on(table.walletTxnId)
    .where(sql`${table.walletTxnId} IS NOT NULL`),
  uniqueIndex("withdrawals_refund_wallet_txn_unique")
    .on(table.refundWalletTxnId)
    .where(sql`${table.refundWalletTxnId} IS NOT NULL`),
  check("withdrawals_amount_positive", sql`${table.amount} > 0`),
  check("withdrawals_status_valid", sql`${table.status} IN ('processing','approved','rejected','paid','cancelled','failed')`),
]);

// Immutable claim lifecycle audit. Every creation and status transition
// records actor, action, from/to status, reason and idempotency key.
export const claimEvents = pgTable("claim_events", {
  id: serial("id").primaryKey(),
  withdrawalId: integer("withdrawal_id").notNull().references(() => withdrawals.id),
  actorType: text("actor_type").notNull(),
  actorId: text("actor_id").notNull().default(""),
  action: text("action").notNull(),
  fromStatus: text("from_status").notNull().default(""),
  toStatus: text("to_status").notNull(),
  reason: text("reason").notNull().default(""),
  idempotencyKey: text("idempotency_key").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [
  index("claim_events_withdrawal_created_idx").on(table.withdrawalId, table.createdAt),
  uniqueIndex("claim_events_idempotency_key_unique")
    .on(table.idempotencyKey)
    .where(sql`${table.idempotencyKey} <> ''`),
]);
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
  userId: integer("user_id").notNull().references(() => users.id),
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
  idempotencyKey: text("idempotency_key").notNull().default(""),
  actorId: text("actor_id").notNull().default(""),
  reason: text("reason").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [
  index("balance_adjustments_user_created_idx").on(table.userId, table.createdAt),
  uniqueIndex("balance_adjustments_idempotency_user_unique")
    .on(table.idempotencyKey, table.userId)
    .where(sql`${table.idempotencyKey} <> ''`),
]);
// Simulated QR test transfers: one row per send. senderUserId is null
// when the admin sends (the admin has no wallet to debit — the credit
// is an admin adjustment, logged in balanceAdjustments too).
export const qrTransfers = pgTable("qr_transfers", {
  id: serial("id").primaryKey(),
  senderUserId: integer("sender_user_id").references(() => users.id),
  recipientUserId: integer("recipient_user_id").notNull().references(() => users.id),
  amount: integer("amount").notNull(),
  payString: text("pay_string").notNull().default(""),
  ref: text("ref").notNull().default(""),
  idempotencyKey: text("idempotency_key").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [
  index("qr_transfers_recipient_created_idx").on(table.recipientUserId, table.createdAt),
  uniqueIndex("qr_transfers_idempotency_key_unique")
    .on(table.idempotencyKey)
    .where(sql`${table.idempotencyKey} <> ''`),
]);
export const claimLimitChanges = pgTable("claim_limit_changes", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  previousLimit: integer("previous_limit").notNull(),
  newLimit: integer("new_limit").notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [index("claim_limit_changes_user_created_idx").on(table.userId, table.createdAt)]);
export const adminSessions = pgTable("admin_sessions", {
  tokenHash: text("token_hash").primaryKey(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull().default(0),
  revokedAt: bigint("revoked_at", { mode: "number" }),
}, (table) => [
  index("admin_sessions_expires_idx").on(table.expiresAt),
]);
export const adminGrants = pgTable("admin_grants", {
  tokenHash: text("token_hash").primaryKey(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  consumedAt: bigint("consumed_at", { mode: "number" }),
}, (table) => [
  index("admin_grants_expires_idx").on(table.expiresAt),
  check("admin_grants_attempts_nonnegative", sql`${table.attempts} >= 0`),
]);

// Internal admin treasury for virtual currency collected from player
// withdrawal receipts and redistributed to players. Singleton row;
// every movement is an immutable treasury_txns entry.
export const adminTreasury = pgTable("admin_treasury", {
  id: integer("id").primaryKey(),
  balance: integer("balance").notNull().default(0),
  totalCollected: integer("total_collected").notNull().default(0),
  totalRedistributed: integer("total_redistributed").notNull().default(0),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull().default(0),
});
export const treasuryTxns = pgTable("treasury_txns", {
  id: serial("id").primaryKey(),
  kind: text("kind", { enum: ["collection", "redistribution"] }).notNull(),
  amount: integer("amount").notNull(),
  balanceBefore: integer("balance_before").notNull(),
  balanceAfter: integer("balance_after").notNull(),
  withdrawalId: integer("withdrawal_id").references(() => withdrawals.id),
  receiptId: text("receipt_id").notNull().default(""),
  userId: integer("user_id").references(() => users.id),
  walletTxnId: integer("wallet_txn_id").references(() => walletTxns.id),
  actorId: text("actor_id").notNull().default(""),
  reason: text("reason").notNull().default(""),
  ref: text("ref").notNull().default(""),
  idempotencyKey: text("idempotency_key").notNull().default(""),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, (table) => [
  index("treasury_txns_created_idx").on(table.createdAt),
  uniqueIndex("treasury_txns_idempotency_key_unique")
    .on(table.idempotencyKey)
    .where(sql`${table.idempotencyKey} <> ''`),
]);
