import { z } from "zod";
import fs from "node:fs";
import path from "node:path";

const booleanFromEnv = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === "boolean") return val;
    const normalized = val.trim().toLowerCase();
    return normalized === "true" || normalized === "1" || normalized === "yes";
  });

export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().positive().default(4000),
  NEXT_PUBLIC_API_URL: z.string().default("http://127.0.0.1:4000"),
  AUTH_SECRET: z
    .string()
    .min(16)
    .default("workerforge-dev-secret-change-in-production-32chars"),
  DATABASE_URL: z.string().default("pglite://./.data/pglite"),
  QUEUE_DRIVER: z.enum(["bullmq", "local", "auto"]).default("auto"),
  REDIS_URL: z.string().default("redis://127.0.0.1:6379"),
  STORAGE_DRIVER: z.enum(["s3", "local"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default("./.data/storage"),
  S3_ENDPOINT: z.string().default("http://127.0.0.1:9000"),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default("workerforge-artifacts"),
  S3_ACCESS_KEY_ID: z.string().default("minioadmin"),
  S3_SECRET_ACCESS_KEY: z.string().default("minioadmin"),
  S3_FORCE_PATH_STYLE: booleanFromEnv.default(true),
  ARTIFACT_TTL_HOURS: z.coerce.number().positive().default(168),
  SANDBOX_DRIVER: z.enum(["docker", "process", "auto"]).default("auto"),
  SANDBOX_DOCKER_IMAGE: z.string().default("workerforge-sandbox:latest"),
  SANDBOX_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),
  SANDBOX_MAX_MEMORY_MB: z.coerce.number().int().positive().default(512),
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(52_428_800),
  MAX_EXTRACTED_BYTES: z.coerce.number().int().positive().default(104_857_600),
  MAX_EXTRACTED_FILES: z.coerce.number().int().positive().default(2500),
  MAX_COMPRESSION_RATIO: z.coerce.number().positive().default(100),
  // Optional AI variables — application starts and operates fully without these
  AI_ENABLED: booleanFromEnv.default(false),
  AI_PROVIDER: z.string().optional().default(""),
  AI_MODEL: z.string().optional().default(""),
  AI_API_KEY: z.string().optional().default(""),
  AI_BASE_URL: z.string().optional().default(""),
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  AI_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2)
});

export type AppConfig = z.infer<typeof EnvSchema>;

let cachedConfig: AppConfig | null = null;

function loadDotEnvIfPresent(): void {
  const candidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "../../.env")
  ];
  for (const envPath of candidates) {
    if (fs.existsSync(envPath)) {
      const raw = fs.readFileSync(envPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let value = trimmed.slice(eqIdx + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        if (process.env[key] === undefined) {
          process.env[key] = value;
        }
      }
      break;
    }
  }
}

export function loadConfig(overrides?: Partial<Record<string, unknown>>): AppConfig {
  if (!overrides && cachedConfig) {
    return cachedConfig;
  }
  loadDotEnvIfPresent();
  const parsed = EnvSchema.parse({
    ...process.env,
    ...(overrides ?? {})
  });
  if (!overrides) {
    cachedConfig = parsed;
  }
  return parsed;
}

export function resetConfigCache(): void {
  cachedConfig = null;
}
