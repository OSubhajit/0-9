// Database integrity tests against isolated PostgreSQL only.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const dbName = new URL(databaseUrl).pathname.slice(1);
if (!/(test|atomic)/i.test(dbName)) throw new Error(`Refusing tests on ${dbName}`);
const pool = new Pool({ connectionString: databaseUrl, max: 20 });
let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
async function expectFail(name: string, sql: string, params: unknown[] = []) {
  try { await pool.query(sql, params as any); check(name, false, "unexpectedly succeeded"); }
  catch { check(name, true); }
}
async function migrations(): Promise<string[]> {
  const dir = join(process.cwd(), "drizzle", "migrations");
  return (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()
    .map((f) => join(dir, f));
}
async function apply(files: string[]) {
  for (const f of files) await pool.query(await readFile(f, "utf8"));
}
const NOW = 1765500000000;
async function main() {
  const files = await migrations();
  check("12 migrations ordered", files.length === 12, String(files.length));

  // Historical upgrade: production-shaped data at 0004, including a
  // legacy orphan notification, then upgrade through 0010.
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await apply(files.slice(0, 5));
  await pool.query(
    `INSERT INTO users(phone,name,upi_id,balance,deposit_balance,winning_balance,created_at)
     VALUES ('9811111111','Legacy','legacy@okbank',150,100,50,$1)`, [NOW]);
  await pool.query(
    `INSERT INTO wallet_txns(user_id,kind,amount,balance_after,deposit_after,winning_after,ref,created_at)
     VALUES (1,'topup',100,100,100,0,'legacy-topup',$1)`, [NOW]);
  await pool.query(
    `INSERT INTO notifications(user_id,kind,title,created_at) VALUES (999999,'account','orphan',$1)`, [NOW]);
  await apply(files.slice(5));
  check("historical upgrade through 0010 succeeds", true);
  const legacy = await pool.query("SELECT balance,deposit_balance,winning_balance FROM users WHERE id=1");
  check("legacy balances preserved",
    legacy.rows[0].balance === 150 && legacy.rows[0].deposit_balance === 100);
  const orphan = await pool.query("SELECT count(*)::int c FROM notifications WHERE user_id=999999");
  check("legacy orphan retained, not deleted", orphan.rows[0].c === 1);

  // FK enforcement on new writes.
  await expectFail("FK ledger nonexistent user rejected",
    `INSERT INTO wallet_txns(user_id,kind,amount,balance_before,balance_after,deposit_before,deposit_after,winning_before,winning_after,created_at)
     VALUES (999999,'topup',1,0,1,0,1,0,0,$1)`, [NOW]);
  await expectFail("FK bet nonexistent round rejected",
    `INSERT INTO bets(round_id,game,user_id,digit,stake,created_at) VALUES (999999,'sangam',1,3,11,$1)`, [NOW]);
  await expectFail("FK notification nonexistent user rejected",
    `INSERT INTO notifications(user_id,kind,title,created_at) VALUES (999998,'account','x',$1)`, [NOW]);
  await expectFail("user with financial history cannot be deleted",
    "DELETE FROM users WHERE id=1");

  // Domain checks.
  await pool.query(
    `INSERT INTO rounds(game,starts_at,ends_at,result_ends_at,status) VALUES ('sangam',$1,$2,$3,'open')`,
    [NOW, NOW + 1680000, NOW + 1800000]);
  await expectFail("bet digit 42 rejected",
    `INSERT INTO bets(round_id,game,user_id,digit,stake,created_at) VALUES (1,'sangam',1,42,11,$1)`, [NOW]);
  await expectFail("bet negative stake rejected",
    `INSERT INTO bets(round_id,game,user_id,digit,stake,created_at) VALUES (1,'sangam',1,3,-5,$1)`, [NOW]);
  await expectFail("negative deposit rejected",
    "UPDATE users SET deposit_balance=-1, balance=49 WHERE id=1");
  await expectFail("split mismatch rejected",
    "UPDATE users SET balance=999 WHERE id=1");
  await expectFail("QR self-send rejected",
    `INSERT INTO qr_transfers(sender_user_id,recipient_user_id,amount,created_at) VALUES (1,1,10,$1)`, [NOW]);
  await expectFail("ledger split-after mismatch rejected",
    `INSERT INTO wallet_txns(user_id,kind,amount,balance_before,balance_after,deposit_before,deposit_after,winning_before,winning_after,created_at)
     VALUES (1,'topup',10,150,160,100,999,50,50,$1)`, [NOW]);

  // Immutability triggers.
  await expectFail("ledger UPDATE rejected", "UPDATE wallet_txns SET amount=999 WHERE id=1");
  await expectFail("ledger DELETE rejected", "DELETE FROM wallet_txns WHERE id=1");

  // Duplicate idempotency record rejected by PK.
  await pool.query(
    `INSERT INTO idempotency_keys(scope,actor_key,key,request_hash,result_json,created_at)
     VALUES ('place_buy','user:1','dup-key-1','abc','{}',$1)`, [NOW]);
  await expectFail("duplicate idempotency PK rejected",
    `INSERT INTO idempotency_keys(scope,actor_key,key,request_hash,result_json,created_at)
     VALUES ('place_buy','user:1','dup-key-1','abc','{}',$1)`, [NOW]);

  // Rollback after partial execution leaves nothing.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE users SET deposit_balance=0,balance=50 WHERE id=1");
    await client.query(
      `INSERT INTO wallet_txns(user_id,kind,amount,balance_before,balance_after,deposit_before,deposit_after,winning_before,winning_after,created_at)
       VALUES (1,'bet',-100,150,50,100,0,50,50,$1)`, [NOW]);
    await client.query("ROLLBACK");
  } finally { client.release(); }
  const after = await pool.query("SELECT deposit_balance FROM users WHERE id=1");
  check("rollback restores balance", after.rows[0].deposit_balance === 100);
  const ledgerCount = await pool.query("SELECT count(*)::int c FROM wallet_txns");
  check("rollback leaves no ledger row", ledgerCount.rows[0].c === 1);

  // Connection loss mid-transaction: destroy client, verify rollback.
  const doomed = await pool.connect();
  await doomed.query("BEGIN");
  await doomed.query("UPDATE users SET deposit_balance=0,balance=50 WHERE id=1");
  doomed.release(true); // destroys connection; server rolls back
  await new Promise((r) => setTimeout(r, 300));
  const afterLoss = await pool.query("SELECT deposit_balance FROM users WHERE id=1");
  check("connection loss rolls back", afterLoss.rows[0].deposit_balance === 100);

  // Deadlock detection: two txs lock users in opposite order; one must
  // receive 40P01 (application retry wrapper handles it, max 3 attempts).
  await pool.query(
    `INSERT INTO users(phone,name,balance,deposit_balance,winning_balance,created_at)
     VALUES ('9812222222','Two',0,0,0,$1)`, [NOW]);
  const a = await pool.connect(); const b = await pool.connect();
  let deadlock = false;
  try {
    await a.query("BEGIN"); await b.query("BEGIN");
    await a.query("SELECT id FROM users WHERE id=1 FOR UPDATE");
    await b.query("SELECT id FROM users WHERE id=2 FOR UPDATE");
    const pa = a.query("SELECT id FROM users WHERE id=2 FOR UPDATE").catch((e) => e);
    const pb = b.query("SELECT id FROM users WHERE id=1 FOR UPDATE").catch((e) => e);
    const results = await Promise.all([pa, pb]);
    deadlock = results.some((r) => r && r.code === "40P01");
  } finally {
    await a.query("ROLLBACK").catch(() => undefined);
    await b.query("ROLLBACK").catch(() => undefined);
    a.release(); b.release();
  }
  check("deadlock detected as 40P01 for bounded retry", deadlock);

  // Clean-database migration.
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await apply(files);
  const tables = await pool.query(
    "SELECT count(*)::int c FROM information_schema.tables WHERE table_schema='public'");
  check("clean migration creates all tables", tables.rows[0].c >= 17, String(tables.rows[0].c));
  const fks = await pool.query(
    "SELECT count(*)::int c FROM pg_constraint WHERE contype='f'");
  check("foreign keys present", fks.rows[0].c >= 13, String(fks.rows[0].c));
}
main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(async () => {
    await pool.end();
    console.log(`Database integrity tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
