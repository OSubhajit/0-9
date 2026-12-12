// Local backup/restore verification against isolated PostgreSQL only.
import { execFile, spawn } from "node:child_process";
import { readdir, readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Pool } from "pg";
const run = promisify(execFile);
const sourceUrl = process.env.DATABASE_URL ?? "";
if (!sourceUrl) throw new Error("DATABASE_URL is required");
const sourceDb = new URL(sourceUrl).pathname.slice(1);
if (!/(test|atomic)/i.test(sourceDb)) throw new Error(`Refusing ${sourceDb}`);
const adminUrl = new URL(sourceUrl); adminUrl.pathname = "/postgres";
const restoreDb = "number_game_restore_test";
const restoreUrl = new URL(sourceUrl); restoreUrl.pathname = `/${restoreDb}`;
let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
async function main() {
  const pool = new Pool({ connectionString: sourceUrl });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const dir = join(process.cwd(), "drizzle", "migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) await pool.query(await readFile(join(dir, f), "utf8"));
  const NOW = 1765500000000;
  await pool.query(
    `INSERT INTO users(phone,name,balance,deposit_balance,winning_balance,created_at)
     VALUES ('9811111111','Backup User',150,100,50,$1)`, [NOW]);
  await pool.query(
    `INSERT INTO wallet_txns(user_id,kind,amount,balance_before,balance_after,deposit_before,deposit_after,winning_before,winning_after,ref,created_at)
     VALUES (1,'topup',100,50,150,0,100,50,50,'backup-topup',$1)`, [NOW]);
  await pool.end();

  const tmp = await mkdtemp(join(tmpdir(), "ew-backup-"));
  const dump = join(tmp, "backup.dump");
  await run("pg_dump", ["--format=custom", "--file", dump, sourceUrl]);
  check("pg_dump full backup created", true);

  const admin = new Pool({ connectionString: adminUrl.toString() });
  await admin.query(`DROP DATABASE IF EXISTS ${restoreDb}`);
  await admin.query(`CREATE DATABASE ${restoreDb}`);
  await admin.end();
  await run("pg_restore", ["--dbname", restoreUrl.toString(), "--no-owner", dump]);
  check("pg_restore into fresh database", true);

  const restored = new Pool({ connectionString: restoreUrl.toString() });
  const user = await restored.query("SELECT balance,deposit_balance,winning_balance FROM users WHERE id=1");
  check("financial balances preserved",
    user.rows[0]?.balance === 150 && user.rows[0]?.winning_balance === 50);
  const ledger = await restored.query("SELECT count(*)::int c FROM wallet_txns WHERE ref='backup-topup'");
  check("ledger history preserved", ledger.rows[0].c === 1);
  const fks = await restored.query("SELECT count(*)::int c FROM pg_constraint WHERE contype='f'");
  check("referential integrity restored", fks.rows[0].c >= 13, String(fks.rows[0].c));
  const triggers = await restored.query(
    "SELECT count(*)::int c FROM pg_trigger WHERE tgname LIKE '%_immutable'");
  check("immutability triggers restored", triggers.rows[0].c === 2);
  await restored.end();

  // Application starts against restored database and health responds.
  const port = 3199;
  const child = spawn("bun", ["run", "server/src/index.ts"], {
    env: {
      ...process.env,
      DATABASE_URL: restoreUrl.toString(),
      PORT: String(port),
      ADMIN_PHONE: "9819999999",
      ADMIN_PASSWORD: "local-test-only",
      AUTH_OTP_SECRET: "local-test-only",
      CORS_ORIGIN: "http://localhost:5173",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    let health: any = null;
    for (let i = 0; i < 40 && !health; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) health = await res.json();
      } catch { /* not up yet */ }
      if (!health) await new Promise((r) => setTimeout(r, 500));
    }
    check("app starts against restored DB, health ok", health?.ok === true,
      JSON.stringify(health));
  } finally {
    child.kill("SIGTERM");
  }
}
main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(() => {
    console.log(`Backup/restore tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
