// API reliability/idempotency tests against isolated PostgreSQL.
process.env.ADMIN_PHONE = "9819999999";
process.env.ADMIN_PASSWORD = "test-admin-password";
process.env.AUTH_OTP_SECRET = "test-otp-secret";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import * as schema from "../src/schema";
import { hashBearerToken } from "../src/auth";
const { Actions } = await import("../src/actions");
const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const dbName = new URL(databaseUrl).pathname.slice(1);
if (!/(test|atomic)/i.test(dbName)) throw new Error(`Refusing tests on ${dbName}`);
const pool = new Pool({ connectionString: databaseUrl, max: 60 });
const database = drizzle(pool, { schema });
const databaseWithBatch = Object.assign(database, {
  batch: async (statements: any[]) => database.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(statement);
  }),
});
const ctx = { db: () => databaseWithBatch as any, invalidateQueries: () => undefined };
const IST = (hh: number, mm: number) => Date.UTC(2026, 11, 12, hh, mm) - (5 * 60 + 30) * 60_000;
let fakeNow = IST(9, 40);
const realDateNow = Date.now;
Date.now = () => fakeNow;
let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const eqCheck = (name: string, a: unknown, b: unknown) =>
  check(name, Object.is(a, b), `expected ${String(b)}, got ${String(a)}`);

async function main() {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const dir = join(process.cwd(), "drizzle", "migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) await pool.query(await readFile(join(dir, file), "utf8"));
  eqCheck("migrations applied", files.length, 12);

  await database.insert(schema.users).values([
    { phone: "9811111111", name: "Player One", upiId: "one@okbank", balance: 1200, depositBalance: 1000, winningBalance: 200, createdAt: fakeNow },
    { phone: "9812222222", name: "Player Two", upiId: "two@okbank", balance: 100, depositBalance: 100, winningBalance: 0, createdAt: fakeNow },
  ]);
  await database.insert(schema.sessions).values([
    { tokenHash: hashBearerToken("player-token"), userId: 1, createdAt: fakeNow, expiresAt: fakeNow + 86400000, lastSeenAt: fakeNow },
    { tokenHash: hashBearerToken("player2-token"), userId: 2, createdAt: fakeNow, expiresAt: fakeNow + 86400000, lastSeenAt: fakeNow },
  ]);
  await database.insert(schema.adminSessions).values({
    tokenHash: hashBearerToken("admin-token"), createdAt: fakeNow, expiresAt: fakeNow + 43200000,
  });
  await Actions.getState.handler(ctx, { token: "" });

  // 1/2 BUY duplicate sequential + concurrent, same key.
  const buyArgs = { token: "player-token", game: "sangam" as const, items: [{ digit: 3, slots: 1 }], idempotencyKey: "buy-key-0001" };
  const buy1 = await Actions.placeBuy.handler(ctx, buyArgs);
  const buy2 = await Actions.placeBuy.handler(ctx, buyArgs);
  eqCheck("1 duplicate BUY same result balance", buy2.balance, buy1.balance);
  const concurrentBuys = await Promise.all(Array.from({ length: 10 }, () =>
    Actions.placeBuy.handler(ctx, { ...buyArgs, idempotencyKey: "buy-key-0002" })));
  check("2 concurrent BUY same result", concurrentBuys.every((r) => r.balance === concurrentBuys[0]!.balance));
  let bets = await database.select().from(schema.bets).where(eq(schema.bets.userId, 1));
  eqCheck("BUY executed twice total for two keys", bets.length, 2);

  // 3/4/13 lost response: commit happened, client retries same key and
  // can also look up operation status.
  const status = await Actions.getOperationStatus.handler(ctx, {
    token: "player-token", scope: "place_buy", idempotencyKey: "buy-key-0001",
  });
  eqCheck("13 operation status completed", status.status, "completed");
  check("13 status returns original result", JSON.parse(status.resultJson!).balance === buy1.balance);
  const missing = await Actions.getOperationStatus.handler(ctx, {
    token: "player-token", scope: "place_buy", idempotencyKey: "buy-key-never",
  });
  eqCheck("status not_found for unknown key", missing.status, "not_found");
  const otherActor = await Actions.getOperationStatus.handler(ctx, {
    token: "player2-token", scope: "place_buy", idempotencyKey: "buy-key-0001",
  });
  eqCheck("status does not leak other actor", otherActor.status, "not_found");

  // 8 same key different payload conflict.
  let conflict = false;
  try {
    await Actions.placeBuy.handler(ctx, { ...buyArgs, items: [{ digit: 4, slots: 1 }] });
  } catch { conflict = true; }
  check("8 same key different payload rejected", conflict);

  // 9 different keys execute separately.
  await Actions.placeBuy.handler(ctx, { ...buyArgs, idempotencyKey: "buy-key-0003" });
  bets = await database.select().from(schema.bets).where(eq(schema.bets.userId, 1));
  eqCheck("9 different key executes", bets.length, 3);

  // SWAP duplicate + clear duplicate.
  const swapArgs = { token: "admin-token", game: "sangam" as const, digit: 7, idempotencyKey: "swap-key-0001" };
  const swaps = await Promise.all(Array.from({ length: 10 }, () => Actions.setOverride.handler(ctx, swapArgs)));
  check("concurrent swap same result", swaps.every((r) => r.roundId === swaps[0]!.roundId && r.digit === 7));
  let logs = await database.select().from(schema.overrideLog);
  eqCheck("swap log exactly once", logs.length, 1);
  eqCheck("swap actor recorded", logs[0]!.actorId.startsWith("admin:"), true);
  const clearArgs = { token: "admin-token", game: "sangam" as const, idempotencyKey: "clear-key-001" };
  const clear1 = await Actions.clearOverride.handler(ctx, clearArgs);
  const clear2 = await Actions.clearOverride.handler(ctx, clearArgs);
  eqCheck("duplicate clear returns original", clear2.digit, clear1.digit);

  // 5 duplicate claim.
  const claimArgs = { token: "player-token", amount: 100, upiId: "one@okbank", idempotencyKey: "claim-key-001" };
  const claims = await Promise.all(Array.from({ length: 10 }, () => Actions.requestWithdrawal.handler(ctx, claimArgs)));
  check("5 duplicate claim same ref", claims.every((r) => r.ref === claims[0]!.ref));
  const claimRows = await database.select().from(schema.withdrawals);
  eqCheck("claim exactly once", claimRows.length, 1);

  // 6 duplicate QR.
  const qrArgs = { token: "player-token", payString: "endingworld:pay:two@okbank", amount: 50, idempotencyKey: "qr-key-000001" };
  const qrs = await Promise.all(Array.from({ length: 10 }, () => Actions.qrSend.handler(ctx, qrArgs)));
  check("6 duplicate QR same ref", qrs.every((r) => r.ref === qrs[0]!.ref));
  const transfers = await database.select().from(schema.qrTransfers);
  eqCheck("QR transfer exactly once", transfers.length, 1);

  // 7 duplicate broadcast.
  const bcArgs = { token: "admin-token", title: "Hello", message: "Draw soon", audience: "all" as const, idempotencyKey: "broadcast-001" };
  const bcs = await Promise.all(Array.from({ length: 10 }, () => Actions.sendBroadcast.handler(ctx, bcArgs)));
  check("7 duplicate broadcast same id", bcs.every((r) => r.broadcastId === bcs[0]!.broadcastId));
  const bcRows = await database.select().from(schema.broadcasts);
  eqCheck("broadcast exactly once", bcRows.length, 1);
  eqCheck("broadcast actor recorded", bcRows[0]!.actorId.startsWith("admin:"), true);
  const notifs = await database.select().from(schema.notifications).where(eq(schema.notifications.kind, "broadcast"));
  eqCheck("broadcast notifications once per user", notifs.length, 2);
  const bcStatus = await Actions.getOperationStatus.handler(ctx, {
    token: "admin-token", scope: "send_broadcast", idempotencyKey: "broadcast-001",
  });
  eqCheck("broadcast status completed", bcStatus.status, "completed");

  // Duplicate claim-limit: history exactly once.
  const limitArgs = { token: "admin-token", userIds: [1, 2], limit: 7, idempotencyKey: "limit-key-001" };
  await Promise.all(Array.from({ length: 10 }, () => Actions.setClaimLimit.handler(ctx, limitArgs)));
  const limitHistory = await database.select().from(schema.claimLimitChanges);
  eqCheck("claim-limit history once per user", limitHistory.length, 2);

  // 10/11 failure before commit rolls back; retry with same key then works
  // because no idempotency record was committed.
  let failedBuy = false;
  try {
    await Actions.placeBuy.handler(ctx, {
      token: "player2-token", game: "sangam", items: [{ digit: 1, slots: 100 }], idempotencyKey: "buy-fail-0001",
    });
  } catch { failedBuy = true; }
  check("10 insufficient BUY fails", failedBuy);
  const failStatus = await Actions.getOperationStatus.handler(ctx, {
    token: "player2-token", scope: "place_buy", idempotencyKey: "buy-fail-0001",
  });
  eqCheck("10 failed op not committed", failStatus.status, "not_found");
  const retryBuy = await Actions.placeBuy.handler(ctx, {
    token: "player2-token", game: "sangam", items: [{ digit: 1, slots: 1 }], idempotencyKey: "buy-fail-0001",
  });
  check("11 retry after rollback executes once", retryBuy.totalStake === 11);

  // 12 client abort during mutation is indistinguishable from lost
  // response at the API layer: commit + same-key retry returns original.
  const abortArgs = { token: "player-token", game: "chetak" as const, items: [{ digit: 2, slots: 1 }], idempotencyKey: "buy-abort-001" };
  const committed = await Actions.placeBuy.handler(ctx, abortArgs);
  const afterAbort = await Actions.placeBuy.handler(ctx, abortArgs);
  eqCheck("12 abort/lost-response retry original", afterAbort.balance, committed.balance);
}
main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(async () => {
    Date.now = realDateNow;
    await pool.end();
    console.log(`API reliability tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
