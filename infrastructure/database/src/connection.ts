import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";
import { schema } from "./schema.js";

export type WorkerForgeDb =
  | NodePgDatabase<typeof schema>
  | PgliteDatabase<typeof schema>;

export interface DatabaseConnection {
  db: WorkerForgeDb;
  driver: "postgres" | "pglite";
  close: () => Promise<void>;
}

const BOOTSTRAP_DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS users_email_idx ON users (email)`,
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    source_type TEXT,
    source_repo_url TEXT,
    source_branch TEXT,
    source_artifact_id TEXT,
    primary_framework TEXT NOT NULL DEFAULT 'unknown',
    status TEXT NOT NULL DEFAULT 'created',
    file_count INTEGER NOT NULL DEFAULT 0,
    total_size_bytes INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS projects_user_id_idx ON projects (user_id)`,
  `CREATE TABLE IF NOT EXISTS project_files (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    relative_path TEXT NOT NULL,
    language TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    is_binary BOOLEAN NOT NULL DEFAULT FALSE,
    storage_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS project_files_project_id_idx ON project_files (project_id)`,
  `CREATE TABLE IF NOT EXISTS analyses (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'queued',
    primary_framework TEXT NOT NULL DEFAULT 'unknown',
    detected_languages JSONB NOT NULL DEFAULT '{}'::jsonb,
    frameworks JSONB NOT NULL DEFAULT '[]'::jsonb,
    dependencies JSONB NOT NULL DEFAULT '[]'::jsonb,
    entrypoints JSONB NOT NULL DEFAULT '[]'::jsonb,
    routes JSONB NOT NULL DEFAULT '[]'::jsonb,
    issues JSONB NOT NULL DEFAULT '[]'::jsonb,
    issue_counts JSONB NOT NULL DEFAULT '{"compatible":0,"requiresMigration":0,"unsupported":0}'::jsonb,
    database_mappings JSONB NOT NULL DEFAULT '[]'::jsonb,
    storage_mappings JSONB NOT NULL DEFAULT '[]'::jsonb,
    summary TEXT NOT NULL DEFAULT '',
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS analyses_project_id_idx ON analyses (project_id)`,
  `CREATE TABLE IF NOT EXISTS migrations (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    analysis_id TEXT REFERENCES analyses(id) ON DELETE SET NULL,
    mode TEXT NOT NULL DEFAULT 'deterministic',
    ai_config JSONB,
    status TEXT NOT NULL DEFAULT 'queued',
    plan JSONB,
    validation_result JSONB,
    diffs JSONB NOT NULL DEFAULT '[]'::jsonb,
    logs JSONB NOT NULL DEFAULT '[]'::jsonb,
    export_artifact_id TEXT,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS migrations_project_id_idx ON migrations (project_id)`,
  `CREATE TABLE IF NOT EXISTS migration_tasks (
    id TEXT PRIMARY KEY,
    migration_id TEXT NOT NULL REFERENCES migrations(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    source_file TEXT,
    target_file TEXT NOT NULL,
    strategy TEXT NOT NULL,
    applied_by TEXT NOT NULL DEFAULT 'deterministic',
    status TEXT NOT NULL DEFAULT 'pending',
    requires_manual_review BOOLEAN NOT NULL DEFAULT FALSE,
    notes JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS migration_tasks_migration_id_idx ON migration_tasks (migration_id)`,
  `CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    migration_id TEXT REFERENCES migrations(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS artifacts_project_id_idx ON artifacts (project_id)`,
  `CREATE TABLE IF NOT EXISTS ai_provider_configs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    provider TEXT NOT NULL DEFAULT 'openai-compatible',
    model TEXT NOT NULL DEFAULT '',
    base_url TEXT NOT NULL DEFAULT '',
    encrypted_api_key TEXT,
    has_api_key BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ai_provider_configs_user_id_idx ON ai_provider_configs (user_id)`,
  `CREATE TABLE IF NOT EXISTS ai_usage_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    migration_id TEXT REFERENCES migrations(id) ON DELETE SET NULL,
    task_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    succeeded BOOLEAN NOT NULL DEFAULT FALSE,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS ai_usage_logs_user_id_idx ON ai_usage_logs (user_id)`
];

export async function createDatabaseConnection(
  databaseUrl: string
): Promise<DatabaseConnection> {
  if (databaseUrl.startsWith("pglite://")) {
    const target = databaseUrl.slice("pglite://".length).trim();
    let client: PGlite;
    if (!target || target === "memory" || target === ":memory:") {
      client = new PGlite();
    } else {
      const resolvedDir = path.resolve(process.cwd(), target);
      fs.mkdirSync(resolvedDir, { recursive: true });
      client = new PGlite(resolvedDir);
    }
    const db = drizzlePglite(client, { schema });
    for (const ddl of BOOTSTRAP_DDL_STATEMENTS) {
      await db.execute(sql.raw(ddl));
    }
    return {
      db,
      driver: "pglite",
      close: async () => {
        await client.close();
      }
    };
  }

  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 10
  });
  const db = drizzlePg(pool, { schema });
  for (const ddl of BOOTSTRAP_DDL_STATEMENTS) {
    await db.execute(sql.raw(ddl));
  }
  return {
    db,
    driver: "postgres",
    close: async () => {
      await pool.end();
    }
  };
}
