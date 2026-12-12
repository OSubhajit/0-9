import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema";
import { Actions } from "./actions";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const poolMaxRaw = Number(process.env.PGPOOL_MAX ?? 10);
const poolMax = Number.isFinite(poolMaxRaw) && poolMaxRaw > 0
  ? Math.min(50, Math.floor(poolMaxRaw)) : 10;
// Fail fast in production on missing configuration. Names only are
// reported; secret values are never logged.
if (process.env.NODE_ENV === "production") {
  const missing = ["ADMIN_PHONE", "ADMIN_PASSWORD", "AUTH_OTP_SECRET", "CORS_ORIGIN"]
    .filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing required production environment variables: ${missing.join(", ")}`);
  }
  if ((process.env.CORS_ORIGIN ?? "").includes("localhost")) {
    throw new Error("CORS_ORIGIN must list the deployed frontend origin in production");
  }
  if (process.env.EXPOSE_TEST_OTP === "1") {
    throw new Error("EXPOSE_TEST_OTP must not be set in production");
  }
  // Strength checks report names only, never values.
  if ((process.env.ADMIN_PASSWORD ?? "").length < 12) {
    throw new Error("ADMIN_PASSWORD must be at least 12 characters in production");
  }
  if ((process.env.AUTH_OTP_SECRET ?? "").length < 32) {
    throw new Error("AUTH_OTP_SECRET must be at least 32 characters in production");
  }
  for (const origin of (process.env.CORS_ORIGIN ?? "").split(",")) {
    let url: URL;
    try { url = new URL(origin.trim()); } catch {
      throw new Error("CORS_ORIGIN must contain valid URLs in production");
    }
    if (url.protocol !== "https:") {
      throw new Error("CORS_ORIGIN must use https in production");
    }
  }
}
const portRaw = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535");
}
const gameMode = process.env.GAME_MODE ?? "TEST_ONLY";
if (!["TEST_ONLY", "PRODUCTION"].includes(gameMode)) {
  throw new Error("GAME_MODE must be TEST_ONLY or PRODUCTION");
}
const pool = new Pool({
  connectionString: databaseUrl,
  ssl: process.env.PGSSL === "require" ? { rejectUnauthorized: false } : false,
  max: poolMax,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
  statement_timeout: 30_000,
});
const database = drizzle(pool, { schema });
const databaseWithBatch = Object.assign(database, {
  batch: async (statements: any[]) => database.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(statement);
  }),
});
const context = { db: <T,>() => databaseWithBatch as any, invalidateQueries: () => undefined };
// CORS: exact-match allowlist, normalised so a trailing slash or stray
// whitespace/case in CORS_ORIGIN cannot silently break matching. The
// allowlist is the two Vercel frontend origins only; anything else gets
// no Access-Control-Allow-Origin header (fail-closed). Do not add "*"
// here: the client sends credentials, and a wildcard origin with
// credentials is rejected by browsers.
function normaliseOrigin(origin: string): string {
  let value = origin.trim();
  while (value.endsWith("/")) value = value.slice(0, -1);
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return value.toLowerCase();
  }
}
const allowedOrigins = (process.env.CORS_ORIGIN ?? "http://localhost:5173")
  .split(",")
  .map(normaliseOrigin)
  .filter(Boolean);
// Simple in-memory rate limit for the OTP / password entry points, so the
// 6-digit OTP space cannot be brute-forced online without limit. Generous
// on purpose (test build, shared IPs): 60 requests per minute per IP per
// action. Other actions are not limited.
const RATE_LIMITED_ACTIONS = new Set(["requestOtp", "verifyOtp", "loginWithPassword", "resetPassword", "checkAccount", "openPlayerSide"]);
const rateLimitWindowMs = 60_000;
const rateLimitMax = 60;
const rateLimitHits = new Map<string, number[]>();
function rateLimited(ip: string, action: string): boolean {
  const now = Date.now();
  const key = `${ip}:${action}`;
  const hits = (rateLimitHits.get(key) ?? []).filter((t) => now - t < rateLimitWindowMs);
  hits.push(now);
  rateLimitHits.set(key, hits);
  return hits.length > rateLimitMax;
}
// Strict limit for the console-password step only: the admin console
// password is the single gate in front of the admin panel (in test mode
// the OTP for any number, including the admin number, is shown on
// screen by design), so guessing it is capped hard — 5 attempts per
// 15 minutes per IP. On top of this, the handler itself destroys the
// one-time grant after 5 wrong passwords, forcing a fresh OTP first.
const STRICT_LIMITED_ACTIONS: Record<string, { windowMs: number; max: number }> = {
  adminPasswordLogin: { windowMs: 15 * 60_000, max: 5 },
};
const strictLimitHits = new Map<string, number[]>();
function strictLimited(ip: string, action: string): boolean {
  const cfg = STRICT_LIMITED_ACTIONS[action];
  if (!cfg) return false;
  const now = Date.now();
  const key = `${ip}:${action}`;
  const hits = (strictLimitHits.get(key) ?? []).filter((t) => now - t < cfg.windowMs);
  hits.push(now);
  strictLimitHits.set(key, hits);
  return hits.length > cfg.max;
}
// Schema compatibility gate: the API must never start against a schema
// older than the code. Migrations run as a separate controlled release
// step (server/src/migrate.ts); a normal restart only verifies.
const REQUIRED_SCHEMA: Record<string, string[]> = {
  users: ["deposit_balance", "winning_balance", "claim_limit"],
  wallet_txns: ["balance_before", "idempotency_key", "actor_id"],
  withdrawals: ["wallet_txn_id", "refund_wallet_txn_id"],
  claim_events: ["withdrawal_id"],
  idempotency_keys: ["scope", "actor_key", "key", "result_json"],
  sessions: ["token_hash", "expires_at", "revoked_at"],
  broadcasts: ["actor_id", "idempotency_key"],
};
async function assertSchemaCompatible() {
  const rows = await pool.query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public'",
  );
  const have = new Set(rows.rows.map((r: any) => `${r.table_name}.${r.column_name}`));
  const missing: string[] = [];
  for (const [table, cols] of Object.entries(REQUIRED_SCHEMA)) {
    for (const col of cols) if (!have.has(`${table}.${col}`)) missing.push(`${table}.${col}`);
  }
  if (missing.length > 0) {
    throw new Error(
      `Database schema is incompatible; run the release migration step first. Missing: ${missing.join(", ")}`,
    );
  }
}
await assertSchemaCompatible();
const app = new Elysia()
  // CORS first, before every route, so preflight (OPTIONS) and error
  // responses both carry the CORS headers. @elysiajs/cors registers the
  // OPTIONS handler itself (preflight: true) and answers 204.
  .use(cors({
    origin: allowedOrigins,
    credentials: true,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["content-type", "authorization"],
    exposeHeaders: ["content-type"],
    maxAge: 600,
  }))
  .get("/health", async ({ set }) => {
    const now = Date.now();
    let checks: Record<string, number> = {};
    try {
      const [overdue, stuck, mismatch] = await Promise.all([
        pool.query("SELECT count(*)::int c FROM rounds WHERE status='open' AND result_ends_at < $1", [now]),
        pool.query("SELECT count(*)::int c FROM withdrawals WHERE status='processing' AND created_at < $1", [now - 3_600_000]),
        pool.query("SELECT count(*)::int c FROM users WHERE balance <> deposit_balance + winning_balance OR deposit_balance < 0 OR winning_balance < 0"),
      ]);
      checks = {
        overdueOpenRounds: overdue.rows[0].c,
        stuckProcessingClaims: stuck.rows[0].c,
        walletSplitMismatches: mismatch.rows[0].c,
      };
    } catch {
      set.status = 503;
      return { ok: false, mode: gameMode, error: "database_unavailable" };
    }
    // Diagnostic fields only: the deployed commit and how many CORS
    // origins are configured. No secret values are exposed here.
    // This proves which build Railway is actually running, so a stale
    // deployment cannot be mistaken for the fixed one.
    return {
      ok: true,
      mode: gameMode,
      commit: (process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "unknown").slice(0, 7),
      corsOrigins: allowedOrigins.length,
      pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max: poolMax },
      checks,
    };
  })
  .post("/api/actions/:action", async ({ params, body, set, request }) => {
    const startedAt = Date.now();
    const actionName = params.action;
    const logDone = (status: number, errorCode?: string) => {
      // Structured, secret-free: never log body, tokens, OTPs, passwords.
      console.log(JSON.stringify({
        event: "action", action: actionName, status,
        durationMs: Date.now() - startedAt,
        ...(errorCode ? { errorCode } : {}),
      }));
    };
    const action = Actions[actionName as keyof typeof Actions] as any;
    if (!action) { set.status = 404; logDone(404); return { error: "Unknown action." }; }
    if (RATE_LIMITED_ACTIONS.has(actionName)) {
      const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
        || request.headers.get("cf-connecting-ip")
        || "unknown";
      if (rateLimited(ip, actionName)) {
        set.status = 429; logDone(429, "rate_limited");
        return { error: "Too many requests. Please wait a minute and try again." };
      }
    }
    if (STRICT_LIMITED_ACTIONS[actionName]) {
      const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
        || request.headers.get("cf-connecting-ip")
        || "unknown";
      if (strictLimited(ip, actionName)) {
        set.status = 429; logDone(429, "rate_limited");
        return { error: "Too many attempts. Please wait 15 minutes and try again." };
      }
    }
    // Validation errors (bad body shape) are 400; handler failures
    // (database outage, unexpected errors) are 500. Previously both
    // collapsed to 400 with raw internal messages exposed.
    let args: unknown;
    try {
      args = action.request.parse(body ?? {});
    } catch (error) {
      set.status = 400; logDone(400, "validation");
      return { error: error instanceof Error ? error.message : "Invalid request." };
    }
    try {
      const result = action.response.parse(await action.handler(context, args));
      logDone(200);
      return result;
    } catch (error) {
      // Expected user errors (wrong OTP, wrong password, insufficient
      // balance) are thrown as plain Errors with a readable message: 400.
      // Infrastructure failures (pg errors carry a .code, connection
      // errors mention the database) are 500 with a generic message, so
      // internal details are not exposed to clients.
      const code = (error as { code?: unknown } | null)?.code;
      const message = error instanceof Error ? error.message : "";
      const isInfra = typeof code === "string"
        || /database|connection|timeout|ECONNREFUSED|ENOTFOUND/i.test(message);
      if (isInfra) {
        set.status = 500;
        logDone(500, typeof code === "string" ? code : "infra");
        return { error: "The request could not be completed." };
      }
      set.status = 400;
      logDone(400, /idempotency key/i.test(message) ? "idempotency_conflict" : "rejected");
      return { error: message || "Request failed." };
    }
  })
  .listen({ hostname: "0.0.0.0", port: portRaw });
console.log(`Number Game API listening on port ${app.server?.port}`);
console.log(`CORS allowed origins: ${allowedOrigins.length} configured`);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, async () => {
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await app.stop();
  await pool.end();
  process.exit(0);
});
