import { existsSync } from "node:fs";
import { defineConfig } from "drizzle-kit";

// drizzle-kit 在 Node 进程中执行，不会像 Next.js 那样自动加载 .env.local
if (!process.env.DATABASE_URL) {
  for (const envPath of [
    ".env.local",
    "../../apps/web/.env.local",
    "../../.env.local",
    ".env",
    "../../apps/web/.env",
    "../../.env",
  ]) {
    if (existsSync(envPath)) {
      process.loadEnvFile(envPath);
      break;
    }
  }
}

export default defineConfig({
  schema: "./src/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "",
  },
});
