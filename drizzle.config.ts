import { existsSync } from "node:fs";
import { defineConfig } from "drizzle-kit";

// drizzle-kit 在 Node 进程中执行，不会像 Next.js 那样自动加载 .env.local
if (!process.env.DATABASE_URL) {
  if (existsSync(".env.local")) {
    process.loadEnvFile(".env.local");
  } else if (existsSync(".env")) {
    process.loadEnvFile(".env");
  }
}

export default defineConfig({
  schema: "./src/lib/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "",
  },
});
