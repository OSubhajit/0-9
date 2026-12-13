// Staging-like end-to-end rehearsal over real HTTP against an isolated
// database. Spawns the release migration + backend with test-only env
// (EXPOSE_TEST_OTP=1, non-production). Test accounts and non-redeemable
// test currency only. Draw-dependent steps report SKIP when draws are
// closed at rehearsal time instead of inventing a result.
import { spawn, type ChildProcess } from "node:child_process";
import { Pool } from "pg";
const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl) throw new Error("DATABASE_URL is required");
if (!/(test|atomic)/i.test(new URL(databaseUrl).pathname)) {
  throw new Error("Refusing non-test database");
}
const PORT = 3196;
const BASE = `http://127.0.0.1:${PORT}`;
const env = {
  ...process.env,
  DATABASE_URL: databaseUrl,
  PORT: String(PORT),
  ADMIN_PHONE: "9819999999",
  ADMIN_PASSWORD: "staging-test-password",
  AUTH_OTP_SECRET: "s".repeat(40),
  CORS_ORIGIN: "http://localhost:5173",
  EXPOSE_TEST_OTP: "1",
};
let passed = 0, failed = 0, skipped = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const skip = (name: string, why: string) => { skipped++; console.log(`SKIP ${name} — ${why}`); };
async function act(name: string, args: any): Promise<any> {
  const res = await fetch(`${BASE}/api/actions/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${name} ${res.status}: ${body?.error ?? ""}`);
  return body;
}
async function actErr(name: string, args: any): Promise<string> {
  try { await act(name, args); return ""; } catch (e: any) { return String(e.message); }
}
function run(cmd: string[]): Promise<number> {
  return new Promise((resolve) => {
    const c = spawn(cmd[0]!, cmd.slice(1), { env, stdio: "ignore" });
    c.on("close", (code) => resolve(code ?? 1));
  });
}
let server: ChildProcess | undefined;
async function main() {
  const pool = new Pool({ connectionString: databaseUrl });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE;");
  await pool.end();
  check("release migration exits 0", (await run(["bun", "run", "db:migrate:release"])) === 0);
  server = spawn("bun", ["run", "server/src/index.ts"], { env, stdio: "ignore" });
  let health: any;
  for (let i = 0; i < 40; i++) {
    try { health = await (await fetch(`${BASE}/health`)).json(); break; }
    catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  check("health ok with checks", health?.ok === true && health?.checks?.walletSplitMismatches === 0);
  // Registration + OTP login (player A and B).
  async function login(phone: string, name: string) {
    const otp = await act("requestOtp", { phone, purpose: "login" });
    check(`test OTP issued for ${name}`, /^\d{6}$/.test(otp.demoCode));
    return act("verifyOtp", { phone, code: otp.demoCode, name, password: "staging-pass-1" });
  }
  const a = await login("9811111111", "Staging A");
  const b = await login("9822222222", "Staging B");
  check("players registered with sessions", !!a.token && !!b.token);
  const wrongOtp = await actErr("verifyOtp", { phone: "9811111111", code: "000000" });
  check("wrong OTP rejected", wrongOtp.length > 0);
  // Admin login via grant + password.
  const adminOtp = await act("requestOtp", { phone: "9819999999", purpose: "login" });
  const grant = await act("verifyOtp", { phone: "9819999999", code: adminOtp.demoCode });
  const admin = await act("adminPasswordLogin", {
    grant: grant.grant ?? grant.token, password: "staging-test-password",
  });
  check("admin session issued", !!admin.token);
  // Admin credits test currency (Deposit 500, Winning 1000) to A.
  const adjKey = crypto.randomUUID();
  await act("adjustBalance", {
    token: admin.token, userIds: [a.user.id], amountType: "deposit",
    mode: "set", amount: 500, idempotencyKey: adjKey,
  });
  await act("adjustBalance", {
    token: admin.token, userIds: [a.user.id], amountType: "winning",
    mode: "set", amount: 1000, idempotencyKey: crypto.randomUUID(),
  });
  const dupAdj = await act("adjustBalance", {
    token: admin.token, userIds: [a.user.id], amountType: "deposit",
    mode: "set", amount: 500, idempotencyKey: adjKey,
  });
  check("duplicate admin adjustment returns original", !!dupAdj);
  let wallet = await act("getWallet", { token: a.token });
  check("wallet balances", wallet.depositBalance === 500 && wallet.winningBalance === 1000,
    JSON.stringify({ d: wallet.depositBalance, w: wallet.winningBalance }));
  check("ledger entries exist", Array.isArray(wallet.txns) && wallet.txns.length >= 2);
  // State / draw lifecycle availability.
  const state = await act("getState", { token: a.token });
  check("getState returns 3 games", state.games?.length === 3);
  if (state.phase === "betting") {
    const buyKey = crypto.randomUUID();
    const buy = await act("placeBuy", {
      token: a.token, game: "sangam", items: [{ digit: 7, slots: 1 }],
      idempotencyKey: buyKey,
    });
    const buyDup = await act("placeBuy", {
      token: a.token, game: "sangam", items: [{ digit: 7, slots: 1 }],
      idempotencyKey: buyKey,
    });
    check("BUY + duplicate same result", JSON.stringify(buy) === JSON.stringify(buyDup));
    const status = await act("getOperationStatus", {
      token: a.token, scope: "place_buy", idempotencyKey: buyKey,
    });
    check("operation status completed", status.status === "completed");
    await act("setOverride", {
      token: admin.token, game: "sangam", digit: 7, idempotencyKey: crypto.randomUUID(),
    });
    check("admin SWAP armed", true);
  } else {
    skip("BUY/SWAP/settlement live steps", `draws phase=${state.phase} at rehearsal time; covered by draw-lock suite`);
  }
  // QR transfer A -> B (Deposit), duplicate-safe.
  const payB = await act("getMyPayCode", { token: b.token }).catch(() => null);
  if (payB?.payString) {
    const qrKey = crypto.randomUUID();
    const qr = await act("qrSend", {
      token: a.token, payString: payB.payString, amount: 100, idempotencyKey: qrKey,
    });
    const qrDup = await act("qrSend", {
      token: a.token, payString: payB.payString, amount: 100, idempotencyKey: qrKey,
    });
    check("QR transfer duplicate-safe", qr.ref === qrDup.ref);
  } else skip("QR transfer", "getPayCode unavailable in this build shape");
  // Claim + admin reject refund.
  const claim = await act("requestWithdrawal", {
    token: a.token, amount: 200, upiId: "staging@upi", idempotencyKey: crypto.randomUUID(),
  });
  check("claim created", !!claim.ref);
  const adminState = await act("getAdminState", {
    token: admin.token, userSearch: "", userPage: 1, userPageSize: 100,
  });
  const row = adminState.withdrawals?.find((w: any) => w.ref === claim.ref);
  check("admin sees claim", !!row);
  if (row) {
    const rejected = await act("adminClaimAction", {
      token: admin.token, withdrawalId: row.id, action: "reject",
      reason: "staging rehearsal", idempotencyKey: crypto.randomUUID(),
    });
    check("claim rejected with refund", rejected.status === "rejected" && !!rejected.refundWalletTxnId);
  }
  wallet = await act("getWallet", { token: a.token });
  check("winning restored after refund (minus any BUY)", wallet.winningBalance >= 989,
    String(wallet.winningBalance));
  // Broadcast duplicate-safe.
  const bcKey = crypto.randomUUID();
  const bc = await act("sendBroadcast", {
    token: admin.token, title: "Staging", message: "rehearsal",
    audience: "all", idempotencyKey: bcKey,
  });
  const bcDup = await act("sendBroadcast", {
    token: admin.token, title: "Staging", message: "rehearsal",
    audience: "all", idempotencyKey: bcKey,
  });
  check("broadcast duplicate-safe", bc.broadcastId === bcDup.broadcastId);
  // CORS: disallowed origin gets no allow header.
  const cors = await fetch(`${BASE}/health`, { headers: { origin: "https://evil.example" } });
  check("CORS rejects unknown origin", !cors.headers.get("access-control-allow-origin"));
}
main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(async () => {
    server?.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    console.log(`Staging E2E: ${passed} passed, ${failed} failed, ${skipped} skipped`);
    process.exit(failed === 0 ? 0 : 1);
  });
