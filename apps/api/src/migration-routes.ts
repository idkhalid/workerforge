import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import type { AppConfig } from "@workerforge/config";
import {
  AIOrchestratorService,
  OpenAICompatibleAIProvider
} from "@workerforge/ai";
import {
  analyzeProject,
  createMigrationPlan,
  executeMigrationTransformation,
   exportWorkersProjectToZip,
  extractZipSafely,
  isBinaryBuffer,
  validateMigratedWorkersProject
} from "@workerforge/core";
import {
  StartMigrationSchema,
  decryptSecret,
  generateId,
  redactSecrets,
  type AnalysisResult,
  type FileTransformationPatch,
  type MigrationConfig,
  type OptionalAIService,
  type TransformationLogEntry
} from "@workerforge/shared";
import {
  aiProviderConfigs,
  aiUsageLogs,
  analyses,
  artifacts,
  asc,
  desc,
  eq,
  migrationTasks,
  migrations,
  projects,
  type WorkerForgeDb
} from "@workerforge/database";
import type { ObjectStorage } from "@workerforge/storage";
import type { JobQueueService } from "@workerforge/worker";
import { getOwnedProject } from "./auth.js";
import { loadProjectContextFromStorage } from "./project-loader.js";

async function resolveOptionalAIServiceForUser(params: {
  db: WorkerForgeDb;
  config: AppConfig;
  userId: string;
  migrationConfig: MigrationConfig;
  aiServiceOverride?: OptionalAIService;
}): Promise<OptionalAIService | undefined> {
  const { db, config, userId, migrationConfig, aiServiceOverride } = params;
  if (migrationConfig.mode !== "ai_assisted") {
    return undefined;
  }
  if (aiServiceOverride) {
    return aiServiceOverride;
  }

  const [userAi] = await db
    .select()
    .from(aiProviderConfigs)
    .where(eq(aiProviderConfigs.userId, userId))
    .limit(1);

  if (userAi && userAi.enabled && userAi.model) {
    let apiKey = "";
    if (userAi.encryptedApiKey) {
      try {
        apiKey = decryptSecret(userAi.encryptedApiKey, config.AUTH_SECRET);
      } catch {
        apiKey = "";
      }
    }
    const baseUrl =
      userAi.baseUrl ||
      (userAi.provider === "ollama-local"
        ? "http://127.0.0.1:11434/v1"
        : "https://api.openai.com/v1");

    const provider = new OpenAICompatibleAIProvider({
      id: userAi.provider,
      name: userAi.provider,
      baseUrl,
      apiKey,
      model: migrationConfig.ai?.model || userAi.model,
      timeoutMs: config.AI_TIMEOUT_MS,
      requiresApiKey: userAi.provider !== "ollama-local"
    });

    return new AIOrchestratorService({
      provider,
      enabled: true,
      maxRetries: config.AI_MAX_RETRIES
    });
  }

  if (config.AI_ENABLED && config.AI_MODEL && (config.AI_API_KEY || config.AI_BASE_URL)) {
    const provider = new OpenAICompatibleAIProvider({
      id: config.AI_PROVIDER || "openai-compatible",
      baseUrl: config.AI_BASE_URL || "https://api.openai.com/v1",
      apiKey: config.AI_API_KEY,
      model: migrationConfig.ai?.model || config.AI_MODEL,
      timeoutMs: config.AI_TIMEOUT_MS,
      requiresApiKey: Boolean(config.AI_API_KEY)
    });

    return new AIOrchestratorService({
      provider,
      enabled: true,
      maxRetries: config.AI_MAX_RETRIES
    });
  }

  return undefined;
}

export async function executeRunMigrationJob(params: {
  db: WorkerForgeDb;
  storage: ObjectStorage;
  config: AppConfig;
  projectId: string;
  migrationId: string;
  userId: string;
  aiServiceOverride?: OptionalAIService;
}): Promise<void> {
  const {
    db,
    storage,
    config,
    projectId,
    migrationId,
    userId,
    aiServiceOverride
  } = params;

  const [migrationRow] = await db
    .select()
    .from(migrations)
    .where(eq(migrations.id, migrationId))
    .limit(1);

  if (!migrationRow) return;

  const migrationConfig: MigrationConfig = {
    mode: migrationRow.mode,
    ai: migrationRow.aiConfig ?? undefined
  };

  try {
    await db
      .update(migrations)
      .set({ status: "planning", updatedAt: new Date() })
      .where(eq(migrations.id, migrationId));

    const projectCtx = await loadProjectContextFromStorage({
      db,
      storage,
      projectId,
      config: migrationConfig
    });

    // Use existing completed analysis or run analysis inline
    let analysisResult: AnalysisResult;
    let analysisId = migrationRow.analysisId;

    const [latestAnalysis] = await db
      .select()
      .from(analyses)
      .where(eq(analyses.projectId, projectId))
      .orderBy(desc(analyses.createdAt))
      .limit(1);

    if (latestAnalysis && latestAnalysis.status === "completed") {
      analysisId = latestAnalysis.id;
      analysisResult = {
        projectId,
        detectedLanguages: latestAnalysis.detectedLanguages,
        primaryFramework: latestAnalysis.primaryFramework,
        frameworks: latestAnalysis.frameworks,
        dependencies: latestAnalysis.dependencies,
        entrypoints: latestAnalysis.entrypoints,
        routes: latestAnalysis.routes,
        issues: latestAnalysis.issues,
        issueCounts: latestAnalysis.issueCounts,
        databaseMappings: latestAnalysis.databaseMappings,
        storageMappings: latestAnalysis.storageMappings,
        summary: latestAnalysis.summary
      };
    } else {
      analysisResult = await analyzeProject(projectCtx);
      analysisId = generateId("anl");
      await db.insert(analyses).values({
        id: analysisId,
        projectId,
        status: "completed",
        primaryFramework: analysisResult.primaryFramework,
        detectedLanguages: analysisResult.detectedLanguages,
        frameworks: analysisResult.frameworks,
        dependencies: analysisResult.dependencies,
        entrypoints: analysisResult.entrypoints,
        routes: analysisResult.routes,
        issues: analysisResult.issues,
        issueCounts: analysisResult.issueCounts,
        databaseMappings: analysisResult.databaseMappings,
        storageMappings: analysisResult.storageMappings,
        summary: analysisResult.summary,
        completedAt: new Date()
      });
    }

    const plan = await createMigrationPlan(projectCtx, analysisResult);

    await db
      .update(migrations)
      .set({
        analysisId,
        plan,
        status: "transforming",
        updatedAt: new Date()
      })
      .where(eq(migrations.id, migrationId));

    for (const task of plan.tasks) {
      await db.insert(migrationTasks).values({
        id: `${migrationId}_${task.id}`,
        migrationId,
        title: task.title,
        sourceFile: task.sourceFile ?? null,
        targetFile: task.targetFile,
        strategy: task.strategy,
        appliedBy: "deterministic",
        status: "running",
        requiresManualReview: false,
        notes: []
      });
    }

    const aiService = await resolveOptionalAIServiceForUser({
      db,
      config,
      userId,
      migrationConfig,
      aiServiceOverride
    });

    const executed = await executeMigrationTransformation({
      project: projectCtx,
      analysis: analysisResult,
      plan,
      aiService
    });

    // Record optional AI usage logs
    for (const usage of executed.transformation.aiUsage) {
      await db.insert(aiUsageLogs).values({
        id: generateId("aiuse"),
        userId,
        migrationId,
        taskId: usage.taskId,
        provider: usage.provider,
        model: usage.model,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        durationMs: usage.durationMs,
        succeeded: usage.succeeded,
        errorMessage: usage.errorMessage ?? null
      });
    }

    // Update individual migration task rows
    for (const task of plan.tasks) {
      const patch = executed.files.get(task.targetFile);
      await db
        .update(migrationTasks)
        .set({
          appliedBy: patch?.appliedBy ?? "generator",
          requiresManualReview: patch?.requiresManualReview ?? false,
          status: patch?.requiresManualReview ? "manual_review" : "completed",
          notes: patch?.notes ?? [],
          updatedAt: new Date()
        })
        .where(eq(migrationTasks.id, `${migrationId}_${task.id}`));
    }

    // Stage 14-15: Isolated Sandbox & Wrangler Build Validation
    await db
      .update(migrations)
      .set({ status: "validating", updatedAt: new Date() })
      .where(eq(migrations.id, migrationId));

    const validation = await validateMigratedWorkersProject(executed.files, {
      driver: config.SANDBOX_DRIVER,
      dockerImage: config.SANDBOX_DOCKER_IMAGE,
      timeoutMs: config.SANDBOX_TIMEOUT_MS,
      maxMemoryMb: config.SANDBOX_MAX_MEMORY_MB
    });

    const allLogs: TransformationLogEntry[] = [
      ...executed.transformation.logs,
      {
        timestamp: new Date().toISOString(),
        stage: "wrangler-validator",
        level: (validation.valid ? "info" : "error") as "info" | "error",
        message: validation.valid
          ? `Sandbox Wrangler dry-run & runtime probe succeeded in ${validation.durationMs}ms (driver=${validation.sandboxDriver})`
          : `Validation failed: ${validation.checks
              .filter((c) => !c.passed)
              .map((c) => c.message)
              .join("; ")}`
      }
    ].map((entry) => ({
      ...entry,
      message: redactSecrets(entry.message)
    }));

    // Stage 17: Export ZIP Artifact to Object Storage
    await db
      .update(migrations)
      .set({ status: "exporting", updatedAt: new Date() })
      .where(eq(migrations.id, migrationId));

    const exported = exportWorkersProjectToZip(
      projectCtx.projectName,
      executed.files
    );

    const artifactId = generateId("art");
    const exportKey = `projects/${projectId}/exports/${migrationId}/${exported.fileName}`;
    await storage.putObject(exportKey, exported.zipBuffer, "application/zip");

    const expiresAt = new Date(
      Date.now() + config.ARTIFACT_TTL_HOURS * 3600 * 1000
    );

    await db.insert(artifacts).values({
      id: artifactId,
      projectId,
      migrationId,
      kind: "exported_workers_zip",
      fileName: exported.fileName,
      mimeType: "application/zip",
      sizeBytes: exported.sizeBytes,
      sha256: exported.sha256,
      storageKey: exportKey,
      expiresAt
    });

    const hasManualReviewPatches = [...executed.files.values()].some(
      (p) => p.requiresManualReview && p.targetFile !== "wrangler.jsonc"
    );

    const finalStatus = !validation.valid
      ? "failed"
      : hasManualReviewPatches
        ? "completed_with_warnings"
        : "completed";

    await db
      .update(migrations)
      .set({
        status: finalStatus,
        validationResult: validation,
        diffs: executed.diffs,
        logs: allLogs,
        exportArtifactId: artifactId,
        errorMessage: validation.valid
          ? null
          : "Generated Workers bundle failed Wrangler validation",
        updatedAt: new Date(),
        completedAt: new Date()
      })
      .where(eq(migrations.id, migrationId));

    await db
      .update(projects)
      .set({
        status: validation.valid ? "migrated" : "failed",
        updatedAt: new Date()
      })
      .where(eq(projects.id, projectId));
  } catch (err) {
    const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
    await db
      .update(migrations)
      .set({
        status: "failed",
        errorMessage: errMsg,
        updatedAt: new Date(),
        completedAt: new Date()
      })
      .where(eq(migrations.id, migrationId));

    await db
      .update(projects)
      .set({ status: "failed", updatedAt: new Date() })
      .where(eq(projects.id, projectId));
  }
}

export async function executeValidateMigrationJob(params: {
  db: WorkerForgeDb;
  storage: ObjectStorage;
  config: AppConfig;
  migrationId: string;
}): Promise<void> {
  const { db, storage, config, migrationId } = params;
  const [mig] = await db
    .select()
    .from(migrations)
    .where(eq(migrations.id, migrationId))
    .limit(1);

  if (!mig || !mig.exportArtifactId) return;

  const [artifact] = await db
    .select()
    .from(artifacts)
    .where(eq(artifacts.id, mig.exportArtifactId))
    .limit(1);

  if (!artifact) return;

  const zipBuf = await storage.getObject(artifact.storageKey);
  const rawEntries = extractZipSafely(zipBuf);
  const fileMap = new Map<string, FileTransformationPatch>();

  for (const entry of rawEntries) {
    const binary = isBinaryBuffer(entry.relativePath, entry.data);
    fileMap.set(entry.relativePath, {
      targetFile: entry.relativePath,
      operation: "create",
      content: binary ? "" : entry.data.toString("utf8"),
      binaryBase64: binary ? entry.data.toString("base64") : undefined,
      appliedBy: "generator",
      ruleIds: [],
      notes: [],
      requiresManualReview: false
    });
  }

  const validation = await validateMigratedWorkersProject(fileMap, {
    driver: config.SANDBOX_DRIVER,
    dockerImage: config.SANDBOX_DOCKER_IMAGE,
    timeoutMs: config.SANDBOX_TIMEOUT_MS,
    maxMemoryMb: config.SANDBOX_MAX_MEMORY_MB
  });

  const updatedLogs: TransformationLogEntry[] = [
    ...mig.logs,
    {
      timestamp: new Date().toISOString(),
      stage: "re-validation",
      level: validation.valid ? "info" : "error",
      message: validation.valid
        ? `Re-validation passed in ${validation.durationMs}ms`
        : "Re-validation failed"
    }
  ];

  await db
    .update(migrations)
    .set({
      validationResult: validation,
      logs: updatedLogs,
      updatedAt: new Date()
    })
    .where(eq(migrations.id, migrationId));
}

async function getOwnedMigration(
  db: WorkerForgeDb,
  migrationId: string,
  userId: string
) {
  const [mig] = await db
    .select()
    .from(migrations)
    .where(eq(migrations.id, migrationId))
    .limit(1);

  if (!mig) return null;
  const project = await getOwnedProject(db, mig.projectId, userId);
  if (!project) return null;
  return { migration: mig, project };
}

export function registerMigrationRoutes(
  app: FastifyInstance,
  deps: {
    db: WorkerForgeDb;
    storage: ObjectStorage;
    queue: JobQueueService;
    requireAuth: preHandlerHookHandler;
  }
): void {
  const { db, storage, queue, requireAuth } = deps;

  app.post(
    "/api/projects/:id/migrations",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const project = await getOwnedProject(db, id, request.authUser!.id);
      if (!project) {
        return reply.code(404).send({
          error: "PROJECT_NOT_FOUND",
          message: "Project not found"
        });
      }

      if (project.fileCount <= 0) {
        return reply.code(400).send({
          error: "PROJECT_NOT_IMPORTED",
          message: "Upload a ZIP archive or import a GitHub repository first"
        });
      }

      const body = StartMigrationSchema.parse(request.body ?? {});
      const migrationId = generateId("mig");
      const now = new Date();

      await db.insert(migrations).values({
        id: migrationId,
        projectId: project.id,
        mode: body.mode,
        aiConfig: body.ai ?? null,
        status: "queued",
        createdAt: now,
        updatedAt: now
      });

      await db
        .update(projects)
        .set({ status: "migrating", updatedAt: now })
        .where(eq(projects.id, project.id));

      await queue.enqueue({
        type: "run_migration",
        projectId: project.id,
        migrationId,
        userId: request.authUser!.id
      });

      return reply.code(202).send({
        migrationId,
        projectId: project.id,
        mode: body.mode,
        status: "queued"
      });
    }
  );

  app.get(
    "/api/projects/:id/migrations",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const project = await getOwnedProject(db, id, request.authUser!.id);
      if (!project) {
        return reply.code(404).send({
          error: "PROJECT_NOT_FOUND",
          message: "Project not found"
        });
      }

      const list = await db
        .select({
          id: migrations.id,
          projectId: migrations.projectId,
          mode: migrations.mode,
          status: migrations.status,
          exportArtifactId: migrations.exportArtifactId,
          errorMessage: migrations.errorMessage,
          createdAt: migrations.createdAt,
          completedAt: migrations.completedAt
        })
        .from(migrations)
        .where(eq(migrations.projectId, project.id))
        .orderBy(desc(migrations.createdAt));

      return { migrations: list };
    }
  );

  app.get(
    "/api/migrations/:id",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const owned = await getOwnedMigration(db, id, request.authUser!.id);
      if (!owned) {
        return reply.code(404).send({
          error: "MIGRATION_NOT_FOUND",
          message: "Migration not found"
        });
      }

      const tasks = await db
        .select()
        .from(migrationTasks)
        .where(eq(migrationTasks.migrationId, id))
        .orderBy(asc(migrationTasks.createdAt));

      let exportArtifact = null;
      if (owned.migration.exportArtifactId) {
        const [art] = await db
          .select({
            id: artifacts.id,
            fileName: artifacts.fileName,
            sizeBytes: artifacts.sizeBytes,
            sha256: artifacts.sha256,
            expiresAt: artifacts.expiresAt
          })
          .from(artifacts)
          .where(eq(artifacts.id, owned.migration.exportArtifactId))
          .limit(1);
        exportArtifact = art ?? null;
      }

      return {
        migration: {
          ...owned.migration,
          diffs: undefined // Served separately via /api/migrations/:id/diff to keep status payloads lightweight
        },
        project: owned.project,
        tasks,
        exportArtifact
      };
    }
  );

  app.get(
    "/api/migrations/:id/logs",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const owned = await getOwnedMigration(db, id, request.authUser!.id);
      if (!owned) {
        return reply.code(404).send({
          error: "MIGRATION_NOT_FOUND",
          message: "Migration not found"
        });
      }

      return {
        migrationId: id,
        status: owned.migration.status,
        logs: owned.migration.logs
      };
    }
  );

  app.get(
    "/api/migrations/:id/diff",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const owned = await getOwnedMigration(db, id, request.authUser!.id);
      if (!owned) {
        return reply.code(404).send({
          error: "MIGRATION_NOT_FOUND",
          message: "Migration not found"
        });
      }

      return {
        migrationId: id,
        diffs: owned.migration.diffs
      };
    }
  );

  app.post(
    "/api/migrations/:id/validate",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const owned = await getOwnedMigration(db, id, request.authUser!.id);
      if (!owned) {
        return reply.code(404).send({
          error: "MIGRATION_NOT_FOUND",
          message: "Migration not found"
        });
      }

      if (!owned.migration.exportArtifactId) {
        return reply.code(400).send({
          error: "NO_EXPORT_ARTIFACT",
          message: "Migration has not generated a Workers artifact to validate yet"
        });
      }

      await queue.enqueue({
        type: "validate_migration",
        projectId: owned.project.id,
        migrationId: id,
        userId: request.authUser!.id
      });

      return reply.code(202).send({
        migrationId: id,
        status: "validating"
      });
    }
  );

  app.get(
    "/api/migrations/:id/export",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const owned = await getOwnedMigration(db, id, request.authUser!.id);
      if (!owned) {
        return reply.code(404).send({
          error: "MIGRATION_NOT_FOUND",
          message: "Migration not found"
        });
      }

      if (!owned.migration.exportArtifactId) {
        return reply.code(404).send({
          error: "EXPORT_NOT_READY",
          message: "Exported ZIP archive is not ready yet"
        });
      }

      const [artifact] = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.id, owned.migration.exportArtifactId))
        .limit(1);

      if (!artifact) {
        return reply.code(404).send({
          error: "ARTIFACT_NOT_FOUND",
          message: "Export artifact metadata not found"
        });
      }

      if (artifact.expiresAt.getTime() < Date.now()) {
        await storage.deleteObject(artifact.storageKey).catch(() => undefined);
        return reply.code(410).send({
          error: "ARTIFACT_EXPIRED",
          message: "Exported ZIP artifact has expired; run a fresh migration to regenerate"
        });
      }

      const zipBytes = await storage.getObject(artifact.storageKey);
      reply.header("Content-Type", "application/zip");
      reply.header(
        "Content-Disposition",
        `attachment; filename="${artifact.fileName}"`
      );
      reply.header("X-Artifact-SHA256", artifact.sha256);
      return reply.send(zipBytes);
    }
  );
}
