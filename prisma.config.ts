import { defineConfig } from "prisma/config";

// Load backend/.env for the Prisma CLI (the app loads it via `tsx --env-file`).
try {
  process.loadEnvFile();
} catch {
  /* no .env file: rely on the real environment */
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  // Migrations need a direct connection; poolers (e.g. Neon "-pooler") can break them.
  datasource: { url: process.env.DIRECT_URL || process.env.DATABASE_URL },
});
