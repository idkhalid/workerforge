import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  index,
  uniqueIndex
} from "drizzle-orm/pg-core";
import type {
  CompatibilityIssue,
  DatabaseMappingSuggestion,
  DetectedDependency,
  DetectedRoute,
  DetectionResult,
  FileDiffEntry,
  FrameworkId,
  MigrationConfig,
  MigrationMode,
  MigrationPlan,
  SourceType,
  StorageMappingSuggestion,
  SupportedLanguage,
  TransformationLogEntry,
  ValidationResult
} from "@workerforge/shared";

export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    passwordHash: text("password_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [uniqueIndex("users_email_idx").on(table.email)]
);

export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").default("").notNull(),
    sourceType: text("source_type").$type<SourceType | null>(),
    sourceRepoUrl: text("source_repo_url"),
    sourceBranch: text("source_branch"),
    sourceArtifactId: text("source_artifact_id"),
    primaryFramework: text("primary_framework").$type<FrameworkId>().default("unknown").notNull(),
    status: text("status")
      .$type<"created" | "imported" | "analyzing" | "analyzed" | "migrating" | "migrated" | "failed">()
      .default("created")
      .notNull(),
    fileCount: integer("file_count").default(0).notNull(),
    totalSizeBytes: integer("total_size_bytes").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [index("projects_user_id_idx").on(table.userId)]
);

export const projectFiles = pgTable(
  "project_files",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    relativePath: text("relative_path").notNull(),
    language: text("language").$type<SupportedLanguage>().notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    isBinary: boolean("is_binary").default(false).notNull(),
    storageKey: text("storage_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [index("project_files_project_id_idx").on(table.projectId)]
);

export const analyses = pgTable(
  "analyses",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: text("status")
      .$type<"queued" | "running" | "completed" | "failed">()
      .default("queued")
      .notNull(),
    primaryFramework: text("primary_framework").$type<FrameworkId>().default("unknown").notNull(),
    detectedLanguages: jsonb("detected_languages")
      .$type<Record<SupportedLanguage, number>>()
      .default({
        html: 0,
        css: 0,
        javascript: 0,
        typescript: 0,
        php: 0,
        sql: 0,
        json: 0,
        markdown: 0,
        other: 0
      })
      .notNull(),
    frameworks: jsonb("frameworks").$type<DetectionResult[]>().default([]).notNull(),
    dependencies: jsonb("dependencies").$type<DetectedDependency[]>().default([]).notNull(),
    entrypoints: jsonb("entrypoints").$type<string[]>().default([]).notNull(),
    routes: jsonb("routes").$type<DetectedRoute[]>().default([]).notNull(),
    issues: jsonb("issues").$type<CompatibilityIssue[]>().default([]).notNull(),
    issueCounts: jsonb("issue_counts")
      .$type<{ compatible: number; requiresMigration: number; unsupported: number }>()
      .default({ compatible: 0, requiresMigration: 0, unsupported: 0 })
      .notNull(),
    databaseMappings: jsonb("database_mappings")
      .$type<DatabaseMappingSuggestion[]>()
      .default([])
      .notNull(),
    storageMappings: jsonb("storage_mappings")
      .$type<StorageMappingSuggestion[]>()
      .default([])
      .notNull(),
    summary: text("summary").default("").notNull(),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true })
  },
  (table) => [index("analyses_project_id_idx").on(table.projectId)]
);

export const migrations = pgTable(
  "migrations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    analysisId: text("analysis_id").references(() => analyses.id, {
      onDelete: "set null"
    }),
    mode: text("mode").$type<MigrationMode>().default("deterministic").notNull(),
    aiConfig: jsonb("ai_config").$type<MigrationConfig["ai"]>(),
    status: text("status")
      .$type<
        | "queued"
        | "planning"
        | "transforming"
        | "validating"
        | "exporting"
        | "completed"
        | "completed_with_warnings"
        | "failed"
      >()
      .default("queued")
      .notNull(),
    plan: jsonb("plan").$type<MigrationPlan | null>(),
    validationResult: jsonb("validation_result").$type<ValidationResult | null>(),
    diffs: jsonb("diffs").$type<FileDiffEntry[]>().default([]).notNull(),
    logs: jsonb("logs").$type<TransformationLogEntry[]>().default([]).notNull(),
    exportArtifactId: text("export_artifact_id"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true })
  },
  (table) => [index("migrations_project_id_idx").on(table.projectId)]
);

export const migrationTasks = pgTable(
  "migration_tasks",
  {
    id: text("id").primaryKey(),
    migrationId: text("migration_id")
      .notNull()
      .references(() => migrations.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    sourceFile: text("source_file"),
    targetFile: text("target_file").notNull(),
    strategy: text("strategy").notNull(),
    appliedBy: text("applied_by").default("deterministic").notNull(),
    status: text("status")
      .$type<"pending" | "running" | "completed" | "manual_review" | "failed">()
      .default("pending")
      .notNull(),
    requiresManualReview: boolean("requires_manual_review").default(false).notNull(),
    notes: jsonb("notes").$type<string[]>().default([]).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [index("migration_tasks_migration_id_idx").on(table.migrationId)]
);

export const artifacts = pgTable(
  "artifacts",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    migrationId: text("migration_id").references(() => migrations.id, {
      onDelete: "cascade"
    }),
    kind: text("kind")
      .$type<"source_zip" | "exported_workers_zip" | "migration_report">()
      .notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [index("artifacts_project_id_idx").on(table.projectId)]
);

export const aiProviderConfigs = pgTable(
  "ai_provider_configs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").default(false).notNull(),
    provider: text("provider").default("openai-compatible").notNull(),
    model: text("model").default("").notNull(),
    baseUrl: text("base_url").default("").notNull(),
    encryptedApiKey: text("encrypted_api_key"),
    hasApiKey: boolean("has_api_key").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [uniqueIndex("ai_provider_configs_user_id_idx").on(table.userId)]
);

export const aiUsageLogs = pgTable(
  "ai_usage_logs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    migrationId: text("migration_id").references(() => migrations.id, {
      onDelete: "set null"
    }),
    taskId: text("task_id").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    promptTokens: integer("prompt_tokens").default(0).notNull(),
    completionTokens: integer("completion_tokens").default(0).notNull(),
    totalTokens: integer("total_tokens").default(0).notNull(),
    durationMs: integer("duration_ms").default(0).notNull(),
    succeeded: boolean("succeeded").default(false).notNull(),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [index("ai_usage_logs_user_id_idx").on(table.userId)]
);

export const schema = {
  users,
  projects,
  projectFiles,
  analyses,
  migrations,
  migrationTasks,
  artifacts,
  aiProviderConfigs,
  aiUsageLogs
};
