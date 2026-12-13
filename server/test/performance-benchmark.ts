// Isolated performance benchmark. Never point this at production.
// DATABASE_URL=postgresql://.../number_game_atomic_test bun run test:performance
process.env.ADMIN_PHONE = "9819999999";
process.env.ADMIN_PASSWORD = "benchmark-admin-password";
process.env.AUTH_OTP_SECRET = "benchmark-otp-secret";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../src/schema";
import { hashBearerToken } from "../src/auth";
const { Actions } = await import("../src/actions");

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const dbName = new URL(databaseUrl).pathname.slice(1);
if (!/(test|atomic)/i.test(dbName)) throw new Error(`Refusing benchmark on ${dbName}`);
const pool = new Pool({ connectionString: databaseUrl, max: 20 });
let queryCount = 0;
const { Client } = await import("pg");
const originalClientQuery = Client.prototype.query;
Client.prototype.query = function (...args: unknown[]) {
  queryCount++;
  return (originalClientQuery as any).apply(this, args);
};
const database = drizzle(pool, { schema });
const databaseWithBatch = Object.assign(database, {
  batch: async (statements: any[]) => database.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(statement);
  }),
});
const ctx = { db: () => databaseWithBatch as any, invalidateQueries: () => undefined };
const IST = (hh: number, mm: number) => Date.UTC(2026, 11, 12, hh, mm) - (5 * 60 + 30) * 60_000;
let fakeNow = IST(9, 40);
const realDateNow = Date.now;
Date.now = () => fakeNow;

function percentile(values: number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
}
async function measure(name: string, fn: () => Promise<unknown>, runs = 20) {
  const times: number[] = [];
  let queries = 0;
  let bytes = 0;
  let errors = 0;
  for (let i = 0; i < runs; i++) {
    queryCount = 0;
    const start = performance.now();
    try {
      const result = await fn();
      bytes = Buffer.byteLength(JSON.stringify(result));
    } catch { errors++; }
    times.push(performance.now() - start);
    queries += queryCount;
  }
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  console.log(JSON.stringify({
    name, runs, avgMs: +avg.toFixed(2), p95Ms: +percentile(times, 95).toFixed(2),
    p99Ms: +percentile(times, 99).toFixed(2), queriesPerCall: +(queries / runs).toFixed(1),
    payloadBytes: bytes, errors,
  }));
  return { avg, p95: percentile(times, 95), queries: queries / runs, bytes, errors };
}
async function concurrent(name: string, concurrency: number, fn: (i: number) => Promise<unknown>) {
  const times: number[] = [];
  let errors = 0;
  queryCount = 0;
  const memBefore = process.memoryUsage().rss;
  const cpuBefore = process.cpuUsage();
  const startAll = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async (_, i) => {
    const start = performance.now();
    try { await fn(i); } catch { errors++; }
    times.push(performance.now() - start);
  }));
  const wall = performance.now() - startAll;
  const cpu = process.cpuUsage(cpuBefore);
  console.log(JSON.stringify({
    name, concurrency, wallMs: +wall.toFixed(1),
    avgMs: +(times.reduce((a, b) => a + b, 0) / times.length).toFixed(2),
    p95Ms: +percentile(times, 95).toFixed(2), p99Ms: +percentile(times, 99).toFixed(2),
    queries: queryCount, errors, errorRate: errors / concurrency,
    rssDeltaMb: +((process.memoryUsage().rss - memBefore) / 1048576).toFixed(2),
    cpuMs: +((cpu.user + cpu.system) / 1000).toFixed(1),
    poolTotal: pool.totalCount, poolIdle: pool.idleCount, poolWaiting: pool.waitingCount,
  }));
}

async function main() {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const dir = join(process.cwd(), "drizzle", "migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) await pool.query(await readFile(join(dir, file), "utf8"));
  console.log(`migrations=${files.length}`);

  // 1,000 users with sessions; first 100 also have bets/wins/claims.
  const users = Array.from({ length: 1000 }, (_, i) => ({
    phone: `98${String(10000000 + i)}`,
    name: `Player ${i + 1}`,
    upiId: `player${i + 1}@okbank`,
    balance: 1000, depositBalance: 700, winningBalance: 300,
    createdAt: fakeNow - i * 1000, lastLoginAt: fakeNow,
  }));
  for (let i = 0; i < users.length; i += 200) {
    await database.insert(schema.users).values(users.slice(i, i + 200));
  }
  const sessions = Array.from({ length: 1000 }, (_, i) => ({
    tokenHash: hashBearerToken(`player-token-${i + 1}`),
    userId: i + 1, createdAt: fakeNow, expiresAt: fakeNow + 30 * 24 * 60 * 60_000,
    lastSeenAt: fakeNow,
  }));
  for (let i = 0; i < sessions.length; i += 200) {
    await database.insert(schema.sessions).values(sessions.slice(i, i + 200));
  }
  await database.insert(schema.adminSessions).values({
    tokenHash: hashBearerToken("admin-token"), createdAt: fakeNow,
    expiresAt: fakeNow + 12 * 60 * 60_000,
  });
  // Create current rounds/crowd, then player bets and settled history.
  await Actions.getState.handler(ctx, { token: "" });
  const rounds = await database.select().from(schema.rounds);
  const bets: any[] = [];
  for (const round of rounds) {
    for (let i = 0; i < 100; i++) {
      bets.push({ roundId: round.id, game: round.game, userId: i + 1, digit: i % 10, stake: 11, isCrowd: 0, createdAt: fakeNow });
    }
  }
  await database.insert(schema.bets).values(bets);
  const wins = Array.from({ length: 100 }, (_, i) => ({
    userId: i + 1, kind: "win" as const, amount: 22, balanceAfter: 1022,
    depositAfter: 700, winningAfter: 322, direction: "credit" as const,
    status: "completed" as const, ref: `round_${rounds[0]!.id}`, note: "benchmark win",
    createdAt: fakeNow,
  }));
  await database.insert(schema.walletTxns).values(wins);
  await database.insert(schema.withdrawals).values(Array.from({ length: 100 }, (_, i) => ({
    userId: i + 1, amount: 100, upiId: `player${i + 1}@okbank`, status: "processing" as const,
    ref: `pout_BENCH${i}`, idempotencyKey: `bench-claim-${i}`, createdAt: fakeNow,
  })));

  await measure("getState guest", async () => Actions.getState.handler(ctx, { token: "" }));
  await measure("getState player", async () => Actions.getState.handler(ctx, { token: "player-token-1" }));
  await measure("getWallet", async () => Actions.getWallet.handler(ctx, { token: "player-token-1" }));
  await measure("getAdminState 1000 users", async () => Actions.getAdminState.handler(ctx, { token: "admin-token", userSearch: "", userPage: 1, userPageSize: 100 }), 10);

  for (const level of [1, 100, 500, 1000]) {
    await concurrent("getState player concurrent", level, async (i) => Actions.getState.handler(ctx, { token: `player-token-${(i % 1000) + 1}` }));
  }
  await concurrent("getAdminState concurrent", 10, async () => Actions.getAdminState.handler(ctx, { token: "admin-token", userSearch: "", userPage: 1, userPageSize: 100 }));

  const explains: [string, string][] = [
    ["bets by round", `EXPLAIN ANALYZE SELECT digit,count(*),sum(stake) FROM bets WHERE round_id=${rounds[0]!.id} AND created_at<=${fakeNow} GROUP BY digit`],
    ["bets by user", `EXPLAIN ANALYZE SELECT count(*),sum(stake) FROM bets WHERE user_id=1`],
    ["wins by user", `EXPLAIN ANALYZE SELECT count(*),sum(amount) FROM wallet_txns WHERE user_id=1 AND kind='win'`],
    ["settled rounds", `EXPLAIN ANALYZE SELECT * FROM rounds WHERE status='settled' ORDER BY id DESC LIMIT 100`],
    ["open rounds", `EXPLAIN ANALYZE SELECT * FROM rounds WHERE status='open' ORDER BY starts_at`],
    ["recent bets", `EXPLAIN ANALYZE SELECT * FROM bets WHERE user_id IS NOT NULL ORDER BY id DESC LIMIT 25`],
  ];
  for (const [name, sql] of explains) {
    const result = await pool.query(sql);
    const plan = result.rows.map((r: any) => r["QUERY PLAN"]).join(" | ");
    console.log(`EXPLAIN ${name}: ${plan.slice(0, 500)}`);
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(async () => { Date.now = realDateNow; await pool.end(); });
