import { Elysia } from "elysia";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema";
import { Actions } from "./actions";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const pool = new Pool({ connectionString: databaseUrl, ssl: process.env.PGSSL === "disable" ? false : { rejectUnauthorized: false }, max: Number(process.env.PGPOOL_MAX ?? 10) });
const database = drizzle(pool, { schema });
const context = { db: <T,>() => database as any, invalidateQueries: () => undefined };
const app = new Elysia()
  .get("/health", async () => { await pool.query("SELECT 1"); return { ok: true, mode: "TEST_ONLY" }; })
  .post("/api/actions/:action", async ({ params, body, set }) => {
    const action = Actions[params.action as keyof typeof Actions] as any;
    if (!action) { set.status = 404; return { error: "Unknown action." }; }
    try { const args = action.request.parse(body ?? {}); return action.response.parse(await action.handler(context, args)); }
    catch (error) { set.status = 400; return { error: error instanceof Error ? error.message : "Request failed." }; }
  })
  .listen(Number(process.env.PORT ?? 3000));
console.log(`Number Game API listening on port ${app.server?.port}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, async () => { await app.stop(); await pool.end(); process.exit(0); });
