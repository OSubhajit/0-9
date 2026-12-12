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

import { createHash, timingSafeEqual } from "node:crypto";
import {
defineAction,
z,
type ActionsModule,
type SpaceDb,
} from "./compat";
import { and, asc, desc, eq, gt, gte, inArray, lte, ne, sql } from "drizzle-orm";

import * as schema from "./schema";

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

// Wrong console passwords: at most 5 failed attempts per grant.
// The 5th failure destroys the grant, so the attacker must get a
// fresh grant (fresh OTP for the admin number) before trying again.
const CONSOLE_FAIL_MAX = 5;
const consoleFailHits = new Map<string, number>();

function pruneHits(map: Map<string, number[]>, key: string, windowMs: number, now: number): number[] {
  const kept = (map.get(key) ?? []).filter((t) => now - t < windowMs);
  map.set(key, kept);
  return kept;
}

// Constant-time password check: compare SHA-256 digests so the
// comparison time never depends on how many leading characters match.
function passwordMatches(candidate: string, expected: string): boolean {
  const a = createHash("sha256").update(candidate).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
type Db = SpaceDb<typeof schema>;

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
  return `${prefix}_${Date.now().toString(36).toUpperCase()}${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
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
): Promise<typeof schema.rounds.$inferSelect> {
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

  const inserted = await db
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
    const raced = await db.select().from(schema.rounds)
      .where(
        and(
          eq(schema.rounds.game, game),
          eq(schema.rounds.startsAt, slot.startsAt),
        ),
      ).limit(1);
    if (raced[0]) return raced[0];
    throw new Error("Could not create round");
  }

  const plan = crowdPlan(slot.startsAt, game);
  if (plan.length > 0) {
    const stmts: any[] = plan.map((p) =>
      db.insert(schema.bets).values({
        roundId: round.id,
        game,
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
// entry 2× its stake into that user's Winning Amount (one win txn per user
// per round), with win / plain-result notifications. Losing stakes stay
// lost — they were deducted at Buy time.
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
        note: `Won ${gameName(round.game as GameId)} draw #${round.id} — digit ${finalDigit} paid 2× (₹${credit}) into Winning Amount`,
        createdAt: now,
      }),
    );
    stmts.push(
      notifyStmt(
        db,
        userId,
        "win",
        `Congratulations! You won ₹${credit} in ${gameName(round.game as GameId)}`,
        `Digit ${finalDigit} won draw #${round.id} and paid 2× your stake per winning entry. ₹${credit} has been added to your Winning Amount — it is now ₹${newWinning}. Only winnings can be claimed, and claims open when your Winning Amount is more than ₹${CLAIM_MIN_WINNING}.`,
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
        `${gameName(round.game as GameId)} result: digit ${finalDigit}`,
        `Your entries staked ₹${stake} in draw #${round.id} — no win this time. The winning digit was ${finalDigit}.`,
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
  const due = await db
    .select()
    .from(schema.rounds)
    .where(eq(schema.rounds.status, "open"))
    .orderBy(asc(schema.rounds.startsAt));
  for (const r of due) {
    if (now >= drawAtOf(r)) await settleRound(db, r, now);
  }
  // Backfill: a slot whose window passed with no API call never got its
  // rounds created, so it could never settle — and the schedule grid
  // would show it UPCOMING forever even though its draw time is past.
  // Create + settle any missing past slot today. One SELECT for today's
  // rounds first; only missing (game, slot) pairs are created, so this
  // stays cheap on every poll. A backfilled round settles exactly as a
  // live one would (same crowd plan, same least-selected computation —
  // nothing is faked, the result is computed from the entries).
  const dayParts = istParts(now);
  const dayStartUtc =
    Date.UTC(dayParts.y, dayParts.m, dayParts.d) - IST_OFFSET_MS;
  const todayStartsAtMin = dayStartUtc + (DRAW_START_MIN - 27) * 60_000;
  const todayStartsAtMax = dayStartUtc + (DRAW_END_MIN - 27) * 60_000;
  const todayRounds = await db
    .select()
    .from(schema.rounds)
    .where(
      and(
        gte(schema.rounds.startsAt, todayStartsAtMin),
        lte(schema.rounds.startsAt, todayStartsAtMax),
      ),
    );
  const haveRound = new Set(
    todayRounds.map((r) => `${r.game}:${r.startsAt}`),
  );
  for (let min = DRAW_START_MIN; min <= DRAW_END_MIN; min += 30) {
    const pastSlot = slotForDraw(dayStartUtc + min * 60_000);
    if (pastSlot.drawAt > now) break;
    for (const game of GAMES) {
      if (haveRound.has(`${game}:${pastSlot.startsAt}`)) continue;
      const created = await getOrCreateRound(db, game, pastSlot);
      if (now >= drawAtOf(created)) await settleRound(db, created, now);
    }
  }
  const rounds: (typeof schema.rounds.$inferSelect)[] = [];
  if (slot) {
    for (const game of GAMES) {
      let round = await getOrCreateRound(db, game, slot);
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
  const openRoundIds = rounds
    .filter((r) => r.status === "open")
    .map((r) => r.id);
  if (openRoundIds.length > 0) {
    await db
      .update(schema.bets)
      .set({ stake: BET_RUPEES })
      .where(
        and(
          inArray(schema.bets.roundId, openRoundIds),
          eq(schema.bets.isCrowd, 1),
          ne(schema.bets.stake, BET_RUPEES),
        ),
      );
  }
  return { slot, phase, rounds, nextDrawAt: nextDrawAt(now) };
}

function roundForGame(
  sync: DrawSync,
  game: GameId,
): typeof schema.rounds.$inferSelect | undefined {
  return sync.rounds.find((r) => r.game === game);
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
  if (Date.now() - session.createdAt > PLAYER_SESSION_TTL_MS) return null;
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
          `Your claim of ₹${w.amount} from your Winning Amount to ${w.upiId} is Paid.`,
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
      // Per-phone OTP request limit (on top of the per-IP limit in
      // index.ts): at most 5 fresh codes per number in 10 minutes.
      const hits = pruneHits(otpRequestHits, args.phone, OTP_REQUEST_WINDOW_MS, now);
      if (hits.length >= OTP_REQUEST_MAX) {
        throw new Error("Too many OTP requests for this number. Please wait a few minutes and try again.");
      }
      hits.push(now);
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
      // Per-phone wrong-OTP lockout: 10 failed codes in 15 minutes
      // blocks further attempts for this number until the window passes
      // (a fresh OTP is needed then — codes expire after 5 minutes).
      const priorFails = pruneHits(otpFailHits, args.phone, OTP_FAIL_WINDOW_MS, now);
      if (priorFails.length >= OTP_FAIL_MAX) {
        throw new Error("Too many wrong OTP attempts for this number. Please wait a few minutes and request a new code.");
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
        priorFails.push(now);
        throw new Error("Wrong OTP. Check the code shown on screen and try again.");
      }
      // A correct code clears the failure count for this number.
      otpFailHits.delete(args.phone);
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
          "Wrong OTP. Check the code shown on screen and try again.",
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
      const user = await userForToken(db, args.token);
      if (user) await touchPresence(db, args.token, now);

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
      // Every draw declared today, from the rounds table directly —
      // no history cap, no login requirement. syncRounds above already
      // backfilled + settled any missing past slot, so this is complete.
      const todayParts = istParts(now);
      const todayDayStartUtc =
        Date.UTC(todayParts.y, todayParts.m, todayParts.d) - IST_OFFSET_MS;
      const slotStarts = new Set<number>();
      for (let min = DRAW_START_MIN; min <= DRAW_END_MIN; min += 30) {
        slotStarts.add(todayDayStartUtc + (min - 27) * 60_000);
      }
      // Query by exact slot startsAt, NOT by a time range + limit: the
      // live DB still holds ~1,500 legacy 23-second rounds inside today's
      // range, so a range query with limit(100) returns only legacy rows
      // (arbitrary order) and the filter then drops them all — live
      // returned 0 declared draws. inArray matches at most 75 rows.
      const declaredRows = await db
        .select()
        .from(schema.rounds)
        .where(
          and(
            eq(schema.rounds.status, "settled"),
            inArray(schema.rounds.startsAt, [...slotStarts]),
          ),
        );
      const declaredDrawAts = [
        ...new Set(
          // Map back to the SLOT's draw time (startsAt + 27 min), not the
          // round's own drawAtOf: one live slot's round is a repurposed
          // legacy 23-second round whose drawAtOf is 16:03:23 instead of
          // 16:30:00, which added a 26th phantom entry that matches no
          // slot. The slot time is what the schedule grid matches on.
          declaredRows.map((r) => r.startsAt + BETTING_MS + BET_LOCK_MS),
        ),
      ].sort((a, b) => a - b);

      const games = [];
      for (const game of GAMES) {
        const round = roundForGame(sync, game) ?? null;
        let counts = new Array<number>(10).fill(0);
        let stakes = new Array<number>(10).fill(0);
        let myEntries: { digit: number; entries: number; stake: number }[] = [];
        let lastResult: Awaited<ReturnType<typeof roundSummary>> | null = null;
        if (round) {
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
          myEntries = [...myMap.entries()]
            .map(([digit, v]) => ({ digit, entries: v.entries, stake: v.stake }))
            .sort((a, b) => a.digit - b.digit);
          lastResult = summaries.find((x) => x.game === game) ?? null;
          games.push({
            game,
            name: GAME_META[game].name,
            sub: GAME_META[game].sub,
            round: {
              id: round.id,
              startsAt: round.startsAt,
              endsAt: round.endsAt,
              resultEndsAt: round.resultEndsAt,
              drawAt: drawAtOf(round),
              counts,
              stakes,
              totalEntries: visible.length,
              totalPool: visible.reduce((a, b) => a + b.stake, 0),
            },
            myEntries,
            lastResult,
          });
        } else {
          games.push({
            game,
            name: GAME_META[game].name,
            sub: GAME_META[game].sub,
            round: null,
            myEntries,
            lastResult,
          });
        }
      }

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
      const results = [];
      for (const r of settled) {
        results.push(await roundSummary(db, r, user?.id ?? null));
      }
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
      if (now >= round.endsAt || round.status !== "open") {
        throw new Error("Betting has locked for this draw. Wait for the next draw.");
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
      const total = user.depositBalance + user.winningBalance;
      if (total < totalStake) {
        throw new Error(
          `Not enough balance for ${totalSlots} ${totalSlots === 1 ? "entry" : "entries"} (₹${totalStake}). Your balance is ₹${total} — deposit money in Wallet to keep playing. Nothing was deducted.`,
        );
      }
      // Deposit Amount first; Winning Amount only covers the shortfall.
      const fromDeposit = Math.min(user.depositBalance, totalStake);
      const fromWinning = totalStake - fromDeposit;
      const newDeposit = user.depositBalance - fromDeposit;
      const newWinning = user.winningBalance - fromWinning;
      const newBalance = newDeposit + newWinning;
      const picked = args.items
        .map((it) => `${it.slots} on digit ${it.digit}`)
        .join(", ");
      const stmts: any[] = [
        db
          .update(schema.users)
          .set({
            depositBalance: newDeposit,
            winningBalance: newWinning,
            balance: newBalance,
          })
          .where(eq(schema.users.id, user.id)),
        ...args.items.flatMap((it) =>
          Array.from({ length: it.slots }, () =>
            db.insert(schema.bets).values({
              roundId: round.id,
              game: args.game,
              userId: user.id,
              digit: it.digit,
              stake: BET_RUPEES,
              isCrowd: 0,
              createdAt: now,
            }),
          ),
        ),
        db.insert(schema.walletTxns).values({
          userId: user.id,
          kind: "bet",
          amount: -totalStake,
          balanceAfter: newBalance,
          depositAfter: newDeposit,
          winningAfter: newWinning,
          ref: `round_${round.id}`,
          note:
            fromWinning > 0
              ? `${totalSlots} ${totalSlots === 1 ? "entry" : "entries"} (${picked}) — ${gameName(args.game)} draw #${round.id} (₹${totalStake}; ₹${fromDeposit} from Deposit Amount + ₹${fromWinning} from Winning Amount)`
              : `${totalSlots} ${totalSlots === 1 ? "entry" : "entries"} (${picked}) — ${gameName(args.game)} draw #${round.id} (₹${totalStake})`,
          createdAt: now,
        }),
      ];
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return {
        balance: newBalance,
        depositBalance: newDeposit,
        winningBalance: newWinning,
        roundId: round.id,
        game: args.game,
        items: args.items,
        totalSlots,
        totalStake,
      };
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
          note: `Claim from Winning Amount to ${args.upiId}`,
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
      grant: z.string().min(1, "Entry expired. Log in again."),
      password: z.string().min(1, "Enter the password").max(64),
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
      if (!passwordMatches(args.password, ADMIN_PASSWORD)) {
        // Generic on purpose: it confirms nothing about the password.
        // 5th wrong attempt on this grant destroys the grant (lockout):
        // a fresh OTP — and a fresh grant — is needed before the
        // console password can be tried again.
        const fails = (consoleFailHits.get(args.grant) ?? 0) + 1;
        if (fails >= CONSOLE_FAIL_MAX) {
          consoleFailHits.delete(args.grant);
          await db
            .delete(schema.adminGrants)
            .where(eq(schema.adminGrants.token, args.grant));
          throw new Error("Too many wrong attempts. This sign-in has expired — log in again to continue.");
        }
        consoleFailHits.set(args.grant, fails);
        throw new Error("Incorrect password. Please try again.");
      }
      consoleFailHits.delete(args.grant);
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
      "Returns everything the Admin view shows, all from the same shared database the players use: the current 30-minute draw slot with the same draw ID/timer/result as the Player view, per-game live rounds with countdown and per-digit entry counts, projected auto winner and armed swap per game, round history with swap flags, the swap log, live statistics, the last 100 results, live presence, every registered user with Deposit/Winning amounts and claim-limit state, broadcasts, and withdrawals. Requires an admin session. Outside 09:00-21:00 IST draws are closed and nextDrawAt is the next 09:00 draw.",
    request: z.object({ token: z.string().min(1) }),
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
          amount: z.number(),
          upiId: z.string(),
          status: z.string(),
          ref: z.string(),
          createdAt: z.number(),
          paidAt: z.number().nullable(),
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

      // Per-game live state, all from the same shared rounds the
      // players bet on, so admin and players can never disagree.
      const games = [];
      const allVisible: (typeof schema.bets.$inferSelect)[] = [];
      for (const game of GAMES) {
        const round = roundForGame(sync, game) ?? null;
        if (!round) {
          games.push({
            game,
            name: GAME_META[game].name,
            sub: GAME_META[game].sub,
            round: null,
          });
          continue;
        }
        const visible = await db
          .select()
          .from(schema.bets)
          .where(
            and(
              eq(schema.bets.roundId, round.id),
              lte(schema.bets.createdAt, now),
            ),
          );
        allVisible.push(...visible);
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
        games.push({
          game,
          name: GAME_META[game].name,
          sub: GAME_META[game].sub,
          round: {
            id: round.id,
            startsAt: round.startsAt,
            endsAt: round.endsAt,
            resultEndsAt: round.resultEndsAt,
            drawAt: drawAtOf(round),
            counts,
            stakes,
            playerCounts,
            crowdCounts,
            totalEntries: visible.length,
            totalPool: visible.reduce((a, b) => a + b.stake, 0),
            overrideDigit: round.overrideDigit,
            projectedAutoDigit,
          },
        });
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
      // entry in any current round; WATCHING when they are logged in
      // (player session seen inside the presence window) but have not bet
      // in the current draw; otherwise OFFLINE.
      const playingIds = new Set<number>();
      for (const b of allVisible) {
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
          rounds: sql<number>`count(*)::int`,
          entries: sql<number>`coalesce(sum(${schema.rounds.totalEntries}), 0)::int`,
          pool: sql<number>`coalesce(sum(${schema.rounds.totalPool}), 0)::int`,
          payout: sql<number>`coalesce(sum(${schema.rounds.payoutTotal}), 0)::int`,
        })
        .from(schema.rounds)
        .where(eq(schema.rounds.status, "settled"));
      const agg = settledAgg[0] ?? { rounds: 0, entries: 0, pool: 0, payout: 0 };
      const pending = allWithdrawals.filter((w) => w.status === "processing");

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
          game: r.game as GameId,
          winningDigit: r.finalDigit,
          totalEntries: r.totalEntries,
          totalPool: r.totalPool,
          winnersCount,
          payoutTotal: r.payoutTotal,
          startsAt: r.startsAt,
          drawAt: drawAtOf(r),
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
      const balanceAdjustments = adjustmentRows.map((a) => {
        const u = allUsers.find((x) => x.id === a.userId);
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

      const recentBetRows = await db
        .select()
        .from(schema.bets)
        .where(ne(schema.bets.isCrowd, 1))
        .orderBy(desc(schema.bets.id))
        .limit(25);
      const recentBets = [];
      for (const b of recentBetRows) {
        if (b.userId === null) continue;
        const u = allUsers.find((x) => x.id === b.userId);
        const rrows = await db
          .select()
          .from(schema.rounds)
          .where(eq(schema.rounds.id, b.roundId))
          .limit(1);
        const round = rrows[0];
        recentBets.push({
          id: b.id,
          userId: b.userId,
          phone: u?.phone ?? "",
          name: u?.name ?? "",
          game: b.game as GameId,
          roundId: b.roundId,
          digit: b.digit,
          stake: b.stake,
          roundStatus: round?.status ?? "",
          finalDigit: round?.finalDigit ?? null,
          createdAt: b.createdAt,
        });
      }
      const recentWalletRows = await db
        .select()
        .from(schema.walletTxns)
        .orderBy(desc(schema.walletTxns.id))
        .limit(25);
      const recentWalletTxns = recentWalletRows.map((t) => {
        const u = allUsers.find((x) => x.id === t.userId);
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
    }),
    response: z.object({
      ok: z.literal(true),
      recipients: z.number(),
      audience: z.enum(["all", "logged_in", "winning"]),
      title: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireAdmin(db, args.token);
      const now = Date.now();
      const allUsers = await db.select().from(schema.users);
      let recipients = allUsers;
      if (args.audience === "winning") {
        recipients = allUsers.filter((u) => u.winningBalance > 0);
      } else if (args.audience === "logged_in") {
        // Established live-presence definition: a valid (not expired)
        // player session seen inside ONLINE_WINDOW_MS, or a real entry
        // in the current draw (the same online set getAdminState uses).
        const sync = await syncRounds(db, now);
        const currentRoundIds = sync.rounds.map((r) => r.id);
        const recentSessions = await db
          .select()
          .from(schema.sessions)
          .where(
            and(
              gte(schema.sessions.lastSeenAt, now - ONLINE_WINDOW_MS),
              gt(schema.sessions.createdAt, now - PLAYER_SESSION_TTL_MS),
            ),
          );
        const loggedInIds = new Set(recentSessions.map((x) => x.userId));
        if (currentRoundIds.length > 0) {
          const currentBets = await db
            .select()
            .from(schema.bets)
            .where(
              and(
                inArray(schema.bets.roundId, currentRoundIds),
                ne(schema.bets.isCrowd, 1),
                lte(schema.bets.createdAt, now),
              ),
            );
          for (const b of currentBets) {
            if (b.userId !== null) loggedInIds.add(b.userId);
          }
        }
        recipients = allUsers.filter((u) => loggedInIds.has(u.id));
      }
      const stmts: any[] = recipients.map((u) =>
        db.insert(schema.notifications).values({
          userId: u.id,
          kind: "broadcast",
          title: args.title,
          body: args.message,
          createdAt: now,
        }),
      );
      stmts.push(
        db.insert(schema.broadcasts).values({
          title: args.title,
          message: args.message,
          audience: args.audience,
          recipientCount: recipients.length,
          createdAt: now,
        }),
      );
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return {
        ok: true as const,
        recipients: recipients.length,
        audience: args.audience,
        title: args.title,
      };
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
      "Admin: swaps one game's result for the current draw to a chosen digit, inside that game's betting window only (up to the 2-minute lock). No reason is asked or stored; the swap is recorded in the admin swap log by game, round and digit, and the shared round settles on the swapped digit — players see it as a plain result. Requires an admin session (admin password checked at login, on the server).",
    request: z.object({
      token: z.string().min(1),
      game: gameShape,
      digit: z.number().int().min(0).max(9),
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
      await requireAdmin(db, args.token);
      const now = Date.now();
      const sync = await syncRounds(db, now);
      const round = roundForGame(sync, args.game);
      if (!round || sync.phase === "closed") {
        throw new Error(
          "Draws are closed. Swaps are only allowed while a draw is open.",
        );
      }
      if (now >= round.endsAt || round.status !== "open") {
        throw new Error(
          "The swap window for this draw has closed. Swaps are only allowed inside the betting window, up to 2 minutes before the draw — wait for the next draw.",
        );
      }
      const stmts: any[] = [
        db
          .update(schema.rounds)
          .set({ overrideDigit: args.digit })
          .where(eq(schema.rounds.id, round.id)),
        db.insert(schema.overrideLog).values({
          roundId: round.id,
          game: args.game,
          digit: args.digit,
          createdAt: now,
        }),
      ];
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { ok: true, roundId: round.id, game: args.game, digit: args.digit };
    },
  }),

  clearOverride: defineAction({
    description:
      "Admin: removes an armed swap from one game's current draw so the auto logic applies again. Only inside the betting window.",
    request: z.object({ token: z.string().min(1), game: gameShape }),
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
      await requireAdmin(db, args.token);
      const now = Date.now();
      const sync = await syncRounds(db, now);
      const round = roundForGame(sync, args.game);
      if (!round || sync.phase === "closed") {
        throw new Error("Draws are closed.");
      }
      if (now >= round.endsAt || round.status !== "open") {
        throw new Error(
          "The betting window for this draw has closed — the result is already locked.",
        );
      }
      if (round.overrideDigit === null) {
        throw new Error("No swap is armed on this game for this draw.");
      }
      await db
        .update(schema.rounds)
        .set({ overrideDigit: null })
        .where(eq(schema.rounds.id, round.id));
      ctx.invalidateQueries();
      return { ok: true, roundId: round.id, game: args.game, digit: round.overrideDigit };
    },
  }),

  adjustBalance: defineAction({
    description:
      "Admin: adds an amount to, or sets, one selected wallet amount for one or more players. amountType is deposit or winning and defaults to deposit for backward compatibility. Amount is a whole number from ₹0 to ₹50,000; add requires at least ₹1 and set may be ₹0. Every adjustment updates only the selected wallet, records walletTxns (kind admin_adjust) with split running balances, records balanceAdjustments with amount type and previous/new amount, and notifies each affected player. Requires an admin session.",
    request: z.object({
      token: z.string().min(1),
      userIds: z
        .array(z.number().int().positive())
        .min(1, "Select at least one user"),
      amountType: z.enum(["deposit", "winning"]).default("deposit"),
      mode: z.enum(["add", "set"]),
      amount: z
        .number()
        .int()
        .min(0, "Amount cannot be negative")
        .max(ADJUST_MAX, "One adjustment can move at most ₹50,000"),
      note: z.string().trim().max(200).default(""),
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
      await requireAdmin(db, args.token);
      if (args.mode === "add" && args.amount < 1) {
        throw new Error("Enter an amount of at least ₹1 to add.");
      }
      const now = Date.now();
      const ref = randomRef("adj");
      const uniqueIds = [...new Set(args.userIds)];
      const stmts: any[] = [];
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
      const amountLabel =
        args.amountType === "deposit" ? "Deposit Amount" : "Winning Amount";
      for (const userId of uniqueIds) {
        const rows = await db
          .select()
          .from(schema.users)
          .where(eq(schema.users.id, userId))
          .limit(1);
        const user = rows[0];
        if (!user) continue;
        const previousDeposit = user.depositBalance;
        const previousWinning = user.winningBalance;
        const previousAmount =
          args.amountType === "deposit" ? previousDeposit : previousWinning;
        const newAmount =
          args.mode === "add" ? previousAmount + args.amount : args.amount;
        if (newAmount < 0) {
          throw new Error(`${amountLabel} cannot become negative.`);
        }
        const newDeposit =
          args.amountType === "deposit" ? newAmount : previousDeposit;
        const newWinning =
          args.amountType === "winning" ? newAmount : previousWinning;
        const delta = newAmount - previousAmount;
        const newBalance = newDeposit + newWinning;
        adjustments.push({
          userId: user.id,
          phone: user.phone,
          name: user.name,
          amountType: args.amountType,
          previousAmount,
          newAmount,
          previousDeposit,
          newDeposit,
          previousWinning,
          newWinning,
        });
        stmts.push(
          db
            .update(schema.users)
            .set({
              depositBalance: newDeposit,
              winningBalance: newWinning,
              balance: newBalance,
            })
            .where(eq(schema.users.id, user.id)),
          db.insert(schema.walletTxns).values({
            userId: user.id,
            kind: "admin_adjust",
            amount: delta,
            balanceAfter: newBalance,
            depositAfter: newDeposit,
            winningAfter: newWinning,
            ref,
            note:
              args.mode === "add"
                ? `₹${args.amount} was added to your ${amountLabel} (was ₹${previousAmount}, now ₹${newAmount}).${args.note ? ` Note: ${args.note}` : ""}`
                : `Your ${amountLabel} was set to ₹${newAmount} (was ₹${previousAmount}).${args.note ? ` Note: ${args.note}` : ""}`,
            createdAt: now,
          }),
          db.insert(schema.balanceAdjustments).values({
            userId: user.id,
            amountType: args.amountType,
            mode: args.mode,
            amount: args.amount,
            previousAmount,
            newAmount,
            previousDeposit,
            newDeposit,
            note: args.note,
            ref,
            createdAt: now,
          }),
          notifyStmt(
            db,
            user.id,
            "account",
            args.mode === "add"
              ? `₹${args.amount} added to your ${amountLabel}`
              : `Your ${amountLabel} set to ₹${newAmount}`,
            args.mode === "add"
              ? `Your ${amountLabel} went from ₹${previousAmount} to ₹${newAmount}.`
              : `Your ${amountLabel} is now ₹${newAmount} (was ₹${previousAmount}).`,
            now,
          ),
        );
      }
      if (adjustments.length === 0) {
        throw new Error("None of the selected users exist anymore.");
      }
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return {
        ok: true as const,
        updated: adjustments.length,
        amountType: args.amountType,
        mode: args.mode,
        amount: args.amount,
        adjustments,
      };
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
      if (sender.depositBalance < args.amount) {
        throw new Error(
          `Not enough in your Deposit Amount (₹${sender.depositBalance}) to send ₹${args.amount}. QR sends come from your Deposit Amount only — your Winning Amount cannot be sent.`,
        );
      }
      const ref = randomRef("qr");
      const senderDeposit = sender.depositBalance - args.amount;
      const senderBalance = senderDeposit + sender.winningBalance;
      const recipientDeposit = recipient.depositBalance + args.amount;
      const recipientBalance = recipientDeposit + recipient.winningBalance;
      const stmts: any[] = [
        db
          .update(schema.users)
          .set({ depositBalance: senderDeposit, balance: senderBalance })
          .where(eq(schema.users.id, sender.id)),
        db
          .update(schema.users)
          .set({ depositBalance: recipientDeposit, balance: recipientBalance })
          .where(eq(schema.users.id, recipient.id)),
        db.insert(schema.walletTxns).values({
          userId: sender.id,
          kind: "qr_send",
          amount: -args.amount,
          balanceAfter: senderBalance,
          depositAfter: senderDeposit,
          winningAfter: sender.winningBalance,
          ref,
          note: `QR send of ₹${args.amount} to ${recipient.name || recipient.phone}`,
          createdAt: now,
        }),
        db.insert(schema.walletTxns).values({
          userId: recipient.id,
          kind: "qr_receive",
          amount: args.amount,
          balanceAfter: recipientBalance,
          depositAfter: recipientDeposit,
          winningAfter: recipient.winningBalance,
          ref,
          note: `QR receive of ₹${args.amount} from ${sender.name || sender.phone}`,
          createdAt: now,
        }),
        db.insert(schema.qrTransfers).values({
          senderUserId: sender.id,
          recipientUserId: recipient.id,
          amount: args.amount,
          payString: args.payString.trim(),
          ref,
          createdAt: now,
        }),
        notifyStmt(
          db,
          recipient.id,
          "topup",
          `Money received: ₹${args.amount}`,
          `${sender.name || sender.phone} sent you ₹${args.amount} by QR. Your Deposit Amount is now ₹${recipientDeposit}.`,
          now,
        ),
        notifyStmt(
          db,
          sender.id,
          "account",
          `QR send: ₹${args.amount}`,
          `You sent ₹${args.amount} by QR to ${recipient.name || recipient.phone}. Your Deposit Amount is now ₹${senderDeposit}.`,
          now,
        ),
      ];
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return {
        ok: true as const,
        ref,
        amount: args.amount,
        recipientName: recipient.name,
        recipientPhone: recipient.phone,
        senderDepositBalance: senderDeposit,
        recipientDepositBalance: recipientDeposit,
      };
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
      await requireAdmin(db, args.token);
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
      const ref = randomRef("qr");
      const newDeposit = recipient.depositBalance + args.amount;
      const newBalance = newDeposit + recipient.winningBalance;
      const stmts: any[] = [
        db
          .update(schema.users)
          .set({ depositBalance: newDeposit, balance: newBalance })
          .where(eq(schema.users.id, recipient.id)),
        db.insert(schema.walletTxns).values({
          userId: recipient.id,
          kind: "admin_adjust",
          amount: args.amount,
          balanceAfter: newBalance,
          depositAfter: newDeposit,
          winningAfter: recipient.winningBalance,
          ref,
          note: `QR send of ₹${args.amount} to your Deposit Amount (was ₹${recipient.depositBalance}, now ₹${newDeposit}).`,
          createdAt: now,
        }),
        db.insert(schema.balanceAdjustments).values({
          userId: recipient.id,
          amountType: "deposit",
          mode: "add",
          amount: args.amount,
          previousAmount: recipient.depositBalance,
          newAmount: newDeposit,
          previousDeposit: recipient.depositBalance,
          newDeposit,
          note: "QR test send from admin",
          ref,
          createdAt: now,
        }),
        db.insert(schema.qrTransfers).values({
          senderUserId: null,
          recipientUserId: recipient.id,
          amount: args.amount,
          payString: args.payString.trim(),
          ref,
          createdAt: now,
        }),
        notifyStmt(
          db,
          recipient.id,
          "topup",
          `Money received: ₹${args.amount}`,
          `You received ₹${args.amount} by QR. Your Deposit Amount is now ₹${newDeposit}.`,
          now,
        ),
      ];
      const [first, ...rest] = stmts;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return {
        ok: true as const,
        ref,
        amount: args.amount,
        recipientName: recipient.name,
        recipientPhone: recipient.phone,
        recipientDepositBalance: newDeposit,
      };
    },
  }),
} satisfies ActionsModule;
