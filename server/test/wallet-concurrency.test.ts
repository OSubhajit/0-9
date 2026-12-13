// Wallet concurrency regression tests against isolated PostgreSQL.
// DATABASE_URL=postgresql://.../number_game_atomic_test bun run test:wallet-concurrency
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import * as schema from "../src/schema";
import { Actions } from "../src/actions";
import { hashBearerToken } from "../src/auth";
import {
  applyWalletDelta,
  lockWalletUser,
  withWalletTransaction,
} from "../src/wallet";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const dbName = new URL(databaseUrl).pathname.slice(1);
if (!/(test|atomic)/i.test(dbName)) throw new Error(`Refusing destructive tests on ${dbName}`);

const pool = new Pool({ connectionString: databaseUrl, max: 60 });
const database = drizzle(pool, { schema });
const databaseWithBatch = Object.assign(database, {
  batch: async (statements: any[]) =>
    database.transaction(async (tx) => {
      for (const statement of statements) await tx.execute(statement);
    }),
});
const ctx = { db: () => databaseWithBatch as any, invalidateQueries: () => undefined };
const IST = (hh: number, mm: number) =>
  Date.UTC(2026, 11, 12, hh, mm) - (5 * 60 + 30) * 60_000;
let fakeNow = IST(9, 40);
const realDateNow = Date.now;
Date.now = () => fakeNow;
let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
function eqCheck(name: string, actual: unknown, expected: unknown) {
  check(name, Object.is(actual, expected), `expected ${String(expected)}, got ${String(actual)}`);
}
async function reset(deposit = 100, winning = 0) {
  fakeNow = IST(9, 40);
  await pool.query(`TRUNCATE TABLE admin_grants, admin_sessions, balance_adjustments, bets, broadcasts, claim_events, claim_events, claim_limit_changes, idempotency_keys, notifications, otp_codes, override_log, qr_transfers, rounds, sessions, users, wallet_txns, withdrawals RESTART IDENTITY CASCADE`);
  const [a] = await database.insert(schema.users).values({
    phone: "9811111111", name: "Player A", upiId: "a@okbank",
    balance: deposit + winning, depositBalance: deposit, winningBalance: winning,
    createdAt: fakeNow,
  }).returning();
  const [b] = await database.insert(schema.users).values({
    phone: "9822222222", name: "Player B", upiId: "b@okbank",
    balance: 0, depositBalance: 0, winningBalance: 0, createdAt: fakeNow,
  }).returning();
  await database.insert(schema.sessions).values([
    { tokenHash: hashBearerToken("player-a-token"), userId: a!.id, createdAt: fakeNow, expiresAt: fakeNow + 30*24*60*60_000, lastSeenAt: fakeNow },
    { tokenHash: hashBearerToken("player-b-token"), userId: b!.id, createdAt: fakeNow, expiresAt: fakeNow + 30*24*60*60_000, lastSeenAt: fakeNow },
  ]);
  await database.insert(schema.adminSessions).values({ tokenHash: hashBearerToken("admin-token"), createdAt: fakeNow, expiresAt: fakeNow + 12*60*60_000 });
  await Actions.getState.handler(ctx, { token: "player-a-token" });
  return { a: a!, b: b! };
}
async function user(id: number) {
  return (await database.select().from(schema.users).where(eq(schema.users.id, id)))[0]!;
}
async function count(sql: string, params: unknown[] = []) {
  return Number((await pool.query(sql, params as any[])).rows[0].count);
}
async function ledgerSum(id: number) {
  const r = await pool.query("SELECT coalesce(sum(amount),0)::int AS total FROM wallet_txns WHERE user_id=$1", [id]);
  return Number(r.rows[0].total);
}

async function main() {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const dir = join(process.cwd(), "drizzle", "migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) await pool.query(await readFile(join(dir, file), "utf8"));
  eqCheck("migrations applied", files.length, 12);

  // A: double spending, 100 - two simultaneous 60 debits.
  {
    const { a } = await reset(100, 0);
    const debit = (key: string) => withWalletTransaction(database, async (tx) => {
      const locked = await lockWalletUser(tx, a.id);
      return applyWalletDelta(tx, {
        user: locked!, depositDelta: -60, kind: "bet", ref: key,
        note: "double-spend test", now: fakeNow, idempotencyKey: key,
        actorType: "player", actorId: `user:${a.id}`,
      });
    });
    const results = await Promise.allSettled([debit("debit-a-0001"), debit("debit-b-0002")]);
    eqCheck("A exactly one debit succeeds", results.filter((r) => r.status === "fulfilled").length, 1);
    eqCheck("A final balance 40", (await user(a.id)).depositBalance, 40);
    eqCheck("A one ledger debit", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND amount=-60", [a.id]), 1);
    eqCheck("A ledger reconciles", 100 + await ledgerSum(a.id), (await user(a.id)).balance);
  }

  // B: duplicate BUY + duplicate QR with one key each.
  {
    const { a, b } = await reset(500, 0);
    const buys = await Promise.all(Array.from({ length: 10 }, () =>
      Actions.placeBuy.handler(ctx, {
        token: "player-a-token", game: "sangam",
        items: [{ digit: 1, slots: 1 }], idempotencyKey: "buy-duplicate-key",
      })));
    check("B duplicate BUY same result", buys.every((x) => x.balance === buys[0]!.balance && x.roundId === buys[0]!.roundId));
    eqCheck("B duplicate BUY debited once", (await user(a.id)).depositBalance, 489);
    eqCheck("B duplicate BUY one ledger", await count("SELECT count(*) FROM wallet_txns WHERE idempotency_key='buy-duplicate-key'"), 1);
    eqCheck("B duplicate BUY one bet", await count("SELECT count(*) FROM bets WHERE user_id=$1", [a.id]), 1);

    const qrs = await Promise.all(Array.from({ length: 10 }, () =>
      Actions.qrSend.handler(ctx, {
        token: "player-a-token", payString: "endingworld:pay:b@okbank",
        amount: 50, idempotencyKey: "qr-duplicate-key",
      })));
    check("B duplicate QR same ref", qrs.every((x) => x.ref === qrs[0]!.ref));
    eqCheck("B duplicate QR sender debited once", (await user(a.id)).depositBalance, 439);
    eqCheck("B duplicate QR recipient credited once", (await user(b.id)).depositBalance, 50);
    eqCheck("B duplicate QR one transfer", await count("SELECT count(*) FROM qr_transfers WHERE idempotency_key='qr-duplicate-key'"), 1);

    let mismatchRejected = false;
    try {
      await Actions.qrSend.handler(ctx, {
        token: "player-a-token", payString: "endingworld:pay:b@okbank",
        amount: 51, idempotencyKey: "qr-duplicate-key",
      });
    } catch { mismatchRejected = true; }
    check("B same key different payload rejected", mismatchRejected);
    eqCheck("B mismatch did not debit", (await user(a.id)).depositBalance, 439);
  }

  // C: 100 simultaneous admin credits of 10.
  {
    const { a } = await reset(0, 0);
    await Promise.all(Array.from({ length: 100 }, (_, i) =>
      Actions.adjustBalance.handler(ctx, {
        token: "admin-token", userIds: [a.id], amountType: "deposit",
        mode: "add", amount: 10, note: "concurrent credit",
        idempotencyKey: `admin-credit-${i}`,
      })));
    eqCheck("C final balance +1000", (await user(a.id)).depositBalance, 1000);
    eqCheck("C 100 ledger credits", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='admin_adjust'", [a.id]), 100);
    eqCheck("C ledger reconciles", await ledgerSum(a.id), 1000);
    eqCheck("C admin actor recorded", await count("SELECT count(*) FROM balance_adjustments WHERE actor_id LIKE 'admin:%' AND reason='concurrent credit'"), 100);
  }

  // D: concurrent admin adjustment + player BUY, no lost update.
  {
    const { a } = await reset(100, 0);
    await Promise.all([
      Actions.adjustBalance.handler(ctx, {
        token: "admin-token", userIds: [a.id], amountType: "deposit",
        mode: "add", amount: 50, note: "race credit", idempotencyKey: "admin-race-key",
      }),
      Actions.placeBuy.handler(ctx, {
        token: "player-a-token", game: "sangam",
        items: [{ digit: 2, slots: 1 }], idempotencyKey: "buy-race-key",
      }),
    ]);
    eqCheck("D final balance 139", (await user(a.id)).depositBalance, 139);
    eqCheck("D both ledger rows", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1", [a.id]), 2);
    eqCheck("D ledger reconciles", 100 + await ledgerSum(a.id), 139);
  }

  // E: forced failure rolls back balance + ledger.
  {
    const { a } = await reset(100, 0);
    let threw = false;
    try {
      await withWalletTransaction(database, async (tx) => {
        const locked = await lockWalletUser(tx, a.id);
        await applyWalletDelta(tx, {
          user: locked!, depositDelta: -25, kind: "bet", ref: "rollback",
          note: "rollback test", now: fakeNow, idempotencyKey: "rollback-key",
        });
        throw new Error("forced failure after wallet update");
      });
    } catch { threw = true; }
    check("E forced failure threw", threw);
    eqCheck("E balance unchanged", (await user(a.id)).depositBalance, 100);
    eqCheck("E no ledger row", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1", [a.id]), 0);
  }

  // F: concurrent claims respect balance + rolling limit atomically.
  {
    const { a } = await reset(0, 1000);
    const claims = await Promise.allSettled(Array.from({ length: 20 }, (_, i) =>
      Actions.requestWithdrawal.handler(ctx, {
        token: "player-a-token", amount: 100, upiId: "a@okbank",
        idempotencyKey: `claim-key-${i}`,
      })));
    eqCheck("F exactly claim-limit successes", claims.filter((x) => x.status === "fulfilled").length, 5);
    eqCheck("F winning balance 500", (await user(a.id)).winningBalance, 500);
    eqCheck("F five withdrawals", await count("SELECT count(*) FROM withdrawals WHERE user_id=$1", [a.id]), 5);
    eqCheck("F five ledger debits", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='withdraw'", [a.id]), 5);
    eqCheck("F ledger reconciles", 1000 + await ledgerSum(a.id), (await user(a.id)).balance);

    const dup = await Promise.all(Array.from({ length: 5 }, () =>
      Promise.resolve().then(() => Actions.requestWithdrawal.handler(ctx, {
        token: "player-a-token", amount: 10, upiId: "a@okbank",
        idempotencyKey: "claim-duplicate-key",
      })).catch((e: unknown) => e)));
    // Claim limit is already reached, so all duplicates must fail the
    // same way and create nothing; a fresh-key duplicate success case is
    // covered by BUY/QR above and by the idempotency table itself.
    check("F duplicate over-limit claims all rejected", dup.every((x: unknown) => x instanceof Error));
    eqCheck("F still five withdrawals", await count("SELECT count(*) FROM withdrawals WHERE user_id=$1", [a.id]), 5);
  }

  // Ledger shape: before/after/direction/status on new rows.
  {
    const rows = await pool.query("SELECT balance_before, balance_after, amount, direction, status FROM wallet_txns ORDER BY id DESC LIMIT 1");
    const r = rows.rows[0];
    check("ledger before/after present", r.balance_before !== null && r.balance_after !== null);
    eqCheck("ledger amount matches before/after", Number(r.amount), Number(r.balance_after) - Number(r.balance_before));
    check("ledger direction/status set", ["credit", "debit", "adjustment"].includes(r.direction) && r.status === "completed");
  }
}

main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(async () => {
    Date.now = realDateNow;
    await pool.end();
    console.log(`Wallet concurrency tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
