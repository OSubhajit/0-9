import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema";
import { Actions } from "./actions";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const pool = new Pool({ connectionString: databaseUrl, ssl: process.env.PGSSL === "require" ? { rejectUnauthorized: false } : false, max: Number(process.env.PGPOOL_MAX ?? 10) });
const database = drizzle(pool, { schema });
const databaseWithBatch = Object.assign(database, {
  batch: async (statements: any[]) => database.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(statement);
  }),
});
const context = { db: <T,>() => databaseWithBatch as any, invalidateQueries: () => undefined };
const allowedOrigins = (process.env.CORS_ORIGIN ?? "http://localhost:5173").split(",").map((origin) => origin.trim()).filter(Boolean);
const app = new Elysia().use(cors({ origin: allowedOrigins, credentials: true }))
  .get("/health", async () => { await pool.query("SELECT 1"); return { ok: true, mode: "TEST_ONLY" }; })
  .post("/api/actions/:action", async ({ params, body, set }) => {
    const action = Actions[params.action as keyof typeof Actions] as any;
    if (!action) { set.status = 404; return { error: "Unknown action." }; }
    try { const args = action.request.parse(body ?? {}); return action.response.parse(await action.handler(context, args)); }
    catch (error) { set.status = 400; return { error: error instanceof Error ? error.message : "Request failed." }; }
  })
  .listen({ hostname: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
console.log(`Number Game API listening on port ${app.server?.port}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, async () => { await app.stop(); await pool.end(); process.exit(0); });
