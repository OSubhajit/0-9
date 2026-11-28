// Number Game 0–9 — UNIFIED actions. TEST MODE ONLY.
//
// ONE backend and ONE database behind both views of this app. The Player
// view and the Admin view call actions in this single file against the
// same tables, so everything the admin does (result swap, broadcast,
// claim-limit change) affects real players, and everything players do
// (signup, top-up, bet, claim) is visible to the admin.
//
// Everything money-shaped here is simulated: OTP codes are shown on
// screen (no SMS is sent), top-ups are fake test payments (no Razorpay,
// no real money), winnings credit a test wallet at 2× per winning entry,
// and claims are simulated test payouts to a UPI ID (no live payout).
//
// Game rules (locked in Phase 1):
// - 20s betting + 3s result display, server clock is authoritative.
// - Least-selected digit wins, counted by ENTRIES; digits with 0 entries
//   cannot win. Tie-break: lowest total stake on the digit, then
//   smallest digit.
// - ₹10 per entry, 2× return per winning entry, paid into the Winning
//   Amount only.
// - Two-amount wallet: Deposit Amount (top-ups, ₹50–₹50,000 per deposit)
//   can be used to play but can NEVER be claimed. Winning Amount (win
//   credits only) is the only claimable money: claims open only when it
//   is MORE than ₹150, and a player may claim at most their effective
//   claim limit (default 5, admin-adjustable per user) times in any
//   rolling 12-hour window, counted server-side from withdrawal rows.
//   Bets deduct Deposit Amount first, then Winning Amount.
// - Admin may swap the result inside the 20s betting window (no reason
//   field anywhere). The Player view NEVER receives swap/override data:
//   players see the swapped round as a plain result. No swap entered →
//   auto logic applies.

import {
defineAction,
z,
type ActionsModule,
type SpaceDb,
} from "./compat";
import { and, asc, desc, eq, gt, gte, lte, sql } from "drizzle-orm";

import * as schema from "./schema";

const BET_RUPEES = 10;
const BET_MS = 20_000;
const RESULT_MS = 3_000;
const CYCLE_MS = BET_MS + RESULT_MS;
const OTP_TTL_MS = 5 * 60_000;
const WITHDRAW_PAID_AFTER_MS = 8_000;
// Two-amount wallet rules.
const MIN_DEPOSIT = 50;
const MAX_DEPOSIT = 50_000;
// Claims open only when the Winning Amount is MORE than this.
const CLAIM_MIN_WINNING = 150;
// Default Winning Amount claim limit per rolling 12 hours; the admin
// can override it per user from the Admin view Users section.
const DEFAULT_CLAIM_LIMIT = 5;
const CLAIM_WINDOW_MS = 12 * 60 * 60_000;
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60_000;
// A player counts as online (watching) in the admin console while one
// of their sessions was seen inside this window.
const ONLINE_WINDOW_MS = 5 * 60_000;
// Hidden admin entry — server-side ONLY. Neither value is ever sent to
// the client, stored in a client file, or rendered in any page.
//
// The admin mobile number: when THIS number's OTP is verified on the
// player login page, the server does NOT open a session directly — it
// issues a short-lived, single-use grant instead, and the client shows
// a choice screen that only this number ever sees: "Open Player Side"
// or "Open Admin Panel". The grant is single-use across both branches:
// choosing the player side consumes it and exchanges it for a normal
// player session (openPlayerSide, no password); choosing the admin
// panel consumes it only when the admin password — sent back with the
// grant and checked here, on the server — is correct, and only then is
// an admin session token issued (adminPasswordLogin). Any other number
// logging in gets a normal player session immediately and never sees
// any of this. (A Google two-factor step can be added to this same
// OTP + password flow later.)
const ADMIN_PHONE = process.env.ADMIN_PHONE ?? "";
// Admin password for the test build, checked on the server only. A
// wrong password is rejected with a generic message and opens nothing.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "";
const ADMIN_GRANT_TTL_MS = 5 * 60_000;
// Anchor for the round cycle. Rounds are aligned to this epoch so the
// Player view and the Admin view always see the same round.
const EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

type Db = SpaceDb<typeof schema>;

function cycleStartFor(now: number): number {
  return EPOCH_MS + Math.floor((now - EPOCH_MS) / CYCLE_MS) * CYCLE_MS;
}

// Test-mode placeholder password hash. This is a demo build with no real
// accounts or money; a production build must use a real password KDF
// (bcrypt/argon2) — never ship this hash for real credentials.
function hashPassword(pw: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  const s = `ng-test::${pw}`;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `t_${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}`;
}

function randomCode(): string {
  // Cryptographically random 6-digit OTP code (test mode: returned in the
  // response and shown on screen; never sent by SMS in this build).
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String(100000 + (bytes[0] % 900000));
}

function randomRef(prefix: string): string {
  return `${prefix}_test_${Date.now().toString(36).toUpperCase()}${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
}

function randomToken(prefix: string): string {
  // Session / grant tokens are bearer credentials: use a UUID, not
  // Math.random(), which is predictable by construction.
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

type NotificationKind = typeof schema.notifications.$inferInsert.kind;

// One in-app notification row (test mode: in-app only, no SMS is sent).
function notifyStmt(
  db: Db,
  userId: number,
  kind: NotificationKind,
  title: string,
  body: string,
  now: number,
) {
  return db.insert(schema.notifications).values({
    userId,
    kind,
    title,
    body,
    createdAt: now,
  });
}

// Simulated crowd so a solo tester plays a real contest. Crowd entries are
// stored with userId = null and isCrowd = 1, never mixed into user records.
function crowdPlan(roundStart: number): { digit: number; at: number }[] {
  const total = 24 + Math.floor(Math.random() * 30); // 24–53 crowd entries
  const weights = Array.from({ length: 10 }, () => 0.4 + Math.random());
  const wSum = weights.reduce((a, b) => a + b, 0);
  const plan: { digit: number; at: number }[] = [];
  for (let i = 0; i < total; i++) {
    let r = Math.random() * wSum;
    let digit = 9;
    for (let d = 0; d < 10; d++) {
      r -= weights[d] ?? 0;
      if (r <= 0) {
        digit = d;
        break;
      }
    }
    plan.push({
      digit,
      at: roundStart + 500 + Math.floor(Math.random() * (BET_MS - 1500)),
    });
  }
  return plan;
}

async function getOrCreateRound(
  db: Db,
  cycleStart: number,
): Promise<typeof schema.rounds.$inferSelect> {
  const existing = await db
    .select()
    .from(schema.rounds)
    .where(eq(schema.rounds.startsAt, cycleStart))
    .limit(1);
  if (existing[0]) return existing[0];

  const inserted = await db
    .insert(schema.rounds)
    .values({
      startsAt: cycleStart,
      endsAt: cycleStart + BET_MS,
      resultEndsAt: cycleStart + CYCLE_MS,
      status: "open",
    })
    .onConflictDoNothing({ target: schema.rounds.startsAt })
    .returning();
  const round = inserted[0];
  if (!round) {
    const raced = await db.select().from(schema.rounds)
      .where(eq(schema.rounds.startsAt, cycleStart)).limit(1);
    if (raced[0]) return raced[0];
    throw new Error("Could not create round");
  }

  const plan = crowdPlan(cycleStart);
  if (plan.length > 0) {
    const stmts: any[] = plan.map((p) =>
      db.insert(schema.bets).values({
        roundId: round.id,
        userId: null,
        digit: p.digit,
        stake: BET_RUPEES,
        isCrowd: 1,
        createdAt: p.at,
      }),
    );
    const [first, ...rest] = stmts;
    if (first) await db.batch([first, ...rest]);
  }
  return round;
}

// Settle a round whose betting window has closed: compute the auto-result,
// apply an armed admin swap if one exists, and credit each winning user
// entry 2× into that user's Winning Amount (one win txn per user per
// round), with win / plain-result notifications.
async function settleRound(
  db: Db,
  round: typeof schema.rounds.$inferSelect,
  now: number,
): Promise<void> {
  const roundBets = await db
    .select()
    .from(schema.bets)
    .where(eq(schema.bets.roundId, round.id));

  const counts = new Array<number>(10).fill(0);
  const stakes = new Array<number>(10).fill(0);
  for (const b of roundBets) {
    counts[b.digit] = (counts[b.digit] ?? 0) + 1;
    stakes[b.digit] = (stakes[b.digit] ?? 0) + b.stake;
  }
  const totalPool = roundBets.reduce((a, b) => a + b.stake, 0);

  // Least entries wins; only digits with ≥1 entry; tie-break lowest stake,
  // then smallest digit. Iterating digits ascending with strict "<" keeps
  // the smallest digit on a full tie.
  let autoDigit: number | null = null;
  for (let d = 0; d < 10; d++) {
    if ((counts[d] ?? 0) < 1) continue;
    if (autoDigit === null) {
      autoDigit = d;
      continue;
    }
    const c = counts[d] ?? 0;
    const ca = counts[autoDigit] ?? 0;
    if (c < ca || (c === ca && (stakes[d] ?? 0) < (stakes[autoDigit] ?? 0))) {
      autoDigit = d;
    }
  }

  if (autoDigit === null) {
    await db
      .update(schema.rounds)
      .set({
        status: "void",
        totalEntries: 0,
        totalPool: 0,
        payoutTotal: 0,
        settledAt: now,
      })
      .where(eq(schema.rounds.id, round.id));
    return;
  }

  const finalDigit = round.overrideDigit ?? autoDigit;

  // Aggregate winnings per user: 2× stake per winning entry.
  const winByUser = new Map<number, number>();
  // Total staked per user, for the round-result notification.
  const stakeByUser = new Map<number, number>();
  for (const b of roundBets) {
    if (b.isCrowd === 1 || b.userId === null) continue;
    stakeByUser.set(b.userId, (stakeByUser.get(b.userId) ?? 0) + b.stake);
    if (b.digit !== finalDigit) continue;
    winByUser.set(b.userId, (winByUser.get(b.userId) ?? 0) + b.stake * 2);
  }

  const stmts: any[] = [];
  let payoutTotal = 0;
  for (const [userId, credit] of winByUser) {
    const urows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    const user = urows[0];
    if (!user) continue;
    // Winnings go to the Winning Amount only — never to Deposit Amount.
    const newWinning = user.winningBalance + credit;
    const newTotal = user.depositBalance + newWinning;
    payoutTotal += credit;
    stmts.push(
      db
        .update(schema.users)
        .set({ winningBalance: newWinning, balance: newTotal })
        .where(eq(schema.users.id, userId)),
    );
    stmts.push(
      db.insert(schema.walletTxns).values({
        userId,
        kind: "win",
        amount: credit,
        balanceAfter: newTotal,
        depositAfter: user.depositBalance,
        winningAfter: newWinning,
        ref: `round_${round.id}`,
        note: `Won round #${round.id} — digit ${finalDigit} paid 2× into Winning Amount`,
        createdAt: now,
      }),
    );
    stmts.push(
      notifyStmt(
        db,
        userId,
        "win",
        `Congratulations! You won ₹${credit} in round #${round.id}`,
        `Digit ${finalDigit} won and paid 2× per entry. ₹${credit} has been added to your Winning Amount — it is now ₹${newWinning}. Only winnings can be claimed, and claims open when your Winning Amount is more than ₹${CLAIM_MIN_WINNING}.`,
        now,
      ),
    );
  }
  // Everyone else who played gets the plain round result.
  for (const [userId, stake] of stakeByUser) {
    if (winByUser.has(userId)) continue;
    stmts.push(
      notifyStmt(
        db,
        userId,
        "result",
        `Round #${round.id} result: digit ${finalDigit}`,
        `Your entries staked ₹${stake} in round #${round.id} — no win this time. The winning digit was ${finalDigit}.`,
        now,
      ),
    );
  }
  stmts.push(
    db
      .update(schema.rounds)
      .set({
        status: "settled",
        autoDigit,
        finalDigit,
        totalEntries: roundBets.length,
        totalPool,
        payoutTotal,
        settledAt: now,
      })
      .where(eq(schema.rounds.id, round.id)),
  );
  const [first, ...rest] = stmts;
  if (first) await db.batch([first, ...rest]);
}

// Bring the world up to date for `now`: make sure the current round exists
// and settle every earlier round whose betting window has closed.
async function syncRounds(
  db: Db,
  now: number,
): Promise<typeof schema.rounds.$inferSelect> {
  const currentStart = cycleStartFor(now);
  const due = await db
    .select()
    .from(schema.rounds)
    .where(
      and(eq(schema.rounds.status, "open"), lte(schema.rounds.endsAt, now)),
    )
    .orderBy(asc(schema.rounds.startsAt));
  for (const r of due) {
    await settleRound(db, r, now);
  }
  // Also settle the current cycle's round if its betting window just closed
  // (it is in `due` when it already existed; create-then-check covers the
  // first visitor arriving during the result window).
  const current = await getOrCreateRound(db, currentStart);
  if (current.status === "open" && current.endsAt <= now) {
    await settleRound(db, current, now);
    const fresh = await db
      .select()
      .from(schema.rounds)
      .where(eq(schema.rounds.id, current.id))
      .limit(1);
    return fresh[0] ?? current;
  }
  return current;
}

async function userForToken(
  db: Db,
  token: string,
): Promise<typeof schema.users.$inferSelect | null> {
  if (!token) return null;
  const srows = await db
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.token, token))
    .limit(1);
  const session = srows[0];
  if (!session) return null;
  // Player sessions expire 30 days after creation. Previously they never
  // expired, so a leaked token was valid forever. Admin sessions have
  // their own 12h expiry in requireAdmin.
  if (Date.now() - session.createdAt > 30 * 24 * 60 * 60_000) return null;
  const urows = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, session.userId))
    .limit(1);
  return urows[0] ?? null;
}

// Mark a player session as seen just now, so the admin console's live
// presence (online / watching) reflects real player activity.
async function touchPresence(db: Db, token: string, now: number) {
  if (!token) return;
  await db
    .update(schema.sessions)
    .set({ lastSeenAt: now })
    .where(eq(schema.sessions.token, token));
}

// Flip simulated withdrawals that have been "processing" long enough to
// paid, across all users, notifying each player. Used by both views so a
// claim flips the same way no matter which side polls first.
async function settleWithdrawals(db: Db, now: number) {
  const pending = await db
    .select()
    .from(schema.withdrawals)
    .where(eq(schema.withdrawals.status, "processing"));
  const stmts: any[] = [];
  for (const w of pending) {
    if (now - w.createdAt >= WITHDRAW_PAID_AFTER_MS) {
      stmts.push(
        db
          .update(schema.withdrawals)
          .set({ status: "paid", paidAt: w.createdAt + WITHDRAW_PAID_AFTER_MS })
          .where(eq(schema.withdrawals.id, w.id)),
      );
      stmts.push(
        notifyStmt(
          db,
          w.userId,
          "withdraw_paid",
          `Withdrawal paid: ₹${w.amount}`,
          `Your claim of ₹${w.amount} from your Winning Amount to ${w.upiId} is Paid. (Simulated test payout — no real money moved.)`,
          now,
        ),
      );
    }
  }
  const [first, ...rest] = stmts;
  if (first) await db.batch([first, ...rest]);
}

// The claim limit that actually applies to a user: their admin-set
// custom limit when one exists, otherwise the default.
function effectiveClaimLimit(user: { claimLimit: number | null }): number {
  return user.claimLimit ?? DEFAULT_CLAIM_LIMIT;
}

// Claim window state for a user: how many claims (withdrawal rows) fall in
// the rolling last 12 hours, the effective limit (admin-set or default),
// and when the next claim frees up if the limit is hit. Counted
// server-side from the withdrawals table — the same rows the admin
// console counts, so both sides always agree.
async function claimInfo(
  db: Db,
  user: typeof schema.users.$inferSelect,
  now: number,
) {
  const limit = effectiveClaimLimit(user);
  const windowStart = now - CLAIM_WINDOW_MS;
  const recent = await db
    .select()
    .from(schema.withdrawals)
    .where(
      and(
        eq(schema.withdrawals.userId, user.id),
        gt(schema.withdrawals.createdAt, windowStart),
      ),
    )
    .orderBy(asc(schema.withdrawals.createdAt));
  const claimsUsed = recent.length;
  const oldest = recent[0];
  return {
    claimsUsed,
    claimsLimit: limit,
    claimsRemaining: Math.max(0, limit - claimsUsed),
    windowHours: 12,
    nextClaimAt:
      claimsUsed >= limit && oldest
        ? oldest.createdAt + CLAIM_WINDOW_MS
        : null,
    minWinningToClaim: CLAIM_MIN_WINNING,
  };
}

function fmtDateTime(ms: number): string {
  return new Date(ms).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

async function requireAdmin(db: Db, token: string): Promise<void> {
  if (!token) {
    throw new Error("Admin session required. Sign in again to open the admin console.");
  }
  const rows = await db
    .select()
    .from(schema.adminSessions)
    .where(eq(schema.adminSessions.token, token))
    .limit(1);
  const session = rows[0];
  if (!session || Date.now() - session.createdAt > ADMIN_SESSION_TTL_MS) {
    throw new Error("Admin session expired. Sign in again to open the admin console.");
  }
}

const userShape = z.object({
  id: z.number(),
  phone: z.string(),
  name: z.string(),
  upiId: z.string(),
  // Total spendable balance = depositBalance + winningBalance.
  balance: z.number(),
  depositBalance: z.number(),
  winningBalance: z.number(),
  hasPassword: z.boolean(),
  createdAt: z.number(),
});

function toUserShape(u: typeof schema.users.$inferSelect) {
  return {
    id: u.id,
    phone: u.phone,
    name: u.name,
    upiId: u.upiId,
    balance: u.depositBalance + u.winningBalance,
    depositBalance: u.depositBalance,
    winningBalance: u.winningBalance,
    hasPassword: u.passwordHash.length > 0,
    createdAt: u.createdAt,
  };
}

// Get-or-create the player account for `phone`, apply any first-time
// profile fields supplied at login, stamp the login, and issue a fresh
// player session. Shared by verifyOtp (ordinary numbers) and
// openPlayerSide (the admin number's "Open Player Side" choice), so
// both paths behave identically once a player session is issued.
async function issuePlayerSession(
  db: Db,
  phone: string,
  profile: { name: string; upiId: string; password: string },
  now: number,
): Promise<{ token: string; user: ReturnType<typeof toUserShape> }> {
  // Keep only a well-formed UPI ID; anything else is treated as "not
  // provided" so an optional-field typo can never block a login.
  const cleanUpiId = /^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(profile.upiId)
    ? profile.upiId
    : "";

  const cleanPassword = profile.password.trim();
  if (cleanPassword && cleanPassword.length < 4) {
    throw new Error("Password must be at least 4 characters.");
  }

  const existing = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.phone, phone))
    .limit(1);
  let user = existing[0];
  if (!user) {
    const inserted = await db
      .insert(schema.users)
      .values({
        phone,
        name: profile.name,
        upiId: cleanUpiId,
        passwordHash: cleanPassword ? hashPassword(cleanPassword) : "",
        balance: 0,
        createdAt: now,
        lastLoginAt: now,
      })
      .returning();
    user = inserted[0];
    if (!user) throw new Error("Could not create your account");
    await db.insert(schema.notifications).values({
      userId: user.id,
      kind: "account",
      title: "Welcome to Number Game 0–9",
      body: "Your test account was created. Deposit test money from the Wallet section (₹50–₹50,000 per deposit) and play your first round. Deposits go to your Deposit Amount — playable, but never claimable. Winnings land in your Winning Amount, the only money you can claim.",
      createdAt: now,
    });
  } else {
    const patch: {
      name?: string;
      upiId?: string;
      passwordHash?: string;
      lastLoginAt: number;
    } = { lastLoginAt: now };
    if (profile.name && !user.name) patch.name = profile.name;
    if (cleanUpiId && cleanUpiId !== user.upiId) patch.upiId = cleanUpiId;
    if (cleanPassword && !user.passwordHash) {
      patch.passwordHash = hashPassword(cleanPassword);
    }
    await db
      .update(schema.users)
      .set(patch)
      .where(eq(schema.users.id, user.id));
    user = { ...user, ...patch };
  }

  const token = randomToken("sess");
  await db.insert(schema.sessions).values({
    token,
    userId: user.id,
    createdAt: now,
    lastSeenAt: now,
  });
  return { token, user: toUserShape(user) };
}

const roundSummaryShape = z.object({
  id: z.number(),
  finalDigit: z.number().nullable(),
  counts: z.array(z.number()),
  totalEntries: z.number(),
  totalPool: z.number(),
  payoutTotal: z.number(),
  myStake: z.number(),
  myReturn: z.number(),
  myNet: z.number(),
  settledAt: z.number().nullable(),
  startsAt: z.number(),
});

// Player-facing round summary. Deliberately carries NO swap/override
// fields: players always see plain results.
async function roundSummary(
  db: Db,
  round: typeof schema.rounds.$inferSelect,
  userId: number | null,
) {
  const roundBets = await db
    .select()
    .from(schema.bets)
    .where(eq(schema.bets.roundId, round.id));
  const counts = new Array<number>(10).fill(0);
  for (const b of roundBets) counts[b.digit] = (counts[b.digit] ?? 0) + 1;
  let myStake = 0;
  let myReturn = 0;
  if (userId !== null) {
    for (const b of roundBets) {
      if (b.userId !== userId) continue;
      myStake += b.stake;
      if (round.finalDigit !== null && b.digit === round.finalDigit) {
        myReturn += b.stake * 2;
      }
    }
  }
  return {
    id: round.id,
    finalDigit: round.finalDigit,
    counts,
    totalEntries: round.totalEntries,
    totalPool: round.totalPool,
    payoutTotal: round.payoutTotal,
    myStake,
    myReturn,
    myNet: myReturn - myStake,
    settledAt: round.settledAt ?? null,
    startsAt: round.startsAt,
  };
}

const roundHistoryShape = z.object({
  id: z.number(),
  autoDigit: z.number().nullable(),
  finalDigit: z.number().nullable(),
  overridden: z.boolean(),
  counts: z.array(z.number()),
  totalEntries: z.number(),
  totalPool: z.number(),
  payoutTotal: z.number(),
  settledAt: z.number().nullable(),
});

// Admin-facing round history row: includes the auto-result and whether
// the settled result came from an armed swap.
async function roundHistoryRow(
  db: Db,
  round: typeof schema.rounds.$inferSelect,
) {
  const roundBets = await db
    .select()
    .from(schema.bets)
    .where(eq(schema.bets.roundId, round.id));
  const counts = new Array<number>(10).fill(0);
  for (const b of roundBets) counts[b.digit] = (counts[b.digit] ?? 0) + 1;
  return {
    id: round.id,
    autoDigit: round.autoDigit,
    finalDigit: round.finalDigit,
    overridden:
      round.overrideDigit !== null &&
      round.finalDigit !== null &&
      round.overrideDigit !== round.autoDigit,
    counts,
    totalEntries: round.totalEntries,
    totalPool: round.totalPool,
    payoutTotal: round.payoutTotal,
    settledAt: round.settledAt,
  };
}

const okResponse = z.object({ ok: z.literal(true) });

export const Actions = {
  // ------------------------------------------------------------------
  // Player view actions
  // ------------------------------------------------------------------

  requestOtp: defineAction({
    description:
      "Sends a simulated test OTP for a mobile number. Test mode: no SMS is sent; the code is returned so the UI can show it.",
    request: z.object({
      phone: z
        .string()
        .trim()
        .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number"),
    }),
    response: z.object({
      demoCode: z.string(),
      expiresInSec: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const code = randomCode();
      await db.insert(schema.otpCodes).values({
        phone: args.phone,
        code,
        expiresAt: now + OTP_TTL_MS,
        consumed: 0,
        createdAt: now,
      });
      return { demoCode: code, expiresInSec: OTP_TTL_MS / 1000 };
    },
  }),

  verifyOtp: defineAction({
    description:
      "Verifies a test OTP and returns a player session token plus the user (creating the user on first login). For the one admin mobile number — held server-side only — a verified OTP instead returns a one-time grant and no session yet: the client shows a choice for that number only, Open Player Side (openPlayerSide consumes the grant and issues a player session, no password) or Open Admin Panel (adminPasswordLogin checks the admin password against the grant before any admin session is issued).",
    request: z.object({
      phone: z
        .string()
        .trim()
        .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number"),
      code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit OTP"),
      name: z.string().trim().max(60).default(""),
      // Optional profile capture at login: never block a login on this
      // field. A malformed value is dropped (not stored) in the handler;
      // the UPI actually used for a withdrawal is strictly validated by
      // requestWithdrawal and updateProfile.
      upiId: z.string().trim().max(60).default(""),
      // Optional password set at signup (first login). Stored only as a
      // test-mode placeholder hash. Existing accounts without a password
      // get it set the first time one is supplied here.
      password: z.string().max(64).default(""),
    }),
    response: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("player"),
        token: z.string(),
        user: userShape,
      }),
      z.object({ kind: z.literal("admin"), grant: z.string() }),
    ]),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const codes = await db
        .select()
        .from(schema.otpCodes)
        .where(
          and(
            eq(schema.otpCodes.phone, args.phone),
            eq(schema.otpCodes.consumed, 0),
          ),
        )
        .orderBy(desc(schema.otpCodes.id))
        .limit(1);
      const otp = codes[0];
      if (!otp || otp.code !== args.code) {
        throw new Error("Wrong OTP. Check the test code shown on screen and try again.");
      }
      if (otp.expiresAt < now) {
        throw new Error("That OTP has expired. Request a new one.");
      }
      await db
        .update(schema.otpCodes)
        .set({ consumed: 1 })
        .where(eq(schema.otpCodes.id, otp.id));

      // Hidden admin entry: a verified OTP for the admin number does
      // not open a session directly. It issues a short-lived,
      // single-use grant, and the client shows the choice screen for
      // this number only: "Open Player Side" (openPlayerSide consumes
      // the grant and issues a player session, no password) or "Open
      // Admin Panel" (adminPasswordLogin checks the admin password
      // against the grant — on the server — before issuing anything).
      if (args.phone === ADMIN_PHONE) {
        const grant = randomToken("grant");
        await db.insert(schema.adminGrants).values({
          token: grant,
          createdAt: now,
          expiresAt: now + ADMIN_GRANT_TTL_MS,
        });
        return { kind: "admin" as const, grant };
      }

      const { token, user } = await issuePlayerSession(
        db,
        args.phone,
        { name: args.name, upiId: args.upiId, password: args.password },
        now,
      );
      return { kind: "player" as const, token, user };
    },
  }),

  checkAccount: defineAction({
    description:
      "Reports whether an account already exists for a mobile number, so the entry flow can show the signup popup to first-time visitors and the login popup to returning ones.",
    request: z.object({
      phone: z
        .string()
        .trim()
        .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number"),
    }),
    response: z.object({ exists: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.phone, args.phone))
        .limit(1);
      return { exists: rows.length > 0 };
    },
  }),

  loginWithPassword: defineAction({
    description:
      "Logs in with mobile number and password (an alternative to OTP login) and returns a session token plus the user.",
    request: z.object({
      phone: z
        .string()
        .trim()
        .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number"),
      password: z.string().min(1, "Enter your password").max(64),
    }),
    response: z.object({
      token: z.string(),
      user: userShape,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      // The admin number never signs in as a player: its only entry is
      // OTP login, which routes to the admin password step instead of a
      // player session.
      if (args.phone === ADMIN_PHONE) {
        throw new Error("Please log in with OTP for this number.");
      }
      const rows = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.phone, args.phone))
        .limit(1);
      const user = rows[0];
      if (!user) {
        throw new Error(
          "No account found for this mobile number. If this is your first visit, please sign up first.",
        );
      }
      if (!user.passwordHash) {
        throw new Error(
          "This account has no password yet. Log in with OTP instead, or use Forgot password to set one.",
        );
      }
      if (hashPassword(args.password) !== user.passwordHash) {
        throw new Error(
          "Wrong password. Please try again, or use Forgot password to reset it.",
        );
      }
      await db
        .update(schema.users)
        .set({ lastLoginAt: now })
        .where(eq(schema.users.id, user.id));
      const token = randomToken("sess");
      await db.insert(schema.sessions).values({
        token,
        userId: user.id,
        createdAt: now,
        lastSeenAt: now,
      });
      return { token, user: { ...toUserShape(user), } };
    },
  }),

  resetPassword: defineAction({
    description:
      "Resets the account password after verifying a test OTP for the mobile number. Test mode: the OTP is shown on screen, no SMS is sent.",
    request: z.object({
      phone: z
        .string()
        .trim()
        .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number"),
      code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit OTP"),
      newPassword: z
        .string()
        .min(4, "Password must be at least 4 characters")
        .max(64),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const rows = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.phone, args.phone))
        .limit(1);
      const user = rows[0];
      if (!user) {
        throw new Error(
          "No account found for this mobile number. Check the number, or sign up if this is your first visit.",
        );
      }
      const codes = await db
        .select()
        .from(schema.otpCodes)
        .where(
          and(
            eq(schema.otpCodes.phone, args.phone),
            eq(schema.otpCodes.consumed, 0),
          ),
        )
        .orderBy(desc(schema.otpCodes.id))
        .limit(1);
      const otp = codes[0];
      if (!otp || otp.code !== args.code) {
        throw new Error(
          "Wrong OTP. Check the test code shown on screen and try again.",
        );
      }
      if (otp.expiresAt < now) {
        throw new Error("That OTP has expired. Request a new one.");
      }
      const stmts: any[] = [
        db
          .update(schema.otpCodes)
          .set({ consumed: 1 })
          .where(eq(schema.otpCodes.id, otp.id)),
        db
          .update(schema.users)
          .set({ passwordHash: hashPassword(args.newPassword) })
          .where(eq(schema.users.id, user.id)),
        notifyStmt(
          db,
          user.id,
          "account",
          "Password reset",
          "Your account password was reset. If this wasn't you, reset it again right away from the login popup.",
          now,
        ),
      ];
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      return { ok: true };
    },
  }),

  getSession: defineAction({
    description: "Returns the logged-in user with Deposit Amount and Winning Amount for a session token, or null user when logged out.",
    request: z.object({ token: z.string().default("") }),
    response: z.object({ user: userShape.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const user = await userForToken(db, args.token);
      return { user: user ? toUserShape(user) : null };
    },
  }),

  logout: defineAction({
    description: "Ends the session for the given token.",
    request: z.object({ token: z.string().min(1) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.sessions)
        .where(eq(schema.sessions.token, args.token));
      return { ok: true };
    },
  }),

  getState: defineAction({
    description:
      "Returns the live game state for the Player view: current round and countdown, per-digit entry counts, the caller's entries this round, and recent settled rounds. Plain results only — no swap/override data is ever included.",
    request: z.object({ token: z.string().default("") }),
    response: z.object({
      serverNow: z.number(),
      phase: z.enum(["betting", "result"]),
      round: z.object({
        id: z.number(),
        startsAt: z.number(),
        endsAt: z.number(),
        resultEndsAt: z.number(),
        counts: z.array(z.number()),
        stakes: z.array(z.number()),
        totalEntries: z.number(),
        totalPool: z.number(),
      }),
      myEntries: z.array(
        z.object({ digit: z.number(), entries: z.number(), stake: z.number() }),
      ),
      myBalance: z.number().nullable(),
      myDepositBalance: z.number().nullable(),
      myWinningBalance: z.number().nullable(),
      lastResult: roundSummaryShape.nullable(),
      history: z.array(roundSummaryShape),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      // Settle first, then read the user, so a win credited by this very
      // call is already in the balance we return.
      const round = await syncRounds(db, now);
      const user = await userForToken(db, args.token);
      if (user) await touchPresence(db, args.token, now);
      const phase: "betting" | "result" = now < round.endsAt ? "betting" : "result";

      // Live counts: only bets whose (simulated) arrival time has passed.
      const visible = await db
        .select()
        .from(schema.bets)
        .where(
          and(
            eq(schema.bets.roundId, round.id),
            lte(schema.bets.createdAt, now),
          ),
        );
      const counts = new Array<number>(10).fill(0);
      const stakes = new Array<number>(10).fill(0);
      for (const b of visible) {
        counts[b.digit] = (counts[b.digit] ?? 0) + 1;
        stakes[b.digit] = (stakes[b.digit] ?? 0) + b.stake;
      }

      const myMap = new Map<number, { entries: number; stake: number }>();
      if (user) {
        for (const b of visible) {
          if (b.userId !== user.id) continue;
          const cur = myMap.get(b.digit) ?? { entries: 0, stake: 0 };
          cur.entries += 1;
          cur.stake += b.stake;
          myMap.set(b.digit, cur);
        }
      }
      const myEntries = [...myMap.entries()]
        .map(([digit, v]) => ({ digit, entries: v.entries, stake: v.stake }))
        .sort((a, b) => a.digit - b.digit);

      const settled = await db
        .select()
        .from(schema.rounds)
        .where(eq(schema.rounds.status, "settled"))
        .orderBy(desc(schema.rounds.id))
        .limit(8);
      const summaries = [];
      for (const r of settled) {
        summaries.push(await roundSummary(db, r, user?.id ?? null));
      }

      return {
        serverNow: now,
        phase,
        round: {
          id: round.id,
          startsAt: round.startsAt,
          endsAt: round.endsAt,
          resultEndsAt: round.resultEndsAt,
          counts,
          stakes,
          totalEntries: visible.length,
          totalPool: visible.reduce((a, b) => a + b.stake, 0),
        },
        myEntries,
        myBalance: user ? user.depositBalance + user.winningBalance : null,
        myDepositBalance: user ? user.depositBalance : null,
        myWinningBalance: user ? user.winningBalance : null,
        lastResult: summaries[0] ?? null,
        history: summaries,
      };
    },
  }),

  getLastResults: defineAction({
    description:
      "Returns the last 100 settled results, newest first, with round number, winning digit, total entries, total pool, time, and the caller's own win/loss and payout for each round. Only the latest 100 are kept — when result 101 arrives the oldest drops off. Plain results only, no swap info.",
    request: z.object({ token: z.string().default("") }),
    response: z.object({
      results: z.array(roundSummaryShape),
      totalKept: z.number(),
      limit: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      await syncRounds(db, now);
      const user = await userForToken(db, args.token);
      const settled = await db
        .select()
        .from(schema.rounds)
        .where(eq(schema.rounds.status, "settled"))
        .orderBy(desc(schema.rounds.id))
        .limit(100);
      const results = [];
      for (const r of settled) {
        results.push(await roundSummary(db, r, user?.id ?? null));
      }
      return { results, totalKept: results.length, limit: 100 };
    },
  }),

  placeBet: defineAction({
    description:
      "Buys one ₹10 entry on a digit in the current round. The stake is deducted from the Deposit Amount first, and only from the Winning Amount if the Deposit Amount is not enough. Fails when logged out, out of funds, or betting has closed.",
    request: z.object({
      token: z.string().min(1),
      digit: z.number().int().min(0).max(9),
    }),
    response: z.object({
      balance: z.number(),
      depositBalance: z.number(),
      winningBalance: z.number(),
      roundId: z.number(),
      digit: z.number(),
      myEntriesOnDigit: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const round = await syncRounds(db, now);
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in with your mobile number to play.");
      if (now >= round.endsAt || round.status !== "open") {
        throw new Error("Betting is closed for this round. Wait for the next one.");
      }
      const total = user.depositBalance + user.winningBalance;
      if (total < BET_RUPEES) {
        throw new Error(
          "Not enough balance. Deposit test money in Wallet to keep playing — stakes come from your Deposit Amount first, then your Winning Amount.",
        );
      }
      // Deposit Amount first; Winning Amount only covers the shortfall.
      const fromDeposit = Math.min(user.depositBalance, BET_RUPEES);
      const fromWinning = BET_RUPEES - fromDeposit;
      const newDeposit = user.depositBalance - fromDeposit;
      const newWinning = user.winningBalance - fromWinning;
      const newBalance = newDeposit + newWinning;
      const stmts: any[] = [
        db
          .update(schema.users)
          .set({
            depositBalance: newDeposit,
            winningBalance: newWinning,
            balance: newBalance,
          })
          .where(eq(schema.users.id, user.id)),
        db.insert(schema.bets).values({
          roundId: round.id,
          userId: user.id,
          digit: args.digit,
          stake: BET_RUPEES,
          isCrowd: 0,
          createdAt: now,
        }),
        db.insert(schema.walletTxns).values({
          userId: user.id,
          kind: "bet",
          amount: -BET_RUPEES,
          balanceAfter: newBalance,
          depositAfter: newDeposit,
          winningAfter: newWinning,
          ref: `round_${round.id}`,
          note:
            fromWinning > 0
              ? `Entry on digit ${args.digit} — round #${round.id} (₹${fromDeposit} from Deposit Amount + ₹${fromWinning} from Winning Amount)`
              : `Entry on digit ${args.digit} — round #${round.id}`,
          createdAt: now,
        }),
      ];
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);

      const mine = await db
        .select()
        .from(schema.bets)
        .where(
          and(
            eq(schema.bets.roundId, round.id),
            eq(schema.bets.userId, user.id),
            eq(schema.bets.digit, args.digit),
          ),
        );
      ctx.invalidateQueries();
      return {
        balance: newBalance,
        depositBalance: newDeposit,
        winningBalance: newWinning,
        roundId: round.id,
        digit: args.digit,
        myEntriesOnDigit: mine.length,
      };
    },
  }),

  topUp: defineAction({
    description:
      "Simulated test-mode deposit: pretends a test payment succeeded and credits the Deposit Amount only (₹50 minimum, ₹50,000 maximum per deposit). Deposit Amount can be used to play but can never be claimed. No real money or payment provider is involved.",
    request: z.object({
      token: z.string().min(1),
      amount: z
        .number()
        .int()
        .min(MIN_DEPOSIT, "Minimum deposit is ₹50")
        .max(MAX_DEPOSIT, "Maximum deposit is ₹50,000 at one time"),
    }),
    response: z.object({
      balance: z.number(),
      depositBalance: z.number(),
      winningBalance: z.number(),
      ref: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in first to deposit.");
      const ref = randomRef("pay");
      // Deposits go to the Deposit Amount only.
      const newDeposit = user.depositBalance + args.amount;
      const newTotal = newDeposit + user.winningBalance;
      const stmts: any[] = [
        db
          .update(schema.users)
          .set({ depositBalance: newDeposit, balance: newTotal })
          .where(eq(schema.users.id, user.id)),
        db.insert(schema.walletTxns).values({
          userId: user.id,
          kind: "topup",
          amount: args.amount,
          balanceAfter: newTotal,
          depositAfter: newDeposit,
          winningAfter: user.winningBalance,
          ref,
          note: "Deposit into Deposit Amount (test mode — simulated payment, no real money). Deposit Amount can be used to play but can never be claimed.",
          createdAt: now,
        }),
        notifyStmt(
          db,
          user.id,
          "topup",
          `Deposit credited: ₹${args.amount}`,
          `₹${args.amount} was added to your Deposit Amount — it is now ₹${newDeposit}. Deposit Amount can be used to play but can never be claimed or withdrawn. (Simulated payment — no real money.)`,
          now,
        ),
      ];
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return {
        balance: newTotal,
        depositBalance: newDeposit,
        winningBalance: user.winningBalance,
        ref,
      };
    },
  }),

  requestWithdrawal: defineAction({
    description:
      "Claims money from the Winning Amount only, as a simulated test-mode payout to a UPI ID. Blocked unless the Winning Amount is more than ₹150, and blocked once the player reaches their effective claim limit (admin-set per user, default 5) in a rolling 12-hour window. The Deposit Amount can never be claimed. Debits the Winning Amount immediately; the test payout flips to Paid after a few seconds. No live payout happens.",
    request: z.object({
      token: z.string().min(1),
      amount: z
        .number()
        .int()
        .min(1, "Enter a claim amount of at least ₹1")
        .max(100000),
      upiId: z
        .string()
        .trim()
        .regex(/^[\w.\-]{2,}@[a-zA-Z]{2,}$/, "Enter a valid UPI ID like name@okhdfcbank"),
    }),
    response: z.object({
      balance: z.number(),
      depositBalance: z.number(),
      winningBalance: z.number(),
      withdrawalId: z.number(),
      ref: z.string(),
      status: z.string(),
      claimsUsed: z.number(),
      claimsLimit: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in first to claim your winnings.");
      // Gate 1: claims open only when the Winning Amount is MORE than ₹150.
      if (user.winningBalance <= CLAIM_MIN_WINNING) {
        throw new Error(
          `Claims open only when your Winning Amount is more than ₹${CLAIM_MIN_WINNING}. Your Winning Amount is ₹${user.winningBalance} — you need ₹${CLAIM_MIN_WINNING + 1 - user.winningBalance} more in winnings before you can claim. Your Deposit Amount (₹${user.depositBalance}) can never be claimed, no matter how large it is.`,
        );
      }
      // Gate 2: the player's effective claim limit (admin-set for this
      // user, or the default) in any rolling 12-hour window.
      const info = await claimInfo(db, user, now);
      if (info.claimsUsed >= info.claimsLimit) {
        throw new Error(
          `Claim limit reached: you have used ${info.claimsUsed} of ${info.claimsLimit} claims in the last 12 hours. Your next claim becomes available at ${info.nextClaimAt ? fmtDateTime(info.nextClaimAt) : "later"} (when your oldest claim in the window is 12 hours old).`,
        );
      }
      // Only the Winning Amount can ever be claimed.
      if (args.amount > user.winningBalance) {
        throw new Error(
          `You can claim only from your Winning Amount (₹${user.winningBalance}). Your Deposit Amount (₹${user.depositBalance}) can never be claimed or withdrawn.`,
        );
      }
      const ref = randomRef("pout");
      const newWinning = user.winningBalance - args.amount;
      const newBalance = user.depositBalance + newWinning;
      const inserted = await db
        .insert(schema.withdrawals)
        .values({
          userId: user.id,
          amount: args.amount,
          upiId: args.upiId,
          status: "processing",
          ref,
          createdAt: now,
          paidAt: null,
        })
        .returning({ id: schema.withdrawals.id });
      const w = inserted[0];
      if (!w) throw new Error("Could not start the withdrawal");
      const claimsUsedNow = info.claimsUsed + 1;
      const stmts: any[] = [
        db
          .update(schema.users)
          .set({
            winningBalance: newWinning,
            balance: newBalance,
            upiId: args.upiId,
          })
          .where(eq(schema.users.id, user.id)),
        db.insert(schema.walletTxns).values({
          userId: user.id,
          kind: "withdraw",
          amount: -args.amount,
          balanceAfter: newBalance,
          depositAfter: user.depositBalance,
          winningAfter: newWinning,
          ref,
          note: `Claim from Winning Amount to ${args.upiId} (simulated test payout)`,
          createdAt: now,
        }),
        notifyStmt(
          db,
          user.id,
          "withdraw_processing",
          `Claim processing: ₹${args.amount}`,
          `Your claim of ₹${args.amount} from your Winning Amount to ${args.upiId} is Processing. It will flip to Paid in a few seconds. Ref ${ref}. Claims used in the last 12 hours: ${claimsUsedNow} of ${info.claimsLimit}.`,
          now,
        ),
      ];
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return {
        balance: newBalance,
        depositBalance: user.depositBalance,
        winningBalance: newWinning,
        withdrawalId: w.id,
        ref,
        status: "processing",
        claimsUsed: claimsUsedNow,
        claimsLimit: info.claimsLimit,
      };
    },
  }),

  getWallet: defineAction({
    description:
      "Returns the caller's Deposit Amount and Winning Amount separately, the wallet statement with split running balances, test withdrawals (claims) with their statuses, and the claim status: claims used in the last 12 hours, the player's effective claim limit (admin-set or the default of 5), when the next claim frees up, and the ₹150 minimum Winning Amount for claiming.",
    request: z.object({ token: z.string().min(1) }),
    response: z.object({
      balance: z.number(),
      depositBalance: z.number(),
      winningBalance: z.number(),
      upiId: z.string(),
      claim: z.object({
        claimsUsed: z.number(),
        claimsLimit: z.number(),
        windowHours: z.number(),
        nextClaimAt: z.number().nullable(),
        minWinningToClaim: z.number(),
        canClaim: z.boolean(),
      }),
      txns: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          amount: z.number(),
          balanceAfter: z.number(),
          depositAfter: z.number(),
          winningAfter: z.number(),
          note: z.string(),
          ref: z.string(),
          createdAt: z.number(),
        }),
      ),
      withdrawals: z.array(
        z.object({
          id: z.number(),
          amount: z.number(),
          upiId: z.string(),
          status: z.string(),
          ref: z.string(),
          createdAt: z.number(),
          paidAt: z.number().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in first to see your wallet.");
      await settleWithdrawals(db, now);
      await touchPresence(db, args.token, now);
      const txns = await db
        .select()
        .from(schema.walletTxns)
        .where(eq(schema.walletTxns.userId, user.id))
        .orderBy(desc(schema.walletTxns.id))
        .limit(40);
      const withdrawals = await db
        .select()
        .from(schema.withdrawals)
        .where(eq(schema.withdrawals.userId, user.id))
        .orderBy(desc(schema.withdrawals.id))
        .limit(15);
      const info = await claimInfo(db, user, now);
      return {
        balance: user.depositBalance + user.winningBalance,
        depositBalance: user.depositBalance,
        winningBalance: user.winningBalance,
        upiId: user.upiId,
        claim: {
          claimsUsed: info.claimsUsed,
          claimsLimit: info.claimsLimit,
          windowHours: info.windowHours,
          nextClaimAt: info.nextClaimAt,
          minWinningToClaim: info.minWinningToClaim,
          canClaim:
            user.winningBalance > CLAIM_MIN_WINNING &&
            info.claimsUsed < info.claimsLimit,
        },
        txns: txns.map((t) => ({
          id: t.id,
          kind: t.kind,
          amount: t.amount,
          balanceAfter: t.balanceAfter,
          depositAfter: t.depositAfter,
          winningAfter: t.winningAfter,
          note: t.note,
          ref: t.ref,
          createdAt: t.createdAt,
        })),
        withdrawals: withdrawals.map((w) => ({
          id: w.id,
          amount: w.amount,
          upiId: w.upiId,
          status: w.status,
          ref: w.ref,
          createdAt: w.createdAt,
          paidAt: w.paidAt,
        })),
      };
    },
  }),

  updateProfile: defineAction({
    description: "Updates the logged-in user's name and registered UPI ID.",
    request: z.object({
      token: z.string().min(1),
      name: z.string().trim().min(1, "Name is required").max(60),
      upiId: z
        .string()
        .trim()
        .regex(/^[\w.\-]{2,}@[a-zA-Z]{2,}$/, "Enter a valid UPI ID like name@okhdfcbank"),
    }),
    response: z.object({ user: userShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in first.");
      await db
        .update(schema.users)
        .set({ name: args.name, upiId: args.upiId })
        .where(eq(schema.users.id, user.id));
      ctx.invalidateQueries();
      return {
        user: { ...toUserShape(user), name: args.name, upiId: args.upiId },
      };
    },
  }),

  getNotifications: defineAction({
    description:
      "Returns the logged-in player's in-app notifications (wins, round results, top-ups, withdrawal statuses, account notices, and admin broadcast messages), newest first, with the unread count. Test mode: in-app only, no SMS.",
    request: z.object({ token: z.string().min(1) }),
    response: z.object({
      notifications: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          title: z.string(),
          body: z.string(),
          read: z.boolean(),
          createdAt: z.number(),
        }),
      ),
      unreadCount: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in first to see your notifications.");
      await touchPresence(db, args.token, now);
      const rows = await db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.userId, user.id))
        .orderBy(desc(schema.notifications.id))
        .limit(50);
      return {
        notifications: rows.map((n) => ({
          id: n.id,
          kind: n.kind,
          title: n.title,
          body: n.body,
          read: n.read === 1,
          createdAt: n.createdAt,
        })),
        unreadCount: rows.filter((n) => n.read !== 1).length,
      };
    },
  }),

  markNotificationsRead: defineAction({
    description:
      "Marks all of the logged-in player's notifications as read.",
    request: z.object({ token: z.string().min(1) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in first.");
      await db
        .update(schema.notifications)
        .set({ read: 1 })
        .where(
          and(
            eq(schema.notifications.userId, user.id),
            eq(schema.notifications.read, 0),
          ),
        );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ------------------------------------------------------------------
  // Admin view actions (admin session required; the session is issued
  // only by adminPasswordLogin — the admin branch of the choice shown
  // after the admin number's OTP step — and the admin password is
  // checked server-side and never sent to or rendered by the client)
  // ------------------------------------------------------------------

  openPlayerSide: defineAction({
    description:
      "Player branch of the post-OTP choice shown only for the admin mobile number: takes the one-time grant issued by verifyOtp, consumes it, and issues a normal player session for that number (creating the player account on first use, with any profile fields supplied at signup). No password is involved on this branch — the admin panel branch is adminPasswordLogin.",
    request: z.object({
      grant: z.string().min(1, "This sign-in has expired. Log in again."),
      // Optional first-time profile capture, same fields and handling
      // as verifyOtp: a malformed UPI ID is dropped, never blocking.
      name: z.string().trim().max(60).default(""),
      upiId: z.string().trim().max(60).default(""),
      password: z.string().max(64).default(""),
    }),
    response: z.object({
      token: z.string(),
      user: userShape,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      // Validate the optional password before consuming the grant, so
      // a fixable form error doesn't burn the one-time grant.
      const cleanPassword = args.password.trim();
      if (cleanPassword && cleanPassword.length < 4) {
        throw new Error("Password must be at least 4 characters.");
      }
      const rows = await db
        .select()
        .from(schema.adminGrants)
        .where(eq(schema.adminGrants.token, args.grant))
        .limit(1);
      const grant = rows[0];
      if (!grant || grant.expiresAt < now) {
        throw new Error(
          "This sign-in has expired. Log in again to continue.",
        );
      }
      // Single-use across both branches: choosing the player side
      // consumes the grant, so it can no longer open the admin panel.
      await db
        .delete(schema.adminGrants)
        .where(eq(schema.adminGrants.token, args.grant));
      return await issuePlayerSession(
        db,
        ADMIN_PHONE,
        { name: args.name, upiId: args.upiId, password: args.password },
        now,
      );
    },
  }),

  adminPasswordLogin: defineAction({
    description:
      "Admin branch of the post-OTP choice for the admin mobile number: takes the one-time grant issued by verifyOtp plus the admin password, checks the password on the server only, and — when correct — consumes the grant and issues an admin session token. A wrong password is rejected with a generic message and issues nothing.",
    request: z.object({
      grant: z.string().min(1, "Admin entry expired. Log in again."),
      password: z.string().min(1, "Enter the admin password").max(64),
    }),
    response: z.object({ ok: z.literal(true), token: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; token: string }> {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const rows = await db
        .select()
        .from(schema.adminGrants)
        .where(eq(schema.adminGrants.token, args.grant))
        .limit(1);
      const grant = rows[0];
      if (!grant || grant.expiresAt < now) {
        throw new Error(
          "This sign-in has expired. Log in again to continue.",
        );
      }
      if (args.password !== ADMIN_PASSWORD) {
        // Generic on purpose: it confirms nothing about the password.
        throw new Error("Incorrect password. Please try again.");
      }
      // Single-use: the grant is consumed before the session is issued.
      await db
        .delete(schema.adminGrants)
        .where(eq(schema.adminGrants.token, args.grant));
      const token = randomToken("adm");
      await db.insert(schema.adminSessions).values({
        token,
        createdAt: now,
      });
      return { ok: true, token };
    },
  }),

  adminLogout: defineAction({
    description: "Ends the admin session for the given token.",
    request: z.object({ token: z.string().min(1) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.adminSessions)
        .where(eq(schema.adminSessions.token, args.token));
      return { ok: true };
    },
  }),

  getAdminState: defineAction({
    description:
      "Returns everything the Admin view shows, all from the same shared database the players use: the live round with countdown and per-digit entry counts, projected auto winner, armed swap, round history with swap flags, the swap log, live statistics, the last 100 results, live presence, every registered user with Deposit/Winning amounts and claim-limit state, broadcasts, and withdrawals. Requires an admin session.",
    request: z.object({ token: z.string().min(1) }),
    response: z.object({
      serverNow: z.number(),
      phase: z.enum(["betting", "result"]),
      round: z.object({
        id: z.number(),
        startsAt: z.number(),
        endsAt: z.number(),
        resultEndsAt: z.number(),
        counts: z.array(z.number()),
        stakes: z.array(z.number()),
        playerCounts: z.array(z.number()),
        crowdCounts: z.array(z.number()),
        totalEntries: z.number(),
        totalPool: z.number(),
        overrideDigit: z.number().nullable(),
        projectedAutoDigit: z.number().nullable(),
      }),
      lastResult: roundHistoryShape.nullable(),
      history: z.array(roundHistoryShape),
      overrideLog: z.array(
        z.object({
          id: z.number(),
          roundId: z.number(),
          digit: z.number(),
          createdAt: z.number(),
        }),
      ),
      totals: z.object({
        userCount: z.number(),
        walletTotal: z.number(),
        roundsSettled: z.number(),
        totalPoolAllTime: z.number(),
        totalPayoutAllTime: z.number(),
        pendingWithdrawals: z.number(),
        pendingWithdrawalAmount: z.number(),
      }),
      stats: z.object({
        totalRoundsPlayed: z.number(),
        totalEntries: z.number(),
        totalStaked: z.number(),
        totalPaidOut: z.number(),
        onlineNow: z.number(),
        playingNow: z.number(),
        watchingNow: z.number(),
        registeredUsers: z.number(),
        currentDigitCounts: z.array(z.number()),
        last100DigitCounts: z.array(z.number()),
        last100WinningDigitCounts: z.array(z.number()),
      }),
      lastResults: z.array(
        z.object({
          id: z.number(),
          winningDigit: z.number().nullable(),
          totalEntries: z.number(),
          totalPool: z.number(),
          winnersCount: z.number(),
          payoutTotal: z.number(),
          settledAt: z.number().nullable(),
        }),
      ),
      presence: z.object({
        online: z.number(),
        playing: z.number(),
        watching: z.number(),
      }),
      users: z.array(
        z.object({
          id: z.number(),
          phone: z.string(),
          name: z.string(),
          upiId: z.string(),
          balance: z.number(),
          depositBalance: z.number(),
          winningBalance: z.number(),
          entries: z.number(),
          staked: z.number(),
          won: z.number(),
          totalWins: z.number(),
          createdAt: z.number(),
          lastLoginAt: z.number().nullable(),
          status: z.enum(["playing", "watching", "offline"]),
          claimLimit: z.number(),
          claimLimitCustom: z.boolean(),
          claimsUsed12h: z.number(),
          claimsRemaining: z.number(),
          claimLimitUpdatedAt: z.number().nullable(),
        }),
      ),
      broadcasts: z.array(
        z.object({
          id: z.number(),
          message: z.string(),
          recipientCount: z.number(),
          createdAt: z.number(),
        }),
      ),
      withdrawals: z.array(
        z.object({
          id: z.number(),
          userId: z.number(),
          phone: z.string(),
          amount: z.number(),
          upiId: z.string(),
          status: z.string(),
          ref: z.string(),
          createdAt: z.number(),
          paidAt: z.number().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const now = Date.now();
      const round = await syncRounds(db, now);
      await settleWithdrawals(db, now);
      const phase: "betting" | "result" =
        now < round.endsAt ? "betting" : "result";

      // Live counts: only bets whose (simulated) arrival time has passed.
      const visible = await db
        .select()
        .from(schema.bets)
        .where(
          and(
            eq(schema.bets.roundId, round.id),
            lte(schema.bets.createdAt, now),
          ),
        );
      const counts = new Array<number>(10).fill(0);
      const stakes = new Array<number>(10).fill(0);
      const playerCounts = new Array<number>(10).fill(0);
      const crowdCounts = new Array<number>(10).fill(0);
      for (const b of visible) {
        counts[b.digit] = (counts[b.digit] ?? 0) + 1;
        stakes[b.digit] = (stakes[b.digit] ?? 0) + b.stake;
        if (b.isCrowd === 1) {
          crowdCounts[b.digit] = (crowdCounts[b.digit] ?? 0) + 1;
        } else {
          playerCounts[b.digit] = (playerCounts[b.digit] ?? 0) + 1;
        }
      }

      // What the auto logic would pick right now, from the visible counts.
      let projectedAutoDigit: number | null = null;
      for (let d = 0; d < 10; d++) {
        if ((counts[d] ?? 0) < 1) continue;
        if (projectedAutoDigit === null) {
          projectedAutoDigit = d;
          continue;
        }
        const c = counts[d] ?? 0;
        const ca = counts[projectedAutoDigit] ?? 0;
        if (
          c < ca ||
          (c === ca && (stakes[d] ?? 0) < (stakes[projectedAutoDigit] ?? 0))
        ) {
          projectedAutoDigit = d;
        }
      }

      const settled = await db
        .select()
        .from(schema.rounds)
        .where(eq(schema.rounds.status, "settled"))
        .orderBy(desc(schema.rounds.id))
        .limit(12);
      const history = [];
      for (const r of settled) {
        history.push(await roundHistoryRow(db, r));
      }

      const log = await db
        .select()
        .from(schema.overrideLog)
        .orderBy(desc(schema.overrideLog.id))
        .limit(20);

      // Live presence: a user is PLAYING when they have a real (non-crowd)
      // entry in the current round; WATCHING when they are logged in
      // (player session seen inside the presence window) but have not bet
      // in the current round; otherwise OFFLINE.
      const playingIds = new Set<number>();
      for (const b of visible) {
        if (b.isCrowd !== 1 && b.userId !== null) playingIds.add(b.userId);
      }
      const recentSessions = await db
        .select()
        .from(schema.sessions)
        .where(gte(schema.sessions.lastSeenAt, now - ONLINE_WINDOW_MS));
      const sessionUserIds = new Set(recentSessions.map((s) => s.userId));
      const onlineIds = new Set<number>([...sessionUserIds, ...playingIds]);

      const allUsers = await db
        .select()
        .from(schema.users)
        .orderBy(desc(schema.users.id))
        .limit(100);
      const registeredIds = new Set(allUsers.map((u) => u.id));
      const playingCount = [...playingIds].filter((id) =>
        registeredIds.has(id),
      ).length;
      const onlineCount = [...onlineIds].filter((id) =>
        registeredIds.has(id),
      ).length;

      // Claims made inside the rolling 12-hour window, grouped per user,
      // so each row can show the effective limit, claims used and claims
      // remaining that the player's claim action enforces.
      const recentClaims = await db
        .select()
        .from(schema.withdrawals)
        .where(gte(schema.withdrawals.createdAt, now - CLAIM_WINDOW_MS));
      const claimsUsedByUser = new Map<number, number>();
      for (const c of recentClaims) {
        claimsUsedByUser.set(
          c.userId,
          (claimsUsedByUser.get(c.userId) ?? 0) + 1,
        );
      }

      const userRows = [];
      for (const u of allUsers) {
        const ub = await db
          .select()
          .from(schema.bets)
          .where(eq(schema.bets.userId, u.id));
        const wins = await db
          .select()
          .from(schema.walletTxns)
          .where(
            and(
              eq(schema.walletTxns.userId, u.id),
              eq(schema.walletTxns.kind, "win"),
            ),
          );
        const limit = effectiveClaimLimit(u);
        const used = claimsUsedByUser.get(u.id) ?? 0;
        userRows.push({
          id: u.id,
          phone: u.phone,
          name: u.name,
          upiId: u.upiId,
          balance: u.depositBalance + u.winningBalance,
          depositBalance: u.depositBalance,
          winningBalance: u.winningBalance,
          entries: ub.length,
          staked: ub.reduce((a, b) => a + b.stake, 0),
          won: wins.reduce((a, t) => a + t.amount, 0),
          totalWins: wins.length,
          createdAt: u.createdAt,
          lastLoginAt: u.lastLoginAt,
          status: playingIds.has(u.id)
            ? ("playing" as const)
            : onlineIds.has(u.id)
              ? ("watching" as const)
              : ("offline" as const),
          claimLimit: limit,
          claimLimitCustom: u.claimLimit !== null,
          claimsUsed12h: used,
          claimsRemaining: Math.max(0, limit - used),
          claimLimitUpdatedAt: u.claimLimitUpdatedAt,
        });
      }

      const broadcastRows = await db
        .select()
        .from(schema.broadcasts)
        .orderBy(desc(schema.broadcasts.id))
        .limit(20);

      const allWithdrawals = await db
        .select()
        .from(schema.withdrawals)
        .orderBy(desc(schema.withdrawals.id))
        .limit(25);
      const phoneById = new Map(allUsers.map((u) => [u.id, u.phone]));
      const withdrawalRows = allWithdrawals.map((w) => ({
        id: w.id,
        userId: w.userId,
        phone: phoneById.get(w.userId) ?? "",
        amount: w.amount,
        upiId: w.upiId,
        status: w.status,
        ref: w.ref,
        createdAt: w.createdAt,
        paidAt: w.paidAt,
      }));

      const settledAgg = await db
        .select({
          // count(*) and sum() return bigint in PostgreSQL, which pg hands
          // back as a string; cast to int so the values are JS numbers.
          rounds: sql<number>`count(*)::int`,
          entries: sql<number>`coalesce(sum(${schema.rounds.totalEntries}), 0)::int`,
          pool: sql<number>`coalesce(sum(${schema.rounds.totalPool}), 0)::int`,
          payout: sql<number>`coalesce(sum(${schema.rounds.payoutTotal}), 0)::int`,
        })
        .from(schema.rounds)
        .where(eq(schema.rounds.status, "settled"));
      const agg = settledAgg[0] ?? { rounds: 0, entries: 0, pool: 0, payout: 0 };
      const pending = allWithdrawals.filter((w) => w.status === "processing");

      // Last 100 results — exactly the newest 100 settled rounds. When
      // result 101 arrives the oldest simply falls out of this window,
      // so the list never holds more than 100.
      const last100Rounds = await db
        .select()
        .from(schema.rounds)
        .where(eq(schema.rounds.status, "settled"))
        .orderBy(desc(schema.rounds.id))
        .limit(100);

      const last100DigitCounts = new Array<number>(10).fill(0);
      const last100WinningDigitCounts = new Array<number>(10).fill(0);
      const lastResults: {
        id: number;
        winningDigit: number | null;
        totalEntries: number;
        totalPool: number;
        winnersCount: number;
        payoutTotal: number;
        settledAt: number | null;
      }[] = [];

      for (const r of last100Rounds) {
        const rbets = await db
          .select()
          .from(schema.bets)
          .where(eq(schema.bets.roundId, r.id));
        let winnersCount = 0;
        for (const b of rbets) {
          last100DigitCounts[b.digit] = (last100DigitCounts[b.digit] ?? 0) + 1;
          if (r.finalDigit !== null && b.digit === r.finalDigit) winnersCount++;
        }
        if (r.finalDigit !== null) {
          last100WinningDigitCounts[r.finalDigit] =
            (last100WinningDigitCounts[r.finalDigit] ?? 0) + 1;
        }
        lastResults.push({
          id: r.id,
          winningDigit: r.finalDigit,
          totalEntries: r.totalEntries,
          totalPool: r.totalPool,
          winnersCount,
          payoutTotal: r.payoutTotal,
          settledAt: r.settledAt,
        });
      }

      // Total registered users (not capped by the 100-row users list).
      const userCountAgg = await db
        .select({ c: sql<number>`count(*)::int` })
        .from(schema.users);
      const registeredUsersTotal = userCountAgg[0]?.c ?? allUsers.length;

      return {
        serverNow: now,
        phase,
        round: {
          id: round.id,
          startsAt: round.startsAt,
          endsAt: round.endsAt,
          resultEndsAt: round.resultEndsAt,
          counts,
          stakes,
          playerCounts,
          crowdCounts,
          totalEntries: visible.length,
          totalPool: visible.reduce((a, b) => a + b.stake, 0),
          overrideDigit: round.overrideDigit,
          projectedAutoDigit,
        },
        lastResult: history[0] ?? null,
        history,
        overrideLog: log.map((l) => ({
          id: l.id,
          roundId: l.roundId,
          digit: l.digit,
          createdAt: l.createdAt,
        })),
        totals: {
          userCount: allUsers.length,
          walletTotal: allUsers.reduce(
            (a, u) => a + u.depositBalance + u.winningBalance,
            0,
          ),
          roundsSettled: agg.rounds,
          totalPoolAllTime: agg.pool,
          totalPayoutAllTime: agg.payout,
          pendingWithdrawals: pending.length,
          pendingWithdrawalAmount: pending.reduce((a, w) => a + w.amount, 0),
        },
        stats: {
          totalRoundsPlayed: agg.rounds,
          totalEntries: agg.entries,
          totalStaked: agg.pool,
          totalPaidOut: agg.payout,
          onlineNow: onlineCount,
          playingNow: playingCount,
          watchingNow: onlineCount - playingCount,
          registeredUsers: registeredUsersTotal,
          currentDigitCounts: counts,
          last100DigitCounts,
          last100WinningDigitCounts,
        },
        lastResults,
        presence: {
          online: onlineCount,
          playing: playingCount,
          watching: onlineCount - playingCount,
        },
        users: userRows,
        broadcasts: broadcastRows.map((b) => ({
          id: b.id,
          message: b.message,
          recipientCount: b.recipientCount,
          createdAt: b.createdAt,
        })),
        withdrawals: withdrawalRows,
      };
    },
  }),

  getUserDetail: defineAction({
    description:
      "Returns one registered user's full profile for the admin detail view: identity, UPI ID, signup and last-login times, live presence status, Deposit and Winning Amounts, bet and win totals, their Winning Amount claim limit with claims used and remaining in the last 12 hours, claim-limit change history and recent claims, and their recent bets, wallet transactions, withdrawals and notifications. Requires an admin session.",
    request: z.object({
      token: z.string().min(1),
      userId: z.number().int().positive(),
    }),
    response: z.object({
      user: z.object({
        id: z.number(),
        phone: z.string(),
        name: z.string(),
        upiId: z.string(),
        balance: z.number(),
        depositBalance: z.number(),
        winningBalance: z.number(),
        createdAt: z.number(),
        lastLoginAt: z.number().nullable(),
        status: z.enum(["playing", "watching", "offline"]),
        totalBets: z.number(),
        totalStaked: z.number(),
        totalWins: z.number(),
        totalWon: z.number(),
        notificationsReceived: z.number(),
        claimLimit: z.number(),
        claimLimitCustom: z.boolean(),
        claimsUsed12h: z.number(),
        claimsRemaining: z.number(),
        claimableWinning: z.number(),
        claimLimitUpdatedAt: z.number().nullable(),
      }),
      claimLimitHistory: z.array(
        z.object({
          id: z.number(),
          previousLimit: z.number(),
          newLimit: z.number(),
          createdAt: z.number(),
        }),
      ),
      recentClaims: z.array(
        z.object({
          id: z.number(),
          amount: z.number(),
          createdAt: z.number(),
        }),
      ),
      recentBets: z.array(
        z.object({
          id: z.number(),
          roundId: z.number(),
          digit: z.number(),
          stake: z.number(),
          createdAt: z.number(),
        }),
      ),
      recentTxns: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          amount: z.number(),
          balanceAfter: z.number(),
          note: z.string(),
          createdAt: z.number(),
        }),
      ),
      recentWithdrawals: z.array(
        z.object({
          id: z.number(),
          amount: z.number(),
          upiId: z.string(),
          status: z.string(),
          createdAt: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const now = Date.now();
      const round = await syncRounds(db, now);

      const urows = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, args.userId))
        .limit(1);
      const user = urows[0];
      if (!user) throw new Error("That user no longer exists.");

      const ub = await db
        .select()
        .from(schema.bets)
        .where(eq(schema.bets.userId, user.id))
        .orderBy(desc(schema.bets.id));
      const wins = await db
        .select()
        .from(schema.walletTxns)
        .where(
          and(
            eq(schema.walletTxns.userId, user.id),
            eq(schema.walletTxns.kind, "win"),
          ),
        );
      const txns = await db
        .select()
        .from(schema.walletTxns)
        .where(eq(schema.walletTxns.userId, user.id))
        .orderBy(desc(schema.walletTxns.id))
        .limit(15);
      const wds = await db
        .select()
        .from(schema.withdrawals)
        .where(eq(schema.withdrawals.userId, user.id))
        .orderBy(desc(schema.withdrawals.id))
        .limit(10);
      const notifs = await db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.userId, user.id));
      const userSessions = await db
        .select()
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.userId, user.id),
            gte(schema.sessions.lastSeenAt, now - ONLINE_WINDOW_MS),
          ),
        )
        .limit(1);
      const playingNow = ub.some((b) => b.roundId === round.id);
      const status = playingNow
        ? ("playing" as const)
        : userSessions.length > 0
          ? ("watching" as const)
          : ("offline" as const);

      const info = await claimInfo(db, user, now);
      const limitHistory = await db
        .select()
        .from(schema.claimLimitChanges)
        .where(eq(schema.claimLimitChanges.userId, user.id))
        .orderBy(desc(schema.claimLimitChanges.id))
        .limit(10);

      return {
        user: {
          id: user.id,
          phone: user.phone,
          name: user.name,
          upiId: user.upiId,
          balance: user.depositBalance + user.winningBalance,
          depositBalance: user.depositBalance,
          winningBalance: user.winningBalance,
          createdAt: user.createdAt,
          lastLoginAt: user.lastLoginAt,
          status,
          totalBets: ub.length,
          totalStaked: ub.reduce((a, b) => a + b.stake, 0),
          totalWins: wins.length,
          totalWon: wins.reduce((a, t) => a + t.amount, 0),
          notificationsReceived: notifs.length,
          claimLimit: info.claimsLimit,
          claimLimitCustom: user.claimLimit !== null,
          claimsUsed12h: info.claimsUsed,
          claimsRemaining: info.claimsRemaining,
          // The claimable Winning Amount is exactly the stored Winning
          // Amount the player's claim action debits.
          claimableWinning: user.winningBalance,
          claimLimitUpdatedAt: user.claimLimitUpdatedAt,
        },
        claimLimitHistory: limitHistory.map((h) => ({
          id: h.id,
          previousLimit: h.previousLimit,
          newLimit: h.newLimit,
          createdAt: h.createdAt,
        })),
        recentClaims: wds.map((w) => ({
          id: w.id,
          amount: w.amount,
          createdAt: w.createdAt,
        })),
        recentBets: ub.slice(0, 15).map((b) => ({
          id: b.id,
          roundId: b.roundId,
          digit: b.digit,
          stake: b.stake,
          createdAt: b.createdAt,
        })),
        recentTxns: txns.map((t) => ({
          id: t.id,
          kind: t.kind,
          amount: t.amount,
          balanceAfter: t.balanceAfter,
          note: t.note,
          createdAt: t.createdAt,
        })),
        recentWithdrawals: wds.map((w) => ({
          id: w.id,
          amount: w.amount,
          upiId: w.upiId,
          status: w.status,
          createdAt: w.createdAt,
        })),
      };
    },
  }),

  sendBroadcast: defineAction({
    description:
      "Admin: sends one in-app notification with the given message to every registered user in the shared database (it appears in each player's Notifications tab) and records the send in the broadcast history. Test mode: in-app only, no SMS. Requires an admin session.",
    request: z.object({
      token: z.string().min(1),
      message: z
        .string()
        .trim()
        .min(1, "Write a message to send to all users")
        .max(500),
    }),
    response: z.object({
      ok: z.literal(true),
      recipients: z.number(),
    }),
    async handler(ctx, args): Promise<{ ok: true; recipients: number }> {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const now = Date.now();
      const allUsers = await db.select().from(schema.users);
      if (allUsers.length === 0) {
        throw new Error(
          "No registered users yet — there is nobody to send the notification to.",
        );
      }
      const stmts: any[] = allUsers.map((u) =>
        db.insert(schema.notifications).values({
          userId: u.id,
          kind: "broadcast",
          title: "Message from the game team",
          body: args.message,
          createdAt: now,
        }),
      );
      stmts.push(
        db.insert(schema.broadcasts).values({
          message: args.message,
          recipientCount: allUsers.length,
          createdAt: now,
        }),
      );
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { ok: true, recipients: allUsers.length };
    },
  }),

  setClaimLimit: defineAction({
    description:
      "Admin: sets the Winning Amount claim limit (max claims per rolling 12 hours) for one or more selected users at once. The new limit is stored on each user and is the exact limit the player's claim action enforces for them; every change is recorded with its time in the claim-limit history. Requires an admin session.",
    request: z.object({
      token: z.string().min(1),
      userIds: z
        .array(z.number().int().positive())
        .min(1, "Select at least one user"),
      limit: z
        .number()
        .int()
        .min(1, "Claim limit must be at least 1")
        .max(100, "Claim limit can be at most 100"),
    }),
    response: z.object({
      ok: z.literal(true),
      updated: z.number(),
      limit: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; updated: number; limit: number }> {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const now = Date.now();
      const uniqueIds = [...new Set(args.userIds)];
      const stmts: any[] = [];
      let updated = 0;
      for (const userId of uniqueIds) {
        const rows = await db
          .select()
          .from(schema.users)
          .where(eq(schema.users.id, userId))
          .limit(1);
        const user = rows[0];
        if (!user) continue;
        updated++;
        stmts.push(
          db
            .update(schema.users)
            .set({ claimLimit: args.limit, claimLimitUpdatedAt: now })
            .where(eq(schema.users.id, userId)),
        );
        stmts.push(
          db.insert(schema.claimLimitChanges).values({
            userId,
            previousLimit: effectiveClaimLimit(user),
            newLimit: args.limit,
            createdAt: now,
          }),
        );
      }
      if (updated === 0) {
        throw new Error("None of the selected users exist anymore.");
      }
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { ok: true, updated, limit: args.limit };
    },
  }),

  setOverride: defineAction({
    description:
      "Admin: swaps the current round's result to a chosen digit, inside the 20s betting window only. No reason is asked or stored; the swap is recorded in the admin swap log by round and digit, and the shared round settles on the swapped digit — players see it as a plain result. Requires an admin session (admin password checked at login, on the server).",
    request: z.object({
      token: z.string().min(1),
      digit: z.number().int().min(0).max(9),
    }),
    response: z.object({
      ok: z.literal(true),
      roundId: z.number(),
      digit: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; roundId: number; digit: number }> {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const now = Date.now();
      const round = await syncRounds(db, now);
      if (now >= round.endsAt || round.status !== "open") {
        throw new Error(
          "The swap window for this round has closed. Swaps are only allowed inside the 20s betting window — wait for the next round.",
        );
      }
      const stmts: any[] = [
        db
          .update(schema.rounds)
          .set({ overrideDigit: args.digit })
          .where(eq(schema.rounds.id, round.id)),
        db.insert(schema.overrideLog).values({
          roundId: round.id,
          digit: args.digit,
          createdAt: now,
        }),
      ];
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { ok: true, roundId: round.id, digit: args.digit };
    },
  }),

  clearOverride: defineAction({
    description:
      "Admin: removes an armed swap from the current round so the auto logic applies again. Only inside the betting window.",
    request: z.object({ token: z.string().min(1) }),
    response: z.object({
      ok: z.literal(true),
      roundId: z.number(),
      digit: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; roundId: number; digit: number }> {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const now = Date.now();
      const round = await syncRounds(db, now);
      if (now >= round.endsAt || round.status !== "open") {
        throw new Error(
          "The betting window for this round has closed — the result is already locked.",
        );
      }
      if (round.overrideDigit === null) {
        throw new Error("No swap is armed on this round.");
      }
      await db
        .update(schema.rounds)
        .set({ overrideDigit: null })
        .where(eq(schema.rounds.id, round.id));
      ctx.invalidateQueries();
      return { ok: true, roundId: round.id, digit: round.overrideDigit };
    },
  }),
} satisfies ActionsModule;
