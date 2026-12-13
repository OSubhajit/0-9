// Atomic draw-lock regression tests against a real, isolated PostgreSQL
// database. Run with:
//   DATABASE_URL=postgresql://.../number_game_atomic_test bun run test:atomic-draw-lock
// The database name must contain "test" or "atomic" as a safety guard.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq } from "drizzle-orm";
import * as schema from "../src/schema";
import { Actions } from "../src/actions";
import { hashBearerToken } from "../src/auth";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl) throw new Error("DATABASE_URL is required for atomic draw-lock tests");
const dbName = new URL(databaseUrl).pathname.slice(1);
if (!/(test|atomic)/i.test(dbName)) {
  throw new Error(`Refusing to run destructive tests against database "${dbName}"`);
}

const pool = new Pool({ connectionString: databaseUrl, max: 60 });
const database = drizzle(pool, { schema });
const databaseWithBatch = Object.assign(database, {
  batch: async (statements: any[]) =>
    database.transaction(async (tx) => {
      for (const statement of statements) await tx.execute(statement);
    }),
});
const ctx = {
  db: () => databaseWithBatch as any,
  invalidateQueries: () => undefined,
};

// 2026-12-12 09:40 IST, inside betting for the 10:00 IST draw.
// Betting locks at 09:58 IST; settlement is due at 10:00 IST.
const IST = (hh: number, mm: number, ss = 0, ms = 0) =>
  Date.UTC(2026, 11, 12, hh, mm, ss, ms) - (5 * 60 + 30) * 60_000;
let fakeNow = IST(9, 40);
const realDateNow = Date.now;
Date.now = () => fakeNow;

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean, detail = "") {
  if (condition) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    failed++;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function eqCheck(name: string, actual: unknown, expected: unknown) {
  check(name, Object.is(actual, expected), `expected ${String(expected)}, got ${String(actual)}`);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function resetAndSeed() {
  fakeNow = IST(9, 40);
  await pool.query(`
    TRUNCATE TABLE
      admin_grants, admin_sessions, balance_adjustments, bets, broadcasts,
      claim_events, claim_limit_changes, notifications, otp_codes, override_log,
      qr_transfers, rounds, sessions, users, wallet_txns, withdrawals
    RESTART IDENTITY CASCADE
  `);
  const [a] = await database
    .insert(schema.users)
    .values({
      phone: "9811111111",
      name: "Player A",
      balance: 100,
      depositBalance: 100,
      winningBalance: 0,
      createdAt: fakeNow,
    })
    .returning();
  const [b] = await database
    .insert(schema.users)
    .values({
      phone: "9822222222",
      name: "Player B",
      balance: 100,
      depositBalance: 100,
      winningBalance: 0,
      createdAt: fakeNow,
    })
    .returning();
  if (!a || !b) throw new Error("seed users failed");
  await database.insert(schema.sessions).values([
    { tokenHash: hashBearerToken("player-a-token"), userId: a.id, createdAt: fakeNow, expiresAt: fakeNow + 30*24*60*60_000, lastSeenAt: fakeNow },
    { tokenHash: hashBearerToken("player-b-token"), userId: b.id, createdAt: fakeNow, expiresAt: fakeNow + 30*24*60*60_000, lastSeenAt: fakeNow },
  ]);
  await database.insert(schema.adminSessions).values({
    tokenHash: hashBearerToken("admin-token"),
    createdAt: fakeNow,
    expiresAt: fakeNow + 12*60*60_000,
  });
  await Actions.getState.handler(ctx, { token: "player-a-token" });
  const rounds = await database
    .select()
    .from(schema.rounds)
    .where(eq(schema.rounds.startsAt, IST(9, 33)));
  const sangam = rounds.find((r) => r.game === "sangam");
  if (!sangam) throw new Error("sangam round was not created");
  return { a, b, sangam };
}

async function user(id: number) {
  const rows = await database.select().from(schema.users).where(eq(schema.users.id, id));
  return rows[0]!;
}
async function round(id: number) {
  const rows = await database.select().from(schema.rounds).where(eq(schema.rounds.id, id));
  return rows[0]!;
}
async function countRows(sql: string, params: unknown[] = []) {
  const result = await pool.query(sql, params as any[]);
  return Number(result.rows[0].count);
}
async function waitForLockWaiters(minimum: number) {
  for (let i = 0; i < 100; i++) {
    const result = await pool.query(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
    );
    if (Number(result.rows[0].count) >= minimum) return true;
    await sleep(20);
  }
  return false;
}

async function main() {
  // Fresh schema from the real migrations.
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const migrationDir = join(process.cwd(), "drizzle", "migrations");
  const files = (await readdir(migrationDir)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    await pool.query(await readFile(join(migrationDir, file), "utf8"));
  }
  eqCheck("migrations applied", files.length, 12);

  // 1. Normal BUY, swap, clear, swap again; player state stays plain.
  {
    const { a, sangam } = await resetAndSeed();
    const buy = await Actions.placeBuy.handler(ctx, {
      token: "player-a-token",
      game: "sangam",
      items: [{ digit: 1, slots: 2 }],
    });
    eqCheck("normal BUY total stake", buy.totalStake, 22);
    eqCheck("normal BUY deposit after", (await user(a.id)).depositBalance, 78);
    eqCheck(
      "normal BUY bet rows",
      await countRows("SELECT count(*) FROM bets WHERE round_id=$1 AND user_id=$2", [sangam.id, a.id]),
      2,
    );
    const swap = await Actions.setOverride.handler(ctx, {
      token: "admin-token",
      game: "sangam",
      digit: 7,
    });
    eqCheck("normal swap digit", swap.digit, 7);
    const clear = await Actions.clearOverride.handler(ctx, {
      token: "admin-token",
      game: "sangam",
    });
    eqCheck("normal clear returns cleared digit", clear.digit, 7);
    eqCheck("normal clear removes override", (await round(sangam.id)).overrideDigit, null);
    await Actions.setOverride.handler(ctx, {
      token: "admin-token",
      game: "sangam",
      digit: 4,
    });
    const state = await Actions.getState.handler(ctx, { token: "player-a-token" });
    const stateJson = JSON.stringify(state).toLowerCase();
    check("player state has no swap wording", !stateJson.includes("swap") && !stateJson.includes("override"));
  }

  // 2. Concurrent BUYs cannot double-spend one wallet.
  {
    const { a, sangam } = await resetAndSeed();
    await database
      .update(schema.users)
      .set({ balance: 11, depositBalance: 11, winningBalance: 0 })
      .where(eq(schema.users.id, a.id));
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        Actions.placeBuy.handler(ctx, {
          token: "player-a-token",
          game: "sangam",
          items: [{ digit: 3, slots: 1 }],
        }),
      ),
    );
    eqCheck("concurrent BUY exactly one succeeds", attempts.filter((x) => x.status === "fulfilled").length, 1);
    eqCheck("concurrent BUY balance is zero", (await user(a.id)).depositBalance, 0);
    eqCheck(
      "concurrent BUY one bet row",
      await countRows("SELECT count(*) FROM bets WHERE round_id=$1 AND user_id=$2", [sangam.id, a.id]),
      1,
    );
    eqCheck(
      "concurrent BUY one wallet debit",
      await countRows("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='bet'", [a.id]),
      1,
    );
  }

  // 3. Fifty concurrent settlement triggers credit the winner once.
  {
    const { a, b, sangam } = await resetAndSeed();
    await pool.query("DELETE FROM bets WHERE round_id=$1", [sangam.id]);
    await database.insert(schema.bets).values([
      { roundId: sangam.id, game: "sangam", userId: a.id, digit: 1, stake: 11, isCrowd: 0, createdAt: fakeNow },
      { roundId: sangam.id, game: "sangam", userId: b.id, digit: 2, stake: 11, isCrowd: 0, createdAt: fakeNow },
      { roundId: sangam.id, game: "sangam", userId: null, digit: 2, stake: 11, isCrowd: 1, createdAt: fakeNow },
      { roundId: sangam.id, game: "sangam", userId: null, digit: 2, stake: 11, isCrowd: 1, createdAt: fakeNow },
    ]);
    fakeNow = IST(10, 0, 1);
    await Promise.all(
      Array.from({ length: 50 }, () => Actions.getState.handler(ctx, { token: "" })),
    );
    const settled = await round(sangam.id);
    eqCheck("concurrent settlement status", settled.status, "settled");
    eqCheck("concurrent settlement final digit", settled.finalDigit, 1);
    eqCheck("concurrent settlement winner credited once", (await user(a.id)).winningBalance, 22);
    eqCheck(
      "concurrent settlement one win txn",
      await countRows("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='win' AND ref=$2", [a.id, `round_${sangam.id}`]),
      1,
    );
    eqCheck(
      "concurrent settlement one win notification",
      await countRows("SELECT count(*) FROM notifications WHERE user_id=$1 AND kind='win'", [a.id]),
      1,
    );
    eqCheck(
      "concurrent settlement one result notification for loser",
      await countRows("SELECT count(*) FROM notifications WHERE user_id=$1 AND kind='result'", [b.id]),
      1,
    );
  }

  // 4. BUY queued behind the draw lock rechecks cutoff after lock release.
  {
    const { a, sangam } = await resetAndSeed();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM rounds WHERE id=$1 FOR UPDATE", [sangam.id]);
      fakeNow = IST(9, 57, 59);
      const buyPromise = Actions.placeBuy.handler(ctx, {
        token: "player-a-token",
        game: "sangam",
        items: [{ digit: 5, slots: 1 }],
      });
      check("BUY waits on draw lock", await waitForLockWaiters(1));
      fakeNow = IST(9, 58, 1); // cutoff passed while BUY was queued
      await client.query("COMMIT");
      let rejected = false;
      try {
        await buyPromise;
      } catch {
        rejected = true;
      }
      check("queued BUY rejected after cutoff", rejected);
      eqCheck("queued BUY did not debit wallet", (await user(a.id)).depositBalance, 100);
      eqCheck(
        "queued BUY inserted no bet",
        await countRows("SELECT count(*) FROM bets WHERE round_id=$1 AND user_id=$2", [sangam.id, a.id]),
        0,
      );
    } finally {
      client.release();
    }
  }

  // 5. Swap queued behind the draw lock rechecks cutoff; settlement then
  // acquires the same lock and uses the auto result.
  {
    const { a, sangam } = await resetAndSeed();
    await pool.query("DELETE FROM bets WHERE round_id=$1", [sangam.id]);
    await database.insert(schema.bets).values([
      { roundId: sangam.id, game: "sangam", userId: a.id, digit: 1, stake: 11, isCrowd: 0, createdAt: fakeNow },
      { roundId: sangam.id, game: "sangam", userId: null, digit: 2, stake: 11, isCrowd: 1, createdAt: fakeNow },
      { roundId: sangam.id, game: "sangam", userId: null, digit: 2, stake: 11, isCrowd: 1, createdAt: fakeNow },
    ]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM rounds WHERE id=$1 FOR UPDATE", [sangam.id]);
      fakeNow = IST(9, 57, 59);
      const swapPromise = Actions.setOverride.handler(ctx, {
        token: "admin-token",
        game: "sangam",
        digit: 2,
      });
      check("swap waits on draw lock", await waitForLockWaiters(1));
      fakeNow = IST(10, 0, 1); // cutoff and draw passed while swap queued
      await client.query("COMMIT");
      let rejected = false;
      try {
        await swapPromise;
      } catch {
        rejected = true;
      }
      check("queued swap rejected after cutoff", rejected);
      eqCheck("queued swap did not change override", (await round(sangam.id)).overrideDigit, null);
      await Actions.getState.handler(ctx, { token: "" });
      const settled = await round(sangam.id);
      eqCheck("settlement after queued swap status", settled.status, "settled");
      eqCheck("settlement after queued swap uses auto digit", settled.finalDigit, 1);
    } finally {
      client.release();
    }
  }

  // 6. BUY and settlement racing from the same lock queue preserve the
  // invariant: accepted BUY is included, rejected BUY is not debited.
  {
    const { a, sangam } = await resetAndSeed();
    await pool.query("DELETE FROM bets WHERE round_id=$1", [sangam.id]);
    await database.insert(schema.bets).values([
      { roundId: sangam.id, game: "sangam", userId: null, digit: 2, stake: 11, isCrowd: 1, createdAt: fakeNow },
      { roundId: sangam.id, game: "sangam", userId: null, digit: 2, stake: 11, isCrowd: 1, createdAt: fakeNow },
    ]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM rounds WHERE id=$1 FOR UPDATE", [sangam.id]);
      fakeNow = IST(9, 57, 59);
      const buyPromise = Actions.placeBuy.handler(ctx, {
        token: "player-a-token",
        game: "sangam",
        items: [{ digit: 1, slots: 1 }],
      });
      check("race BUY waits on draw lock", await waitForLockWaiters(1));
      fakeNow = IST(10, 0, 1);
      const settlePromise = Actions.getState.handler(ctx, { token: "" });
      await client.query("COMMIT");
      const [buyResult] = await Promise.allSettled([buyPromise, settlePromise]);
      const settled = await round(sangam.id);
      const betCount = await countRows(
        "SELECT count(*) FROM bets WHERE round_id=$1 AND user_id=$2",
        [sangam.id, a.id],
      );
      const debitCount = await countRows(
        "SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='bet'",
        [a.id],
      );
      eqCheck("race settlement completed", settled.status, "settled");
      if (buyResult.status === "fulfilled") {
        eqCheck("accepted race BUY has bet row", betCount, 1);
        eqCheck("accepted race BUY included in total entries", settled.totalEntries, 3);
        eqCheck("accepted race BUY debited once", debitCount, 1);
      } else {
        eqCheck("rejected race BUY has no bet row", betCount, 0);
        eqCheck("rejected race BUY total entries exclude it", settled.totalEntries, 2);
        eqCheck("rejected race BUY not debited", debitCount, 0);
      }
    } finally {
      client.release();
    }
  }
}

main()
  .catch((error) => {
    failed++;
    console.error("FAIL test harness", error);
  })
  .finally(async () => {
    Date.now = realDateNow;
    await pool.end();
    console.log(`Atomic draw-lock tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
