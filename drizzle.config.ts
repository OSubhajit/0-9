import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./server/src/schema.ts",
  out: "./drizzle/migrations",
  dialect: "postgresql",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" }, // DATABASE_URL is required; no default credentials are shipped
});
