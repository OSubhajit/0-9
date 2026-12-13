// Temporary OTP display mode: production must reject exposure at
// startup; restricted testing mode may display. No DB needed for the
// startup-rejection cases (validation runs before DB access).
import { spawnSync } from "node:child_process";

let passed = 0, failed = 0;
function check(name: string, ok: boolean) {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.log(`FAIL ${name}`); }
}
const base = {
  ...process.env,
  DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/number_game_atomic_test",
  ADMIN_PHONE: "9819999999",
  ADMIN_PASSWORD: "staging-test-password",
  AUTH_OTP_SECRET: "s".repeat(40),
  CORS_ORIGIN: "https://example.com",
};
function start(env: Record<string, string>) {
  return spawnSync("bun", ["run", "server/src/index.ts"], {
    env: { ...base, ...env }, encoding: "utf8", timeout: 15000,
  });
}
// 1. Production + exposure enabled: startup fails.
const prod = start({ NODE_ENV: "production", EXPOSE_TEST_OTP: "1" });
check("production rejects OTP exposure at startup",
  prod.status !== 0 && `${prod.stdout}${prod.stderr}`.includes("EXPOSE_TEST_OTP"));
// 2. exposeTestOtp matrix via subprocess import.
function expose(env: Record<string, string>) {
  const r = spawnSync("bun", ["-e",
    "import('./server/src/auth.ts').then(m=>console.log(m.exposeTestOtp()))"],
    { env: { ...base, ...env }, encoding: "utf8", timeout: 15000 });
  return r.stdout.trim();
}
check("production never exposes", expose({ NODE_ENV: "production", EXPOSE_TEST_OTP: "1" }) === "false");
check("restricted testing exposes", expose({ NODE_ENV: "staging", EXPOSE_TEST_OTP: "1" }) === "true");
check("development exposes when enabled", expose({ NODE_ENV: "development", EXPOSE_TEST_OTP: "1" }) === "true");
check("flag off never exposes", expose({ NODE_ENV: "staging", EXPOSE_TEST_OTP: "0" }) === "false");
check("flag absent never exposes", expose({ NODE_ENV: "staging" }) === "false");
// 3. No OTP persistence/logging in frontend or server logs.
import { readFileSync } from "node:fs";
const player = readFileSync("client/src/player.tsx", "utf8");
check("frontend keeps OTP in memory state only",
  !/localStorage\.setItem\([^)]*demoCode/.test(player) &&
  !/sessionStorage/.test(player));
const actions = readFileSync("server/src/actions.ts", "utf8");
check("server returns code only behind flag",
  actions.includes('demoCode: exposeTestOtp() ? code : ""'));
const index = readFileSync("server/src/index.ts", "utf8");
check("action logs carry no request body",
  !/console\.log\([^)]*body/.test(index));
console.log(`OTP display mode tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
