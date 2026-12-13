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
// no real money), winnings credit a test wallet at 2× the stake per
// winning entry,
// and claims are simulated test payouts to a UPI ID (no live payout).
//
// Game rules (Ending World, 30-minute draws):
// - THREE games: 7 SANGAM (GOLDEN STAR), 7 CHETAK (ROYAL RIDER),
//   7 SUPER (MEGA JACKPOT). Each game has its own 0-9 betting, its own
//   round per draw slot, its own least-selected result, its own admin
//   swap. Server clock is authoritative; the schedule is IST
//   (Asia/Kolkata, UTC+5:30, no daylight saving).
// - Draws every 30 minutes, 09:00-21:00 IST (25 draws/day). Each
//   30-minute cycle: 25 minutes betting, 2 minutes locked (no bets,
//   no swaps), then the draw, then 3 minutes of result display.
//   Betting for a draw opens right after the previous draw's result
//   display ends. Outside 09:00-21:00 IST there is no betting.
// - Least-selected digit wins, counted by ENTRIES; digits with 0 entries
//   cannot win. Tie-break: lowest total stake on the digit, then
//   smallest digit.
// - ₹11 per entry, 2× the stake per winning entry (₹22 per ₹11 entry),
//   paid into the Winning Amount only.
// - Two-amount wallet: Deposit Amount (top-ups, ₹50–₹50,000 per deposit)
//   can be used to play but can NEVER be claimed. Winning Amount (win
//   credits only) is the only claimable money: claims open only when it
//   is MORE than ₹150, and a player may claim at most their effective
//   claim limit (default 5, admin-adjustable per user) times in any
//   rolling 12-hour window, counted server-side from withdrawal rows.
//   Bets deduct Deposit Amount first, then Winning Amount.
// - Admin may swap a game's result inside that game's betting window,
//   up to the 2-minute lock (no reason field anywhere). The Player view
//   NEVER receives swap/override data:
//   players see the swapped round as a plain result. No swap entered →
//   auto logic applies.
// - Admin balance edits (test mode): an admin may ADD to, or SET, a
//   player's Deposit Amount or Winning Amount — single player or the
//   same amount for selected players. Every edit is recorded in
//   walletTxns (kind "admin_adjust") and in the balanceAdjustments
//   audit table with the amount type and previous/new value, and the
//   player is notified in-app.
// - QR test payments (test mode): every player has a demo QR code that
//   encodes their test pay string (UPI ID when set, otherwise their
//   mobile number). Scanning it (camera, with manual entry as fallback)
//   simulates sending test money to that player's Deposit Amount — no
//   real money ever moves. The admin console has the same receive QR
//   and scanner.

import {
defineAction,
z,
type ActionsModule,
type SpaceDb,
} from "./compat";
import { and, asc, desc, eq, gt, gte, inArray, lte, ne, or, sql } from "drizzle-orm";

import * as schema from "./schema";
import {
  constantTimeEqual,
  exposeTestOtp,
  hashBearerToken,
  hashOtp,
  hashLegacyPasswordForUpgrade,
  hashPassword,
  MAX_PASSWORD_LENGTH,
  otpMatches,
  randomBearerToken,
  randomOtpCode,
  validateNewPassword,
  verifyPassword,
} from "./auth";
import {
  actorKeyForToken,
  applyWalletDelta,
  lockWalletUser,
  lockWalletUsers,
  runIdempotent,
  withWalletTransaction,
} from "./wallet";
import { buildReceiptPdf } from "./receipt-pdf";
import { createHash, randomBytes } from "node:crypto";

const BET_RUPEES = 11;
// Win is 2× the stake: every winning entry pays twice its ₹11 stake
// (₹22) into the Winning Amount. Losing stakes are already gone —
// they were deducted when the bet was bought.
const WIN_MULTIPLIER = 2;
const WIN_PER_ENTRY = BET_RUPEES * WIN_MULTIPLIER;
// --- 30-minute draw schedule (IST) ---
// One cycle per draw: BETTING_MS betting, BET_LOCK_MS locked, then the
// draw, then RESULT_MS of result display. BET_LOCK_MS is a named
// constant on purpose: the 2-minute lock is pending user approval and
// must stay easy to change to 0 / 1 / 5 minutes.
export const DRAW_INTERVAL_MS = 30 * 60_000;
export const BETTING_MS = 25 * 60_000;
export const BET_LOCK_MS = 2 * 60_000;
export const RESULT_MS = 3 * 60_000;
export const IST_OFFSET_MS = (5 * 60 + 30) * 60_000; // Asia/Kolkata, no DST
export const DRAW_START_MIN = 9 * 60; // first draw 09:00 IST
export const DRAW_END_MIN = 21 * 60; // last draw 21:00 IST
export const GAMES = schema.games;
export type GameId = schema.GameId;
export const GAME_META = schema.GAME_META;
export function gameName(game: GameId): string {
  return GAME_META[game].name;
}

export type DrawSlot = {
  drawAt: number; // epoch ms of the draw (IST :00 / :30)
  startsAt: number; // betting opens (drawAt - 27 min)
  endsAt: number; // betting locks (drawAt - 2 min)
  resultEndsAt: number; // result display ends (drawAt + 3 min)
  drawId: string; // shared by all three games, e.g. "2026-11-28 09:30 IST"
};

// IST wall-clock parts for an epoch-ms instant. India has no DST, so a
// fixed +5:30 offset is exact.
export function istParts(now: number): { y: number; m: number; d: number; minOfDay: number } {
  const ist = new Date(now + IST_OFFSET_MS);
  return {
    y: ist.getUTCFullYear(),
    m: ist.getUTCMonth(),
    d: ist.getUTCDate(),
    minOfDay: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
  };
}

function slotForDraw(drawAt: number): DrawSlot {
  const parts = istParts(drawAt);
  const hh = String(Math.floor(parts.minOfDay / 60)).padStart(2, "0");
  const mm = String(parts.minOfDay % 60).padStart(2, "0");
  return {
    drawAt,
    startsAt: drawAt - BETTING_MS - BET_LOCK_MS,
    endsAt: drawAt - BET_LOCK_MS,
    resultEndsAt: drawAt + RESULT_MS,
    drawId: `${parts.y}-${String(parts.m + 1).padStart(2, "0")}-${String(parts.d).padStart(2, "0")} ${hh}:${mm} IST`,
  };
}

// The draw slot live at `now` (betting / locked / result phase), or
// null when draws are closed (outside 09:00-21:00 IST).
export function currentSlot(now: number): DrawSlot | null {
  const parts = istParts(now);
  const dayStartUtc = Date.UTC(parts.y, parts.m, parts.d) - IST_OFFSET_MS;
  for (let min = DRAW_START_MIN; min <= DRAW_END_MIN; min += 30) {
    const slot = slotForDraw(dayStartUtc + min * 60_000);
    if (now >= slot.startsAt && now < slot.resultEndsAt) return slot;
  }
  return null;
}

// Next draw time at/after `now` (the 09:00 draw tomorrow when the day
// is over). Used to tell players/admins when draws reopen.
export function nextDrawAt(now: number): number {
  const parts = istParts(now);
  const dayStartUtc = Date.UTC(parts.y, parts.m, parts.d) - IST_OFFSET_MS;
  for (let min = DRAW_START_MIN; min <= DRAW_END_MIN; min += 30) {
    const drawAt = dayStartUtc + min * 60_000;
    if (drawAt > now) return drawAt;
  }
  return dayStartUtc + 24 * 60 * 60_000 + DRAW_START_MIN * 60_000;
}

export type DrawPhase = "betting" | "locked" | "result" | "closed";
export function phaseFor(slot: DrawSlot | null, now: number): DrawPhase {
  if (!slot) return "closed";
  if (now < slot.endsAt) return "betting";
  if (now < slot.drawAt) return "locked";
  return "result";
}

// Draw time of a stored round. New rounds: endsAt + BET_LOCK_MS.
// Legacy 23-second rounds (pre-migration): resultEndsAt is earlier,
// so min() keeps their old settle timing.
export function drawAtOf(round: { endsAt: number; resultEndsAt: number }): number {
  return Math.min(round.resultEndsAt, round.endsAt + BET_LOCK_MS);
}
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
const PLAYER_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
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

// --- Brute-force guards (in-memory, per process) -------------------
// The IP-level limits in index.ts cap total request volume; these
// per-phone / per-grant limits stop guessing concentrated on one
// target even when it is spread across IPs. Generous on purpose:
// a real user mistypes an OTP or a password a few times, never
// dozens. A locked-out target just needs a fresh OTP (requestOtp)
// to try again — nothing here locks a real account permanently.

// OTP requests: at most 5 fresh codes per phone in 10 minutes.
const OTP_REQUEST_WINDOW_MS = 10 * 60_000;
const OTP_REQUEST_MAX = 5;
const otpRequestHits = new Map<string, number[]>();

// Wrong OTP codes: at most 10 failed verifies per phone in 15 minutes.
const OTP_FAIL_WINDOW_MS = 15 * 60_000;
const OTP_FAIL_MAX = 10;
const otpFailHits = new Map<string, number[]>();

// Wrong console passwords: at most 5 failed attempts per grant,
// counted in the database on the grant row. The 5th failure consumes
// the grant, so a fresh OTP/grant is required before trying again.
const CONSOLE_FAIL_MAX = 5;
const OTP_RESEND_COOLDOWN_MS = 30_000;
const OTP_MAX_ATTEMPTS = 5;
const PASSWORD_FAIL_WINDOW_MS = 15 * 60_000;
const PASSWORD_FAIL_MAX = 10;
const passwordFailHits = new Map<string, number[]>();

function pruneHits(map: Map<string, number[]>, key: string, windowMs: number, now: number): number[] {
  const kept = (map.get(key) ?? []).filter((t) => now - t < windowMs);
  map.set(key, kept);
  return kept;
}

type Db = SpaceDb<typeof schema>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type RoundRow = typeof schema.rounds.$inferSelect;
type UserRow = typeof schema.users.$inferSelect;

// Atomic draw-lock protocol:
// - BUY, admin swap/clear and settlement all run in a database
//   transaction and first take SELECT ... FOR UPDATE on the same round
//   row. PostgreSQL therefore serialises them at the lock/cutoff and
//   settlement boundary: whichever transaction locks the draw first
//   completes fully before the next one can re-read its status.
// - After the draw lock, wallet rows are locked in ascending user-id
//   order. This fixed draw -> users lock ordering avoids deadlocks
//   between BUY and settlement while preventing stale-balance writes.
async function lockRound(tx: Tx, roundId: number): Promise<RoundRow | null> {
  const rows = await tx
    .select()
    .from(schema.rounds)
    .where(eq(schema.rounds.id, roundId))
    .limit(1)
    .for("update");
  return rows[0] ?? null;
}

const lockUser = lockWalletUser;
const lockUsers = lockWalletUsers;

type OtpPurpose = "login" | "reset";

// Atomically verify and consume the latest OTP for phone+purpose.
// The row lock serialises concurrent verification; wrong codes
// increment attempts on that same locked row and the 5th wrong code
// consumes/invalidates it. Only one concurrent correct request can
// transition consumed 0 -> 1.
async function consumeOtpTx(
  tx: Tx,
  phone: string,
  purpose: OtpPurpose,
  code: string,
  now: number,
): Promise<boolean> {
  const rows = await tx
    .select()
    .from(schema.otpCodes)
    .where(
      and(
        eq(schema.otpCodes.phone, phone),
        eq(schema.otpCodes.purpose, purpose),
        eq(schema.otpCodes.consumed, 0),
      ),
    )
    .orderBy(desc(schema.otpCodes.id))
    .limit(1)
    .for("update");
  const otp = rows[0];
  if (!otp) return false;
  if (otp.expiresAt <= now || otp.attempts >= OTP_MAX_ATTEMPTS) {
    await tx
      .update(schema.otpCodes)
      .set({ consumed: 1, consumedAt: now })
      .where(eq(schema.otpCodes.id, otp.id));
    return false;
  }
  if (!otpMatches(phone, purpose, code, otp.codeHash)) {
    const attempts = otp.attempts + 1;
    await tx
      .update(schema.otpCodes)
      .set({
        attempts,
        consumed: attempts >= OTP_MAX_ATTEMPTS ? 1 : 0,
        consumedAt: attempts >= OTP_MAX_ATTEMPTS ? now : null,
      })
      .where(eq(schema.otpCodes.id, otp.id));
    return false;
  }
  const updated = await tx
    .update(schema.otpCodes)
    .set({ consumed: 1, consumedAt: now })
    .where(
      and(eq(schema.otpCodes.id, otp.id), eq(schema.otpCodes.consumed, 0)),
    )
    .returning({ id: schema.otpCodes.id });
  return updated.length === 1;
}

async function consumeOtp(
  db: Db,
  phone: string,
  purpose: OtpPurpose,
  code: string,
  now: number,
): Promise<boolean> {
  return db.transaction((tx) => consumeOtpTx(tx, phone, purpose, code, now));
}

function randomRef(prefix: string): string {
  return `${prefix}_${Date.now().toString(36).toUpperCase()}${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
}

type NotificationKind = typeof schema.notifications.$inferInsert.kind;

// One in-app notification row (test mode: in-app only, no SMS is sent).
function notifyStmt(
  db: Db | Tx,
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
function crowdPlan(roundStart: number, _game: GameId): { digit: number; at: number }[] {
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
      at: roundStart + 500 + Math.floor(Math.random() * (BETTING_MS - 1500)),
    });
  }
  return plan;
}

async function getOrCreateRound(
  db: Db,
  game: GameId,
  slot: DrawSlot,
): Promise<RoundRow> {
  const existing = await db
    .select()
    .from(schema.rounds)
    .where(
      and(
        eq(schema.rounds.game, game),
        eq(schema.rounds.startsAt, slot.startsAt),
      ),
    )
    .limit(1);
  if (existing[0]) return existing[0];

  // Create the round and its simulated crowd entries in one transaction.
  // If another request wins the unique-index race, SELECT ... FOR UPDATE
  // waits for that creator to commit, so settlement can never observe a
  // newly-created round before its crowd entries exist.
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(schema.rounds)
      .values({
        game,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        resultEndsAt: slot.resultEndsAt,
        status: "open",
      })
      .onConflictDoNothing({ target: [schema.rounds.game, schema.rounds.startsAt] })
      .returning();
    const round = inserted[0];
    if (!round) {
      const raced = await tx
        .select()
        .from(schema.rounds)
        .where(
          and(
            eq(schema.rounds.game, game),
            eq(schema.rounds.startsAt, slot.startsAt),
          ),
        )
        .limit(1)
        .for("update");
      if (raced[0]) return raced[0];
      throw new Error("Could not create round");
    }

    const plan = crowdPlan(slot.startsAt, game);
    if (plan.length > 0) {
      await tx.insert(schema.bets).values(
        plan.map((entry) => ({
          roundId: round.id,
          game,
          userId: null,
          digit: entry.digit,
          stake: BET_RUPEES,
          isCrowd: 1,
          createdAt: entry.at,
        })),
      );
    }
    return round;
  });
}

// Settle one draw inside a transaction that already holds the draw lock.
// The caller must have locked the round row; this function rechecks its
// status and draw time from that locked row before reading entries or
// changing the status. Returning false means another transaction already
// settled/voided it, or it is not due yet.
async function settleLockedRound(
  tx: Tx,
  round: RoundRow,
  now: number,
): Promise<boolean> {
  if (round.status !== "open" || now < drawAtOf(round)) return false;

  const roundBets = await tx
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
    await tx
      .update(schema.rounds)
      .set({
        status: "void",
        totalEntries: 0,
        totalPool: 0,
        payoutTotal: 0,
        settledAt: now,
      })
      .where(
        and(eq(schema.rounds.id, round.id), eq(schema.rounds.status, "open")),
      );
    return true;
  }

  const finalDigit = round.overrideDigit ?? autoDigit;

  // Aggregate winnings per user: 2× the stake per winning entry.
  const winByUser = new Map<number, number>();
  // Total staked per user, for the round-result notification.
  const stakeByUser = new Map<number, number>();
  for (const b of roundBets) {
    if (b.isCrowd === 1 || b.userId === null) continue;
    stakeByUser.set(b.userId, (stakeByUser.get(b.userId) ?? 0) + b.stake);
    if (b.digit !== finalDigit) continue;
    winByUser.set(b.userId, (winByUser.get(b.userId) ?? 0) + b.stake * WIN_MULTIPLIER);
  }

  // Lock every participant wallet in ascending id order after the draw
  // lock. Winners are credited from the locked balance, never from a
  // stale pre-transaction read.
  const lockedUsers = await lockUsers(tx, stakeByUser.keys());
  let payoutTotal = 0;
  for (const userId of [...stakeByUser.keys()].sort((a, b) => a - b)) {
    const user = lockedUsers.get(userId);
    if (!user) continue;
    const credit = winByUser.get(userId) ?? 0;
    if (credit > 0) {
      // Winnings go to the Winning Amount only — never to Deposit Amount.
      payoutTotal += credit;
      const credited = await applyWalletDelta(tx, {
        user,
        winningDelta: credit,
        kind: "win",
        ref: `round_${round.id}`,
        note: `Won ${gameName(round.game as GameId)} draw #${round.id} — digit ${finalDigit} paid 2× (₹${credit}) into Winning Amount`,
        now,
        idempotencyKey: `settlement:${round.id}:${userId}`,
        actorType: "system",
        actorId: "settlement",
        reason: "draw settlement",
      });
      const newWinning = credited.winningAfter;
      await notifyStmt(
        tx,
        userId,
        "win",
        `Congratulations! You won ₹${credit} in ${gameName(round.game as GameId)}`,
        `Digit ${finalDigit} won draw #${round.id} and paid 2× your stake per winning entry. ₹${credit} has been added to your Winning Amount — it is now ₹${newWinning}. Only winnings can be claimed, and claims open when your Winning Amount is more than ₹${CLAIM_MIN_WINNING}.`,
        now,
      );
    } else {
      const stake = stakeByUser.get(userId) ?? 0;
      await notifyStmt(
        tx,
        userId,
        "result",
        `${gameName(round.game as GameId)} result: digit ${finalDigit}`,
        `Your entries staked ₹${stake} in draw #${round.id} — no win this time. The winning digit was ${finalDigit}.`,
        now,
      );
    }
  }

  await tx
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
    .where(
      and(eq(schema.rounds.id, round.id), eq(schema.rounds.status, "open")),
    );
  return true;
}

// Settle a round whose betting window has closed. Settlement acquires the
// same SELECT ... FOR UPDATE draw lock as BUY and admin swap/clear before
// it rechecks status/time or changes the round to settled/void. Concurrent
// pollers therefore serialise: the first settles and credits winners; the
// rest observe the settled status under the lock and do nothing.
async function settleRound(
  db: Db,
  round: RoundRow,
  now: number,
): Promise<void> {
  await withWalletTransaction(db, async (tx) => {
    const locked = await lockRound(tx, round.id);
    if (!locked) return;
    // Use the later of the caller's sync time and the actual lock time so
    // a transaction queued across the draw boundary settles correctly.
    await settleLockedRound(tx, locked, Math.max(now, Date.now()));
  });
}

export type DrawSync = {
  slot: DrawSlot | null;
  phase: DrawPhase;
  rounds: (typeof schema.rounds.$inferSelect)[];
  nextDrawAt: number;
};

// Bring the world up to date for `now`: settle every open round whose
// draw time has passed (all three games), then make sure the current
// slot's round exists for each game. Player and admin both call this,
// so both sides always see the same three rounds for the same draw
// slot — one shared draw record, in sync by construction. Outside
// 09:00-21:00 IST there is no current slot and no rounds are created.
async function syncRounds(db: Db, now: number): Promise<DrawSync> {
  const slot = currentSlot(now);
  const phase = phaseFor(slot, now);
  const dayParts = istParts(now);
  const dayStartUtc =
    Date.UTC(dayParts.y, dayParts.m, dayParts.d) - IST_OFFSET_MS;
  const todaySlotStarts: number[] = [];
  for (let min = DRAW_START_MIN; min <= DRAW_END_MIN; min += 30) {
    todaySlotStarts.push(dayStartUtc + (min - 27) * 60_000);
  }
  // One query covers due open rounds, today's backfill check, and the
  // current slot's three rounds. Previously this was 1 + 1 + 3 queries
  // on every poll.
  const knownRounds = await db
    .select()
    .from(schema.rounds)
    .where(
      or(
        eq(schema.rounds.status, "open"),
        inArray(schema.rounds.startsAt, todaySlotStarts),
      ),
    )
    .orderBy(asc(schema.rounds.startsAt));
  const byKey = new Map(knownRounds.map((r) => [`${r.game}:${r.startsAt}`, r]));
  for (const r of knownRounds) {
    if (r.status === "open" && now >= drawAtOf(r)) {
      await settleRound(db, r, now);
      byKey.set(`${r.game}:${r.startsAt}`, { ...r, status: "settled" });
    }
  }
  // Backfill missing past slots today; only missing pairs are created.
  for (let min = DRAW_START_MIN; min <= DRAW_END_MIN; min += 30) {
    const pastSlot = slotForDraw(dayStartUtc + min * 60_000);
    if (pastSlot.drawAt > now) break;
    for (const game of GAMES) {
      if (byKey.has(`${game}:${pastSlot.startsAt}`)) continue;
      const created = await getOrCreateRound(db, game, pastSlot);
      if (now >= drawAtOf(created)) await settleRound(db, created, now);
      byKey.set(`${game}:${pastSlot.startsAt}`, created);
    }
  }
  const rounds: (typeof schema.rounds.$inferSelect)[] = [];
  if (slot) {
    for (const game of GAMES) {
      let round = byKey.get(`${game}:${slot.startsAt}`);
      if (!round) round = await getOrCreateRound(db, game, slot);
      if (round.status === "open" && now >= drawAtOf(round)) {
        await settleRound(db, round, now);
        const fresh = await db
          .select()
          .from(schema.rounds)
          .where(eq(schema.rounds.id, round.id))
          .limit(1);
        round = fresh[0] ?? round;
      }
      rounds.push(round);
    }
  }
  // Reprice stale simulated-crowd bets on the current slot's still-open
  // rounds. A round is created once, on first poll in its slot, and its
  // crowd plan is inserted then with the then-current BET_RUPEES — so a
  // round created while the slot price was ₹10 keeps crowd bets with
  // stake 10 in the DB, and the board (which sums stored stakes) showed
  // ₹10/entry after the price moved to ₹11. Crowd bets are synthetic
  // (userId null, isCrowd 1), so repricing them to the current
  // BET_RUPEES is safe. Real user bets are never touched, and settled /
  // void rounds are never touched — bets placed at ₹10 stay ₹10 in
  // settled history.
  const openRounds = rounds.filter((r) => r.status === "open");
  if (openRounds.length > 0) {
    // Cheap stale check first so ordinary polls do not take draw locks.
    // If repricing is needed, take the same draw lock as BUY/swap/
    // settlement and recheck OPEN status from the locked row; otherwise
    // a reprice could land after settlement read the entries.
    const stale = await db
      .select({ id: schema.bets.id })
      .from(schema.bets)
      .where(
        and(
          inArray(
            schema.bets.roundId,
            openRounds.map((r) => r.id),
          ),
          eq(schema.bets.isCrowd, 1),
          ne(schema.bets.stake, BET_RUPEES),
        ),
      )
      .limit(1);
    if (stale.length > 0) {
      for (const openRound of openRounds) {
        await db.transaction(async (tx) => {
          const locked = await lockRound(tx, openRound.id);
          if (!locked || locked.status !== "open") return;
          await tx
            .update(schema.bets)
            .set({ stake: BET_RUPEES })
            .where(
              and(
                eq(schema.bets.roundId, locked.id),
                eq(schema.bets.isCrowd, 1),
                ne(schema.bets.stake, BET_RUPEES),
              ),
            );
        });
      }
    }
  }
  return { slot, phase, rounds, nextDrawAt: nextDrawAt(now) };
}

function roundForGame(
  sync: DrawSync,
  game: GameId,
): typeof schema.rounds.$inferSelect | undefined {
  return sync.rounds.find((r) => r.game === game);
}

async function userSessionForToken(db: Db, token: string) {
  if (!token) return null;
  const now = Date.now();
  const rows = await db
    .select({ user: schema.users, lastSeenAt: schema.sessions.lastSeenAt })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(
      and(
        eq(schema.sessions.tokenHash, hashBearerToken(token)),
        gt(schema.sessions.expiresAt, now),
        sql`${schema.sessions.revokedAt} IS NULL`,
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

async function userForToken(
  db: Db,
  token: string,
): Promise<typeof schema.users.$inferSelect | null> {
  return (await userSessionForToken(db, token))?.user ?? null;
}

// Mark a player session as seen just now, so the admin console's live
// presence reflects real player activity. Lookup is by token hash.
async function touchPresence(db: Db, token: string, now: number) {
  if (!token) return;
  await db
    .update(schema.sessions)
    .set({ lastSeenAt: now })
    .where(
      and(
        eq(schema.sessions.tokenHash, hashBearerToken(token)),
        gt(schema.sessions.expiresAt, now),
        sql`${schema.sessions.revokedAt} IS NULL`,
        lte(schema.sessions.lastSeenAt, now - 60_000),
      ),
    );
}

type ClaimRow = typeof schema.withdrawals.$inferSelect;
type ClaimAction = "approve" | "reject" | "cancel" | "pay";

async function lockClaim(tx: Tx, withdrawalId: number): Promise<ClaimRow | null> {
  const rows = await tx
    .select()
    .from(schema.withdrawals)
    .where(eq(schema.withdrawals.id, withdrawalId))
    .limit(1)
    .for("update");
  return rows[0] ?? null;
}

async function recordClaimEvent(
  tx: Tx,
  claim: ClaimRow,
  action: string,
  fromStatus: string,
  toStatus: string,
  actorType: string,
  actorId: string,
  reason: string,
  idempotencyKey: string,
  now: number,
) {
  await tx.insert(schema.claimEvents).values({
    withdrawalId: claim.id,
    actorType,
    actorId,
    action,
    fromStatus,
    toStatus,
    reason,
    idempotencyKey,
    createdAt: now,
  });
}

// A claim is payable only when its exact linked Winning debit exists.
// Legacy rows backfilled by migration 0006 satisfy this when their debit
// is unambiguous; an unlinked/mismatched claim can never become PAID.
async function verifyClaimLedger(tx: Tx, claim: ClaimRow): Promise<boolean> {
  if (!claim.walletTxnId) return false;
  const rows = await tx
    .select()
    .from(schema.walletTxns)
    .where(eq(schema.walletTxns.id, claim.walletTxnId))
    .limit(1);
  const ledger = rows[0];
  return Boolean(
    ledger &&
      ledger.userId === claim.userId &&
      ledger.kind === "withdraw" &&
      ledger.amount === -claim.amount &&
      ledger.ref === claim.ref &&
      ledger.status === "completed",
  );
}

async function transitionClaim(
  tx: Tx,
  claim: ClaimRow,
  action: ClaimAction,
  actorId: string,
  reason: string,
  idempotencyKey: string,
  now: number,
) {
  const allowed: Record<ClaimAction, string[]> = {
    approve: ["processing"],
    reject: ["processing"],
    cancel: ["processing"],
    pay: ["approved"],
  };
  if (!allowed[action].includes(claim.status)) {
    throw new Error(
      `Claim ${claim.ref} is ${claim.status}; it cannot be ${action === "pay" ? "paid" : `${action}ed`} now.`,
    );
  }
  if (!(await verifyClaimLedger(tx, claim))) {
    throw new Error(
      `Claim ${claim.ref} has no verified wallet debit and cannot be processed.`,
    );
  }

  const toStatus =
    action === "approve"
      ? "approved"
      : action === "reject"
        ? "rejected"
        : action === "cancel"
          ? "cancelled"
          : "paid";
  let refundWalletTxnId: number | null = claim.refundWalletTxnId;
  let winningBalance: number | null = null;

  if (action === "reject" || action === "cancel") {
    if (claim.refundWalletTxnId) {
      throw new Error(`Claim ${claim.ref} was already refunded.`);
    }
    const user = await lockUser(tx, claim.userId);
    if (!user) throw new Error("Claim player account no longer exists.");
    const refunded = await applyWalletDelta(tx, {
      user,
      winningDelta: claim.amount,
      kind: "claim_refund",
      ref: claim.ref,
      note: `Claim ${action === "reject" ? "rejected" : "cancelled"} — ₹${claim.amount} returned to Winning Amount`,
      now,
      idempotencyKey: `claim-refund:${claim.id}`,
      actorType: "admin",
      actorId,
      reason: reason || `Claim ${action}`,
    });
    refundWalletTxnId = refunded.ledgerId;
    winningBalance = refunded.winningAfter;
  }

  const updated = await tx
    .update(schema.withdrawals)
    .set({
      status: toStatus,
      refundWalletTxnId,
      paidAt: action === "pay" ? now : claim.paidAt,
    })
    .where(
      and(
        eq(schema.withdrawals.id, claim.id),
        eq(schema.withdrawals.status, claim.status),
      ),
    )
    .returning();
  const next = updated[0];
  if (!next) throw new Error(`Claim ${claim.ref} changed during processing. Please retry.`);
  await recordClaimEvent(
    tx,
    next,
    action,
    claim.status,
    toStatus,
    "admin",
    actorId,
    reason,
    idempotencyKey,
    now,
  );
  await notifyStmt(
    tx,
    claim.userId,
    action === "pay" ? "withdraw_paid" : "account",
    action === "pay"
      ? `Withdrawal paid: ₹${claim.amount}`
      : `Claim ${toStatus}: ₹${claim.amount}`,
    action === "pay"
      ? `Your claim of ₹${claim.amount} from your Winning Amount to ${claim.upiId} is Paid.`
      : action === "approve"
        ? `Your claim of ₹${claim.amount} has been approved.`
        : `Your claim of ₹${claim.amount} was ${toStatus} and ₹${claim.amount} was returned to your Winning Amount.${reason ? ` Reason: ${reason}` : ""}`,
    now,
  );
  return {
    ok: true as const,
    withdrawalId: next.id,
    ref: next.ref,
    status: next.status,
    amount: next.amount,
    walletTxnId: next.walletTxnId,
    refundWalletTxnId: next.refundWalletTxnId,
    winningBalance,
  };
}

// Test-mode auto-payment: processing claims flip to paid after the
// existing delay, but only after locking the claim and verifying its
// linked wallet debit. An unverifiable claim becomes failed, never paid.

// --- Withdrawal receipt + admin treasury (virtual currency only) ---
export const RECEIPT_TTL_MS = 7 * 24 * 60 * 60_000;
export function receiptTokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
export function parseReceiptQr(payload: string): { receiptId: string; token: string } | null {
  const m = /^endingworld:receipt:([A-Za-z0-9-]+):([A-Za-z0-9_-]{20,})$/.exec(payload.trim());
  return m ? { receiptId: m[1]!, token: m[2]! } : null;
}
export function receiptStatusLabel(status: string): string {
  return status === "processing" ? "Pending Admin Collection"
    : status === "paid" ? "Collected"
    : status === "approved" ? "Approved - Awaiting Collection"
    : status[0]!.toUpperCase() + status.slice(1);
}
function maskedPlayerId(user: { id: number; phone: string }): string {
  return `Player #${user.id} / ${user.phone.slice(0, 2)}******${user.phone.slice(-2)}`;
}
async function lockTreasury(tx: Tx) {
  const rows = await tx.select().from(schema.adminTreasury)
    .where(eq(schema.adminTreasury.id, 1)).limit(1).for("update");
  if (!rows[0]) throw new Error("Admin treasury is not initialised");
  return rows[0];
}
async function settleWithdrawals(db: Db, now: number) {
  const pending = await db
    .select()
    .from(schema.withdrawals)
    .where(eq(schema.withdrawals.status, "processing"));
  for (const w of pending) {
    if (w.receiptId) continue; // awaiting admin QR collection, never auto-pay
    if (now - w.createdAt < WITHDRAW_PAID_AFTER_MS) continue;
    await withWalletTransaction(db, async (tx) => {
      const claim = await lockClaim(tx, w.id);
      if (!claim || claim.status !== "processing") return;
      const valid = await verifyClaimLedger(tx, claim);
      const toStatus = valid ? "paid" : "failed";
      const updated = await tx
        .update(schema.withdrawals)
        .set({
          status: toStatus,
          paidAt: valid ? claim.createdAt + WITHDRAW_PAID_AFTER_MS : claim.paidAt,
        })
        .where(
          and(
            eq(schema.withdrawals.id, claim.id),
            eq(schema.withdrawals.status, "processing"),
          ),
        )
        .returning();
      const next = updated[0];
      if (!next) return;
      await recordClaimEvent(
        tx,
        next,
        valid ? "auto_pay" : "fail_unverified",
        "processing",
        toStatus,
        "system",
        "claim-settlement",
        valid ? "Test-mode payout delay elapsed" : "Linked wallet debit could not be verified",
        `claim-auto:${claim.id}:${toStatus}`,
        now,
      );
      await notifyStmt(
        tx,
        claim.userId,
        valid ? "withdraw_paid" : "withdraw_failed",
        valid ? `Withdrawal paid: ₹${claim.amount}` : `Claim failed: ₹${claim.amount}`,
        valid
          ? `Your claim of ₹${claim.amount} from your Winning Amount to ${claim.upiId} is Paid.`
          : `Your claim of ₹${claim.amount} could not be verified against a wallet debit and was not paid.`,
        now,
      );
    });
  }
}

// The claim limit that actually applies to a user: their admin-set
// custom limit when one exists, otherwise the default.
function effectiveClaimLimit(user: { claimLimit: number | null }): number {
  return user.claimLimit ?? DEFAULT_CLAIM_LIMIT;
}

// --- QR test payments + admin balance adjustments (TEST MODE ONLY) ---
// A player's pay string. It encodes only their payment
// identifier — their UPI ID when one is set, otherwise their mobile
// number. It never encodes a password, token or any real payment
// credential, and it is only ever a pointer to a test wallet.
export const QR_PAY_PREFIX = "endingworld:pay:";
// Legacy prefix, accepted when parsing so QR codes shared before the
// rename still scan. New pay strings are generated with QR_PAY_PREFIX
// only — nothing generates the legacy prefix any more.
export const QR_PAY_LEGACY_PREFIX = "endingworld:test:";
export function payStringFor(user: { upiId: string; phone: string }): string {
  const id = user.upiId.trim() || user.phone.trim();
  return `${QR_PAY_PREFIX}${id}`;
}
// Returns the identifier inside a scanned/typed pay string, or null
// when the string is not an Ending World pay code. Accepts the current
// "endingworld:pay:" prefix and the legacy "endingworld:test:" prefix,
// so codes shared before the rename keep working.
export function parsePayString(raw: string): string | null {
  const s = raw.trim();
  const prefix = s.startsWith(QR_PAY_PREFIX)
    ? QR_PAY_PREFIX
    : s.startsWith(QR_PAY_LEGACY_PREFIX)
      ? QR_PAY_LEGACY_PREFIX
      : null;
  if (!prefix) return null;
  const id = s.slice(prefix.length).trim();
  if (!id || /\s/.test(id) || id.length > 100) return null;
  return id;
}
async function userForPayIdentifier(
  db: Db,
  identifier: string,
): Promise<typeof schema.users.$inferSelect | null> {
  const byUpi = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.upiId, identifier))
    .limit(1);
  if (byUpi[0]) return byUpi[0];
  const byPhone = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.phone, identifier))
    .limit(1);
  return byPhone[0] ?? null;
}
// Per-adjustment cap, matching the top-up cap: no single admin add/set
// (and no single QR send) moves more than ₹50,000 of test money.
const ADJUST_MAX = 50_000;

// Claim window state for a user: how many claims (withdrawal rows) fall in
// the rolling last 12 hours, the effective limit (admin-set or default),
// and when the next claim frees up if the limit is hit. Counted
// server-side from the withdrawals table — the same rows the admin
// console counts, so both sides always agree.
async function claimInfo(
  db: Db | Tx,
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
        inArray(schema.withdrawals.status, ["processing", "approved", "paid"]),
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
  // Explicit IST: the server runs in UTC, and without a timeZone this
  // printed the UTC time (09:00 IST showed as "03:30 am").
  return new Date(ms).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

async function requireAdmin(db: Db, token: string): Promise<string> {
  if (!token) {
    throw new Error("Admin session required. Sign in again to open the admin console.");
  }
  const rows = await db
    .select()
    .from(schema.adminSessions)
    .where(eq(schema.adminSessions.tokenHash, hashBearerToken(token)))
    .limit(1);
  const session = rows[0];
  if (!session || session.revokedAt !== null || session.expiresAt <= Date.now()) {
    throw new Error("Admin session expired. Sign in again to open the admin console.");
  }
  return `admin:${actorKeyForToken(token)}`;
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

  const cleanPassword = profile.password;
  if (cleanPassword) {
    const passwordError = validateNewPassword(cleanPassword);
    if (passwordError) throw new Error(passwordError);
  }
  const newPasswordHash = cleanPassword ? await hashPassword(cleanPassword) : "";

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
        passwordHash: newPasswordHash,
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
      body: "Your account was created. Add money to your Deposit Amount by QR transfer (₹50–₹50,000 per transfer) and play your first round. Deposits go to your Deposit Amount — playable, but never claimable. Winnings land in your Winning Amount, the only money you can claim.",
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
      patch.passwordHash = newPasswordHash;
    }
    await db
      .update(schema.users)
      .set(patch)
      .where(eq(schema.users.id, user.id));
    user = { ...user, ...patch };
  }

  const token = randomBearerToken("sess");
  await db.insert(schema.sessions).values({
    tokenHash: hashBearerToken(token),
    userId: user.id,
    createdAt: now,
    expiresAt: now + PLAYER_SESSION_TTL_MS,
    revokedAt: null,
    lastSeenAt: now,
  });
  return { token, user: toUserShape(user) };
}

const gameShape = z.enum(["sangam", "chetak", "super"]);
const roundSummaryShape = z.object({
  id: z.number(),
  game: gameShape,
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
        myReturn += b.stake * WIN_MULTIPLIER;
      }
    }
  }
  return {
    id: round.id,
    game: round.game as GameId,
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

async function roundSummaries(
  db: Db,
  rounds: (typeof schema.rounds.$inferSelect)[],
  userId: number | null,
) {
  if (rounds.length === 0) return [];
  const rows = await db
    .select({
      roundId: schema.bets.roundId,
      digit: schema.bets.digit,
      entries: sql<number>`count(*)::int`,
      stake: sql<number>`coalesce(sum(${schema.bets.stake}),0)::int`,
      myEntries: sql<number>`count(*) filter (where ${schema.bets.userId} = ${userId ?? -1})::int`,
      myStake: sql<number>`coalesce(sum(${schema.bets.stake}) filter (where ${schema.bets.userId} = ${userId ?? -1}),0)::int`,
    })
    .from(schema.bets)
    .where(inArray(schema.bets.roundId, rounds.map((r) => r.id)))
    .groupBy(schema.bets.roundId, schema.bets.digit);
  const byRound = new Map<number, typeof rows>();
  for (const row of rows) {
    const list = byRound.get(row.roundId) ?? [];
    list.push(row);
    byRound.set(row.roundId, list);
  }
  return rounds.map((round) => {
    const counts = new Array<number>(10).fill(0);
    let myStake = 0;
    let myReturn = 0;
    for (const row of byRound.get(round.id) ?? []) {
      counts[row.digit] = row.entries;
      myStake += row.myStake;
      if (round.finalDigit !== null && row.digit === round.finalDigit) {
        myReturn += row.myStake * WIN_MULTIPLIER;
      }
    }
    return {
      id: round.id,
      game: round.game as GameId,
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
  });
}

const roundHistoryShape = z.object({
  id: z.number(),
  game: gameShape,
  autoDigit: z.number().nullable(),
  finalDigit: z.number().nullable(),
  overridden: z.boolean(),
  counts: z.array(z.number()),
  totalEntries: z.number(),
  totalPool: z.number(),
  payoutTotal: z.number(),
  startsAt: z.number(),
  drawAt: z.number(),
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
    game: round.game as GameId,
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
    startsAt: round.startsAt,
    drawAt: drawAtOf(round),
    settledAt: round.settledAt,
  };
}

async function roundHistoryRows(db: Db, rounds: (typeof schema.rounds.$inferSelect)[]) {
  if (rounds.length === 0) return [];
  const rows = await db.select({
    roundId: schema.bets.roundId, digit: schema.bets.digit,
    entries: sql<number>`count(*)::int`,
  }).from(schema.bets)
    .where(inArray(schema.bets.roundId, rounds.map((r) => r.id)))
    .groupBy(schema.bets.roundId, schema.bets.digit);
  const byRound = new Map<number, number[]>();
  for (const row of rows) {
    const counts = byRound.get(row.roundId) ?? new Array<number>(10).fill(0);
    counts[row.digit] = row.entries;
    byRound.set(row.roundId, counts);
  }
  return rounds.map((round) => ({
    id: round.id,
    game: round.game as GameId,
    autoDigit: round.autoDigit,
    finalDigit: round.finalDigit,
    overridden: round.overrideDigit !== null && round.finalDigit !== null && round.overrideDigit !== round.autoDigit,
    counts: byRound.get(round.id) ?? new Array<number>(10).fill(0),
    totalEntries: round.totalEntries,
    totalPool: round.totalPool,
    payoutTotal: round.payoutTotal,
    startsAt: round.startsAt,
    drawAt: drawAtOf(round),
    settledAt: round.settledAt,
  }));
}

const okResponse = z.object({ ok: z.literal(true) });

// Deterministic history digit for the Daily Result Chart: one digit
// 0–9 per (IST date, game, slot). FNV-1a hash of the key plus a
// splitmix-style finalizer, so the same date always yields the same
// digits for every viewer and reload, different dates differ, and
// the digits spread across 0–9. Pure function, no DB writes: the
// rounds table keeps only real rounds.
function historyDigit(dateISO: string, game: string, slotIndex: number): number {
  const key = `${dateISO}|${game}|${slotIndex}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x45d9f3b);
  h ^= h >>> 16;
  return (h >>> 0) % 10;
}

export const Actions = {
  // ------------------------------------------------------------------
  // Player view actions
  // ------------------------------------------------------------------

  requestOtp: defineAction({
    description:
      "Creates a purpose-bound OTP for a mobile number. Only an HMAC hash is stored. The code is returned only when EXPOSE_TEST_OTP=1 in a non-production test environment; otherwise demoCode is empty and delivery is external.",
    request: z.object({
      phone: z
        .string()
        .trim()
        .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number"),
      purpose: z.enum(["login", "reset"]).default("login"),
    }),
    response: z.object({
      demoCode: z.string(),
      expiresInSec: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const key = `${args.purpose}:${args.phone}`;
      const hits = pruneHits(otpRequestHits, key, OTP_REQUEST_WINDOW_MS, now);
      if (hits.length >= OTP_REQUEST_MAX) {
        throw new Error("Too many OTP requests for this number. Please wait a few minutes and try again.");
      }
      const recent = await db
        .select()
        .from(schema.otpCodes)
        .where(
          and(
            eq(schema.otpCodes.phone, args.phone),
            eq(schema.otpCodes.purpose, args.purpose),
            gte(schema.otpCodes.createdAt, now - OTP_REQUEST_WINDOW_MS),
          ),
        )
        .orderBy(desc(schema.otpCodes.id));
      if (recent.length >= OTP_REQUEST_MAX) {
        throw new Error("Too many OTP requests for this number. Please wait a few minutes and try again.");
      }
      const latest = recent[0];
      if (latest && now - latest.createdAt < OTP_RESEND_COOLDOWN_MS) {
        throw new Error("Please wait 30 seconds before requesting another OTP.");
      }
      hits.push(now);
      const code = randomOtpCode();
      await db.transaction(async (tx) => {
        // Replacement invalidates every older unconsumed code for the
        // same phone+purpose before the new hash is inserted.
        await tx
          .update(schema.otpCodes)
          .set({ consumed: 1, consumedAt: now })
          .where(
            and(
              eq(schema.otpCodes.phone, args.phone),
              eq(schema.otpCodes.purpose, args.purpose),
              eq(schema.otpCodes.consumed, 0),
            ),
          );
        await tx.insert(schema.otpCodes).values({
          phone: args.phone,
          purpose: args.purpose,
          codeHash: hashOtp(args.phone, args.purpose, code),
          expiresAt: now + OTP_TTL_MS,
          consumed: 0,
          attempts: 0,
          consumedAt: null,
          createdAt: now,
        });
      });
      return {
        demoCode: exposeTestOtp() ? code : "",
        expiresInSec: OTP_TTL_MS / 1000,
      };
    },
  }),

  verifyOtp: defineAction({
    description:
      "Atomically verifies and consumes a login OTP and returns a player session token plus the user (creating the user on first login). For the one admin mobile number, a verified OTP instead returns a hashed-at-rest one-time grant and no session yet.",
    request: z.object({
      phone: z
        .string()
        .trim()
        .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number"),
      code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit OTP"),
      name: z.string().trim().max(60).default(""),
      upiId: z.string().trim().max(60).default(""),
      password: z.string().max(MAX_PASSWORD_LENGTH).default(""),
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
      if (args.password) {
        const passwordError = validateNewPassword(args.password);
        if (passwordError) throw new Error(passwordError);
      }
      const priorFails = pruneHits(otpFailHits, args.phone, OTP_FAIL_WINDOW_MS, now);
      if (priorFails.length >= OTP_FAIL_MAX) {
        throw new Error("Too many wrong OTP attempts for this number. Please wait a few minutes and request a new code.");
      }
      const consumed = await consumeOtp(db, args.phone, "login", args.code, now);
      if (!consumed) {
        priorFails.push(now);
        throw new Error("Wrong or expired OTP. Request a new code and try again.");
      }
      otpFailHits.delete(args.phone);

      if (args.phone === ADMIN_PHONE) {
        const grant = randomBearerToken("grant");
        await db.insert(schema.adminGrants).values({
          tokenHash: hashBearerToken(grant),
          createdAt: now,
          expiresAt: now + ADMIN_GRANT_TTL_MS,
          attempts: 0,
          consumedAt: null,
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
      "Logs in with mobile number and password and returns a session token plus the user. Errors are generic to avoid account enumeration; legacy password hashes upgrade to Argon2id after a successful login.",
    request: z.object({
      phone: z
        .string()
        .trim()
        .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number"),
      password: z.string().min(1, "Enter your password").max(MAX_PASSWORD_LENGTH),
    }),
    response: z.object({
      token: z.string(),
      user: userShape,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const genericError = () =>
        new Error("Invalid mobile number or password. Please try again, or use Forgot password.");
      if (args.phone === ADMIN_PHONE) throw genericError();
      const fails = pruneHits(passwordFailHits, args.phone, PASSWORD_FAIL_WINDOW_MS, now);
      if (fails.length >= PASSWORD_FAIL_MAX) {
        throw new Error("Too many password attempts. Please wait a few minutes and try again.");
      }
      const rows = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.phone, args.phone))
        .limit(1);
      const user = rows[0];
      const verified = user
        ? await verifyPassword(args.password, user.passwordHash)
        : { ok: false, needsUpgrade: false };
      if (!user || !verified.ok) {
        fails.push(now);
        throw genericError();
      }
      passwordFailHits.delete(args.phone);
      const patch: { lastLoginAt: number; passwordHash?: string } = {
        lastLoginAt: now,
      };
      if (verified.needsUpgrade) {
        // Existing short legacy passwords are not reset. Their verified
        // password is rehashed with Argon2id; the minimum-length rule
        // applies when a new password is created/reset.
        patch.passwordHash = await hashLegacyPasswordForUpgrade(args.password);
      }
      await db
        .update(schema.users)
        .set(patch)
        .where(eq(schema.users.id, user.id));
      const token = randomBearerToken("sess");
      await db.insert(schema.sessions).values({
        tokenHash: hashBearerToken(token),
        userId: user.id,
        createdAt: now,
        expiresAt: now + PLAYER_SESSION_TTL_MS,
        revokedAt: null,
        lastSeenAt: now,
      });
      return { token, user: toUserShape({ ...user, ...patch }) };
    },
  }),

  resetPassword: defineAction({
    description:
      "Resets the account password after atomically consuming a reset-purpose OTP. Revokes all existing player sessions. Errors are generic to avoid account enumeration.",
    request: z.object({
      phone: z
        .string()
        .trim()
        .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number"),
      code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit OTP"),
      newPassword: z
        .string()
        .min(8, "Password must be at least 8 characters")
        .max(MAX_PASSWORD_LENGTH),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const passwordError = validateNewPassword(args.newPassword);
      if (passwordError) throw new Error(passwordError);
      const newPasswordHash = await hashPassword(args.newPassword);
      const genericError = () =>
        new Error("Wrong or expired OTP. Request a new code and try again.");
      await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(schema.users)
          .where(eq(schema.users.phone, args.phone))
          .limit(1)
          .for("update");
        const user = rows[0];
        const consumed = await consumeOtpTx(tx, args.phone, "reset", args.code, now);
        if (!user || !consumed) throw genericError();
        await tx
          .update(schema.users)
          .set({ passwordHash: newPasswordHash })
          .where(eq(schema.users.id, user.id));
        await tx
          .update(schema.sessions)
          .set({ revokedAt: now })
          .where(
            and(
              eq(schema.sessions.userId, user.id),
              sql`${schema.sessions.revokedAt} IS NULL`,
            ),
          );
        await notifyStmt(
          tx,
          user.id,
          "account",
          "Password reset",
          "Your account password was reset and previous sessions were signed out. If this wasn't you, reset it again right away from the login popup.",
          now,
        );
      });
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
        .update(schema.sessions)
        .set({ revokedAt: Date.now() })
        .where(eq(schema.sessions.tokenHash, hashBearerToken(args.token)));
      return { ok: true };
    },
  }),

  getOperationStatus: defineAction({
    description:
      "Returns the committed result of a previously submitted idempotent operation for the authenticated player/admin actor, by scope and idempotency key. Use after a timeout or lost response: completed returns the original result JSON; not_found means no committed operation exists for that actor/key yet, so retrying the original request with the same key is safe and executes at most once.",
    request: z.object({
      token: z.string().min(1),
      scope: z.enum([
        "place_buy", "request_withdrawal", "qr_send", "admin_qr_send",
        "adjust_balance", "admin_claim_action", "set_override",
        "clear_override", "send_broadcast", "set_claim_limit",
      ]),
      idempotencyKey: z.string().trim().min(8).max(128),
    }),
    response: z.object({
      status: z.enum(["completed", "not_found"]),
      scope: z.string(),
      idempotencyKey: z.string(),
      resultJson: z.string().nullable(),
      createdAt: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Resolve the same actor key the mutation used. Admin scopes
      // require a valid admin session; player scopes a player session.
      const adminScopes = new Set([
        "admin_qr_send", "adjust_balance", "admin_claim_action",
        "set_override", "clear_override", "send_broadcast", "set_claim_limit",
      ]);
      let actorKey: string;
      if (adminScopes.has(args.scope)) {
        actorKey = await requireAdmin(db, args.token);
      } else {
        const user = await userForToken(db, args.token);
        if (!user) throw new Error("Log in to check this operation.");
        actorKey = `user:${user.id}`;
      }
      const rows = await db.select().from(schema.idempotencyKeys)
        .where(and(
          eq(schema.idempotencyKeys.scope, args.scope),
          eq(schema.idempotencyKeys.actorKey, actorKey),
          eq(schema.idempotencyKeys.key, args.idempotencyKey),
        ))
        .limit(1);
      const row = rows[0];
      if (!row || !row.resultJson) {
        return {
          status: "not_found" as const,
          scope: args.scope,
          idempotencyKey: args.idempotencyKey,
          resultJson: null,
          createdAt: row?.createdAt ?? null,
        };
      }
      return {
        status: "completed" as const,
        scope: args.scope,
        idempotencyKey: args.idempotencyKey,
        resultJson: row.resultJson,
        createdAt: row.createdAt,
      };
    },
  }),

  getState: defineAction({
    description:
      "Returns the live game state for the Player view: the current 30-minute draw slot (same draw ID, timer and result for all three games), per-game per-digit entry counts, the caller's entries this draw, and recent settled draws. Plain results only — no swap/override data is ever included. Outside 09:00-21:00 IST draws are closed and nextDrawAt is the next 09:00 draw.",
    request: z.object({ token: z.string().default("") }),
    response: z.object({
      serverNow: z.number(),
      phase: z.enum(["betting", "locked", "result", "closed"]),
      drawsOpen: z.boolean(),
      betPrice: z.number(),
      winMultiplier: z.number(),
      winPerEntry: z.number(),
      drawId: z.string().nullable(),
      drawAt: z.number().nullable(),
      nextDrawAt: z.number(),
      games: z.array(
        z.object({
          game: gameShape,
          name: z.string(),
          sub: z.string(),
          round: z.object({
            id: z.number(),
            startsAt: z.number(),
            endsAt: z.number(),
            resultEndsAt: z.number(),
            drawAt: z.number(),
            counts: z.array(z.number()),
            stakes: z.array(z.number()),
            totalEntries: z.number(),
            totalPool: z.number(),
          }).nullable(),
          myEntries: z.array(
            z.object({ digit: z.number(), entries: z.number(), stake: z.number() }),
          ),
          lastResult: roundSummaryShape.nullable(),
        }),
      ),
      myBalance: z.number().nullable(),
      myDepositBalance: z.number().nullable(),
      myWinningBalance: z.number().nullable(),
      history: z.array(roundSummaryShape),
      // Distinct draw times (epoch ms, IST :00/:30) of every draw
      // declared so far today — the schedule grid's source of truth.
      // history above is capped at 8 rounds (≈ the last 3 slots) and
      // getLastResults is login-gated, so neither can drive the grid:
      // guests saw only the last 3 slots DECLARED and the rest UPCOMING.
      declaredDrawAts: z.array(z.number()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      // Settle first, then read the user, so a win credited by this very
      // call is already in the balance we return.
      const sync = await syncRounds(db, now);
      const sessionUser = await userSessionForToken(db, args.token);
      const user = sessionUser?.user ?? null;
      if (user && (sessionUser?.lastSeenAt ?? 0) <= now - 60_000) {
        await touchPresence(db, args.token, now);
      }
      const todayParts = istParts(now);
      const todayDayStartUtc =
        Date.UTC(todayParts.y, todayParts.m, todayParts.d) - IST_OFFSET_MS;
      const slotStarts: number[] = [];
      for (let min = DRAW_START_MIN; min <= DRAW_END_MIN; min += 30) {
        slotStarts.push(todayDayStartUtc + (min - 27) * 60_000);
      }
      const currentRoundIds = sync.rounds.map((r) => r.id);
      // Independent reads in parallel; no private data is cached.
      const [settled, declaredRows, visibleRows] = await Promise.all([
        db.select().from(schema.rounds)
          .where(eq(schema.rounds.status, "settled"))
          .orderBy(desc(schema.rounds.id)).limit(8),
        db.select({ startsAt: schema.rounds.startsAt }).from(schema.rounds)
          .where(and(
            eq(schema.rounds.status, "settled"),
            inArray(schema.rounds.startsAt, slotStarts),
          )),
        currentRoundIds.length === 0
          ? Promise.resolve([] as { roundId: number; digit: number; entries: number; stake: number; myEntries: number; myStake: number }[])
          : db.select({
              roundId: schema.bets.roundId,
              digit: schema.bets.digit,
              entries: sql<number>`count(*)::int`,
              stake: sql<number>`coalesce(sum(${schema.bets.stake}),0)::int`,
              myEntries: sql<number>`count(*) filter (where ${schema.bets.userId} = ${user?.id ?? -1})::int`,
              myStake: sql<number>`coalesce(sum(${schema.bets.stake}) filter (where ${schema.bets.userId} = ${user?.id ?? -1}),0)::int`,
            }).from(schema.bets)
            .where(and(
              inArray(schema.bets.roundId, currentRoundIds),
              lte(schema.bets.createdAt, now),
            ))
            .groupBy(schema.bets.roundId, schema.bets.digit),
      ]);
      const summaries = await roundSummaries(db, settled, user?.id ?? null);
      const declaredDrawAts = [
        ...new Set(declaredRows.map((r) => r.startsAt + BETTING_MS + BET_LOCK_MS)),
      ].sort((a, b) => a - b);
      const visibleByRound = new Map<number, typeof visibleRows>();
      for (const row of visibleRows) {
        const list = visibleByRound.get(row.roundId) ?? [];
        list.push(row);
        visibleByRound.set(row.roundId, list);
      }
      const games = GAMES.map((game) => {
        const round = roundForGame(sync, game) ?? null;
        const counts = new Array<number>(10).fill(0);
        const stakes = new Array<number>(10).fill(0);
        const myEntries: { digit: number; entries: number; stake: number }[] = [];
        let totalEntries = 0;
        let totalPool = 0;
        if (round) {
          for (const row of visibleByRound.get(round.id) ?? []) {
            counts[row.digit] = row.entries;
            stakes[row.digit] = row.stake;
            totalEntries += row.entries;
            totalPool += row.stake;
            if (row.myEntries > 0) {
              myEntries.push({ digit: row.digit, entries: row.myEntries, stake: row.myStake });
            }
          }
          myEntries.sort((a, b) => a.digit - b.digit);
        }
        return {
          game,
          name: GAME_META[game].name,
          sub: GAME_META[game].sub,
          round: round ? {
            id: round.id,
            startsAt: round.startsAt,
            endsAt: round.endsAt,
            resultEndsAt: round.resultEndsAt,
            drawAt: drawAtOf(round),
            counts,
            stakes,
            totalEntries,
            totalPool,
          } : null,
          myEntries,
          lastResult: summaries.find((x) => x.game === game) ?? null,
        };
      });

      return {
        serverNow: now,
        phase: sync.phase,
        drawsOpen: sync.slot !== null,
        betPrice: BET_RUPEES,
        winMultiplier: WIN_MULTIPLIER,
        winPerEntry: WIN_PER_ENTRY,
        drawId: sync.slot?.drawId ?? null,
        drawAt: sync.slot?.drawAt ?? null,
        nextDrawAt: sync.nextDrawAt,
        games,
        myBalance: user ? user.depositBalance + user.winningBalance : null,
        myDepositBalance: user ? user.depositBalance : null,
        myWinningBalance: user ? user.winningBalance : null,
        history: summaries,
        declaredDrawAts,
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
      const results = await roundSummaries(db, settled, user?.id ?? null);
      return { results, totalKept: results.length, limit: 100 };
    },
  }),

  // Daily Result Chart page: public (no login) results for one IST
  // date. Returns all 25 draw slots (09:00–21:00 IST, every 30 min)
  // with each game's declared result digit, or null for a slot with no
  // result to show. Real stored rounds win wherever they exist. For
  // dates in the last 7 years, a slot with no stored round gets a
  // deterministic seeded digit (see historyDigit) — the same date
  // always shows the same digits for every viewer and reload, and
  // nothing is written to the rounds table, which keeps only real
  // rounds. Slots whose draw has not happened yet, future dates and
  // dates older than 7 years stay null ("—" on the page).
  getResultsByDate: defineAction({
    description:
      "Returns the declared result digit per game for all 25 draw slots of one IST date (09:00–21:00, every 30 minutes). No login needed. Real stored results where they exist; past dates in the last 7 years are filled with deterministic seeded digits where no round is stored; future dates, un-drawn slots and dates older than 7 years return null.",
    request: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD") }),
    response: z.object({
      date: z.string(),
      slots: z.array(
        z.object({
          drawAt: z.number(),
          sangam: z.number().nullable(),
          chetak: z.number().nullable(),
          super: z.number().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [y, m, d] = args.date.split("-").map(Number);
      if (!y || !m || !d || m < 1 || m > 12 || d < 1 || d > 31 || y < 1900 || y > 2100) {
        throw new Error("That date is not valid. Pick a date between 1900 and 2100.");
      }
      // Reject impossible calendar dates (e.g. 2026-02-30).
      const check = new Date(Date.UTC(y, m - 1, d));
      if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
        throw new Error("That date does not exist on the calendar.");
      }
      const now = Date.now();
      // Settle any past-due slot first (only affects today's slots).
      await syncRounds(db, now);
      const dayStartUtc = Date.UTC(y, m - 1, d) - IST_OFFSET_MS;
      const slotStarts: number[] = [];
      for (let min = DRAW_START_MIN; min <= DRAW_END_MIN; min += 30) {
        slotStarts.push(dayStartUtc + (min - 27) * 60_000);
      }
      const rows = await db
        .select()
        .from(schema.rounds)
        .where(
          and(
            eq(schema.rounds.status, "settled"),
            inArray(schema.rounds.startsAt, slotStarts),
          ),
        );
      const byKey = new Map<string, number>();
      for (const r of rows) {
        if (r.finalDigit !== null && r.finalDigit !== undefined) {
          byKey.set(`${r.startsAt}:${r.game}`, r.finalDigit);
        }
      }
      // 7-year history window: today (IST) back to the same month/day
      // 7 years ago (Feb 29 clamps to Feb 28). String compare works
      // for YYYY-MM-DD dates.
      const today = istParts(now);
      const todayISO = `${today.y}-${String(today.m + 1).padStart(2, "0")}-${String(today.d).padStart(2, "0")}`;
      let wsD = today.d;
      const wsCheck = new Date(Date.UTC(today.y - 7, today.m, wsD));
      if (wsCheck.getUTCDate() !== wsD) wsD = 28;
      const windowStartISO = `${today.y - 7}-${String(today.m + 1).padStart(2, "0")}-${String(wsD).padStart(2, "0")}`;
      const inWindow = args.date >= windowStartISO && args.date <= todayISO;
      const games: ("sangam" | "chetak" | "super")[] = ["sangam", "chetak", "super"];
      const slots = slotStarts.map((startsAt, i) => {
        const drawAt = startsAt + BETTING_MS + BET_LOCK_MS;
        const slot: { drawAt: number; sangam: number | null; chetak: number | null; super: number | null } = {
          drawAt,
          sangam: byKey.get(`${startsAt}:sangam`) ?? null,
          chetak: byKey.get(`${startsAt}:chetak`) ?? null,
          super: byKey.get(`${startsAt}:super`) ?? null,
        };
        // Fill history only for slots already drawn (drawAt < now) in
        // the 7-year window, where no real round exists. A draw that
        // has not happened yet stays "—": its number must not appear
        // before the draw, and must not flip when the real draw lands.
        if (inWindow && drawAt < now) {
          for (const g of games) {
            if (slot[g] === null) slot[g] = historyDigit(args.date, g, i);
          }
        }
        return slot;
      });
      return { date: args.date, slots };
    },
  }),

  // Type-then-Buy: the player types how many slots they want on each
  // digit (the board's typed boxes), then presses BUY for one game.
  // One call buys every typed digit at once: a single deduction from
  // Deposit Amount first (Winning Amount only for the shortfall), one
  // bet row per slot, one wallet txn. Nothing is deducted when the
  // balance is too low or betting is locked/closed.
  placeBuy: defineAction({
    description:
      "Buys the player's typed selection for one game in the current 30-minute draw: a list of digits with slot counts (typed in the board's digit boxes). The total stake (total slots × ₹11) is deducted once from the Deposit Amount first, and only from the Winning Amount if the Deposit Amount is not enough. A win pays 2× the stake per winning entry into the Winning Amount; a loss keeps the stake. Fails when logged out, nothing is selected, out of funds, draws are closed, or betting has locked.",
    request: z.object({
      token: z.string().min(1),
      game: gameShape,
      items: z
        .array(
          z.object({
            digit: z.number().int().min(0).max(9),
            slots: z.number().int().min(1).max(100),
          }),
        )
        .min(1)
        .max(10),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
    }),
    response: z.object({
      balance: z.number(),
      depositBalance: z.number(),
      winningBalance: z.number(),
      roundId: z.number(),
      game: gameShape,
      items: z.array(
        z.object({ digit: z.number(), slots: z.number() }),
      ),
      totalSlots: z.number(),
      totalStake: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const sync = await syncRounds(db, now);
      const round = roundForGame(sync, args.game);
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in with your mobile number to play.");
      if (!round || sync.phase === "closed") {
        throw new Error("Draws are closed. Draws run every 30 minutes from 09:00 AM to 09:00 PM IST — the next draw is at " + fmtDateTime(sync.nextDrawAt) + ".");
      }
      // One digit at most once per Buy, and a real selection.
      const seen = new Set<number>();
      for (const it of args.items) {
        if (seen.has(it.digit)) throw new Error("Each digit can appear only once in a Buy.");
        seen.add(it.digit);
      }
      const totalSlots = args.items.reduce((a, it) => a + it.slots, 0);
      if (totalSlots < 1) throw new Error("Type how many slots you want on a digit first, then press BUY.");
      const totalStake = totalSlots * BET_RUPEES;
      const picked = args.items
        .map((it) => `${it.slots} on digit ${it.digit}`)
        .join(", ");

      // Idempotency key first, then the atomic draw lock, then the
      // wallet lock. A retry with the same key/payload returns the
      // original result; the debit, entries and ledger commit together.
      const result = await runIdempotent(
        db,
        {
          scope: "place_buy",
          actorKey: `user:${user.id}`,
          idempotencyKey: args.idempotencyKey,
          payload: { game: args.game, items: args.items },
          now,
        },
        async (tx, idempotencyKey) => {
          const lockedRound = await lockRound(tx, round.id);
          const lockedAt = Date.now();
          if (
            !lockedRound ||
            lockedRound.game !== args.game ||
            lockedRound.status !== "open" ||
            lockedAt >= lockedRound.endsAt
          ) {
            throw new Error("Betting has locked for this draw. Wait for the next draw.");
          }
          const lockedUser = await lockUser(tx, user.id);
          if (!lockedUser) throw new Error("Log in with your mobile number to play.");
          const total = lockedUser.depositBalance + lockedUser.winningBalance;
          if (total < totalStake) {
            throw new Error(
              `Not enough balance for ${totalSlots} ${totalSlots === 1 ? "entry" : "entries"} (₹${totalStake}). Your balance is ₹${total} — deposit money in Wallet to keep playing. Nothing was deducted.`,
            );
          }
          // Deposit Amount first; Winning Amount only covers the shortfall.
          const fromDeposit = Math.min(lockedUser.depositBalance, totalStake);
          const fromWinning = totalStake - fromDeposit;
          const debited = await applyWalletDelta(tx, {
            user: lockedUser,
            depositDelta: -fromDeposit,
            winningDelta: -fromWinning,
            kind: "bet",
            ref: `round_${lockedRound.id}`,
            note:
              fromWinning > 0
                ? `${totalSlots} ${totalSlots === 1 ? "entry" : "entries"} (${picked}) — ${gameName(args.game)} draw #${lockedRound.id} (₹${totalStake}; ₹${fromDeposit} from Deposit Amount + ₹${fromWinning} from Winning Amount)`
                : `${totalSlots} ${totalSlots === 1 ? "entry" : "entries"} (${picked}) — ${gameName(args.game)} draw #${lockedRound.id} (₹${totalStake})`,
            now: lockedAt,
            idempotencyKey,
            actorType: "player",
            actorId: `user:${user.id}`,
            reason: "BUY entry",
          });
          await tx.insert(schema.bets).values(
            args.items.flatMap((it) =>
              Array.from({ length: it.slots }, () => ({
                roundId: lockedRound.id,
                game: args.game,
                userId: lockedUser.id,
                digit: it.digit,
                stake: BET_RUPEES,
                isCrowd: 0,
                createdAt: lockedAt,
              })),
            ),
          );
          return {
            balance: debited.balanceAfter,
            depositBalance: debited.depositAfter,
            winningBalance: debited.winningAfter,
            roundId: lockedRound.id,
            game: args.game,
            items: args.items,
            totalSlots,
            totalStake,
          };
        },
      );
      ctx.invalidateQueries();
      return result;
    },
  }),

  topUp: defineAction({
    description:
      "DISABLED: manual top-up was removed from the player site — Deposit Amount is added only by QR transfer (player-to-player qrSend, or admin adminQrSend / adjustBalance). Any call to this action is rejected.",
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
      throw new Error(
        "Manual top-up is disabled — add Deposit Amount by QR transfer only.",
      );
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
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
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
      receiptId: z.string(),
      receiptPdfBase64: z.string(),
      receiptQrPayload: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in first to claim your winnings.");
      const result = await runIdempotent(
        db,
        {
          scope: "request_withdrawal",
          actorKey: `user:${user.id}`,
          idempotencyKey: args.idempotencyKey,
          payload: { amount: args.amount, upiId: args.upiId },
          now,
        },
        async (tx, idempotencyKey) => {
          // Lock the wallet before checking balance or the rolling claim
          // limit, so concurrent claims serialise on this user row.
          const lockedUser = await lockUser(tx, user.id);
          if (!lockedUser) throw new Error("Log in first to claim your winnings.");
          if (lockedUser.winningBalance <= CLAIM_MIN_WINNING) {
            throw new Error(
              `Claims open only when your Winning Amount is more than ₹${CLAIM_MIN_WINNING}. Your Winning Amount is ₹${lockedUser.winningBalance} — you need ₹${CLAIM_MIN_WINNING + 1 - lockedUser.winningBalance} more in winnings before you can claim. Your Deposit Amount (₹${lockedUser.depositBalance}) can never be claimed, no matter how large it is.`,
            );
          }
          const info = await claimInfo(tx, lockedUser, now);
          if (info.claimsUsed >= info.claimsLimit) {
            throw new Error(
              `Claim limit reached: you have used ${info.claimsUsed} of ${info.claimsLimit} claims in the last 12 hours. Your next claim becomes available at ${info.nextClaimAt ? fmtDateTime(info.nextClaimAt) : "later"} (when your oldest claim in the window is 12 hours old).`,
            );
          }
          if (args.amount > lockedUser.winningBalance) {
            throw new Error(
              `You can claim only from your Winning Amount (₹${lockedUser.winningBalance}). Your Deposit Amount (₹${lockedUser.depositBalance}) can never be claimed or withdrawn.`,
            );
          }
          const ref = randomRef("pout");
          const receiptId = `EW-${now.toString(36).toUpperCase()}-${randomBytes(4).toString("hex").toUpperCase()}`;
          const qrToken = randomBytes(32).toString("base64url");
          // Debit + immutable ledger first, then create the claim linked
          // to that exact ledger row. All of it is one transaction: any
          // failure rolls back wallet, ledger, claim, event and
          // idempotency record together.
          const debited = await applyWalletDelta(tx, {
            user: lockedUser,
            winningDelta: -args.amount,
            kind: "withdraw",
            ref,
            note: `Claim from Winning Amount to ${args.upiId}`,
            now,
            idempotencyKey,
            actorType: "player",
            actorId: `user:${lockedUser.id}`,
            reason: "Winning Amount claim",
          });
          const inserted = await tx
            .insert(schema.withdrawals)
            .values({
              userId: lockedUser.id,
              amount: args.amount,
              upiId: args.upiId,
              status: "processing",
              ref,
              idempotencyKey,
              walletTxnId: debited.ledgerId,
              createdAt: now,
              paidAt: null,
              receiptId,
              qrTokenHash: receiptTokenHash(qrToken),
              receiptExpiresAt: now + RECEIPT_TTL_MS,
            })
            .returning();
          const w = inserted[0];
          if (!w) throw new Error("Could not start the withdrawal");
          await recordClaimEvent(
            tx,
            w,
            "create",
            "",
            "processing",
            "player",
            `user:${lockedUser.id}`,
            "Winning Amount claim",
            `${idempotencyKey}:create`,
            now,
          );
          await tx
            .update(schema.users)
            .set({ upiId: args.upiId })
            .where(eq(schema.users.id, lockedUser.id));
          const claimsUsedNow = info.claimsUsed + 1;
          await notifyStmt(
            tx,
            lockedUser.id,
            "withdraw_processing",
            `Claim processing: ₹${args.amount}`,
            `Your claim of ₹${args.amount} from your Winning Amount to ${args.upiId} is Processing. It will flip to Paid in a few seconds. Ref ${ref}. Claims used in the last 12 hours: ${claimsUsedNow} of ${info.claimsLimit}.`,
            now,
          );
          return {
            balance: debited.balanceAfter,
            depositBalance: debited.depositAfter,
            winningBalance: debited.winningAfter,
            withdrawalId: w.id,
            ref,
            status: "processing",
            claimsUsed: claimsUsedNow,
            claimsLimit: info.claimsLimit,
            receiptId,
            receiptPdfBase64: buildReceiptPdf({
              receiptId,
              playerName: lockedUser.name,
              playerMaskedId: maskedPlayerId(lockedUser),
              amount: args.amount,
              createdAt: now,
              statusLabel: receiptStatusLabel("processing"),
              qrPayload: `endingworld:receipt:${receiptId}:${qrToken}`,
            }).toString("base64"),
            receiptQrPayload: `endingworld:receipt:${receiptId}:${qrToken}`,
          };
        },
      );
      ctx.invalidateQueries();
      return result;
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
          receiptId: z.string().nullable(),
          statusLabel: z.string(),
          collectedAt: z.number().nullable(),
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
          receiptId: w.receiptId,
          statusLabel: receiptStatusLabel(w.status),
          collectedAt: w.collectedAt,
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
      "Player branch of the post-OTP choice for the admin mobile number: atomically consumes the hashed one-time grant and issues a normal player session.",
    request: z.object({
      grant: z.string().min(1, "This sign-in has expired. Log in again."),
      name: z.string().trim().max(60).default(""),
      upiId: z.string().trim().max(60).default(""),
      password: z.string().max(MAX_PASSWORD_LENGTH).default(""),
    }),
    response: z.object({
      token: z.string(),
      user: userShape,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      if (args.password) {
        const passwordError = validateNewPassword(args.password);
        if (passwordError) throw new Error(passwordError);
      }
      const grantHash = hashBearerToken(args.grant);
      const consumed = await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(schema.adminGrants)
          .where(eq(schema.adminGrants.tokenHash, grantHash))
          .limit(1)
          .for("update");
        const grant = rows[0];
        if (!grant || grant.consumedAt !== null || grant.expiresAt <= now) return false;
        const updated = await tx
          .update(schema.adminGrants)
          .set({ consumedAt: now })
          .where(
            and(
              eq(schema.adminGrants.tokenHash, grantHash),
              sql`${schema.adminGrants.consumedAt} IS NULL`,
            ),
          )
          .returning({ tokenHash: schema.adminGrants.tokenHash });
        return updated.length === 1;
      });
      if (!consumed) {
        throw new Error("This sign-in has expired. Log in again to continue.");
      }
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
      "Admin branch of the post-OTP choice: atomically consumes the hashed one-time grant only when the server-side admin password is correct, then issues a hashed-at-rest admin session. Wrong attempts are counted on the grant row; the 5th consumes it.",
    request: z.object({
      grant: z.string().min(1, "Entry expired. Log in again."),
      password: z.string().min(1, "Enter the password").max(MAX_PASSWORD_LENGTH),
    }),
    response: z.object({ ok: z.literal(true), token: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; token: string }> {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const grantHash = hashBearerToken(args.grant);
      const token = randomBearerToken("adm");
      const outcome = await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(schema.adminGrants)
          .where(eq(schema.adminGrants.tokenHash, grantHash))
          .limit(1)
          .for("update");
        const grant = rows[0];
        if (!grant || grant.consumedAt !== null || grant.expiresAt <= now) {
          return "expired" as const;
        }
        if (!constantTimeEqual(args.password, ADMIN_PASSWORD)) {
          const attempts = grant.attempts + 1;
          await tx
            .update(schema.adminGrants)
            .set({
              attempts,
              consumedAt: attempts >= CONSOLE_FAIL_MAX ? now : null,
            })
            .where(eq(schema.adminGrants.tokenHash, grantHash));
          return attempts >= CONSOLE_FAIL_MAX
            ? ("locked" as const)
            : ("wrong" as const);
        }
        const updated = await tx
          .update(schema.adminGrants)
          .set({ consumedAt: now })
          .where(
            and(
              eq(schema.adminGrants.tokenHash, grantHash),
              sql`${schema.adminGrants.consumedAt} IS NULL`,
            ),
          )
          .returning({ tokenHash: schema.adminGrants.tokenHash });
        if (updated.length !== 1) return "expired" as const;
        await tx.insert(schema.adminSessions).values({
          tokenHash: hashBearerToken(token),
          createdAt: now,
          expiresAt: now + ADMIN_SESSION_TTL_MS,
          revokedAt: null,
        });
        return "ok" as const;
      });
      if (outcome === "expired") {
        throw new Error("This sign-in has expired. Log in again to continue.");
      }
      if (outcome === "locked") {
        throw new Error("Too many wrong attempts. This sign-in has expired — log in again to continue.");
      }
      if (outcome === "wrong") {
        throw new Error("Incorrect password. Please try again.");
      }
      return { ok: true, token };
    },
  }),

  adminLogout: defineAction({
    description: "Revokes the admin session for the given token.",
    request: z.object({ token: z.string().min(1) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.adminSessions)
        .set({ revokedAt: Date.now() })
        .where(eq(schema.adminSessions.tokenHash, hashBearerToken(args.token)));
      return { ok: true };
    },
  }),

  getAdminState: defineAction({
    description:
      "Returns everything the Admin view shows, all from the same shared database the players use: the current 30-minute draw slot with the same draw ID/timer/result as the Player view, per-game live rounds with countdown and per-digit entry counts, projected auto winner and armed swap per game, round history with swap flags, the swap log, live statistics, the last 100 results, live presence, every registered user with Deposit/Winning amounts and claim-limit state, broadcasts, and withdrawals. Requires an admin session. Outside 09:00-21:00 IST draws are closed and nextDrawAt is the next 09:00 draw.",
    request: z.object({
      token: z.string().min(1),
      userSearch: z.string().trim().max(100).default(""),
      userPage: z.number().int().min(1).max(100000).default(1),
      userPageSize: z.number().int().min(1).max(100).default(100),
    }),
    response: z.object({
      serverNow: z.number(),
      phase: z.enum(["betting", "locked", "result", "closed"]),
      drawsOpen: z.boolean(),
      drawId: z.string().nullable(),
      drawAt: z.number().nullable(),
      nextDrawAt: z.number(),
      games: z.array(
        z.object({
          game: gameShape,
          name: z.string(),
          sub: z.string(),
          round: z.object({
            id: z.number(),
            startsAt: z.number(),
            endsAt: z.number(),
            resultEndsAt: z.number(),
            drawAt: z.number(),
            counts: z.array(z.number()),
            stakes: z.array(z.number()),
            playerCounts: z.array(z.number()),
            crowdCounts: z.array(z.number()),
            totalEntries: z.number(),
            totalPool: z.number(),
            overrideDigit: z.number().nullable(),
            projectedAutoDigit: z.number().nullable(),
          }).nullable(),
        }),
      ),
      lastResult: roundHistoryShape.nullable(),
      history: z.array(roundHistoryShape),
      overrideLog: z.array(
        z.object({
          id: z.number(),
          roundId: z.number(),
          game: gameShape,
          digit: z.number(),
          createdAt: z.number(),
        }),
      ),
      totals: z.object({
        userCount: z.number(),
        walletTotal: z.number(),
        depositHeld: z.number(),
        winningHeld: z.number(),
        roundsSettled: z.number(),
        totalPoolAllTime: z.number(),
        totalPayoutAllTime: z.number(),
        todayPool: z.number(),
        todayPayout: z.number(),
        todayHouse: z.number(),
        finishedDrawsToday: z.number(),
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
          game: gameShape,
          winningDigit: z.number().nullable(),
          totalEntries: z.number(),
          totalPool: z.number(),
          winnersCount: z.number(),
          payoutTotal: z.number(),
          startsAt: z.number(),
          drawAt: z.number(),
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
      usersTotal: z.number(),
      userPage: z.number(),
      userPageSize: z.number(),
      broadcasts: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          message: z.string(),
          audience: z.enum(["all", "logged_in", "winning"]),
          recipientCount: z.number(),
          createdAt: z.number(),
        }),
      ),
      withdrawals: z.array(
        z.object({
          id: z.number(),
          userId: z.number(),
          phone: z.string(),
          name: z.string(),
          amount: z.number(),
          upiId: z.string(),
          status: z.string(),
          ref: z.string(),
          walletTxnId: z.number().nullable(),
          refundWalletTxnId: z.number().nullable(),
          createdAt: z.number(),
          paidAt: z.number().nullable(),
          events: z.array(
            z.object({
              id: z.number(),
              actorType: z.string(),
              actorId: z.string(),
              action: z.string(),
              fromStatus: z.string(),
              toStatus: z.string(),
              reason: z.string(),
              createdAt: z.number(),
            }),
          ),
        }),
      ),
      balanceAdjustments: z.array(
        z.object({
          id: z.number(),
          userId: z.number(),
          phone: z.string(),
          name: z.string(),
          amountType: z.enum(["deposit", "winning"]),
          mode: z.enum(["add", "set"]),
          amount: z.number(),
          previousAmount: z.number(),
          newAmount: z.number(),
          previousDeposit: z.number(),
          newDeposit: z.number(),
          note: z.string(),
          ref: z.string(),
          createdAt: z.number(),
        }),
      ),
      recentBets: z.array(
        z.object({
          id: z.number(),
          userId: z.number(),
          phone: z.string(),
          name: z.string(),
          game: gameShape,
          roundId: z.number(),
          digit: z.number(),
          stake: z.number(),
          roundStatus: z.string(),
          finalDigit: z.number().nullable(),
          createdAt: z.number(),
        }),
      ),
      recentWalletTxns: z.array(
        z.object({
          id: z.number(),
          userId: z.number(),
          phone: z.string(),
          name: z.string(),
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
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const now = Date.now();
      const sync = await syncRounds(db, now);
      await settleWithdrawals(db, now);

      // Per-game live state from one grouped query over current rounds.
      const currentRoundIds = sync.rounds.map((r) => r.id);
      const visibleRows = currentRoundIds.length === 0 ? [] : await db.select({
        roundId: schema.bets.roundId,
        digit: schema.bets.digit,
        entries: sql<number>`count(*)::int`,
        stake: sql<number>`coalesce(sum(${schema.bets.stake}),0)::int`,
        playerEntries: sql<number>`count(*) filter (where ${schema.bets.isCrowd} <> 1)::int`,
        crowdEntries: sql<number>`count(*) filter (where ${schema.bets.isCrowd} = 1)::int`,
      }).from(schema.bets)
        .where(and(inArray(schema.bets.roundId, currentRoundIds), lte(schema.bets.createdAt, now)))
        .groupBy(schema.bets.roundId, schema.bets.digit);
      const playingRows = currentRoundIds.length === 0 ? [] : await db.select({
        userId: schema.bets.userId,
      }).from(schema.bets)
        .where(and(
          inArray(schema.bets.roundId, currentRoundIds),
          lte(schema.bets.createdAt, now),
          ne(schema.bets.isCrowd, 1),
          sql`${schema.bets.userId} IS NOT NULL`,
        ))
        .groupBy(schema.bets.userId);
      const playingIds = new Set(playingRows.map((r) => r.userId).filter((id): id is number => id !== null));
      const visibleByRound = new Map<number, typeof visibleRows>();
      for (const row of visibleRows) {
        const list = visibleByRound.get(row.roundId) ?? [];
        list.push(row);
        visibleByRound.set(row.roundId, list);
      }
      const games = GAMES.map((game) => {
        const round = roundForGame(sync, game) ?? null;
        if (!round) return { game, name: GAME_META[game].name, sub: GAME_META[game].sub, round: null };
        const counts = new Array<number>(10).fill(0);
        const stakes = new Array<number>(10).fill(0);
        const playerCounts = new Array<number>(10).fill(0);
        const crowdCounts = new Array<number>(10).fill(0);
        let totalEntries = 0;
        let totalPool = 0;
        for (const row of visibleByRound.get(round.id) ?? []) {
          counts[row.digit] = row.entries;
          stakes[row.digit] = row.stake;
          playerCounts[row.digit] = row.playerEntries;
          crowdCounts[row.digit] = row.crowdEntries;
          totalEntries += row.entries;
          totalPool += row.stake;
        }
        let projectedAutoDigit: number | null = null;
        for (let d = 0; d < 10; d++) {
          if ((counts[d] ?? 0) < 1) continue;
          if (projectedAutoDigit === null) { projectedAutoDigit = d; continue; }
          const c = counts[d] ?? 0;
          const ca = counts[projectedAutoDigit] ?? 0;
          if (c < ca || (c === ca && (stakes[d] ?? 0) < (stakes[projectedAutoDigit] ?? 0))) projectedAutoDigit = d;
        }
        return {
          game,
          name: GAME_META[game].name,
          sub: GAME_META[game].sub,
          round: {
            id: round.id, startsAt: round.startsAt, endsAt: round.endsAt,
            resultEndsAt: round.resultEndsAt, drawAt: drawAtOf(round),
            counts, stakes, playerCounts, crowdCounts, totalEntries, totalPool,
            overrideDigit: round.overrideDigit, projectedAutoDigit,
          },
        };
      });

      const settled = await db
        .select()
        .from(schema.rounds)
        .where(eq(schema.rounds.status, "settled"))
        .orderBy(desc(schema.rounds.id))
        .limit(12);
      const history = await roundHistoryRows(db, settled);

      const log = await db
        .select()
        .from(schema.overrideLog)
        .orderBy(desc(schema.overrideLog.id))
        .limit(20);

      const recentSessionRows = await db.select({ userId: schema.sessions.userId })
        .from(schema.sessions)
        .where(and(gte(schema.sessions.lastSeenAt, now - ONLINE_WINDOW_MS), gt(schema.sessions.expiresAt, now), sql`${schema.sessions.revokedAt} IS NULL`))
        .groupBy(schema.sessions.userId);
      const onlineIds = new Set<number>([...recentSessionRows.map((r) => r.userId), ...playingIds]);
      const playingCount = playingIds.size;
      const onlineCount = onlineIds.size;

      // Server-side search + pagination over the complete user dataset.
      const search = args.userSearch.trim().toLowerCase();
      const userWhere = search
        ? sql`lower(${schema.users.name}) LIKE ${`%${search}%`} OR lower(${schema.users.phone}) LIKE ${`%${search}%`} OR lower(${schema.users.upiId}) LIKE ${`%${search}%`}`
        : undefined;
      const [usersTotalRow, allUsers] = await Promise.all([
        db.select({ c: sql<number>`count(*)::int` }).from(schema.users).where(userWhere),
        db.select().from(schema.users).where(userWhere)
          .orderBy(desc(schema.users.id))
          .limit(args.userPageSize)
          .offset((args.userPage - 1) * args.userPageSize),
      ]);
      const usersTotal = usersTotalRow[0]?.c ?? 0;
      const pageUserIds = allUsers.map((u) => u.id);
      const [claimRows, betStats, winStats] = await Promise.all([
        pageUserIds.length === 0 ? Promise.resolve([] as { userId: number; used: number }[]) :
          db.select({
            userId: schema.withdrawals.userId,
            used: sql<number>`count(*)::int`,
          }).from(schema.withdrawals)
            .where(and(
              inArray(schema.withdrawals.userId, pageUserIds),
              gte(schema.withdrawals.createdAt, now - CLAIM_WINDOW_MS),
              inArray(schema.withdrawals.status, ["processing", "approved", "paid"]),
            ))
            .groupBy(schema.withdrawals.userId),
        pageUserIds.length === 0 ? Promise.resolve([] as { userId: number | null; entries: number; staked: number }[]) :
          db.select({
            userId: schema.bets.userId,
            entries: sql<number>`count(*)::int`,
            staked: sql<number>`coalesce(sum(${schema.bets.stake}),0)::int`,
          }).from(schema.bets)
            .where(inArray(schema.bets.userId, pageUserIds))
            .groupBy(schema.bets.userId),
        pageUserIds.length === 0 ? Promise.resolve([] as { userId: number; totalWins: number; won: number }[]) :
          db.select({
            userId: schema.walletTxns.userId,
            totalWins: sql<number>`count(*)::int`,
            won: sql<number>`coalesce(sum(${schema.walletTxns.amount}),0)::int`,
          }).from(schema.walletTxns)
            .where(and(inArray(schema.walletTxns.userId, pageUserIds), eq(schema.walletTxns.kind, "win")))
            .groupBy(schema.walletTxns.userId),
      ]);
      const claimsUsedByUser = new Map(claimRows.map((r) => [r.userId, r.used]));
      const betStatsByUser = new Map(betStats.map((r) => [r.userId, r]));
      const winStatsByUser = new Map(winStats.map((r) => [r.userId, r]));
      const userRows = allUsers.map((u) => {
        const limit = effectiveClaimLimit(u);
        const used = claimsUsedByUser.get(u.id) ?? 0;
        const bets = betStatsByUser.get(u.id);
        const wins = winStatsByUser.get(u.id);
        return {
          id: u.id, phone: u.phone, name: u.name, upiId: u.upiId,
          balance: u.depositBalance + u.winningBalance,
          depositBalance: u.depositBalance, winningBalance: u.winningBalance,
          entries: bets?.entries ?? 0, staked: bets?.staked ?? 0,
          won: wins?.won ?? 0, totalWins: wins?.totalWins ?? 0,
          createdAt: u.createdAt, lastLoginAt: u.lastLoginAt,
          status: playingIds.has(u.id) ? ("playing" as const)
            : onlineIds.has(u.id) ? ("watching" as const) : ("offline" as const),
          claimLimit: limit, claimLimitCustom: u.claimLimit !== null,
          claimsUsed12h: used, claimsRemaining: Math.max(0, limit - used),
          claimLimitUpdatedAt: u.claimLimitUpdatedAt,
        };
      });

      const broadcastRows = await db
        .select()
        .from(schema.broadcasts)
        .orderBy(desc(schema.broadcasts.id))
        .limit(20);

      const allWithdrawals = await db
        .select()
        .from(schema.withdrawals)
        .orderBy(desc(schema.withdrawals.id))
        .limit(100);
      const claimUserIds = [...new Set(allWithdrawals.map((w) => w.userId))];
      const claimUsers = claimUserIds.length
        ? await db
            .select()
            .from(schema.users)
            .where(inArray(schema.users.id, claimUserIds))
        : [];
      const claimUserById = new Map(claimUsers.map((u) => [u.id, u]));
      const claimEvents = allWithdrawals.length
        ? await db
            .select()
            .from(schema.claimEvents)
            .where(
              inArray(
                schema.claimEvents.withdrawalId,
                allWithdrawals.map((w) => w.id),
              ),
            )
            .orderBy(asc(schema.claimEvents.id))
        : [];
      const eventsByClaim = new Map<number, typeof claimEvents>();
      for (const event of claimEvents) {
        const list = eventsByClaim.get(event.withdrawalId) ?? [];
        list.push(event);
        eventsByClaim.set(event.withdrawalId, list);
      }
      const withdrawalRows = allWithdrawals.map((w) => ({
        id: w.id,
        userId: w.userId,
        phone: claimUserById.get(w.userId)?.phone ?? "",
        name: claimUserById.get(w.userId)?.name ?? "",
        amount: w.amount,
        upiId: w.upiId,
        status: w.status,
        ref: w.ref,
        walletTxnId: w.walletTxnId,
        refundWalletTxnId: w.refundWalletTxnId,
        createdAt: w.createdAt,
        paidAt: w.paidAt,
        events: (eventsByClaim.get(w.id) ?? []).map((event) => ({
          id: event.id,
          actorType: event.actorType,
          actorId: event.actorId,
          action: event.action,
          fromStatus: event.fromStatus,
          toStatus: event.toStatus,
          reason: event.reason,
          createdAt: event.createdAt,
        })),
      }));

      const settledAgg = await db
        .select({
          rounds: sql<number>`count(*)::int`,
          entries: sql<number>`coalesce(sum(${schema.rounds.totalEntries}), 0)::int`,
          pool: sql<number>`coalesce(sum(${schema.rounds.totalPool}), 0)::int`,
          payout: sql<number>`coalesce(sum(${schema.rounds.payoutTotal}), 0)::int`,
        })
        .from(schema.rounds)
        .where(eq(schema.rounds.status, "settled"));
      const agg = settledAgg[0] ?? { rounds: 0, entries: 0, pool: 0, payout: 0 };
      const pending = allWithdrawals.filter((w) => w.status === "processing" || w.status === "approved");

      const last100Rounds = await db
        .select()
        .from(schema.rounds)
        .where(eq(schema.rounds.status, "settled"))
        .orderBy(desc(schema.rounds.id))
        .limit(100);

      const last100DigitCounts = new Array<number>(10).fill(0);
      const last100WinningDigitCounts = new Array<number>(10).fill(0);
      const currentDigitCounts = new Array<number>(10).fill(0);
      for (const g of games) {
        if (!g.round) continue;
        for (let d = 0; d < 10; d++) {
          currentDigitCounts[d] = (currentDigitCounts[d] ?? 0) + (g.round.counts[d] ?? 0);
        }
      }
      const lastResults: {
        id: number;
        game: GameId;
        winningDigit: number | null;
        totalEntries: number;
        totalPool: number;
        winnersCount: number;
        payoutTotal: number;
        startsAt: number;
        drawAt: number;
        settledAt: number | null;
      }[] = [];

      const last100BetRows = last100Rounds.length === 0 ? [] : await db.select({
        roundId: schema.bets.roundId, digit: schema.bets.digit,
        entries: sql<number>`count(*)::int`,
      }).from(schema.bets)
        .where(inArray(schema.bets.roundId, last100Rounds.map((r) => r.id)))
        .groupBy(schema.bets.roundId, schema.bets.digit);
      const last100ByRound = new Map<number, typeof last100BetRows>();
      for (const row of last100BetRows) {
        last100DigitCounts[row.digit] = (last100DigitCounts[row.digit] ?? 0) + row.entries;
        const list = last100ByRound.get(row.roundId) ?? [];
        list.push(row);
        last100ByRound.set(row.roundId, list);
      }
      for (const r of last100Rounds) {
        let winnersCount = 0;
        for (const row of last100ByRound.get(r.id) ?? []) {
          if (r.finalDigit !== null && row.digit === r.finalDigit) winnersCount += row.entries;
        }
        if (r.finalDigit !== null) {
          last100WinningDigitCounts[r.finalDigit] = (last100WinningDigitCounts[r.finalDigit] ?? 0) + 1;
        }
        lastResults.push({
          id: r.id, game: r.game as GameId, winningDigit: r.finalDigit,
          totalEntries: r.totalEntries, totalPool: r.totalPool, winnersCount,
          payoutTotal: r.payoutTotal, startsAt: r.startsAt, drawAt: drawAtOf(r),
          settledAt: r.settledAt,
        });
      }

      const userCountAgg = await db
        .select({ c: sql<number>`count(*)::int` })
        .from(schema.users);
      const registeredUsersTotal = userCountAgg[0]?.c ?? allUsers.length;

      // Admin balance-adjustment audit history, newest first.
      const adjustmentRows = await db
        .select()
        .from(schema.balanceAdjustments)
        .orderBy(desc(schema.balanceAdjustments.id))
        .limit(25);
      const adjustmentUserIds = [...new Set(adjustmentRows.map((a) => a.userId))];
      const adjustmentUsers = adjustmentUserIds.length === 0 ? [] : await db.select()
        .from(schema.users).where(inArray(schema.users.id, adjustmentUserIds));
      const adjustmentUserById = new Map(adjustmentUsers.map((u) => [u.id, u]));
      const balanceAdjustments = adjustmentRows.map((a) => {
        const u = adjustmentUserById.get(a.userId);
        return {
          id: a.id,
          userId: a.userId,
          phone: u?.phone ?? "",
          name: u?.name ?? "",
          amountType: a.amountType as "deposit" | "winning",
          mode: a.mode as "add" | "set",
          amount: a.amount,
          previousAmount: a.previousAmount,
          newAmount: a.newAmount,
          previousDeposit: a.previousDeposit,
          newDeposit: a.newDeposit,
          note: a.note,
          ref: a.ref,
          createdAt: a.createdAt,
        };
      });

      const walletAgg = await db
        .select({
          depositHeld: sql<number>`coalesce(sum(${schema.users.depositBalance}), 0)::int`,
          winningHeld: sql<number>`coalesce(sum(${schema.users.winningBalance}), 0)::int`,
        })
        .from(schema.users);
      const todayParts = istParts(now);
      const todayDayStartUtc =
        Date.UTC(todayParts.y, todayParts.m, todayParts.d) - IST_OFFSET_MS;
      const todaySlotStarts: number[] = [];
      for (let min = DRAW_START_MIN; min <= DRAW_END_MIN; min += 30) {
        todaySlotStarts.push(todayDayStartUtc + (min - 27) * 60_000);
      }
      const todayRounds = await db
        .select()
        .from(schema.rounds)
        .where(
          and(
            eq(schema.rounds.status, "settled"),
            inArray(schema.rounds.startsAt, todaySlotStarts),
          ),
        );
      const todayPool = todayRounds.reduce((a, r) => a + r.totalPool, 0);
      const todayPayout = todayRounds.reduce((a, r) => a + r.payoutTotal, 0);
      const finishedDrawsToday = new Set(todayRounds.map((r) => r.startsAt)).size;

      const recentBetRows = await db.select({
        bet: schema.bets,
        phone: schema.users.phone,
        name: schema.users.name,
        roundStatus: schema.rounds.status,
        finalDigit: schema.rounds.finalDigit,
      }).from(schema.bets)
        .innerJoin(schema.users, eq(schema.users.id, schema.bets.userId))
        .innerJoin(schema.rounds, eq(schema.rounds.id, schema.bets.roundId))
        .where(ne(schema.bets.isCrowd, 1))
        .orderBy(desc(schema.bets.id))
        .limit(25);
      const recentBets = recentBetRows
        .filter((row) => row.bet.userId !== null)
        .map((row) => ({
          id: row.bet.id, userId: row.bet.userId as number,
          phone: row.phone, name: row.name, game: row.bet.game as GameId,
          roundId: row.bet.roundId, digit: row.bet.digit, stake: row.bet.stake,
          roundStatus: row.roundStatus, finalDigit: row.finalDigit,
          createdAt: row.bet.createdAt,
        }));
      const recentWalletRows = await db
        .select()
        .from(schema.walletTxns)
        .orderBy(desc(schema.walletTxns.id))
        .limit(25);
      const recentWalletUserIds = [...new Set(recentWalletRows.map((t) => t.userId))];
      const recentWalletUsers = recentWalletUserIds.length === 0 ? [] : await db.select()
        .from(schema.users).where(inArray(schema.users.id, recentWalletUserIds));
      const recentWalletUserById = new Map(recentWalletUsers.map((u) => [u.id, u]));
      const recentWalletTxns = recentWalletRows.map((t) => {
        const u = recentWalletUserById.get(t.userId);
        return {
          id: t.id,
          userId: t.userId,
          phone: u?.phone ?? "",
          name: u?.name ?? "",
          kind: t.kind,
          amount: t.amount,
          balanceAfter: t.balanceAfter,
          depositAfter: t.depositAfter,
          winningAfter: t.winningAfter,
          note: t.note,
          ref: t.ref,
          createdAt: t.createdAt,
        };
      });

      return {
        serverNow: now,
        phase: sync.phase,
        drawsOpen: sync.slot !== null,
        drawId: sync.slot?.drawId ?? null,
        drawAt: sync.slot?.drawAt ?? null,
        nextDrawAt: sync.nextDrawAt,
        games,
        lastResult: history[0] ?? null,
        history,
        overrideLog: log.map((l) => ({
          id: l.id,
          roundId: l.roundId,
          game: l.game as GameId,
          digit: l.digit,
          createdAt: l.createdAt,
        })),
        totals: {
          userCount: registeredUsersTotal,
          walletTotal:
            (walletAgg[0]?.depositHeld ?? 0) + (walletAgg[0]?.winningHeld ?? 0),
          depositHeld: walletAgg[0]?.depositHeld ?? 0,
          winningHeld: walletAgg[0]?.winningHeld ?? 0,
          roundsSettled: agg.rounds,
          totalPoolAllTime: agg.pool,
          totalPayoutAllTime: agg.payout,
          todayPool,
          todayPayout,
          todayHouse: todayPool - todayPayout,
          finishedDrawsToday,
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
          currentDigitCounts,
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
        usersTotal,
        userPage: args.userPage,
        userPageSize: args.userPageSize,
        broadcasts: broadcastRows.map((b) => ({
          id: b.id,
          title: b.title,
          message: b.message,
          audience: b.audience as "all" | "logged_in" | "winning",
          recipientCount: b.recipientCount,
          createdAt: b.createdAt,
        })),
        withdrawals: withdrawalRows,
        balanceAdjustments,
        recentBets,
        recentWalletTxns,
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
          game: gameShape,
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
          depositAfter: z.number(),
          winningAfter: z.number(),
          note: z.string(),
          ref: z.string(),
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
      balanceAdjustHistory: z.array(
        z.object({
          id: z.number(),
          amountType: z.enum(["deposit", "winning"]),
          mode: z.enum(["add", "set"]),
          amount: z.number(),
          previousAmount: z.number(),
          newAmount: z.number(),
          previousDeposit: z.number(),
          newDeposit: z.number(),
          note: z.string(),
          ref: z.string(),
          createdAt: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const now = Date.now();
      const sync = await syncRounds(db, now);
      const currentRoundIds = new Set(sync.rounds.map((r) => r.id));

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
            gt(schema.sessions.expiresAt, now),
            sql`${schema.sessions.revokedAt} IS NULL`,
          ),
        )
        .limit(1);
      const playingNow = ub.some((b) => currentRoundIds.has(b.roundId));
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
      const adjustHistory = await db
        .select()
        .from(schema.balanceAdjustments)
        .where(eq(schema.balanceAdjustments.userId, user.id))
        .orderBy(desc(schema.balanceAdjustments.id))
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
          game: b.game as GameId,
          digit: b.digit,
          stake: b.stake,
          createdAt: b.createdAt,
        })),
        recentTxns: txns.map((t) => ({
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
        recentWithdrawals: wds.map((w) => ({
          id: w.id,
          amount: w.amount,
          upiId: w.upiId,
          status: w.status,
          createdAt: w.createdAt,
        })),
        balanceAdjustHistory: adjustHistory.map((a) => ({
          id: a.id,
          amountType: a.amountType as "deposit" | "winning",
          mode: a.mode as "add" | "set",
          amount: a.amount,
          previousAmount: a.previousAmount,
          newAmount: a.newAmount,
          previousDeposit: a.previousDeposit,
          newDeposit: a.newDeposit,
          note: a.note,
          ref: a.ref,
          createdAt: a.createdAt,
        })),
      };
    },
  }),

  sendBroadcast: defineAction({
    description:
      "Admin: sends one in-app notification to a selected audience and records title, message, audience and recipient count in broadcast history. Audiences: all registered players; logged_in players with a valid player session seen inside the 5-minute live-presence window or a real entry in the current draw; winning players whose Winning Amount is more than ₹0. Title defaults to 'Message from the game team' and audience defaults to all for backward compatibility. Test mode: in-app only, no SMS. Requires an admin session.",
    request: z.object({
      token: z.string().min(1),
      title: z
        .string()
        .trim()
        .min(1, "Write a title for the broadcast")
        .max(120)
        .default("Message from the game team"),
      message: z
        .string()
        .trim()
        .min(1, "Write a message to send")
        .max(500),
      audience: z.enum(["all", "logged_in", "winning"]).default("all"),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      broadcastId: z.number(),
      recipients: z.number(),
      audience: z.enum(["all", "logged_in", "winning"]),
      title: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const adminActorId = await requireAdmin(db, args.token);
      const now = Date.now();
      // Sync first for logged_in presence; recipient selection and all
      // inserts then commit atomically under the idempotency key.
      const sync = args.audience === "logged_in" ? await syncRounds(db, now) : null;
      const result = await runIdempotent(db, {
        scope: "send_broadcast",
        actorKey: adminActorId,
        idempotencyKey: args.idempotencyKey,
        payload: { title: args.title, message: args.message, audience: args.audience },
        now,
      }, async (tx, idempotencyKey) => {
        const allUsers = await tx.select().from(schema.users);
        let recipients = allUsers;
        if (args.audience === "winning") {
          recipients = allUsers.filter((u: any) => u.winningBalance > 0);
        } else if (args.audience === "logged_in" && sync) {
          const currentRoundIds = sync.rounds.map((r) => r.id);
          const recentSessions = await tx.select({ userId: schema.sessions.userId })
            .from(schema.sessions)
            .where(and(
              gte(schema.sessions.lastSeenAt, now - ONLINE_WINDOW_MS),
              gt(schema.sessions.expiresAt, now),
              sql`${schema.sessions.revokedAt} IS NULL`,
            ))
            .groupBy(schema.sessions.userId);
          const loggedInIds = new Set(recentSessions.map((x: any) => x.userId));
          if (currentRoundIds.length > 0) {
            const currentBets = await tx.select({ userId: schema.bets.userId })
              .from(schema.bets)
              .where(and(
                inArray(schema.bets.roundId, currentRoundIds),
                ne(schema.bets.isCrowd, 1),
                lte(schema.bets.createdAt, now),
                sql`${schema.bets.userId} IS NOT NULL`,
              ))
              .groupBy(schema.bets.userId);
            for (const b of currentBets) {
              if (b.userId !== null) loggedInIds.add(b.userId);
            }
          }
          recipients = allUsers.filter((u: any) => loggedInIds.has(u.id));
        }
        const inserted = await tx.insert(schema.broadcasts).values({
          title: args.title,
          message: args.message,
          audience: args.audience,
          recipientCount: recipients.length,
          actorId: adminActorId,
          idempotencyKey,
          createdAt: now,
        }).returning({ id: schema.broadcasts.id });
        if (recipients.length > 0) {
          await tx.insert(schema.notifications).values(recipients.map((u: any) => ({
            userId: u.id,
            kind: "broadcast" as const,
            title: args.title,
            body: args.message,
            createdAt: now,
          })));
        }
        return {
          ok: true as const,
          broadcastId: inserted[0]!.id,
          recipients: recipients.length,
          audience: args.audience,
          title: args.title,
        };
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  adminClaimAction: defineAction({
    description:
      "Admin: controlled claim lifecycle transition. approve: processing -> approved. pay: approved -> paid only after verifying the linked wallet debit; no second wallet debit occurs. reject/cancel: processing -> rejected/cancelled with exactly one Winning Amount refund ledger entry. Every transition locks the claim, records admin actor/reason/event, and is idempotent. Requires an admin session.",
    request: z.object({
      token: z.string().min(1),
      withdrawalId: z.number().int().positive(),
      action: z.enum(["approve", "reject", "cancel", "pay"]),
      reason: z.string().trim().max(200).default(""),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      withdrawalId: z.number(),
      ref: z.string(),
      status: z.string(),
      amount: z.number(),
      walletTxnId: z.number().nullable(),
      refundWalletTxnId: z.number().nullable(),
      winningBalance: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const adminActorId = await requireAdmin(db, args.token);
      const now = Date.now();
      const result = await runIdempotent(
        db,
        {
          scope: "admin_claim_action",
          actorKey: adminActorId,
          idempotencyKey: args.idempotencyKey,
          payload: {
            withdrawalId: args.withdrawalId,
            action: args.action,
            reason: args.reason,
          },
          now,
        },
        async (tx, idempotencyKey) => {
          const claim = await lockClaim(tx, args.withdrawalId);
          if (!claim) throw new Error("Claim not found.");
          return transitionClaim(
            tx,
            claim,
            args.action,
            adminActorId,
            args.reason,
            idempotencyKey,
            now,
          );
        },
      );
      ctx.invalidateQueries();
      return result;
    },
  }),

  setClaimLimit: defineAction({
    description:
      "Admin: sets the Winning Amount claim limit (max claims per rolling 12 hours) for one or more selected users at once. The new limit is stored on each user and is the exact limit the player's claim action enforces for them; every change is recorded with its time in the claim-limit history. Requires an admin session.",
    request: z.object({
      token: z.string().min(1),
      userIds: z
        .array(z.number().int().positive())
        .min(1, "Select at least one user")
        .max(100, "Select at most 100 users at a time"),
      limit: z
        .number()
        .int()
        .min(1, "Claim limit must be at least 1")
        .max(100, "Claim limit can be at most 100"),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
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
      const adminActorId = await requireAdmin(db, args.token);
      const now = Date.now();
      const uniqueIds = [...new Set(args.userIds)].sort((a, b) => a - b);
      const result = await runIdempotent(db, {
        scope: "set_claim_limit",
        actorKey: adminActorId,
        idempotencyKey: args.idempotencyKey,
        payload: { userIds: uniqueIds, limit: args.limit },
        now,
      }, async (tx) => {
        const locked = await lockUsers(tx, uniqueIds);
        let updated = 0;
        for (const userId of uniqueIds) {
          const user = locked.get(userId);
          if (!user) continue;
          updated++;
          await tx.update(schema.users)
            .set({ claimLimit: args.limit, claimLimitUpdatedAt: now })
            .where(eq(schema.users.id, userId));
          await tx.insert(schema.claimLimitChanges).values({
            userId,
            previousLimit: effectiveClaimLimit(user),
            newLimit: args.limit,
            createdAt: now,
          });
        }
        if (updated === 0) throw new Error("None of the selected users exist anymore.");
        return { ok: true as const, updated, limit: args.limit };
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  setOverride: defineAction({
    description:
      "Admin: swaps one game's result for the current draw to a chosen digit, inside that game's betting window only (up to the 2-minute lock). No reason is asked or stored; the swap is recorded in the admin swap log by game, round and digit, and the shared round settles on the swapped digit — players see it as a plain result. Requires an admin session (admin password checked at login, on the server).",
    request: z.object({
      token: z.string().min(1),
      game: gameShape,
      digit: z.number().int().min(0).max(9),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      roundId: z.number(),
      game: gameShape,
      digit: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; roundId: number; game: GameId; digit: number }> {
      const db = ctx.db<typeof schema>();
      const adminActorId = await requireAdmin(db, args.token);
      const now = Date.now();
      const sync = await syncRounds(db, now);
      const round = roundForGame(sync, args.game);
      if (!round || sync.phase === "closed") {
        throw new Error(
          "Draws are closed. Swaps are only allowed while a draw is open.",
        );
      }
      // Idempotency key first, then the same atomic draw lock as
      // BUY/settlement: recheck OPEN status and server cutoff from the
      // locked row before swapping the result.
      const result = await runIdempotent(db, {
        scope: "set_override",
        actorKey: adminActorId,
        idempotencyKey: args.idempotencyKey,
        payload: { game: args.game, digit: args.digit, roundId: round.id },
        now,
      }, async (tx, idempotencyKey) => {
        const lockedRound = await lockRound(tx, round.id);
        const lockedAt = Date.now();
        if (
          !lockedRound ||
          lockedRound.game !== args.game ||
          lockedRound.status !== "open" ||
          lockedAt >= lockedRound.endsAt
        ) {
          throw new Error(
            "The swap window for this draw has closed. Swaps are only allowed inside the betting window, up to 2 minutes before the draw — wait for the next draw.",
          );
        }
        await tx
          .update(schema.rounds)
          .set({ overrideDigit: args.digit })
          .where(eq(schema.rounds.id, lockedRound.id));
        await tx.insert(schema.overrideLog).values({
          roundId: lockedRound.id,
          game: args.game,
          digit: args.digit,
          actorId: adminActorId,
          idempotencyKey,
          createdAt: lockedAt,
        });
        return {
          ok: true as const,
          roundId: lockedRound.id,
          game: args.game,
          digit: args.digit,
        };
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  clearOverride: defineAction({
    description:
      "Admin: removes an armed swap from one game's current draw so the auto logic applies again. Only inside the betting window.",
    request: z.object({
      token: z.string().min(1),
      game: gameShape,
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      roundId: z.number(),
      game: gameShape,
      digit: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; roundId: number; game: GameId; digit: number }> {
      const db = ctx.db<typeof schema>();
      const adminActorId = await requireAdmin(db, args.token);
      const now = Date.now();
      const sync = await syncRounds(db, now);
      const round = roundForGame(sync, args.game);
      if (!round || sync.phase === "closed") {
        throw new Error("Draws are closed.");
      }
      const result = await runIdempotent(db, {
        scope: "clear_override",
        actorKey: adminActorId,
        idempotencyKey: args.idempotencyKey,
        payload: { game: args.game, roundId: round.id },
        now,
      }, async (tx) => {
        const lockedRound = await lockRound(tx, round.id);
        const lockedAt = Date.now();
        if (
          !lockedRound ||
          lockedRound.game !== args.game ||
          lockedRound.status !== "open" ||
          lockedAt >= lockedRound.endsAt
        ) {
          throw new Error(
            "The betting window for this draw has closed — the result is already locked.",
          );
        }
        if (lockedRound.overrideDigit === null) {
          throw new Error("No swap is armed on this game for this draw.");
        }
        const clearedDigit = lockedRound.overrideDigit;
        await tx
          .update(schema.rounds)
          .set({ overrideDigit: null })
          .where(eq(schema.rounds.id, lockedRound.id));
        return {
          ok: true as const,
          roundId: lockedRound.id,
          game: args.game,
          digit: clearedDigit,
        };
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  adjustBalance: defineAction({
    description:
      "Admin: adds an amount to, or sets, one selected wallet amount for one or more players. amountType is deposit or winning and defaults to deposit for backward compatibility. Amount is a whole number from ₹0 to ₹50,000; add requires at least ₹1 and set may be ₹0. Every adjustment updates only the selected wallet, records walletTxns (kind admin_adjust) with split running balances, records balanceAdjustments with amount type and previous/new amount, and notifies each affected player. Requires an admin session.",
    request: z.object({
      token: z.string().min(1),
      userIds: z
        .array(z.number().int().positive())
        .min(1, "Select at least one user")
        .max(100, "Select at most 100 users at a time"),
      amountType: z.enum(["deposit", "winning"]).default("deposit"),
      mode: z.enum(["add", "set"]),
      amount: z
        .number()
        .int()
        .min(0, "Amount cannot be negative")
        .max(ADJUST_MAX, "One adjustment can move at most ₹50,000"),
      note: z.string().trim().max(200).default(""),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      updated: z.number(),
      amountType: z.enum(["deposit", "winning"]),
      mode: z.enum(["add", "set"]),
      amount: z.number(),
      adjustments: z.array(
        z.object({
          userId: z.number(),
          phone: z.string(),
          name: z.string(),
          amountType: z.enum(["deposit", "winning"]),
          previousAmount: z.number(),
          newAmount: z.number(),
          previousDeposit: z.number(),
          newDeposit: z.number(),
          previousWinning: z.number(),
          newWinning: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const adminActorId = await requireAdmin(db, args.token);
      if (args.mode === "add" && args.amount < 1) {
        throw new Error("Enter an amount of at least ₹1 to add.");
      }
      const now = Date.now();
      const uniqueIds = [...new Set(args.userIds)].sort((a, b) => a - b);
      const amountLabel =
        args.amountType === "deposit" ? "Deposit Amount" : "Winning Amount";
      const reason = args.note || `Admin ${args.mode} ${amountLabel}`;
      const result = await runIdempotent(
        db,
        {
          scope: "adjust_balance",
          actorKey: adminActorId,
          idempotencyKey: args.idempotencyKey,
          payload: {
            userIds: uniqueIds,
            amountType: args.amountType,
            mode: args.mode,
            amount: args.amount,
            note: args.note,
          },
          now,
        },
        async (tx, idempotencyKey) => {
          const ref = randomRef("adj");
          const lockedUsers = await lockUsers(tx, uniqueIds);
          const adjustments: {
            userId: number;
            phone: string;
            name: string;
            amountType: "deposit" | "winning";
            previousAmount: number;
            newAmount: number;
            previousDeposit: number;
            newDeposit: number;
            previousWinning: number;
            newWinning: number;
          }[] = [];
          for (const userId of uniqueIds) {
            const user = lockedUsers.get(userId);
            if (!user) continue;
            const previousDeposit = user.depositBalance;
            const previousWinning = user.winningBalance;
            const previousAmount =
              args.amountType === "deposit" ? previousDeposit : previousWinning;
            const newAmount =
              args.mode === "add" ? previousAmount + args.amount : args.amount;
            const delta = newAmount - previousAmount;
            const changed = await applyWalletDelta(tx, {
              user,
              depositDelta: args.amountType === "deposit" ? delta : 0,
              winningDelta: args.amountType === "winning" ? delta : 0,
              kind: "admin_adjust",
              ref,
              note:
                args.mode === "add"
                  ? `₹${args.amount} was added to your ${amountLabel} (was ₹${previousAmount}, now ₹${newAmount}).${args.note ? ` Note: ${args.note}` : ""}`
                  : `Your ${amountLabel} was set to ₹${newAmount} (was ₹${previousAmount}).${args.note ? ` Note: ${args.note}` : ""}`,
              now,
              idempotencyKey: `${idempotencyKey}:${user.id}`,
              actorType: "admin",
              actorId: adminActorId,
              reason,
            });
            adjustments.push({
              userId: user.id,
              phone: user.phone,
              name: user.name,
              amountType: args.amountType,
              previousAmount,
              newAmount,
              previousDeposit,
              newDeposit: changed.depositAfter,
              previousWinning,
              newWinning: changed.winningAfter,
            });
            await tx.insert(schema.balanceAdjustments).values({
              userId: user.id,
              amountType: args.amountType,
              mode: args.mode,
              amount: args.amount,
              previousAmount,
              newAmount,
              previousDeposit,
              newDeposit: changed.depositAfter,
              note: args.note,
              ref,
              idempotencyKey: `${idempotencyKey}:${user.id}`,
              actorId: adminActorId,
              reason,
              createdAt: now,
            });
            await notifyStmt(
              tx,
              user.id,
              "account",
              args.mode === "add"
                ? `₹${args.amount} added to your ${amountLabel}`
                : `Your ${amountLabel} set to ₹${newAmount}`,
              args.mode === "add"
                ? `Your ${amountLabel} went from ₹${previousAmount} to ₹${newAmount}.`
                : `Your ${amountLabel} is now ₹${newAmount} (was ₹${previousAmount}).`,
              now,
            );
          }
          if (adjustments.length === 0) {
            throw new Error("None of the selected users exist anymore.");
          }
          return {
            ok: true as const,
            updated: adjustments.length,
            amountType: args.amountType,
            mode: args.mode,
            amount: args.amount,
            adjustments,
          };
        },
      );
      ctx.invalidateQueries();
      return result;
    },
  }),

  getMyPayCode: defineAction({
    description:
      "Returns the logged-in player's demo QR pay code: their pay string (UPI ID when set, otherwise their mobile number, prefixed endingworld:pay:) for receiving test money. Test mode only — the string encodes no password, token or real payment credential.",
    request: z.object({ token: z.string().min(1) }),
    response: z.object({
      payString: z.string(),
      identifier: z.string(),
      upiId: z.string(),
      phone: z.string(),
      name: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in first to see your QR code.");
      return {
        payString: payStringFor(user),
        identifier: user.upiId.trim() || user.phone,
        upiId: user.upiId,
        phone: user.phone,
        name: user.name,
      };
    },
  }),

  getAdminPayCode: defineAction({
    description:
      "Returns the admin's demo QR pay code (the admin phone number, prefixed endingworld:pay:), for receiving test money in the admin console, plus whether that number has a player wallet to receive into. Test mode only — no real payment credential is encoded. Requires an admin session.",
    request: z.object({ token: z.string().min(1) }),
    response: z.object({
      payString: z.string(),
      identifier: z.string(),
      phone: z.string(),
      hasPlayerAccount: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const phone = ADMIN_PHONE;
      if (!phone) {
        throw new Error("No admin phone is configured on the server.");
      }
      const rows = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.phone, phone))
        .limit(1);
      return {
        payString: `${QR_PAY_PREFIX}${phone}`,
        identifier: phone,
        phone,
        hasPlayerAccount: rows.length > 0,
      };
    },
  }),

  qrSend: defineAction({
    description:
      "Player: simulates sending test money to another player by their QR pay string (scanned or typed in manually). Debits the sender's Deposit Amount only and credits the recipient's Deposit Amount; both sides get a walletTxns row (qr_send / qr_receive) and the transfer is logged in qrTransfers with a shared ref. No real money moves. Amount ₹1–₹50,000 per send. The sender cannot send to themselves.",
    request: z.object({
      token: z.string().min(1),
      payString: z.string().trim().min(1).max(200),
      amount: z
        .number()
        .int()
        .min(1, "Enter an amount of at least ₹1")
        .max(ADJUST_MAX, "One QR send can move at most ₹50,000"),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      ref: z.string(),
      amount: z.number(),
      recipientName: z.string(),
      recipientPhone: z.string(),
      senderDepositBalance: z.number(),
      recipientDepositBalance: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const sender = await userForToken(db, args.token);
      if (!sender) throw new Error("Log in first to send money.");
      const identifier = parsePayString(args.payString);
      if (!identifier) {
        throw new Error(
          "That QR code is not an Ending World pay code. Scan a player's Ending World QR code, or type their pay string.",
        );
      }
      const recipient = await userForPayIdentifier(db, identifier);
      if (!recipient) {
        throw new Error(
          "No player account matches that QR code. Check the code and try again.",
        );
      }
      if (recipient.id === sender.id) {
        throw new Error("You cannot send money to yourself.");
      }
      const result = await runIdempotent(
        db,
        {
          scope: "qr_send",
          actorKey: `user:${sender.id}`,
          idempotencyKey: args.idempotencyKey,
          payload: { recipientId: recipient.id, amount: args.amount },
          now,
        },
        async (tx, idempotencyKey) => {
          const locked = await lockUsers(tx, [sender.id, recipient.id]);
          const lockedSender = locked.get(sender.id);
          const lockedRecipient = locked.get(recipient.id);
          if (!lockedSender || !lockedRecipient) {
            throw new Error("No player account matches that QR code. Check the code and try again.");
          }
          if (lockedSender.depositBalance < args.amount) {
            throw new Error(
              `Not enough in your Deposit Amount (₹${lockedSender.depositBalance}) to send ₹${args.amount}. QR sends come from your Deposit Amount only — your Winning Amount cannot be sent.`,
            );
          }
          const ref = randomRef("qr");
          const sent = await applyWalletDelta(tx, {
            user: lockedSender,
            depositDelta: -args.amount,
            kind: "qr_send",
            ref,
            note: `QR send of ₹${args.amount} to ${lockedRecipient.name || lockedRecipient.phone}`,
            now,
            idempotencyKey: `${idempotencyKey}:sender`,
            actorType: "player",
            actorId: `user:${lockedSender.id}`,
            reason: "QR transfer",
          });
          const received = await applyWalletDelta(tx, {
            user: lockedRecipient,
            depositDelta: args.amount,
            kind: "qr_receive",
            ref,
            note: `QR receive of ₹${args.amount} from ${lockedSender.name || lockedSender.phone}`,
            now,
            idempotencyKey: `${idempotencyKey}:recipient`,
            actorType: "player",
            actorId: `user:${lockedSender.id}`,
            reason: "QR transfer",
          });
          await tx.insert(schema.qrTransfers).values({
            senderUserId: lockedSender.id,
            recipientUserId: lockedRecipient.id,
            amount: args.amount,
            payString: args.payString.trim(),
            ref,
            idempotencyKey,
            createdAt: now,
          });
          await notifyStmt(
            tx,
            lockedRecipient.id,
            "topup",
            `Money received: ₹${args.amount}`,
            `${lockedSender.name || lockedSender.phone} sent you ₹${args.amount} by QR. Your Deposit Amount is now ₹${received.depositAfter}.`,
            now,
          );
          await notifyStmt(
            tx,
            lockedSender.id,
            "account",
            `QR send: ₹${args.amount}`,
            `You sent ₹${args.amount} by QR to ${lockedRecipient.name || lockedRecipient.phone}. Your Deposit Amount is now ₹${sent.depositAfter}.`,
            now,
          );
          return {
            ok: true as const,
            ref,
            amount: args.amount,
            recipientName: lockedRecipient.name,
            recipientPhone: lockedRecipient.phone,
            senderDepositBalance: sent.depositAfter,
            recipientDepositBalance: received.depositAfter,
          };
        },
      );
      ctx.invalidateQueries();
      return result;
    },
  }),

  adminQrSend: defineAction({
    description:
      "Admin: simulates sending test money to a player by their QR pay string (scanned or typed in manually). The admin has no wallet to debit, so this credits the player's Deposit Amount only, logged as an admin adjustment (walletTxns kind admin_adjust + balanceAdjustments row, mode add) and as a QR transfer with a shared ref. No real money moves. Amount ₹1–₹50,000 per send. Requires an admin session.",
    request: z.object({
      token: z.string().min(1),
      payString: z.string().trim().min(1).max(200),
      amount: z
        .number()
        .int()
        .min(1, "Enter an amount of at least ₹1")
        .max(ADJUST_MAX, "One QR send can move at most ₹50,000"),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      ref: z.string(),
      amount: z.number(),
      recipientName: z.string(),
      recipientPhone: z.string(),
      recipientDepositBalance: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const adminActorId = await requireAdmin(db, args.token);
      const now = Date.now();
      const identifier = parsePayString(args.payString);
      if (!identifier) {
        throw new Error(
          "That QR code is not an Ending World pay code. Scan a player's Ending World QR code, or type their pay string.",
        );
      }
      const recipient = await userForPayIdentifier(db, identifier);
      if (!recipient) {
        throw new Error(
          "No player account matches that QR code. Check the code and try again.",
        );
      }
      const result = await runIdempotent(
        db,
        {
          scope: "admin_qr_send",
          actorKey: adminActorId,
          idempotencyKey: args.idempotencyKey,
          payload: { recipientId: recipient.id, amount: args.amount },
          now,
        },
        async (tx, idempotencyKey) => {
          const lockedRecipient = await lockUser(tx, recipient.id);
          if (!lockedRecipient) {
            throw new Error("No player account matches that QR code. Check the code and try again.");
          }
          const ref = randomRef("qr");
          const previousDeposit = lockedRecipient.depositBalance;
          const credited = await applyWalletDelta(tx, {
            user: lockedRecipient,
            depositDelta: args.amount,
            kind: "admin_adjust",
            ref,
            note: `QR send of ₹${args.amount} to your Deposit Amount (was ₹${previousDeposit}, now ₹${previousDeposit + args.amount}).`,
            now,
            idempotencyKey,
            actorType: "admin",
            actorId: adminActorId,
            reason: "QR test send from admin",
          });
          await tx.insert(schema.balanceAdjustments).values({
            userId: lockedRecipient.id,
            amountType: "deposit",
            mode: "add",
            amount: args.amount,
            previousAmount: previousDeposit,
            newAmount: credited.depositAfter,
            previousDeposit,
            newDeposit: credited.depositAfter,
            note: "QR test send from admin",
            ref,
            idempotencyKey,
            actorId: adminActorId,
            reason: "QR test send from admin",
            createdAt: now,
          });
          await tx.insert(schema.qrTransfers).values({
            senderUserId: null,
            recipientUserId: lockedRecipient.id,
            amount: args.amount,
            payString: args.payString.trim(),
            ref,
            idempotencyKey,
            createdAt: now,
          });
          await notifyStmt(
            tx,
            lockedRecipient.id,
            "topup",
            `Money received: ₹${args.amount}`,
            `You received ₹${args.amount} by QR. Your Deposit Amount is now ₹${credited.depositAfter}.`,
            now,
          );
          return {
            ok: true as const,
            ref,
            amount: args.amount,
            recipientName: lockedRecipient.name,
            recipientPhone: lockedRecipient.phone,
            recipientDepositBalance: credited.depositAfter,
          };
        },
      );
      ctx.invalidateQueries();
      return result;
    },
  }),

  // --- Withdrawal receipt collection + admin treasury ---
  getWithdrawalReceiptPdf: defineAction({
    description:
      "Returns a fresh PDF receipt for the player's own pending withdrawal. Downloading rotates the QR token, so older copies and screenshots stop working. Virtual game currency only.",
    request: z.object({ token: z.string().min(1), withdrawalId: z.number().int().positive() }),
    response: z.object({
      receiptId: z.string(), status: z.string(), statusLabel: z.string(),
      amount: z.number(), createdAt: z.number(), pdfBase64: z.string(), qrPayload: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const user = await userForToken(db, args.token);
      if (!user) throw new Error("Log in first.");
      const now = Date.now();
      const result = await withWalletTransaction(db, async (tx) => {
        const claim = await lockClaim(tx, args.withdrawalId);
        if (!claim || claim.userId !== user.id) throw new Error("Receipt not found.");
        if (!claim.receiptId) throw new Error("This withdrawal has no receipt.");
        if (claim.status !== "processing" && claim.status !== "approved") {
          throw new Error(`Receipt is ${receiptStatusLabel(claim.status)} and cannot be downloaded again.`);
        }
        if (claim.receiptRevokedAt) {
          throw new Error("Receipt has been revoked by admin and cannot be downloaded.");
        }
        const qrToken = randomBytes(32).toString("base64url");
        await tx.update(schema.withdrawals)
          .set({ qrTokenHash: receiptTokenHash(qrToken), receiptExpiresAt: now + RECEIPT_TTL_MS })
          .where(eq(schema.withdrawals.id, claim.id));
        return {
          receiptId: claim.receiptId,
          status: claim.status,
          statusLabel: receiptStatusLabel(claim.status),
          amount: claim.amount,
          createdAt: claim.createdAt,
          pdfBase64: buildReceiptPdf({
            receiptId: claim.receiptId,
            playerName: user.name,
            playerMaskedId: maskedPlayerId(user),
            amount: claim.amount,
            createdAt: claim.createdAt,
            statusLabel: receiptStatusLabel(claim.status),
            qrPayload: `endingworld:receipt:${claim.receiptId}:${qrToken}`,
          }).toString("base64"),
          qrPayload: `endingworld:receipt:${claim.receiptId}:${qrToken}`,
        };
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  adminScanReceipt: defineAction({
    description:
      "Admin-only preview of a scanned withdrawal receipt QR. Verifies the token hash and linked debit; credits nothing. Collection requires explicit confirmation via adminCollectReceipt.",
    request: z.object({ token: z.string().min(1), qrPayload: z.string().trim().min(1).max(300) }),
    response: z.object({
      receiptId: z.string(), playerName: z.string(), amount: z.number(),
      createdAt: z.number(), status: z.string(), statusLabel: z.string(),
      collectable: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const parsed = parseReceiptQr(args.qrPayload);
      if (!parsed) throw new Error("This QR code is not a withdrawal receipt.");
      const rows = await db.select().from(schema.withdrawals)
        .where(eq(schema.withdrawals.receiptId, parsed.receiptId)).limit(1);
      const claim = rows[0];
      if (!claim || !claim.qrTokenHash || !constantTimeEqual(receiptTokenHash(parsed.token), claim.qrTokenHash)) {
        throw new Error("Receipt QR is invalid or has been replaced.");
      }
      const player = await db.select().from(schema.users)
        .where(eq(schema.users.id, claim.userId)).limit(1);
      const now = Date.now();
      const collectable =
        (claim.status === "processing" || claim.status === "approved") &&
        !claim.receiptRevokedAt &&
        (claim.receiptExpiresAt ?? 0) > now;
      return {
        receiptId: claim.receiptId!,
        playerName: player[0]?.name ?? "",
        amount: claim.amount,
        createdAt: claim.createdAt,
        status: claim.status,
        statusLabel: receiptStatusLabel(claim.status),
        collectable,
      };
    },
  }),

  adminCollectReceipt: defineAction({
    description:
      "Admin confirms collection of a withdrawal receipt: credits the internal admin treasury exactly once, marks the claim collected (paid), and records actor/event atomically. Idempotent; repeats return the original result.",
    request: z.object({
      token: z.string().min(1),
      qrPayload: z.string().trim().min(1).max(300),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
    }),
    response: z.object({
      ok: z.boolean(), receiptId: z.string(), amount: z.number(),
      status: z.string(), treasuryBalance: z.number(), treasuryTxnId: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const actor = await requireAdmin(db, args.token);
      const parsed = parseReceiptQr(args.qrPayload);
      if (!parsed) throw new Error("This QR code is not a withdrawal receipt.");
      const now = Date.now();
      const result = await runIdempotent(db, {
        scope: "receipt_collection",
        actorKey: actor,
        idempotencyKey: args.idempotencyKey,
        payload: { receiptId: parsed.receiptId },
        now,
      }, async (tx, idempotencyKey) => {
        const rows = await tx.select().from(schema.withdrawals)
          .where(eq(schema.withdrawals.receiptId, parsed.receiptId)).limit(1).for("update");
        const claim = rows[0];
        if (!claim || !claim.qrTokenHash || !constantTimeEqual(receiptTokenHash(parsed.token), claim.qrTokenHash)) {
          throw new Error("Receipt QR is invalid or has been replaced.");
        }
        if (claim.status === "paid" && claim.treasuryTxnId) {
          const treasury = await lockTreasury(tx);
          return { ok: true, receiptId: claim.receiptId!, amount: claim.amount,
            status: claim.status, treasuryBalance: treasury.balance,
            treasuryTxnId: claim.treasuryTxnId };
        }
        if (claim.status !== "processing" && claim.status !== "approved") {
          throw new Error(`Receipt is ${receiptStatusLabel(claim.status)} and cannot be collected.`);
        }
        if (claim.receiptRevokedAt) throw new Error("Receipt has been revoked.");
        if ((claim.receiptExpiresAt ?? 0) <= now) throw new Error("Receipt QR has expired. Ask the player to download a fresh receipt.");
        if (!(await verifyClaimLedger(tx, claim))) {
          throw new Error("Linked player debit could not be verified; collection refused.");
        }
        const treasury = await lockTreasury(tx);
        const ref = randomRef("treasury");
        const inserted = await tx.insert(schema.treasuryTxns).values({
          kind: "collection",
          amount: claim.amount,
          balanceBefore: treasury.balance,
          balanceAfter: treasury.balance + claim.amount,
          withdrawalId: claim.id,
          receiptId: claim.receiptId!,
          userId: claim.userId,
          actorId: actor,
          reason: "Withdrawal receipt collection",
          ref,
          idempotencyKey,
          createdAt: now,
        }).returning();
        const txn = inserted[0]!;
        await tx.update(schema.adminTreasury).set({
          balance: treasury.balance + claim.amount,
          totalCollected: treasury.totalCollected + claim.amount,
          updatedAt: now,
        }).where(eq(schema.adminTreasury.id, 1));
        await tx.update(schema.withdrawals).set({
          status: "paid", paidAt: now, collectedAt: now, collectedBy: actor,
          treasuryTxnId: txn.id,
        }).where(eq(schema.withdrawals.id, claim.id));
        await recordClaimEvent(tx, claim, "collect", claim.status, "paid",
          "admin", actor, `Collected into admin treasury (${ref})`,
          `${idempotencyKey}:collect`, now);
        await notifyStmt(tx, claim.userId, "withdraw_paid",
          `Receipt collected: ${claim.amount} virtual currency`,
          `Your withdrawal receipt ${claim.receiptId} was collected by the game administrator.`,
          now);
        return { ok: true, receiptId: claim.receiptId!, amount: claim.amount,
          status: "paid", treasuryBalance: treasury.balance + claim.amount,
          treasuryTxnId: txn.id };
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  getAdminTreasury: defineAction({
    description:
      "Admin treasury summary and recent collection/redistribution history. Virtual game currency only.",
    request: z.object({ token: z.string().min(1) }),
    response: z.object({
      balance: z.number(), totalCollected: z.number(), totalRedistributed: z.number(),
      txns: z.array(z.object({
        id: z.number(), kind: z.string(), amount: z.number(),
        balanceAfter: z.number(), receiptId: z.string(), userId: z.number().nullable(),
        actorId: z.string(), ref: z.string(), createdAt: z.number(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const treasury = (await db.select().from(schema.adminTreasury)
        .where(eq(schema.adminTreasury.id, 1)).limit(1))[0];
      const txns = await db.select().from(schema.treasuryTxns)
        .orderBy(desc(schema.treasuryTxns.id)).limit(100);
      return {
        balance: treasury?.balance ?? 0,
        totalCollected: treasury?.totalCollected ?? 0,
        totalRedistributed: treasury?.totalRedistributed ?? 0,
        txns: txns.map((t) => ({
          id: t.id, kind: t.kind, amount: t.amount, balanceAfter: t.balanceAfter,
          receiptId: t.receiptId, userId: t.userId, actorId: t.actorId,
          ref: t.ref, createdAt: t.createdAt,
        })),
      };
    },
  }),

  adminRedistributeTreasury: defineAction({
    description:
      "Admin redistributes available treasury virtual currency to a player's Deposit Amount through the central wallet service, atomically with the treasury debit. Idempotent; treasury can never go negative.",
    request: z.object({
      token: z.string().min(1),
      userId: z.number().int().positive(),
      amount: z.number().int().min(1).max(100000),
      reason: z.string().trim().max(200).optional(),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
    }),
    response: z.object({
      ok: z.boolean(), amount: z.number(), treasuryBalance: z.number(),
      treasuryTxnId: z.number(), playerDepositBalance: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const actor = await requireAdmin(db, args.token);
      const now = Date.now();
      const result = await runIdempotent(db, {
        scope: "treasury_redistribution",
        actorKey: actor,
        idempotencyKey: args.idempotencyKey,
        payload: { userId: args.userId, amount: args.amount },
        now,
      }, async (tx, idempotencyKey) => {
        const treasury = await lockTreasury(tx);
        if (treasury.balance < args.amount) {
          throw new Error(`Treasury balance is ${treasury.balance}; cannot redistribute ${args.amount}.`);
        }
        const player = await lockUser(tx, args.userId);
        if (!player) throw new Error("Player not found.");
        const ref = randomRef("treasury");
        const credited = await applyWalletDelta(tx, {
          user: player, depositDelta: args.amount, kind: "admin_adjust",
          ref, note: "Admin treasury redistribution (virtual currency)",
          now, idempotencyKey: `${idempotencyKey}:player`,
          actorType: "admin", actorId: actor,
          reason: args.reason ?? "Treasury redistribution",
        });
        const inserted = await tx.insert(schema.treasuryTxns).values({
          kind: "redistribution",
          amount: args.amount,
          balanceBefore: treasury.balance,
          balanceAfter: treasury.balance - args.amount,
          userId: args.userId,
          walletTxnId: credited.ledgerId,
          actorId: actor,
          reason: args.reason ?? "Treasury redistribution",
          ref, idempotencyKey, createdAt: now,
        }).returning();
        await tx.update(schema.adminTreasury).set({
          balance: treasury.balance - args.amount,
          totalRedistributed: treasury.totalRedistributed + args.amount,
          updatedAt: now,
        }).where(eq(schema.adminTreasury.id, 1));
        await notifyStmt(tx, args.userId, "topup",
          `Virtual currency received: ${args.amount}`,
          `The game administrator redistributed ${args.amount} virtual game currency to your Deposit Amount.`,
          now);
        return { ok: true, amount: args.amount,
          treasuryBalance: treasury.balance - args.amount,
          treasuryTxnId: inserted[0]!.id,
          playerDepositBalance: credited.depositAfter };
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  adminRevokeReceipt: defineAction({
    description:
      "Admin revokes a pending withdrawal receipt QR token. The claim and player debit are unchanged; the player can download a fresh receipt to regenerate, or the claim can be rejected/cancelled for the existing exactly-once refund.",
    request: z.object({
      token: z.string().min(1),
      withdrawalId: z.number().int().positive(),
      reason: z.string().trim().max(200).optional(),
    }),
    response: z.object({ ok: z.boolean(), receiptId: z.string(), status: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const actor = await requireAdmin(db, args.token);
      const now = Date.now();
      const result = await withWalletTransaction(db, async (tx) => {
        const claim = await lockClaim(tx, args.withdrawalId);
        if (!claim || !claim.receiptId) throw new Error("Receipt not found.");
        if (claim.status !== "processing" && claim.status !== "approved") {
          throw new Error(`Receipt is ${receiptStatusLabel(claim.status)} and cannot be revoked.`);
        }
        await tx.update(schema.withdrawals)
          .set({ receiptRevokedAt: now })
          .where(eq(schema.withdrawals.id, claim.id));
        await recordClaimEvent(tx, claim, "revoke_receipt", claim.status, claim.status,
          "admin", actor, args.reason ?? "Receipt QR revoked",
          `revoke:${claim.id}:${now}`, now);
        return { ok: true, receiptId: claim.receiptId, status: claim.status };
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

} satisfies ActionsModule;
