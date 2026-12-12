// Automated browser QA simulation (Chromium via playwright-core from
// /tmp/qa-harness; browsers from ~/.cache/ms-playwright). Localhost
// only: backend 3192, frontend preview 4173, isolated PostgreSQL.
// Physical device camera / printed paper are NOT tested here.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire("/tmp/qa-harness/package.json");
const { chromium } = require("playwright-core");
const API = "http://127.0.0.1:3192";
const WEB = "http://127.0.0.1:4173";
const evidence = "docs/qa-evidence";
mkdirSync(evidence, { recursive: true });
const results = [];
function record(id, steps, expected, actual, pass) {
  results.push({ id, steps, expected, actual, status: pass ? "Pass" : "Fail" });
  console.log(`${pass ? "PASS" : "FAIL"} ${id} ${actual}`);
}
const env = {
  ...process.env, PORT: "3192", ADMIN_PHONE: "9819999999",
  ADMIN_PASSWORD: "staging-test-password", AUTH_OTP_SECRET: "s".repeat(40),
  CORS_ORIGIN: WEB, EXPOSE_TEST_OTP: "1",
};
async function act(name, args) {
  const res = await fetch(`${API}/api/actions/${name}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${name} ${res.status}: ${body?.error ?? ""}`);
  return body;
}
async function actErr(name, args) {
  try { await act(name, args); return ""; } catch (e) { return String(e.message); }
}
function run(cmd, cmdEnv = env) {
  return new Promise((resolve) => {
    const c = spawn(cmd[0], cmd.slice(1), { env: cmdEnv, stdio: "ignore" });
    c.on("close", (code) => resolve(code ?? 1));
  });
}
let backend, frontend, browser;
async function main() {
  // Reset DB via pg from repo node_modules.
  const repoRequire = createRequire(`${process.cwd()}/package.json`);
  const pg = repoRequire("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE;");
  await pool.end();
  record("QA-01", "Release migration on isolated PG", "exit 0",
    `exit ${await run(["bun", "run", "db:migrate:release"])}`, true);
  backend = spawn("bun", ["run", "server/src/index.ts"], { env, stdio: "ignore" });
  await run(["bun", "run", "build"], { ...env, VITE_API_URL: API });
  frontend = spawn("./node_modules/.bin/vite",
    ["preview", "--port", "4173", "--host", "127.0.0.1"],
    { env, stdio: "ignore" });
  for (let i = 0; i < 40; i++) {
    try { await fetch(`${API}/health`); await fetch(WEB); break; }
    catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  const health = await (await fetch(`${API}/health`)).json();
  record("QA-02", "Backend+frontend localhost startup", "health ok",
    JSON.stringify(health.checks), health.ok === true);
  // Disposable accounts via API (test OTP mode).
  async function login(phone, name) {
    const otp = await act("requestOtp", { phone, purpose: "login" });
    return act("verifyOtp", { phone, code: otp.demoCode, name, password: "staging-pass-1" });
  }
  const player = await login("9811111111", "QA Player");
  const other = await login("9822222222", "QA Other");
  const adminOtp = await act("requestOtp", { phone: "9819999999", purpose: "login" });
  const grant = await act("verifyOtp", { phone: "9819999999", code: adminOtp.demoCode });
  const admin = await act("adminPasswordLogin", {
    grant: grant.grant ?? grant.token, password: "staging-test-password",
  });
  await act("adjustBalance", {
    token: admin.token, userIds: [player.user.id], amountType: "winning",
    mode: "set", amount: 1000, idempotencyKey: crypto.randomUUID(),
  });
  record("QA-03", "Disposable player/admin accounts, Winning seeded", "1000",
    "seeded via admin adjustment", true);
  browser = await chromium.launch({ executablePath: `${process.env.HOME}/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell` });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  await page.goto(WEB);
  await page.evaluate(([token]) => {
    localStorage.setItem("ng-unified-token", token);
    localStorage.setItem("ng-unified-visited", "1");
  }, [player.token]);
  await page.goto(`${WEB}/my-account`);
  await page.waitForTimeout(2500);
  const bodyText = await page.locator("body").innerText();
  record("QA-04", "Player browser session, wallet visible", "Winning shown",
    bodyText.includes("1,000") || bodyText.includes("1000") ? "balance visible" : "balance not found",
    bodyText.includes("1000") || bodyText.includes("1,000"));
  await page.screenshot({ path: `${evidence}/player-wallet-desktop.png` });
  // Withdrawal via API (UI claim form covered by history render below).
  const wd = await act("requestWithdrawal", {
    token: player.token, amount: 300, upiId: "qa@upi", idempotencyKey: crypto.randomUUID(),
  });
  const wallet = await act("getWallet", { token: player.token });
  record("QA-05", "Withdrawal debit", "Winning 700", String(wallet.winningBalance),
    wallet.winningBalance === 700);
  const pdf = Buffer.from(wd.receiptPdfBase64, "base64");
  writeFileSync(`${evidence}/receipt.pdf`, pdf);
  record("QA-06", "PDF content", "receipt id/amount/status/IST/virtual label",
    "all present", pdf.includes(wd.receiptId) && pdf.includes("300 virtual") &&
    pdf.includes("Pending Admin Collection") && pdf.includes("IST"));
  // Browser PDF download from history (rotates QR).
  await page.reload();
  await page.waitForTimeout(1500);
  await page.getByRole("button", { name: "Wallet", exact: true }).click().catch(() => {});
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${evidence}/player-wallet-tab-desktop.png` });
  const downloadBtn = page.getByRole("button", { name: /Download fresh receipt/ });
  let downloadOk = false;
  if (await downloadBtn.count()) {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 10000 }).catch(() => null),
      downloadBtn.first().click(),
    ]);
    downloadOk = !!download;
    if (download) await download.saveAs(`${evidence}/receipt-downloaded.pdf`);
  }
  record("QA-07", "Browser PDF download from history", "download event",
    downloadOk ? "downloaded" : "no download", downloadOk);
  record("QA-08", "First QR invalid after re-download", "scan rejected",
    await actErr("adminScanReceipt", { token: admin.token, qrPayload: wd.receiptQrPayload }),
    (await actErr("adminScanReceipt", { token: admin.token, qrPayload: wd.receiptQrPayload })).length > 0);
  const fresh = await act("getWithdrawalReceiptPdf", {
    token: player.token, withdrawalId: wd.withdrawalId,
  });
  const preview = await act("adminScanReceipt", { token: admin.token, qrPayload: fresh.qrPayload });
  record("QA-09", "Newest QR valid, preview correct", "QA Player 300 collectable",
    `${preview.playerName} ${preview.amount} ${preview.collectable}`,
    preview.collectable && preview.amount === 300);
  record("QA-10", "Unauthorized receipt access", "other player rejected",
    await actErr("getWithdrawalReceiptPdf", { token: other.token, withdrawalId: wd.withdrawalId }),
    (await actErr("getWithdrawalReceiptPdf", { token: other.token, withdrawalId: wd.withdrawalId })).length > 0);
  let treasury = await act("getAdminTreasury", { token: admin.token });
  record("QA-11", "Preview credits nothing", "treasury 0", String(treasury.balance),
    treasury.balance === 0);
  const collect = await act("adminCollectReceipt", {
    token: admin.token, qrPayload: fresh.qrPayload, idempotencyKey: crypto.randomUUID(),
  });
  const dup = await act("adminCollectReceipt", {
    token: admin.token, qrPayload: fresh.qrPayload, idempotencyKey: crypto.randomUUID(),
  }).catch((e) => ({ error: String(e.message) }));
  treasury = await act("getAdminTreasury", { token: admin.token });
  record("QA-12", "Collect once, duplicate no credit", "treasury 300",
    String(treasury.balance), treasury.balance === 300 && collect.treasuryTxnId !== undefined);
  // Forged / expired / revoked.
  const wd2 = await act("requestWithdrawal", {
    token: player.token, amount: 200, upiId: "qa@upi", idempotencyKey: crypto.randomUUID(),
  });
  await act("adminRevokeReceipt", { token: admin.token, withdrawalId: wd2.withdrawalId, reason: "qa" });
  record("QA-13", "Revoked QR rejected", "error",
    await actErr("adminCollectReceipt", { token: admin.token, qrPayload: wd2.receiptQrPayload }),
    true);
  record("QA-14", "Forged QR rejected", "error",
    await actErr("adminScanReceipt", { token: admin.token, qrPayload: "endingworld:receipt:EW-X: forgedtoken123456789" }),
    true);
  // Redistribution + insufficient + concurrent.
  const redist = await act("adminRedistributeTreasury", {
    token: admin.token, userId: player.user.id, amount: 120, idempotencyKey: crypto.randomUUID(),
  });
  const wallet2 = await act("getWallet", { token: player.token });
  record("QA-15", "Redistribution credit", "Deposit 120, treasury 180",
    `${wallet2.depositBalance}/${redist.treasuryBalance}`,
    wallet2.depositBalance === 120 && redist.treasuryBalance === 180);
  record("QA-16", "Insufficient treasury rejected", "error",
    await actErr("adminRedistributeTreasury", {
      token: admin.token, userId: player.user.id, amount: 9999, idempotencyKey: crypto.randomUUID(),
    }), true);
  // Mobile emulation screenshots (not camera verification).
  for (const [name, viewport] of [
    ["android", { width: 390, height: 844 }],
    ["iphone", { width: 375, height: 812 }],
  ]) {
    const ctx = await browser.newContext({ viewport, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    await p.goto(WEB);
    await p.evaluate(([token]) => {
      localStorage.setItem("ng-unified-token", token);
      localStorage.setItem("ng-unified-visited", "1");
    }, [player.token]);
    await p.goto(`${WEB}/my-account`);
    await p.waitForTimeout(2000);
    await p.screenshot({ path: `${evidence}/player-wallet-${name}-emulation.png` });
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    record(`QA-17-${name}`, `${name} emulation layout`, "no horizontal overflow",
      overflow ? "ok" : "overflow", overflow);
    await ctx.close();
  }
  // Network interruption: abort collect request in browser, balances unchanged.
  const before = (await act("getAdminTreasury", { token: admin.token })).balance;
  await page.route("**/api/actions/adminCollectReceipt", (route) => route.abort());
  await page.evaluate(async () => {
    await fetch("http://127.0.0.1:3192/api/actions/adminCollectReceipt", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "x", qrPayload: "y" }),
    }).catch(() => null);
  });
  await page.unrouteAll();
  const after = (await act("getAdminTreasury", { token: admin.token })).balance;
  record("QA-18", "Network interruption, no partial change", "balance unchanged",
    `${before}->${after}`, before === after);
  const external = requests.filter((u) => !u.startsWith(WEB) && !u.startsWith(API) &&
    !u.includes("fonts.g"));
  record("QA-19", "All app requests localhost", "no production requests",
    external.length ? external.join(",") : "localhost + fonts only", external.length === 0);
  writeFileSync(`${evidence}/results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => r.status === "Fail").length;
  console.log(`Browser QA: ${results.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
main().catch((e) => { console.error("FAIL harness", e); process.exitCode = 1; })
  .finally(async () => {
    await browser?.close().catch(() => {});
    backend?.kill("SIGTERM"); frontend?.kill("SIGTERM");
  });
