import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./src/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url:
      process.env.DATABASE_URL && !process.env.DATABASE_URL.startsWith("pglite://")
        ? process.env.DATABASE_URL
        : "postgresql://workerforge:workerforge_dev_password@127.0.0.1:5432/workerforge"
  }
});
