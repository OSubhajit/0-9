import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema";
import { Actions } from "./actions";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const poolMaxRaw = Number(process.env.PGPOOL_MAX ?? 10);
const poolMax = Number.isFinite(poolMaxRaw) && poolMaxRaw > 0 ? Math.floor(poolMaxRaw) : 10;
const pool = new Pool({ connectionString: databaseUrl, ssl: process.env.PGSSL === "require" ? { rejectUnauthorized: false } : false, max: poolMax });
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
const RATE_LIMITED_ACTIONS = new Set(["requestOtp", "verifyOtp", "loginWithPassword", "resetPassword"]);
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
  .get("/health", async () => {
    await pool.query("SELECT 1");
    // Diagnostic fields only: the deployed commit and how many CORS
    // origins are configured. No secret values are exposed here.
    // This proves which build Railway is actually running, so a stale
    // deployment cannot be mistaken for the fixed one.
    return {
      ok: true,
      mode: "TEST_ONLY",
      commit: (process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "unknown").slice(0, 7),
      corsOrigins: allowedOrigins.length,
    };
  })
  .post("/api/actions/:action", async ({ params, body, set, request }) => {
    const actionName = params.action;
    const action = Actions[actionName as keyof typeof Actions] as any;
    if (!action) { set.status = 404; return { error: "Unknown action." }; }
    if (RATE_LIMITED_ACTIONS.has(actionName)) {
      const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
        || request.headers.get("cf-connecting-ip")
        || "unknown";
      if (rateLimited(ip, actionName)) {
        set.status = 429;
        return { error: "Too many requests. Please wait a minute and try again." };
      }
    }
    if (STRICT_LIMITED_ACTIONS[actionName]) {
      const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
        || request.headers.get("cf-connecting-ip")
        || "unknown";
      if (strictLimited(ip, actionName)) {
        set.status = 429;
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
      set.status = 400;
      return { error: error instanceof Error ? error.message : "Invalid request." };
    }
    try {
      return action.response.parse(await action.handler(context, args));
    } catch (error) {
      console.error(`Action ${actionName} failed:`, error);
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
        return { error: "The request could not be completed." };
      }
      set.status = 400;
      return { error: message || "Request failed." };
    }
  })
  .listen({ hostname: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
console.log(`Number Game API listening on port ${app.server?.port}`);
console.log(`CORS allowed origins: ${allowedOrigins.length} configured`);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, async () => { await app.stop(); await pool.end(); process.exit(0); });
