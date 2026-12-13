// Migration execution tests against isolated PostgreSQL only.
import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const dbName = new URL(databaseUrl).pathname.slice(1);
if (!/(test|atomic)/i.test(dbName)) throw new Error(`Refusing ${dbName}`);
let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
function runMigrate(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("bun", ["run", "server/src/migrate.ts"], {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}
async function reset(pool: Pool) {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE;");
}
async function main() {
  const pool = new Pool({ connectionString: databaseUrl });
  // Clean migration.
  await reset(pool);
  check("clean migration exits 0", (await runMigrate()) === 0);
  const tables = await pool.query(
    "SELECT count(*)::int c FROM information_schema.tables WHERE table_schema='public'");
  check("clean migration creates tables", tables.rows[0].c >= 17);
  // Idempotent rerun.
  check("rerun migration exits 0", (await runMigrate()) === 0);
  // Simultaneous attempts serialize via advisory lock; both succeed,
  // schema applied once.
  await reset(pool);
  const codes = await Promise.all([runMigrate(), runMigrate(), runMigrate()]);
  check("simultaneous migrations all exit 0", codes.every((c) => c === 0), codes.join(","));
  const journal = await pool.query("SELECT count(*)::int c FROM drizzle.__drizzle_migrations");
  check("migrations applied exactly once", journal.rows[0].c === 12, String(journal.rows[0].c));
  // Upgrade from historical schema (0000-0004 applied manually).
  await reset(pool);
  const dir = join(process.cwd(), "drizzle", "migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files.slice(0, 5)) await pool.query(await readFile(join(dir, f), "utf8"));
  await pool.query(
    `INSERT INTO users(phone,name,balance,deposit_balance,winning_balance,created_at)
     VALUES ('9811111111','Legacy',150,100,50,1765500000000)`);
  check("upgrade migration exits 0", (await runMigrate()) === 0);
  const user = await pool.query("SELECT balance FROM users WHERE id=1");
  check("upgrade preserves data", user.rows[0].balance === 150);
  // Failed migration stops release (non-zero): conflicting pre-existing
  // table makes 0000 fail.
  await reset(pool);
  await pool.query("CREATE TABLE users (bogus text)");
  check("failed migration exits non-zero", (await runMigrate()) !== 0);
  await pool.end();
}
main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(() => {
    console.log(`Migration execution tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
