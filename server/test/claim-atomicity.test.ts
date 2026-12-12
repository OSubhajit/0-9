// Claim atomicity tests against isolated PostgreSQL.
// DATABASE_URL=postgresql://.../number_game_atomic_test bun run test:claim-atomicity
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import * as schema from "../src/schema";
import { Actions } from "../src/actions";
import { hashBearerToken } from "../src/auth";
import { applyWalletDelta, lockWalletUser, withWalletTransaction } from "../src/wallet";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const dbName = new URL(databaseUrl).pathname.slice(1);
if (!/(test|atomic)/i.test(dbName)) throw new Error(`Refusing destructive tests on ${dbName}`);
const pool = new Pool({ connectionString: databaseUrl, max: 60 });
const database = drizzle(pool, { schema });
const databaseWithBatch = Object.assign(database, {
  batch: async (statements: any[]) => database.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(statement);
  }),
});
const ctx = { db: () => databaseWithBatch as any, invalidateQueries: () => undefined };
const IST = (hh: number, mm: number, ss = 0) => Date.UTC(2026, 11, 12, hh, mm, ss) - (5 * 60 + 30) * 60_000;
let fakeNow = IST(9, 40);
const realDateNow = Date.now;
Date.now = () => fakeNow;
let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
function eqCheck(name: string, actual: unknown, expected: unknown) {
  check(name, Object.is(actual, expected), `expected ${String(expected)}, got ${String(actual)}`);
}
async function reset(winning = 1000, deposit = 0) {
  fakeNow = IST(9, 40);
  await pool.query(`TRUNCATE TABLE admin_grants, admin_sessions, balance_adjustments, bets, broadcasts, claim_events, claim_limit_changes, idempotency_keys, notifications, otp_codes, override_log, qr_transfers, rounds, sessions, users, wallet_txns, withdrawals RESTART IDENTITY CASCADE`);
  const [a] = await database.insert(schema.users).values({
    phone: "9811111111", name: "Player A", upiId: "a@okbank",
    balance: deposit + winning, depositBalance: deposit, winningBalance: winning, createdAt: fakeNow,
  }).returning();
  await database.insert(schema.sessions).values({ tokenHash: hashBearerToken("player-a-token"), userId: a!.id, createdAt: fakeNow, expiresAt: fakeNow + 30*24*60*60_000, lastSeenAt: fakeNow });
  await database.insert(schema.adminSessions).values({ tokenHash: hashBearerToken("admin-token"), createdAt: fakeNow, expiresAt: fakeNow + 12*60*60_000 });
  await Actions.getState.handler(ctx, { token: "player-a-token" });
  return a!;
}
async function user(id: number) { return (await database.select().from(schema.users).where(eq(schema.users.id, id)))[0]!; }
async function claim(id: number) { return (await database.select().from(schema.withdrawals).where(eq(schema.withdrawals.id, id)))[0]!; }
async function count(sql: string, params: unknown[] = []) { return Number((await pool.query(sql, params as any[])).rows[0].count); }
const claimReq = (amount: number, key: string) => Actions.requestWithdrawal.handler(ctx, {
  token: "player-a-token", amount, upiId: "a@okbank", idempotencyKey: key,
});
const adminReq = (withdrawalId: number, action: "approve" | "reject" | "cancel" | "pay", key: string, reason = "test") =>
  Actions.adminClaimAction.handler(ctx, { token: "admin-token", withdrawalId, action, reason, idempotencyKey: key });

async function main() {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const dir = join(process.cwd(), "drizzle", "migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) await pool.query(await readFile(join(dir, file), "utf8"));
  eqCheck("migrations applied", files.length, 12);

  // A/E: debit failure and insufficient balance create nothing.
  {
    const a = await reset(200);
    let threw = false;
    try { await claimReq(500, "claim-insufficient"); } catch { threw = true; }
    check("A/E insufficient claim rejected", threw);
    eqCheck("A/E no claim", await count("SELECT count(*) FROM withdrawals WHERE user_id=$1", [a.id]), 0);
    eqCheck("A/E no ledger", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1", [a.id]), 0);
    eqCheck("A/E balance unchanged", (await user(a.id)).winningBalance, 200);
  }

  // B/D: successful claim, duplicate concurrent retries, payload mismatch.
  let claimId = 0;
  {
    const a = await reset(1000);
    const results = await Promise.all(Array.from({ length: 10 }, () => claimReq(500, "claim-duplicate-key")));
    claimId = results[0]!.withdrawalId;
    check("D duplicate retries same claim", results.every((r) => r.withdrawalId === claimId && r.ref === results[0]!.ref));
    eqCheck("B exactly one claim", await count("SELECT count(*) FROM withdrawals WHERE user_id=$1", [a.id]), 1);
    eqCheck("B exactly one ledger debit", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='withdraw'", [a.id]), 1);
    eqCheck("B winning debited once", (await user(a.id)).winningBalance, 500);
    const c = await claim(claimId);
    check("B claim linked to ledger", c.walletTxnId !== null);
    eqCheck("B create event recorded", await count("SELECT count(*) FROM claim_events WHERE withdrawal_id=$1 AND action='create'", [claimId]), 1);
    let mismatch = false;
    try { await claimReq(501, "claim-duplicate-key"); } catch { mismatch = true; }
    check("D same key different payload rejected", mismatch);
    eqCheck("D mismatch created nothing", await count("SELECT count(*) FROM withdrawals WHERE user_id=$1", [a.id]), 1);
  }

  // C: forced failure after debit/ledger, before claim completion.
  {
    const a = await reset(1000);
    let threw = false;
    try {
      await withWalletTransaction(database, async (tx) => {
        const locked = await lockWalletUser(tx, a.id);
        await applyWalletDelta(tx, {
          user: locked!, winningDelta: -500, kind: "withdraw", ref: "forced-failure",
          note: "forced failure", now: fakeNow, idempotencyKey: "forced-failure-key",
        });
        throw new Error("forced failure before claim insert");
      });
    } catch { threw = true; }
    check("C forced failure threw", threw);
    eqCheck("C balance preserved", (await user(a.id)).winningBalance, 1000);
    eqCheck("C no claim", await count("SELECT count(*) FROM withdrawals WHERE user_id=$1", [a.id]), 0);
    eqCheck("C no ledger", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1", [a.id]), 0);
  }

  // F: concurrent approve vs reject — exactly one transition.
  {
    const a = await reset(1000);
    const created = await claimReq(300, "claim-race-create");
    const results = await Promise.allSettled([
      adminReq(created.withdrawalId, "approve", "claim-race-approve"),
      adminReq(created.withdrawalId, "reject", "claim-race-reject"),
    ]);
    eqCheck("F exactly one transition succeeds", results.filter((r) => r.status === "fulfilled").length, 1);
    const c = await claim(created.withdrawalId);
    check("F final status approved or rejected", ["approved", "rejected"].includes(c.status), c.status);
    const refunds = await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='claim_refund'", [a.id]);
    eqCheck("F refund matches outcome", refunds, c.status === "rejected" ? 1 : 0);
    eqCheck("F balance matches outcome", (await user(a.id)).winningBalance, c.status === "rejected" ? 1000 : 700);
  }

  // G/H: approve, duplicate pay, then separate reject refund exactly once.
  {
    const a = await reset(1000);
    const created = await claimReq(400, "claim-pay-create");
    await adminReq(created.withdrawalId, "approve", "claim-pay-approve");
    const pays = await Promise.all(Array.from({ length: 10 }, () =>
      adminReq(created.withdrawalId, "pay", "claim-pay-duplicate")));
    check("G duplicate pay same result", pays.every((p) => p.status === "paid" && p.withdrawalId === created.withdrawalId));
    eqCheck("G claim paid once", (await claim(created.withdrawalId)).status, "paid");
    eqCheck("G no second wallet debit", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='withdraw'", [a.id]), 1);
    eqCheck("G one pay event", await count("SELECT count(*) FROM claim_events WHERE withdrawal_id=$1 AND action='pay'", [created.withdrawalId]), 1);
    let secondPayRejected = false;
    try { await adminReq(created.withdrawalId, "pay", "claim-pay-second-key"); } catch { secondPayRejected = true; }
    check("G paid claim cannot pay again", secondPayRejected);

    const second = await claimReq(200, "claim-reject-create");
    eqCheck("H winning before reject", (await user(a.id)).winningBalance, 400);
    const rejected = await adminReq(second.withdrawalId, "reject", "claim-reject-action", "invalid UPI");
    eqCheck("H rejected status", rejected.status, "rejected");
    eqCheck("H refund restored winning", (await user(a.id)).winningBalance, 600);
    eqCheck("H one refund ledger", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='claim_refund'", [a.id]), 1);
    const dupReject = await adminReq(second.withdrawalId, "reject", "claim-reject-action", "invalid UPI");
    eqCheck("H duplicate reject returns original", dupReject.status, "rejected");
    eqCheck("H duplicate reject no second refund", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='claim_refund'", [a.id]), 1);
  }

  // Invalid/unlinked claim can never be approved, paid, or auto-paid.
  {
    const a = await reset(1000);
    const [bad] = await database.insert(schema.withdrawals).values({
      userId: a.id, amount: 500, upiId: "a@okbank", status: "processing",
      ref: "pout_INVALID", idempotencyKey: "invalid-claim-key", createdAt: fakeNow,
    }).returning();
    let approveRejected = false;
    try { await adminReq(bad!.id, "approve", "invalid-approve"); } catch { approveRejected = true; }
    check("invalid claim approve rejected", approveRejected);
    fakeNow = IST(9, 40, 9);
    await Actions.getWallet.handler(ctx, { token: "player-a-token" });
    eqCheck("invalid claim auto-failed not paid", (await claim(bad!.id)).status, "failed");
    eqCheck("invalid claim balance untouched", (await user(a.id)).winningBalance, 1000);
  }

  // I: claim during settlement — exactly one win credit and one claim debit.
  {
    const a = await reset(200, 100);
    const rounds = await database.select().from(schema.rounds).where(eq(schema.rounds.startsAt, IST(9, 33)));
    const sangam = rounds.find((r) => r.game === "sangam")!;
    await pool.query("DELETE FROM bets WHERE round_id=$1", [sangam.id]);
    await database.insert(schema.bets).values([
      { roundId: sangam.id, game: "sangam", userId: a.id, digit: 1, stake: 11, isCrowd: 0, createdAt: fakeNow },
      { roundId: sangam.id, game: "sangam", userId: null, digit: 2, stake: 11, isCrowd: 1, createdAt: fakeNow },
      { roundId: sangam.id, game: "sangam", userId: null, digit: 2, stake: 11, isCrowd: 1, createdAt: fakeNow },
    ]);
    fakeNow = IST(10, 0, 1);
    const [claimResult] = await Promise.allSettled([
      claimReq(100, "claim-settlement-race"),
      Actions.getState.handler(ctx, { token: "" }),
      Actions.getState.handler(ctx, { token: "" }),
    ]);
    eqCheck("I claim succeeds from existing winning", claimResult.status, "fulfilled");
    eqCheck("I one win credit", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='win'", [a.id]), 1);
    eqCheck("I one claim debit", await count("SELECT count(*) FROM wallet_txns WHERE user_id=$1 AND kind='withdraw'", [a.id]), 1);
    eqCheck("I final winning 200+22-100", (await user(a.id)).winningBalance, 122);
    const c = await database.select().from(schema.withdrawals).where(eq(schema.withdrawals.userId, a.id));
    check("I claim ledger linked", c.length === 1 && c[0]!.walletTxnId !== null);
  }
}

main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(async () => {
    Date.now = realDateNow;
    await pool.end();
    console.log(`Claim atomicity tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
