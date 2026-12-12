// Withdrawal receipt + treasury collection tests over real HTTP on an
// isolated database. Virtual currency only, test accounts only.
import { spawn, type ChildProcess } from "node:child_process";
import { Pool } from "pg";
const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl || !/(test|atomic)/i.test(new URL(databaseUrl).pathname)) {
  throw new Error("Refusing non-test database");
}
const PORT = 3194;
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
  check("migration 0011 applies clean", (await run(["bun", "run", "db:migrate:release"])) === 0);
  server = spawn("bun", ["run", "server/src/index.ts"], { env, stdio: "ignore" });
  for (let i = 0; i < 40; i++) {
    try { await fetch(`${BASE}/health`); break; }
    catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  async function login(phone: string, name: string) {
    const otp = await act("requestOtp", { phone, purpose: "login" });
    return act("verifyOtp", { phone, code: otp.demoCode, name, password: "staging-pass-1" });
  }
  const player = await login("9811111111", "Receipt Player");
  const adminOtp = await act("requestOtp", { phone: "9819999999", purpose: "login" });
  const grant = await act("verifyOtp", { phone: "9819999999", code: adminOtp.demoCode });
  const admin = await act("adminPasswordLogin", {
    grant: grant.grant ?? grant.token, password: "staging-test-password",
  });
  await act("adjustBalance", {
    token: admin.token, userIds: [player.user.id], amountType: "winning",
    mode: "set", amount: 1000, idempotencyKey: crypto.randomUUID(),
  });
  // Withdrawal creates receipt + PDF, debits Winning.
  const wd = await act("requestWithdrawal", {
    token: player.token, amount: 300, upiId: "receipt@upi",
    idempotencyKey: crypto.randomUUID(),
  });
  check("receipt id issued", /^EW-/.test(wd.receiptId));
  check("winning debited", wd.winningBalance === 700);
  const pdf = Buffer.from(wd.receiptPdfBase64, "base64");
  check("PDF header", pdf.subarray(0, 5).toString() === "%PDF-");
  check("PDF contains receipt + virtual currency text",
    pdf.includes(wd.receiptId) && pdf.includes("Not a Cash or Bank Withdrawal"));
  check("QR payload has no amount/balance", !wd.receiptQrPayload.includes("300"));
  const hashRow = await pool.query(
    "SELECT qr_token_hash FROM withdrawals WHERE receipt_id=$1", [wd.receiptId]);
  check("only token hash stored",
    /^[0-9a-f]{64}$/.test(hashRow.rows[0].qr_token_hash) &&
    !wd.receiptQrPayload.includes(hashRow.rows[0].qr_token_hash));
  // Player cannot collect own receipt; forged token rejected.
  check("player collect rejected",
    (await actErr("adminCollectReceipt", { token: player.token, qrPayload: wd.receiptQrPayload })).length > 0);
  check("forged token rejected",
    (await actErr("adminScanReceipt", {
      token: admin.token,
      qrPayload: wd.receiptQrPayload.replace(/.$/, "x"),
    })).length > 0);
  // Scan preview credits nothing.
  const preview = await act("adminScanReceipt", { token: admin.token, qrPayload: wd.receiptQrPayload });
  check("scan preview collectable", preview.collectable && preview.amount === 300);
  let treasury = await act("getAdminTreasury", { token: admin.token });
  check("scan alone credits nothing", treasury.balance === 0);
  // Concurrent collects: exactly one credit.
  const collects = await Promise.allSettled([0, 1, 2].map(() =>
    act("adminCollectReceipt", {
      token: admin.token, qrPayload: wd.receiptQrPayload,
      idempotencyKey: crypto.randomUUID(),
    })));
  const okCollects = collects.filter((c) => c.status === "fulfilled") as any[];
  check("concurrent collects one treasury txn",
    new Set(okCollects.map((c) => c.value.treasuryTxnId)).size === 1);
  treasury = await act("getAdminTreasury", { token: admin.token });
  check("treasury credited exactly once", treasury.balance === 300 && treasury.totalCollected === 300);
  // Screenshot reuse after collection: no second credit.
  const reuse = await act("adminCollectReceipt", {
    token: admin.token, qrPayload: wd.receiptQrPayload, idempotencyKey: crypto.randomUUID(),
  }).catch((e: any) => ({ error: String(e.message) }));
  treasury = await act("getAdminTreasury", { token: admin.token });
  check("reuse does not re-credit", treasury.balance === 300);
  // History shows collected.
  const wallet = await act("getWallet", { token: player.token });
  const row = wallet.withdrawals.find((w: any) => w.receiptId === wd.receiptId);
  check("history collected status", row?.statusLabel === "Collected" && !!row?.collectedAt);
  // Redistribution duplicate-safe, cannot exceed treasury.
  const redistKey = crypto.randomUUID();
  const redist = await act("adminRedistributeTreasury", {
    token: admin.token, userId: player.user.id, amount: 120, idempotencyKey: redistKey,
  });
  const redistDup = await act("adminRedistributeTreasury", {
    token: admin.token, userId: player.user.id, amount: 120, idempotencyKey: redistKey,
  });
  check("redistribution duplicate-safe", redist.treasuryTxnId === redistDup.treasuryTxnId);
  check("over-redistribution rejected",
    (await actErr("adminRedistributeTreasury", {
      token: admin.token, userId: player.user.id, amount: 9999,
      idempotencyKey: crypto.randomUUID(),
    })).length > 0);
  treasury = await act("getAdminTreasury", { token: admin.token });
  check("treasury after redistribution", treasury.balance === 180 && treasury.totalRedistributed === 120);
  // Second receipt: download rotates token; old QR invalid; reject refunds.
  const wd2 = await act("requestWithdrawal", {
    token: player.token, amount: 200, upiId: "receipt@upi",
    idempotencyKey: crypto.randomUUID(),
  });
  const fresh = await act("getWithdrawalReceiptPdf", {
    token: player.token, withdrawalId: wd2.withdrawalId,
  });
  check("download rotates QR", fresh.qrPayload !== wd2.receiptQrPayload);
  check("old QR screenshot invalid after rotation",
    (await actErr("adminScanReceipt", { token: admin.token, qrPayload: wd2.receiptQrPayload })).length > 0);
  // Expired token rejected.
  await pool.query("UPDATE withdrawals SET receipt_expires_at=$1 WHERE receipt_id=$2",
    [Date.now() - 1000, wd2.receiptId]);
  check("expired receipt rejected",
    (await actErr("adminCollectReceipt", {
      token: admin.token, qrPayload: fresh.qrPayload, idempotencyKey: crypto.randomUUID(),
    })).length > 0);
  // Reject refunds exactly once.
  const before = (await act("getWallet", { token: player.token })).winningBalance;
  const rejected = await act("adminClaimAction", {
    token: admin.token, withdrawalId: wd2.withdrawalId, action: "reject",
    reason: "receipt test", idempotencyKey: crypto.randomUUID(),
  });
  const after = (await act("getWallet", { token: player.token })).winningBalance;
  check("reject refunds exactly once", rejected.status === "rejected" && after === before + 200);
  // Treasury ledger immutable.
  let immutable = false;
  try { await pool.query("UPDATE treasury_txns SET amount=1 WHERE id=1"); }
  catch { immutable = true; }
  check("treasury ledger immutable", immutable);
  await pool.end();
}
main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(async () => {
    server?.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    console.log(`Withdrawal receipt tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
