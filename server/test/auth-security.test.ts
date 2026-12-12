// Authentication/session security tests against isolated PostgreSQL.
// DATABASE_URL=postgresql://.../number_game_atomic_test bun run test:auth-security
process.env.ADMIN_PHONE = "9819999999";
process.env.ADMIN_PASSWORD = "test-admin-password";
process.env.AUTH_OTP_SECRET = "test-otp-secret";
process.env.EXPOSE_TEST_OTP = "1";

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
if (!/(test|atomic)/i.test(dbName)) throw new Error(`Refusing destructive tests on ${dbName}`);
const pool = new Pool({ connectionString: databaseUrl, max: 60 });
const database = drizzle(pool, { schema });
const databaseWithBatch = Object.assign(database, {
  batch: async (statements: any[]) => database.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(statement);
  }),
});
const ctx = { db: () => databaseWithBatch as any, invalidateQueries: () => undefined };
let fakeNow = Date.UTC(2026, 11, 12, 4, 10, 0);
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
let resetCount = 0;
async function reset() {
  fakeNow = Date.UTC(2026, 11, 12, 4, 10, 0) + (++resetCount) * 60 * 60_000;
  await pool.query(`TRUNCATE TABLE admin_grants, admin_sessions, balance_adjustments, bets, broadcasts, claim_events, claim_limit_changes, idempotency_keys, notifications, otp_codes, override_log, qr_transfers, rounds, sessions, users, wallet_txns, withdrawals RESTART IDENTITY CASCADE`);
}
async function request(phone: string, purpose: "login" | "reset" = "login") {
  return Actions.requestOtp.handler(ctx, { phone, purpose });
}
async function verify(phone: string, code: string, password = "") {
  return Actions.verifyOtp.handler(ctx, { phone, code, name: "Auth Player", upiId: "", password });
}
function legacyHash(pw: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  const s = `ng-test::${pw}`;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `t_${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}`;
}

async function main() {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const dir = join(process.cwd(), "drizzle", "migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) await pool.query(await readFile(join(dir, file), "utf8"));
  eqCheck("migrations applied", files.length, 12);
  const columns = await pool.query(
    `SELECT table_name,column_name FROM information_schema.columns
     WHERE table_schema='public' AND (
       (table_name='otp_codes' AND column_name='code') OR
       (table_name IN ('sessions','admin_sessions','admin_grants') AND column_name='token'))`,
  );
  eqCheck("no plaintext OTP/token columns", columns.rowCount, 0);

  // OTP storage, cooldown, replacement, concurrent single-use, replay.
  {
    await reset();
    const first = await request("9811111111");
    check("test OTP exposed only by explicit flag", /^\d{6}$/.test(first.demoCode));
    const rows = await database.select().from(schema.otpCodes);
    check("1 plaintext OTP not stored", rows[0]!.codeHash !== first.demoCode && rows[0]!.codeHash.length === 64);
    let cooldown = false;
    try { await request("9811111111"); } catch { cooldown = true; }
    check("resend cooldown enforced", cooldown);
    fakeNow += 31_000;
    const second = await request("9811111111");
    let oldRejected = false;
    try { await verify("9811111111", first.demoCode); } catch { oldRejected = true; }
    check("replaced OTP invalid", oldRejected);
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => verify("9811111111", second.demoCode)));
    eqCheck("4 concurrent OTP only one succeeds", results.filter((r) => r.status === "fulfilled").length, 1);
    let replay = false;
    try { await verify("9811111111", second.demoCode); } catch { replay = true; }
    check("3 OTP replay rejected", replay);
  }

  // Expiry and attempts.
  {
    await reset();
    const expired = await request("9811111111");
    fakeNow += 5 * 60_000 + 1;
    let rejected = false;
    try { await verify("9811111111", expired.demoCode); } catch { rejected = true; }
    check("2 expired OTP rejected", rejected);

    await reset();
    const otp = await request("9811111111");
    const wrong = otp.demoCode === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) {
      try { await verify("9811111111", wrong); } catch { /* expected */ }
    }
    let correctRejected = false;
    try { await verify("9811111111", otp.demoCode); } catch { correctRejected = true; }
    check("5 incorrect attempts limited", correctRejected);
    const row = (await database.select().from(schema.otpCodes))[0]!;
    eqCheck("attempts recorded in DB", row.attempts, 5);
  }

  // Password policy, Argon2id, session hashing/expiry/revocation.
  let playerToken = "";
  {
    await reset();
    const otp = await request("9811111111");
    let weak = false;
    try { await verify("9811111111", otp.demoCode, "short"); } catch { weak = true; }
    check("7 weak password rejected", weak);
    const result = await verify("9811111111", otp.demoCode, "correct horse battery staple");
    if (result.kind !== "player") throw new Error("expected player");
    playerToken = result.token;
    const user = (await database.select().from(schema.users))[0]!;
    check("6 password Argon2id not plaintext", user.passwordHash.startsWith("$argon2id$") && !user.passwordHash.includes("correct horse"));
    const session = (await database.select().from(schema.sessions))[0]!;
    eqCheck("8 session token stored hashed", session.tokenHash, hashBearerToken(playerToken));
    check("8 raw session token absent", session.tokenHash !== playerToken);
    const login = await Actions.loginWithPassword.handler(ctx, { phone: "9811111111", password: "correct horse battery staple" });
    check("16 password login still works", login.token.length > 20);
    await Actions.logout.handler(ctx, { token: login.token });
    const afterLogout = await Actions.getSession.handler(ctx, { token: login.token });
    eqCheck("10 revoked session rejected", afterLogout.user, null);
    await pool.query("UPDATE sessions SET expires_at=$1 WHERE token_hash=$2", [fakeNow - 1, hashBearerToken(playerToken)]);
    const afterExpiry = await Actions.getSession.handler(ctx, { token: playerToken });
    eqCheck("9 expired session rejected", afterExpiry.user, null);
  }

  // Legacy password upgrade without reset.
  {
    await reset();
    await database.insert(schema.users).values({
      phone: "9811111111", name: "Legacy", passwordHash: legacyHash("oldpass"),
      createdAt: fakeNow,
    });
    const login = await Actions.loginWithPassword.handler(ctx, { phone: "9811111111", password: "oldpass" });
    check("legacy password login preserved", login.token.length > 20);
    const user = (await database.select().from(schema.users))[0]!;
    check("legacy hash upgraded to Argon2id", user.passwordHash.startsWith("$argon2id$"));
    const relogin = await Actions.loginWithPassword.handler(ctx, { phone: "9811111111", password: "oldpass" });
    check("upgraded legacy password still verifies", relogin.token.length > 20);
  }

  // Reset purpose, concurrent consumption, replay, session revocation.
  {
    await reset();
    const loginOtp = await request("9811111111", "login");
    const verified = await verify("9811111111", loginOtp.demoCode, "initial-password");
    if (verified.kind !== "player") throw new Error("expected player");
    const oldToken = verified.token;
    const resetOtp = await request("9811111111", "reset");
    const results = await Promise.allSettled(Array.from({ length: 10 }, () =>
      Actions.resetPassword.handler(ctx, {
        phone: "9811111111", code: resetOtp.demoCode, newPassword: "replacement-password",
      })));
    eqCheck("13 concurrent reset only one succeeds", results.filter((r) => r.status === "fulfilled").length, 1);
    let replay = false;
    try {
      await Actions.resetPassword.handler(ctx, {
        phone: "9811111111", code: resetOtp.demoCode, newPassword: "another-password",
      });
    } catch { replay = true; }
    check("12 reset token replay rejected", replay);
    const oldSession = await Actions.getSession.handler(ctx, { token: oldToken });
    eqCheck("11 reset revokes previous sessions", oldSession.user, null);
    const login = await Actions.loginWithPassword.handler(ctx, {
      phone: "9811111111", password: "replacement-password",
    });
    check("reset password login works", login.token.length > 20);
    // Login-purpose OTP cannot reset.
    fakeNow += 31_000;
    const loginOnly = await request("9811111111", "login");
    let purposeRejected = false;
    try {
      await Actions.resetPassword.handler(ctx, {
        phone: "9811111111", code: loginOnly.demoCode, newPassword: "purpose-password",
      });
    } catch { purposeRejected = true; }
    check("login OTP cannot reset password", purposeRejected);
  }

  // Admin grant/session isolation and concurrent grant consumption.
  {
    await reset();
    const otp = await request("9819999999");
    const verified = await verify("9819999999", otp.demoCode);
    if (verified.kind !== "admin") throw new Error("expected admin grant");
    const grantRow = (await database.select().from(schema.adminGrants))[0]!;
    eqCheck("grant stored hashed", grantRow.tokenHash, hashBearerToken(verified.grant));
    const results = await Promise.allSettled(Array.from({ length: 10 }, () =>
      Actions.adminPasswordLogin.handler(ctx, {
        grant: verified.grant, password: "test-admin-password",
      })));
    eqCheck("concurrent grant only one succeeds", results.filter((r) => r.status === "fulfilled").length, 1);
    const success = results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ token: string }>;
    const adminToken = success.value.token;
    const adminSession = (await database.select().from(schema.adminSessions))[0]!;
    eqCheck("admin session stored hashed", adminSession.tokenHash, hashBearerToken(adminToken));
    const asPlayer = await Actions.getSession.handler(ctx, { token: adminToken });
    eqCheck("15 admin session is not player session", asPlayer.user, null);

    const playerOtp = await request("9811111111");
    const player = await verify("9811111111", playerOtp.demoCode);
    if (player.kind !== "player") throw new Error("expected player");
    let adminRejected = false;
    try { await Actions.getAdminState.handler(ctx, { token: player.token, userSearch: "", userPage: 1, userPageSize: 100 }); } catch { adminRejected = true; }
    check("14 player session cannot access admin", adminRejected);
    await Actions.adminLogout.handler(ctx, { token: adminToken });
    let revokedAdmin = false;
    try { await Actions.getAdminState.handler(ctx, { token: adminToken, userSearch: "", userPage: 1, userPageSize: 100 }); } catch { revokedAdmin = true; }
    check("revoked admin session rejected", revokedAdmin);
  }
}

main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(async () => {
    Date.now = realDateNow;
    await pool.end();
    console.log(`Auth security tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
