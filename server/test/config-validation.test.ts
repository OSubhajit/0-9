// Negative configuration tests: server must refuse to start, without
// printing secret values. No database needed: validation runs first.
import { spawn } from "node:child_process";
let passed = 0, failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};
const base: Record<string, string> = {
  DATABASE_URL: "postgresql://postgres@localhost:1/number_game_atomic_test",
  NODE_ENV: "production",
  ADMIN_PHONE: "9999999999",
  ADMIN_PASSWORD: "a-strong-test-password",
  AUTH_OTP_SECRET: "x".repeat(40),
  CORS_ORIGIN: "https://example.vercel.app",
  PORT: "3198",
};
function run(env: Record<string, string | undefined>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const merged: Record<string, string> = { ...process.env } as any;
    for (const [k, v] of Object.entries({ ...base, ...env })) {
      if (v === undefined) delete merged[k]; else merged[k] = v;
    }
    const child = spawn("bun", ["run", "server/src/index.ts"], {
      env: merged, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 8000);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out }); });
  });
}
async function expectReject(name: string, env: Record<string, string | undefined>, needle: string) {
  const { code, out } = await run(env);
  check(name, code !== 0 && out.includes(needle), `code=${code}`);
  check(`${name} (no secret leaked)`,
    !out.includes(base.ADMIN_PASSWORD!) && !out.includes(base.AUTH_OTP_SECRET!));
}
async function main() {
  await expectReject("missing AUTH_OTP_SECRET rejected", { AUTH_OTP_SECRET: undefined }, "AUTH_OTP_SECRET");
  await expectReject("short AUTH_OTP_SECRET rejected", { AUTH_OTP_SECRET: "short" }, "at least 32");
  await expectReject("short ADMIN_PASSWORD rejected", { ADMIN_PASSWORD: "short" }, "at least 12");
  await expectReject("missing ADMIN_PHONE rejected", { ADMIN_PHONE: undefined }, "ADMIN_PHONE");
  await expectReject("EXPOSE_TEST_OTP in production rejected", { EXPOSE_TEST_OTP: "1" }, "EXPOSE_TEST_OTP");
  await expectReject("http CORS rejected", { CORS_ORIGIN: "http://example.com" }, "https");
  await expectReject("invalid CORS rejected", { CORS_ORIGIN: "not-a-url" }, "CORS_ORIGIN");
  await expectReject("localhost CORS rejected", { CORS_ORIGIN: "https://localhost:5173" }, "localhost");
  await expectReject("invalid PORT rejected", { PORT: "99999" }, "PORT");
  await expectReject("invalid GAME_MODE rejected", { GAME_MODE: "LIVE" }, "GAME_MODE");
}
main().catch((error) => { failed++; console.error("FAIL harness", error); })
  .finally(() => {
    console.log(`Config validation tests: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
