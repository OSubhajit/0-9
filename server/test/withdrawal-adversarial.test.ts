// Adversarial audit tests for withdrawal receipt + treasury.
import { spawn, type ChildProcess } from "node:child_process";
import { Pool } from "pg";
const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl || !/(test|atomic)/i.test(new URL(databaseUrl).pathname)) {
  throw new Error("Refusing non-test database");
}
const PORT = 3193;
const BASE = `http://127.0.0.1:${PORT}`;
const env = {
  ...process.env, DATABASE_URL: databaseUrl, PORT: String(PORT),
  ADMIN_PHONE: "9819999999", ADMIN_PASSWORD: "staging-test-password",
  AUTH_OTP_SECRET: "s".repeat(40), CORS_ORIGIN: "http://localhost:5173",
  EXPOSE_TEST_OTP: "1",
};
let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
async function act(name: string, args: any): Promise<any> {
  const res = await fetch(`${BASE}/api/actions/${name}`, {
    method: "POST", headers: { "content-type": "application/json" },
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
  await run(["bun", "run", "db:migrate:release"]);
  server = spawn("bun", ["run", "server/src/index.ts"], { env, stdio: "ignore" });
  for (let i = 0; i < 40; i++) {
    try { await fetch(`${BASE}/health`); break; }
    catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  async function login(phone: string, name: string) {
    const otp = await act("requestOtp", { phone, purpose: "login" });
    return act("verifyOtp", { phone, code: otp.demoCode, name, password: "staging-pass-1" });
  }
  async function adminLogin() {
    const otp = await act("requestOtp", { phone: "9819999999", purpose: "login" });
    const grant = await act("verifyOtp", { phone: "9819999999", code: otp.demoCode });
    return act("adminPasswordLogin", {
      grant: grant.grant ?? grant.token, password: "staging-test-password",
    });
  }
  const player = await login("9811111111", "Adv Player");
  const admin1 = await adminLogin();
  // OTP cooldown: second admin login may need wait; retry after cooldown.
  await new Promise((r) => setTimeout(r, 31_000));
  const admin2 = await adminLogin();
  check("two distinct admin sessions", admin1.token !== admin2.token);
  await act("adjustBalance", {
    token: admin1.token, userIds: [player.user.id], amountType: "winning",
    mode: "set", amount: 2000, idempotencyKey: crypto.randomUUID(),
  });
  const wd = await act("requestWithdrawal", {
    token: player.token, amount: 400, upiId: "adv@upi", idempotencyKey: crypto.randomUUID(),
  });
  // Concurrent downloads: serialized, exactly one resulting QR valid.
  const downloads = await Promise.all([0, 1, 2].map(() =>
    act("getWithdrawalReceiptPdf", { token: player.token, withdrawalId: wd.withdrawalId })));
  const payloads = downloads.map((d: any) => d.qrPayload);
  check("concurrent downloads issue distinct QRs", new Set(payloads).size === 3);
  let validCount = 0;
  for (const payload of payloads) {
    const r = await act("adminScanReceipt", { token: admin1.token, qrPayload: payload })
      .catch(() => null);
    if (r?.collectable) validCount++;
  }
  check("exactly one downloaded QR remains valid", validCount === 1);
  const livePayload = payloads.find(async () => true);
  // Find the valid payload by scanning.
  let validPayload = "";
  for (const payload of payloads) {
    const r = await act("adminScanReceipt", { token: admin1.token, qrPayload: payload })
      .catch(() => null);
    if (r?.collectable) validPayload = payload;
  }
  // Unauthorized: player token and garbage admin token.
  check("player cannot collect",
    (await actErr("adminCollectReceipt", { token: player.token, qrPayload: validPayload })).length > 0);
  check("garbage admin token cannot collect",
    (await actErr("adminCollectReceipt", { token: "admin_forged", qrPayload: validPayload })).length > 0);
  check("player cannot redistribute",
    (await actErr("adminRedistributeTreasury", {
      token: player.token, userId: player.user.id, amount: 1,
      idempotencyKey: crypto.randomUUID(),
    })).length > 0);
  check("player cannot read treasury",
    (await actErr("getAdminTreasury", { token: player.token })).length > 0);
  // Two admins collect same receipt concurrently: one credit.
  const collects = await Promise.allSettled([admin1, admin2].map((a) =>
    act("adminCollectReceipt", {
      token: a.token, qrPayload: validPayload, idempotencyKey: crypto.randomUUID(),
    })));
  const ok = collects.filter((c) => c.status === "fulfilled") as any[];
  check("two-admin collect one txn",
    new Set(ok.map((c) => c.value.treasuryTxnId)).size === 1);
  // Collected cannot be cancelled/refunded.
  check("collected cancel rejected",
    (await actErr("adminClaimAction", {
      token: admin1.token, withdrawalId: wd.withdrawalId, action: "cancel",
      reason: "try refund", idempotencyKey: crypto.randomUUID(),
    })).length > 0);
  // Concurrent redistributions cannot overspend (treasury 400; 10 x 100).
  const redists = await Promise.allSettled(Array.from({ length: 10 }, () =>
    act("adminRedistributeTreasury", {
      token: admin1.token, userId: player.user.id, amount: 100,
      idempotencyKey: crypto.randomUUID(),
    })));
  const redistOk = redists.filter((r) => r.status === "fulfilled").length;
  check("concurrent redistribution capped by balance", redistOk === 4, String(redistOk));
  const treasury = await act("getAdminTreasury", { token: admin1.token });
  check("treasury never negative, ends 0", treasury.balance === 0);
  // Accounting equations from immutable ledgers.
  const sums = await pool.query(`
    SELECT
      (SELECT COALESCE(SUM(-amount),0)::int FROM wallet_txns WHERE kind='withdraw') AS debits,
      (SELECT COALESCE(SUM(amount),0)::int FROM treasury_txns WHERE kind='collection') AS collections,
      (SELECT COALESCE(SUM(amount),0)::int FROM treasury_txns WHERE kind='redistribution') AS redistributions,
      (SELECT COALESCE(SUM(amount),0)::int FROM wallet_txns WHERE kind='admin_adjust' AND note LIKE '%treasury%') AS player_credits,
      (SELECT balance FROM admin_treasury WHERE id=1) AS treasury_balance`);
  const s = sums.rows[0];
  check("debit = collected receipt amount", s.debits === 400 && s.collections === 400,
    JSON.stringify(s));
  check("treasury debit = player credit", s.redistributions === 400 && s.player_credits === 400);
  check("treasury balance equation", s.treasury_balance === s.collections - s.redistributions);
  // Revoke flow.
  const wd2 = await act("requestWithdrawal", {
    token: player.token, amount: 300, upiId: "adv@upi", idempotencyKey: crypto.randomUUID(),
  });
  await act("adminRevokeReceipt", {
    token: admin1.token, withdrawalId: wd2.withdrawalId, reason: "audit test",
  });
  check("revoked QR rejected",
    (await actErr("adminCollectReceipt", {
      token: admin1.token, qrPayload: wd2.receiptQrPayload,
      idempotencyKey: crypto.randomUUID(),
    })).length > 0);
  check("revoked receipt cannot be re-downloaded",
    (await actErr("getWithdrawalReceiptPdf", {
      token: player.token, withdrawalId: wd2.withdrawalId,
    })).includes("revoked"));
  const walletBefore = await act("getWallet", { token: player.token });
  check("revoke does not refund or collect",
    walletBefore.withdrawals.find((w: any) => w.id === wd2.withdrawalId)?.status === "processing");
  // Cancel refunds exactly once.
  const winningBefore = walletBefore.winningBalance;
  await act("adminClaimAction", {
    token: admin1.token, withdrawalId: wd2.withdrawalId, action: "cancel",
    reason: "audit", idempotencyKey: crypto.randomUUID(),
  });
  const walletAfter = await act("getWallet", { token: player.token });
  check("cancel refunds exactly once", walletAfter.winningBalance === winningBefore + 300);
  // New receipt claim never auto-pays even when backdated.
  const wd3 = await act("requestWithdrawal", {
    token: player.token, amount: 200, upiId: "adv@upi", idempotencyKey: crypto.randomUUID(),
  });
  await pool.query("UPDATE withdrawals SET created_at=$1 WHERE id=$2",
    [Date.now() - 60_000, wd3.withdrawalId]);
  const wallet3 = await act("getWallet", { token: player.token });
  check("receipt claim not auto-paid",
    wallet3.withdrawals.find((w: any) => w.id === wd3.withdrawalId)?.status === "processing");
  // PDF checks: IST label, masked id, status, unique receipt ids.
  const pdf = Buffer.from(wd3.receiptPdfBase64, "base64").toString("latin1");
  check("PDF IST + masked + status",
    pdf.includes("IST") && pdf.includes("Pending Admin Collection") &&
    pdf.includes("98******11") && !pdf.includes("9811111111"));
  check("receipt ids unique", new Set([wd.receiptId, wd2.receiptId, wd3.receiptId]).size === 3);
  await pool.end();
}
main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(async () => {
    server?.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    console.log(`Withdrawal adversarial tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
