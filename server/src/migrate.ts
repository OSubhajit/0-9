// Controlled release-step migration command.
//
// Run exactly once per release (Railway release/pre-deploy command or
// manually with owner approval), NOT from every backend replica start.
// A PostgreSQL advisory lock serializes concurrent attempts: a second
// runner waits, then finds migrations already applied and exits 0.
// Any migration failure exits non-zero and stops the release.
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const MIGRATION_LOCK_KEY = 727272; // arbitrary stable advisory-lock key

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: process.env.PGSSL === "require" ? { rejectUnauthorized: false } : false,
    max: 1,
    connectionTimeoutMillis: 10_000,
  });
  const client = await pool.connect();
  try {
    // Serialize: wait for any other migration runner to finish.
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    try {
      const db = drizzle(client as any);
      await migrate(db, { migrationsFolder: "drizzle/migrations" });
      console.log(JSON.stringify({ event: "migrations_applied" }));
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({
    event: "migration_failed",
    errorCode: (error as { code?: string })?.code ?? "unknown",
  }));
  process.exit(1);
});
